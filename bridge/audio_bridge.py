"""Audio Bridge - records this laptop's sound and sends it to Meeting Companion.

Windows can record whatever is playing on the speakers/headphones ("WASAPI loopback").
Docker can't reach the sound card, so this small program runs on Windows. When the page
starts a recording, the bridge connects straight to the Meeting Companion app and streams
the sound there, so closing or reloading the browser tab doesn't stop the recording.

The page controls it through ws://127.0.0.1:8765/<command>:
  /ping      is it running, is it recording, from which device
  /start     start recording for a session        (?session=ID&mic=1)
  /devices   list the output devices, including ones plugged in just now
  /switch    record from another device            (?device=NAME)
  /quit      close the bridge (refused while recording)
  /stats     this laptop's memory use, and the bridge's recent log messages

Only the Meeting Companion page may connect, so other websites can't listen in.
"""

import asyncio
import collections
import ctypes
import json
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, urlsplit

import numpy as np
import pyaudiowpatch as pyaudio
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

HOST, PORT = "127.0.0.1", 8765
APP_AUDIO_URL = "ws://127.0.0.1:8000/ws/audio?session="
OUT_SR = 16000
CHUNK_S = 0.1                      # send every 100 ms
ALLOWED_ORIGINS = ["http://localhost:8000", "http://127.0.0.1:8000"]

LOGS = collections.deque(maxlen=200)   # recent messages, shown on the page's Logs screen


def log(msg: str, level: str = "info"):
    LOGS.append({"t": time.strftime("%Y-%m-%dT%H:%M:%S"), "level": level, "msg": msg})
    print(msg, flush=True)             # also shown in the window when started from audio-bridge.bat


def laptop_memory() -> dict:
    """Total and used RAM of this laptop (Windows API, no extra library)."""
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
    m = MEMORYSTATUSEX()
    m.dwLength = ctypes.sizeof(m)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
    return {"total": m.ullTotalPhys, "used": m.ullTotalPhys - m.ullAvailPhys}


# ---------------------------------------------------------------- audio capture

class Resampler:
    """Stateful mono resampler: boxcar low-pass + linear interpolation."""

    def __init__(self, src: int, dst: int):
        self.step = src / dst
        self.k = max(1, round(self.step))
        self.hist = np.zeros(self.k - 1, dtype=np.float32)  # for the low-pass
        self.prev = np.zeros(1, dtype=np.float32)            # for interpolation
        self.pos = 0.0

    def __call__(self, x: np.ndarray) -> np.ndarray:
        if self.k > 1:
            y = np.concatenate([self.hist, x])
            self.hist = y[-(self.k - 1):]
            x = np.convolve(y, np.full(self.k, 1 / self.k, dtype=np.float32), "valid").astype(np.float32)
        buf = np.concatenate([self.prev, x])
        last = len(buf) - 1
        t = np.arange(self.pos, last, self.step)
        out = np.interp(t, np.arange(len(buf)), buf).astype(np.float32)
        self.pos = (t[-1] + self.step - last) if len(t) else self.pos - len(x)
        self.prev = buf[-1:]
        return out


class Source:
    """One input device, turned into 16 kHz mono in a background thread."""

    def __init__(self, pa, dev):
        self.lock = threading.Lock()
        self.chunks: list = []
        ch, sr = dev["maxInputChannels"], int(dev["defaultSampleRate"])
        rs = Resampler(sr, OUT_SR)

        def callback(data, frames, _t, _s):
            y = rs(np.frombuffer(data, dtype=np.float32).reshape(-1, ch).mean(axis=1))
            with self.lock:
                self.chunks.append(y)
            return None, pyaudio.paContinue

        self.stream = pa.open(format=pyaudio.paFloat32, channels=ch, rate=sr, input=True,
                              input_device_index=dev["index"], frames_per_buffer=int(sr * 0.02),
                              stream_callback=callback)

    def take(self, n: int) -> np.ndarray:
        with self.lock:
            buf = np.concatenate(self.chunks) if self.chunks else np.zeros(0, dtype=np.float32)
            rest = buf[n:][-OUT_SR // 2:]    # keep at most 0.5 s extra, so a fast device can't drift ahead
            self.chunks = [rest] if len(rest) else []
        return buf[:n]

    def close(self):
        try:
            self.stream.stop_stream()
            self.stream.close()
        except Exception:
            pass


class Capture:
    """The laptop's sound (and optionally the microphone), mixed into one 16 kHz stream."""

    def __init__(self, device_name=None, mic=False):
        self.pa = pyaudio.PyAudio()     # a fresh instance also sees devices plugged in since the last one
        try:
            dev = self.pa.get_default_wasapi_loopback()
            for d in self.pa.get_loopback_device_info_generator():
                if d["name"] == device_name:
                    dev = d
            self.name = dev["name"]
            self.sources = [Source(self.pa, dev)]
            if mic:
                try:
                    self.sources.append(Source(self.pa, self.pa.get_default_input_device_info()))
                except Exception as e:
                    log(f"Microphone not available: {e}", "warn")
        except Exception:
            self.pa.terminate()
            raise

    def take(self, n: int) -> np.ndarray:
        out = np.zeros(n, dtype=np.float32)
        for src in self.sources:
            x = src.take(n)
            out[:len(x)] += x               # Windows sends nothing while nothing plays: that stays silence
        return np.clip(out, -1, 1)

    def alive(self) -> bool:
        return self.sources[0].stream.is_active()

    def close(self):
        for src in self.sources:
            src.close()
        self.pa.terminate()


def list_devices() -> dict:
    pa = pyaudio.PyAudio()
    try:
        return {"devices": [d["name"] for d in pa.get_loopback_device_info_generator()],
                "default": pa.get_default_wasapi_loopback()["name"]}
    finally:
        pa.terminate()


def list_devices_fresh() -> dict:
    """While recording, this process can't refresh its device list, so ask a new process."""
    r = subprocess.run([sys.executable, __file__, "--list-devices"], capture_output=True, text=True,
                       timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return json.loads(r.stdout)


# ---------------------------------------------------------------- recording

state = {"recording": False, "device": None, "lost": False, "switch_to": None}


async def record(session_id: str, mic: bool, started: asyncio.Future):
    """Streams sound to the app until the app ends the session."""
    cap = None
    try:
        cap = Capture(None, mic)
        async with connect(APP_AUDIO_URL + session_id, max_size=None) as app:
            state.update(recording=True, device=cap.name, lost=False)
            started.set_result(None)
            log(f"Recording from '{cap.name}'" + (" + microphone" if len(cap.sources) > 1 else ""))
            t0, sent = time.monotonic(), 0
            while True:
                await asyncio.sleep(CHUNK_S)
                if state["switch_to"]:
                    name, state["switch_to"] = state["switch_to"], None
                    cap.close()
                    try:
                        cap = Capture(name, mic)
                    except Exception:
                        cap = Capture(None, mic)        # the device vanished: use the default one
                    state.update(device=cap.name, lost=False)
                    log(f"Switched to '{cap.name}'")
                if not cap.alive() and not state["lost"]:
                    log(f"'{cap.name}' was disconnected", "warn")
                    state["lost"] = True                # unplugged: keep sending silence until switched
                # send exactly as much audio as real time has passed, so timestamps stay right
                due = int((time.monotonic() - t0) * OUT_SR) - sent
                if due > 0:
                    sent += due
                    x = cap.take(due) if not state["lost"] else np.zeros(due, dtype=np.float32)
                    await app.send((x * 32767).astype(np.int16).tobytes())
    except Exception as e:
        if not started.done():
            started.set_result(f"Could not start recording: {e}")
            log(f"Could not start recording: {e}", "error")
        elif "ConnectionClosed" not in type(e).__name__:
            log(f"Stopped: {e}", "error")
    finally:
        if cap:
            cap.close()
        state.update(recording=False, device=None, lost=False, switch_to=None)
        log("Recording finished. Waiting for the next Start")


# ---------------------------------------------------------------- control from the page

stop_bridge = None   # asyncio.Event, set by /quit


async def handler(ws):
    url = urlsplit(ws.request.path)
    cmd = url.path.strip("/")
    q = {k: v[0] for k, v in parse_qs(url.query).items()}
    status = {"ok": True, "recording": state["recording"], "device": state["device"], "lost": state["lost"]}

    if cmd in ("", "ping"):
        reply = status
    elif cmd == "start":
        if state["recording"]:
            reply = {"ok": False, "error": "The bridge is already recording"}
        else:
            started = asyncio.get_running_loop().create_future()
            asyncio.create_task(record(q.get("session", ""), q.get("mic") == "1", started))
            error = await started
            reply = {"ok": not error, "error": error, "device": state["device"]}
    elif cmd == "devices":
        try:
            reply = {**status, **(await asyncio.to_thread(list_devices_fresh))}
        except Exception as e:
            reply = {"ok": False, "error": f"Could not list devices: {e}"}
    elif cmd == "switch":
        if not state["recording"]:
            reply = {"ok": False, "error": "Not recording"}
        else:
            state["switch_to"] = q.get("device", "")
            for _ in range(30):
                await asyncio.sleep(0.1)
                if not state["switch_to"]:
                    break
            reply = {"ok": True, "device": state["device"]}
    elif cmd == "quit":
        if state["recording"]:
            reply = {"ok": False, "error": "Stop the recording first"}
        else:
            reply = {"ok": True}
            log("Closing (Stop was pressed on the page)")
            asyncio.get_running_loop().call_later(0.3, stop_bridge.set)
    elif cmd == "stats":
        try:
            reply = {**status, "memory": laptop_memory(), "logs": list(LOGS)}
        except Exception as e:
            reply = {"ok": False, "error": f"Could not read memory use: {e}"}
    else:
        reply = {"ok": False, "error": "Unknown command"}
    await ws.send(json.dumps(reply))


async def main():
    global stop_bridge
    stop_bridge = asyncio.Event()
    async with serve(handler, HOST, PORT, origins=ALLOWED_ORIGINS):
        log(f"Audio Bridge ready on ws://{HOST}:{PORT}")
        print("Keep this window open. Meeting Companion uses it when you press Start recording.", flush=True)
        await stop_bridge.wait()
    print("Audio Bridge closed.")


if __name__ == "__main__":
    if "--list-devices" in sys.argv:
        print(json.dumps(list_devices()))
    else:
        try:
            asyncio.run(main())
        except KeyboardInterrupt:
            pass
        except OSError as e:
            print(f"Could not start on port {PORT} (is the bridge already running?): {e}")
