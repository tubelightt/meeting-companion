"""Meeting Companion - local bilingual (English + Hindi) live transcriber.

Browser captures tab/screen audio (+ optional mic) and streams 16 kHz PCM over a
WebSocket. The server waits for a pause in speech, then transcribes that
utterance with faster-whisper (fully offline after the first model download)
and pushes the text back. Every session is saved to /data/transcripts.
"""

import asyncio
import collections
import datetime as dt
import glob
import json
import os
import re
import threading

import numpy as np
from fastapi import Body, FastAPI, HTTPException, WebSocket
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper import WhisperModel

SR = 16000
FRAME = 320                      # 20 ms frames for pause detection
FRAME_MS = 20
PAUSE_MS = int(os.environ.get("PAUSE_MS", 700))       # silence that ends a sentence
MAX_UTTER_S = float(os.environ.get("MAX_UTTER_S", 25))  # force a cut on long talk
# Whisper always encodes a full 30 s window, so a 3 s sentence costs as much as a 25 s
# chunk. Group sentences until at least this long before transcribing (5x faster on CPU).
MIN_UTTER_S = float(os.environ.get("MIN_UTTER_S", 15))
MIN_SPEECH_MS = 300

MODEL_DIR = os.environ.get("MODEL_DIR", "/models")
TRANSCRIPT_DIR = os.environ.get("TRANSCRIPT_DIR", "/data/transcripts")
DEFAULT_MODEL = os.environ.get("WHISPER_MODEL", "medium")
ALLOWED_MODELS = ["small", "medium", "large-v3-turbo"]
MODEL_BYTES = {"small": 486_000_000, "medium": 1_531_000_000, "large-v3-turbo": 1_620_000_000}
NAME_RE = re.compile(r"[\w\-]+\.txt")
STAMP_RE = re.compile(r"(\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d)_?(.*)\.txt")
os.makedirs(TRANSCRIPT_DIR, exist_ok=True)

STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")

app = FastAPI()
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")   # app.css, app.js
_active: set = set()             # transcript files still being recorded
_models: dict = {}
_model_lock = threading.Lock()
_infer_lock = threading.Lock()   # one transcription at a time (CPU bound)


def get_model(name: str) -> WhisperModel:
    with _model_lock:
        if name not in _models:
            _models.clear()          # keep only one model in RAM
            _models[name] = WhisperModel(
                name,
                device="cpu",
                compute_type="int8",
                download_root=MODEL_DIR,
                cpu_threads=max(1, (os.cpu_count() or 8) // 2),  # hyperthreads only slow it down
            )
        return _models[name]


def model_downloaded(name: str) -> bool:
    return bool(glob.glob(os.path.join(MODEL_DIR, f"models--*--faster-whisper-{name}", "snapshots", "*", "model.bin")))


def model_bytes_on_disk(name: str) -> int:
    total = 0
    for d in glob.glob(os.path.join(MODEL_DIR, f"models--*--faster-whisper-{name}", "blobs")):
        for f in os.listdir(d):
            try:
                total += os.path.getsize(os.path.join(d, f))
            except OSError:
                pass
    return total


def clean_title(s: str) -> str:
    return re.sub(r"[^\w\- ]", "", s or "").strip().replace(" ", "_")[:60]


def transcript_path(name: str) -> str:
    if not NAME_RE.fullmatch(name):
        raise HTTPException(400, "bad name")
    path = os.path.join(TRANSCRIPT_DIR, name)
    if not os.path.exists(path):
        raise HTTPException(404, "not found")
    return path


def pick_language(model: WhisperModel, audio: np.ndarray) -> str:
    """Restrict auto-detect to Hindi vs English (Whisper often mislabels
    Hindi as Urdu, which would output Urdu script)."""
    try:
        _, _, probs = model.detect_language(audio)
    except Exception:
        _, info = model.transcribe(audio, language=None, beam_size=1)
        probs = info.all_language_probs or []
    p = dict(probs)
    hindi = p.get("hi", 0) + p.get("ur", 0) + p.get("pa", 0) + p.get("mr", 0) * 0.5
    return "hi" if hindi > p.get("en", 0) else "en"


def transcribe(model, audio, lang, task, prompts):
    with _infer_lock:
        language = lang if lang in ("hi", "en") else pick_language(model, audio)
        segments, _ = model.transcribe(
            audio,
            language=language,
            task=task,
            beam_size=5,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            initial_prompt=prompts.get(language) or None,
            temperature=[0.0, 0.2, 0.4],
        )
        out = []
        for s in segments:
            if s.no_speech_prob > 0.6 and s.avg_logprob < -1.0:
                continue  # likely hallucination on noise
            text = s.text.strip()
            if text:
                out.append((s.start, s.end, text))
        return out, language


@app.get("/", response_class=HTMLResponse)
def index():
    with open(os.path.join(STATIC_DIR, "index.html"), encoding="utf-8") as f:
        return f.read()


@app.get("/api/config")
def config():
    return {"default": DEFAULT_MODEL,
            "models": [{"id": m, "downloaded": model_downloaded(m), "bytes": MODEL_BYTES[m]} for m in ALLOWED_MODELS]}


@app.get("/api/transcripts")
def list_transcripts():
    out = []
    for f in sorted((f for f in os.listdir(TRANSCRIPT_DIR) if NAME_RE.fullmatch(f)), reverse=True):
        path = os.path.join(TRANSCRIPT_DIR, f)
        with open(path, encoding="utf-8", errors="replace") as fh:
            lines = sum(1 for ln in fh if ln.startswith("["))
        m = STAMP_RE.fullmatch(f)
        out.append({"name": f, "size": os.path.getsize(path), "lines": lines, "active": f in _active,
                    "started": dt.datetime.strptime(m[1], "%Y-%m-%d_%H-%M-%S").isoformat() if m else None,
                    "title": (m[2] if m else f[:-4]).replace("_", " ")})
    return out


@app.get("/api/transcripts/{name}")
def get_transcript(name: str):
    return FileResponse(transcript_path(name), media_type="text/plain; charset=utf-8", filename=name)


@app.delete("/api/transcripts/{name}")
def delete_transcript(name: str):
    path = transcript_path(name)
    if name in _active:
        raise HTTPException(409, "This transcript is still being recorded")
    os.remove(path)
    return {"ok": True}


@app.patch("/api/transcripts/{name}")
def rename_transcript(name: str, body: dict = Body(...)):
    path = transcript_path(name)
    if name in _active:
        raise HTTPException(409, "This transcript is still being recorded")
    title = clean_title(str(body.get("title", "")))
    m = STAMP_RE.fullmatch(name)
    if m:
        new = m[1] + (f"_{title}" if title else "") + ".txt"   # keep the date so sorting still works
    elif title:
        new = title + ".txt"
    else:
        raise HTTPException(400, "Name can't be empty")
    if new != name:
        if os.path.exists(os.path.join(TRANSCRIPT_DIR, new)):
            raise HTTPException(409, "Another transcript already has that name")
        os.rename(path, os.path.join(TRANSCRIPT_DIR, new))
    return {"name": new}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    q = ws.query_params
    model_name = q.get("model") if q.get("model") in ALLOWED_MODELS else DEFAULT_MODEL
    lang = q.get("lang", "auto")
    task = "translate" if q.get("task") == "translate" else "transcribe"
    title = clean_title(q.get("title", ""))

    # the container runs in UTC; use the browser's clock offset so times match the laptop
    try:
        tz_min = max(-840, min(840, int(q.get("tz", "0"))))
    except ValueError:
        tz_min = 0
    started = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None) + dt.timedelta(minutes=tz_min)
    fname = started.strftime("%Y-%m-%d_%H-%M-%S") + (f"_{title}" if title else "") + ".txt"
    fpath = os.path.join(TRANSCRIPT_DIR, fname)
    with open(fpath, "w", encoding="utf-8") as f:
        f.write(f"Meeting transcript - {started:%d %b %Y, %I:%M %p}\n")
        f.write(f"Model: {model_name} | Language: {lang} | Mode: {task}\n\n")
    _active.add(fname)
    await ws.send_text(json.dumps({"type": "file", "file": fname}))

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()
    closed = False
    n_lines = 0

    async def send(obj):
        if closed:
            return
        try:
            await ws.send_text(json.dumps(obj, ensure_ascii=False))
        except Exception:
            pass

    async def worker():
        nonlocal n_lines
        downloading = not model_downloaded(model_name)
        await send({"type": "status", "state": "downloading" if downloading else "loading", "pct": 0})
        fut = loop.run_in_executor(None, get_model, model_name)
        while not fut.done():
            await asyncio.wait({fut}, timeout=1)
            if downloading and not fut.done():
                if model_downloaded(model_name):
                    downloading = False
                    await send({"type": "status", "state": "loading"})
                else:
                    pct = min(99, int(100 * model_bytes_on_disk(model_name) / MODEL_BYTES[model_name]))
                    await send({"type": "status", "state": "downloading", "pct": pct})
        try:
            model = fut.result()
        except Exception as e:
            # fatal: tell the browser to stop instead of streaming into nothing
            await send({"type": "fatal", "msg": f"Model load failed: {e}"})
            return
        await send({"type": "status", "state": "ready", "msg": "Listening"})
        prompts = {}
        while True:
            item = await queue.get()
            if item is None:
                break
            t0, audio = item
            await send({"type": "backlog", "n": queue.qsize() + 1})
            try:
                segs, used = await loop.run_in_executor(None, transcribe, model, audio, lang, task, prompts)
            except Exception as e:
                await send({"type": "error", "msg": f"Transcription error: {e}"})
                continue
            texts = []
            with open(fpath, "a", encoding="utf-8") as f:
                for s_start, _, text in segs:
                    clock = started + dt.timedelta(seconds=t0 + s_start)
                    stamp = clock.strftime("%H:%M:%S")
                    f.write(f"[{stamp}] {text}\n")
                    texts.append(text)
                    await send({"type": "segment", "time": stamp, "text": text, "lang": used})
            n_lines += len(texts)
            if texts:
                prompts[used] = (prompts.get(used, "") + " " + " ".join(texts))[-200:]
            await send({"type": "backlog", "n": queue.qsize()})

    worker_task = asyncio.create_task(worker())

    # ---- pause detection ----
    leftover = np.zeros(0, dtype=np.float32)
    pre = collections.deque(maxlen=15)   # 300 ms pre-roll
    speech, rms_hist = [], []
    in_speech, silence, speech_frames = False, 0, 0
    noise, total, utt_start = 0.002, 0, 0.0

    def flush(frames, start_s, n_speech):
        if frames and n_speech * FRAME_MS >= MIN_SPEECH_MS:
            queue.put_nowait((start_s, np.concatenate(frames)))

    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                closed = True
                break
            if msg.get("text") is not None:
                if msg["text"] == "stop":
                    break
                continue
            data = msg.get("bytes")
            if not data:
                continue
            x = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
            buf = np.concatenate([leftover, x])
            n = len(buf) // FRAME * FRAME
            leftover = buf[n:]
            for fr in buf[:n].reshape(-1, FRAME):
                rms = float(np.sqrt(np.mean(fr * fr)))
                is_speech = rms > max(0.004, noise * 3)
                if not in_speech:
                    if not is_speech:
                        noise = min(0.05, 0.98 * noise + 0.02 * rms)
                    pre.append(fr)
                    if is_speech:
                        speech = list(pre)
                        rms_hist = [0.0] * (len(speech) - 1) + [rms]
                        pre.clear()
                        utt_start = (total + FRAME) / SR - len(speech) * FRAME / SR
                        in_speech, silence, speech_frames = True, 0, 1
                else:
                    speech.append(fr)
                    rms_hist.append(rms)
                    if is_speech:
                        silence, speech_frames = 0, speech_frames + 1
                    else:
                        silence += 1
                    if silence * FRAME_MS >= PAUSE_MS and len(speech) * FRAME / SR >= MIN_UTTER_S:
                        flush(speech, utt_start, speech_frames)
                        speech, rms_hist, in_speech = [], [], False
                    elif len(speech) * FRAME / SR >= MAX_UTTER_S:
                        # cut at the quietest point in the last 3 s, carry the rest over
                        tail = 150
                        cut = len(speech) - tail + int(np.argmin(rms_hist[-tail:]))
                        flush(speech[:cut], utt_start, speech_frames)
                        utt_start += cut * FRAME / SR
                        speech, rms_hist = speech[cut:], rms_hist[cut:]
                        speech_frames = sum(1 for r in rms_hist if r > max(0.004, noise * 3))
                total += FRAME
    except Exception:
        closed = True

    # session over: transcribe whatever is left, then finish
    if in_speech:
        flush(speech, utt_start, speech_frames)
    queue.put_nowait(None)
    await send({"type": "status", "state": "finishing"})
    await worker_task
    _active.discard(fname)
    if n_lines == 0:
        # nothing was said: don't litter the transcripts folder with empty files
        try:
            os.remove(fpath)
        except OSError:
            pass
        fname = None
    await send({"type": "done", "file": fname})
    if not closed:
        try:
            await ws.close()
        except Exception:
            pass
