"""Audio Bridge - streams this laptop's speaker output to the Meeting Companion page.

Windows can record whatever is playing on the speakers/headphones ("WASAPI loopback").
This runs on Windows (not in Docker, which can't reach your sound card) and serves that
sound as 16 kHz mono PCM on ws://127.0.0.1:8765. The page picks it up when the audio
source is set to "Laptop audio". No screen sharing is involved, so presenting in
Meet/Teams/Zoom doesn't affect it.

Only the Meeting Companion page (localhost:8000) is allowed to connect, so other
websites can't listen in.
"""

import asyncio
import threading
import time

import numpy as np
import pyaudiowpatch as pyaudio
from websockets.asyncio.server import serve

HOST, PORT = "127.0.0.1", 8765
OUT_SR = 16000
CHUNK_S = 0.1  # send every 100 ms
ALLOWED_ORIGINS = ["http://localhost:8000", "http://127.0.0.1:8000"]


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


class Capture:
    """Records the default output device in a background thread."""

    def __init__(self):
        self.lock = threading.Lock()
        self.chunks: list[np.ndarray] = []
        self.pa = pyaudio.PyAudio()
        dev = self.pa.get_default_wasapi_loopback()
        self.name = dev["name"]
        ch, sr = dev["maxInputChannels"], int(dev["defaultSampleRate"])
        rs = Resampler(sr, OUT_SR)

        def cb(data, frames, _t, _s):
            x = np.frombuffer(data, dtype=np.float32).reshape(-1, ch).mean(axis=1)
            y = rs(x)
            with self.lock:
                self.chunks.append(y)
            return None, pyaudio.paContinue

        self.stream = self.pa.open(format=pyaudio.paFloat32, channels=ch, rate=sr, input=True,
                                   input_device_index=dev["index"], frames_per_buffer=int(sr * 0.02),
                                   stream_callback=cb)

    def take(self) -> np.ndarray:
        with self.lock:
            chunks, self.chunks = self.chunks, []
        return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)

    def close(self):
        try:
            self.stream.stop_stream()
            self.stream.close()
        finally:
            self.pa.terminate()


busy = False


async def handler(ws):
    global busy
    if ws.request.path == "/ping":   # the page checking whether the bridge is running
        await ws.close()
        return
    if busy:
        await ws.close(1013, "Already streaming to another page")
        return
    busy = True
    cap = None
    try:
        cap = Capture()
        print(f"Streaming '{cap.name}' to the page...  (Ctrl+C to quit)", flush=True)
        t0, sent = time.monotonic(), 0
        while True:
            await asyncio.sleep(CHUNK_S)
            x = cap.take()
            # Windows sends nothing while nothing is playing: fill those gaps with
            # silence so pause detection and timestamps keep real time.
            due = int((time.monotonic() - t0) * OUT_SR) - sent
            if len(x) < due:
                x = np.concatenate([x, np.zeros(due - len(x), dtype=np.float32)])
            if len(x):
                sent += len(x)
                await ws.send((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    except Exception as e:  # client closed, or device problem
        if "close" not in type(e).__name__.lower() and "ConnectionClosed" not in repr(e):
            print("Stopped:", e, flush=True)
            try:
                await ws.close(1011, str(e)[:100])
            except Exception:
                pass
    finally:
        if cap:
            cap.close()
        busy = False
        print("Page disconnected. Waiting for the next Start...", flush=True)


async def main():
    async with serve(handler, HOST, PORT, origins=ALLOWED_ORIGINS):
        print(f"Audio Bridge ready on ws://{HOST}:{PORT}")
        print("Keep this window open, then in Meeting Companion choose 'Laptop audio' and click Start.", flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    except OSError as e:
        print(f"Could not start on port {PORT} (is the bridge already running?): {e}")
