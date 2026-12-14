"""Meeting Companion server - local English + Hindi transcriber. Runs in Docker.

Sections:
  1. Settings
  2. Security       only pages on this laptop may use the server
  3. Transcription  model loading, speech-to-text, text cleanup
  4. Audio          pause detection, saving compressed audio
  5. Library        transcripts, recordings, folders, trash, search, edits
  6. Live session   one recording at a time; audio arrives from the Audio Bridge or the page
  7. Import         transcribe an audio or video file
  8. Monitor        memory, CPU, disk use, deleting models, recent log messages

Everything stays on this laptop. The only internet use is the one-time model download.
"""

import asyncio
import collections
import ctypes
import datetime as dt
import gc
import glob
import json
import os
import re
import secrets
import shutil
import threading
import time
from urllib.parse import urlsplit

import av
import numpy as np
from fastapi import Body, FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper import WhisperModel, decode_audio


# =====================================================================
# 1. Settings
# =====================================================================

SR = 16000                       # audio sample rate used everywhere
FRAME = 320                      # 20 ms frames for pause detection
FRAME_MS = 20
PAUSE_MS = int(os.environ.get("PAUSE_MS", 700))           # silence that ends a sentence
MAX_UTTER_S = float(os.environ.get("MAX_UTTER_S", 25))    # force a cut on long talk
# Whisper always encodes a full 30 s window, so a 3 s sentence costs as much as a 25 s
# chunk. Group sentences until at least this long before transcribing (5x faster on CPU).
MIN_UTTER_S = float(os.environ.get("MIN_UTTER_S", 15))
MIN_SPEECH_MS = 300

MODEL_DIR = os.environ.get("MODEL_DIR", "/models")
TRANSCRIPT_DIR = os.environ.get("TRANSCRIPT_DIR", "/data/transcripts")
RECORDING_DIR = os.environ.get("RECORDING_DIR", "/data/recordings")
ORIGINALS_DIR = os.path.join(TRANSCRIPT_DIR, ".originals")   # first version of edited transcripts
IMPORT_DIR = os.path.join(RECORDING_DIR, ".imports")         # uploads, deleted once transcribed
LIBRARY_FILE = os.path.join(TRANSCRIPT_DIR, "library.json")  # folders + trash dates
TRASH = ".trash"
TRASH_DAYS = 10
MAX_IMPORT_BYTES = 2 * 1024 ** 3

DEFAULT_MODEL = os.environ.get("WHISPER_MODEL", "medium")
ALLOWED_MODELS = ["small", "medium", "large-v3-turbo"]
MODEL_BYTES = {"small": 486_000_000, "medium": 1_531_000_000, "large-v3-turbo": 1_620_000_000}

NAME_RE = re.compile(r"[A-Za-z0-9_\-]+\.txt")
STAMP_RE = re.compile(r"(\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d)_?(.*)\.txt")
LINE_RE = re.compile(r"\[(\d\d):(\d\d):(\d\d)\] (.*)")

for d in (TRANSCRIPT_DIR, RECORDING_DIR, ORIGINALS_DIR, IMPORT_DIR):
    os.makedirs(d, exist_ok=True)

LOGS = collections.deque(maxlen=300)   # recent messages for the page's Logs screen (never meeting text)


def log(msg: str, level: str = "info"):
    LOGS.append({"t": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "level": level, "msg": msg})
    print(f"[{level}] {msg}", flush=True)


STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")
app = FastAPI()
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")   # app.css, app.js


# =====================================================================
# 2. Security
# A web page on another site could otherwise reach this server through the browser
# (websockets have no same-origin protection). Only this laptop's own pages are allowed.
# =====================================================================

LOCAL_HOSTS = {"localhost", "127.0.0.1"}


def is_local(host_header: str, origin: str | None) -> bool:
    host_ok = urlsplit("//" + (host_header or "")).hostname in LOCAL_HOSTS
    origin_ok = origin is None or urlsplit(origin).hostname in LOCAL_HOSTS   # no Origin = Audio Bridge
    return host_ok and origin_ok


@app.middleware("http")
async def only_this_laptop(request: Request, call_next):
    if not is_local(request.headers.get("host"), request.headers.get("origin")):
        return JSONResponse({"detail": "Only pages on this laptop can use Meeting Companion"}, 403)
    return await call_next(request)


async def accept_local(ws: WebSocket) -> bool:
    if not is_local(ws.headers.get("host"), ws.headers.get("origin")):
        await ws.close(1008)
        return False
    await ws.accept()
    return True


# =====================================================================
# 3. Transcription
# =====================================================================

_models: dict = {}
_model_lock = threading.Lock()
_infer_lock = threading.Lock()   # one transcription at a time (CPU bound)


MODEL_IDLE_S = 180               # unload the model this long after the last recording or import


def get_model(name: str) -> WhisperModel:
    global _model_used
    with _model_lock:
        _model_used = time.monotonic()
        if name not in _models:
            _models.clear()          # keep only one model in RAM
            log(f"Loading the {name} model" + ("" if model_downloaded(name) else " (downloading it first)"))
            t0 = time.monotonic()
            _models[name] = WhisperModel(
                name,
                device="cpu",
                compute_type="int8",
                download_root=MODEL_DIR,
                cpu_threads=max(1, (os.cpu_count() or 8) // 2),  # hyperthreads only slow it down
            )
            log(f"The {name} model is ready ({time.monotonic() - t0:.0f} s)")
        return _models[name]


_model_used = 0.0


def model_finished():
    """A recording or import is done: the idle countdown for unloading the model starts now."""
    global _model_used
    _model_used = time.monotonic()
    release_memory()


def release_memory():
    """Give freed memory back to the system (Python keeps it for itself otherwise)."""
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError):
        pass


def unload_idle_model():
    """A loaded model takes about 0.5 to 1.5 GB of RAM. Free it when nothing has used it for a while;
    it loads again (in about 20 s) at the next Start, while the audio is already being recorded."""
    busy = session or (job and job["state"] in ("uploading", "working"))
    with _model_lock:
        if _models and not busy and time.monotonic() - _model_used >= MODEL_IDLE_S:
            _models.clear()
            gc.collect()
            release_memory()
            log("Unloaded the speech model to free memory")


async def idle_unloader():
    while True:
        await asyncio.sleep(30)
        await asyncio.to_thread(unload_idle_model)


@app.on_event("startup")
async def start_background_jobs():
    asyncio.create_task(idle_unloader())


def model_dirs(name: str) -> list:
    return glob.glob(os.path.join(MODEL_DIR, f"models--*--faster-whisper-{name}"))


def model_downloaded(name: str) -> bool:
    return any(glob.glob(os.path.join(d, "snapshots", "*", "model.bin")) for d in model_dirs(name))


def model_bytes_on_disk(name: str) -> int:
    return sum(folder_bytes(os.path.join(d, "blobs")) for d in model_dirs(name))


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


# Markers written into transcripts. The page shows them as clickable "check audio" chips.
UNCLEAR = "[unclear - check audio]"
NOISE = "[noise - check audio]"
UNSURE_WORD = 0.4       # words the model is less sure about than this get "(?)"
FILLERS = re.compile(r"\b(?:u+m+|u+h+|e+r+m+|h+m+)\b[,.]?\s*", re.IGNORECASE)
REPEATS = re.compile(r"\b(\w+)(?:\s+\1\b)+", re.IGNORECASE)   # "the the" -> "the"


def clean_text(text: str) -> str:
    text = FILLERS.sub("", text)
    text = REPEATS.sub(r"\1", text)
    return re.sub(r"\s{2,}", " ", text).strip()


def segment_text(s) -> str:
    """One Whisper segment -> one transcript line, with unsure words and unclear parts marked."""
    if s.no_speech_prob > 0.6 and s.avg_logprob < -1.0:
        return NOISE                         # sound that isn't clear speech (music, crosstalk)
    words = []
    for w in s.words or []:
        word = w.word
        if w.probability < UNSURE_WORD and len(word.strip()) > 2:
            lead, core, punct = re.match(r"(\s*)(.*?)([.,!?;:]*)$", word).groups()
            word = f"{lead}{core}(?){punct}"
        words.append(word)
    text = clean_text("".join(words) if words else s.text)
    if text and not re.search(r"[^\W_]", text.replace("(?)", "")):
        return NOISE                         # no letters or numbers ("____", "(?)(?)"): not real words
    if text and (s.avg_logprob < -1.0 or s.compression_ratio > 2.4):
        text = f"{UNCLEAR} {text}"
    return text


# Live: exactly one pass per chunk, so the text always keeps up with the meeting. No per-word
# confidence (an extra pass) and no retries at higher temperature: on noisy audio the retries
# decoded chunks up to 3 times, the text fell behind and Stop waited for the backlog. A garbled
# chunk becomes a "noise - check audio" marker instead; the audio itself is always saved.
LIVE = dict(beam_size=5, temperature=0.0, word_timestamps=False)
# Imported files: nobody is waiting live, so take the slower, more careful settings.
CAREFUL = dict(beam_size=5, temperature=[0.0, 0.2, 0.4], word_timestamps=True)


def transcribe(model, audio, lang, task, prompt=""):
    """One live chunk. Returns ([(start_seconds, text), ...], language used)."""
    with _infer_lock:
        language = lang if lang in ("hi", "en") else pick_language(model, audio)
        segments, _ = model.transcribe(
            audio,
            language=language,
            task=task,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
            initial_prompt=prompt or None,
            **LIVE,
        )
        return [(s.start, t) for s in segments if (t := segment_text(s))], language


def hint_prompt(title: str) -> str:
    """Words from the title help the model spell names. Fixed for the whole recording:
    earlier text is not fed back, because one garbled chunk then garbled the following ones."""
    glossary = " ".join(dict.fromkeys(re.findall(r"[A-Za-z][A-Za-z\-]{2,}", title)))
    return f"Glossary: {glossary}." if glossary else ""


# =====================================================================
# 4. Audio
# =====================================================================

class PauseDetector:
    """Cuts a stream of 16 kHz audio into chunks at pauses in speech.
    feed() returns finished chunks as (start_seconds, float32 audio)."""

    def __init__(self):
        self.leftover = np.zeros(0, dtype=np.float32)
        self.pre = collections.deque(maxlen=15)      # 300 ms kept from before speech starts
        self.speech, self.rms_hist = [], []
        self.in_speech, self.silence, self.speech_frames = False, 0, 0
        self.noise, self.total, self.start = 0.002, 0, 0.0
        self.out = []

    def _emit(self, frames, start, n_speech):
        if frames and n_speech * FRAME_MS >= MIN_SPEECH_MS:
            self.out.append((start, np.concatenate(frames)))

    def feed(self, x: np.ndarray) -> list:
        buf = np.concatenate([self.leftover, x])
        n = len(buf) // FRAME * FRAME
        self.leftover = buf[n:]
        for fr in buf[:n].reshape(-1, FRAME):
            self._frame(fr)
            self.total += FRAME
        out, self.out = self.out, []
        return out

    def _frame(self, fr):
        rms = float(np.sqrt(np.mean(fr * fr)))
        is_speech = rms > max(0.004, self.noise * 3)
        if not is_speech:
            # keep learning the background level, also while sentences are being grouped
            self.noise = min(0.05, 0.98 * self.noise + 0.02 * rms)
        if not self.in_speech:
            self.pre.append(fr)
            if is_speech:
                self.speech = list(self.pre)
                self.rms_hist = [0.0] * (len(self.speech) - 1) + [rms]
                self.pre.clear()
                self.start = (self.total + FRAME) / SR - len(self.speech) * FRAME / SR
                self.in_speech, self.silence, self.speech_frames = True, 0, 1
            return
        self.speech.append(fr)
        self.rms_hist.append(rms)
        if is_speech:
            self.silence, self.speech_frames = 0, self.speech_frames + 1
        else:
            self.silence += 1
        length = len(self.speech) * FRAME / SR
        if self.silence * FRAME_MS >= PAUSE_MS and length >= MIN_UTTER_S:
            self._emit(self.speech, self.start, self.speech_frames)
            self.speech, self.rms_hist, self.in_speech = [], [], False
        elif length >= MAX_UTTER_S:
            # cut at the quietest point in the last 3 s, carry the rest over
            tail = 150
            cut = len(self.speech) - tail + int(np.argmin(self.rms_hist[-tail:]))
            self._emit(self.speech[:cut], self.start, self.speech_frames)
            self.start += cut * FRAME / SR
            self.speech, self.rms_hist = self.speech[cut:], self.rms_hist[cut:]
            self.speech_frames = sum(1 for r in self.rms_hist if r > max(0.004, self.noise * 3))

    def flush(self) -> list:
        if self.in_speech:
            self._emit(self.speech, self.start, self.speech_frames)
            self.speech, self.in_speech = [], False
        out, self.out = self.out, []
        return out


class AudioWriter:
    """Saves audio as Opus in an .ogg file (about 9 MB per hour).
    Ogg stays playable up to the last write, even if the app stops suddenly."""

    def __init__(self, path: str):
        self.path, self.seconds = path, 0.0
        self.file = av.open(path, "w", format="ogg")
        self.stream = self.file.add_stream("libopus", rate=SR, layout="mono")
        self.stream.bit_rate = 24000

    def write(self, pcm16: np.ndarray):
        frame = av.AudioFrame.from_ndarray(pcm16.reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = SR
        for packet in self.stream.encode(frame):
            self.file.mux(packet)
        self.seconds += len(pcm16) / SR

    def close(self):
        for packet in self.stream.encode(None):
            self.file.mux(packet)
        self.file.close()


# =====================================================================
# 5. Library
# Each transcript is a .txt file. Its audio (.ogg) and first version before edits
# share its name, so rename / trash / restore always move all of them together.
# =====================================================================

_library_lock = threading.Lock()


def clean_title(s: str) -> str:
    """Titles are English letters, numbers, spaces and dashes (they become file names)."""
    s = re.sub(r"[^A-Za-z0-9\- ]", "", s or "")
    return re.sub(r"\s+", " ", s).strip().replace(" ", "_")[:60]


def clean_folder(s: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^A-Za-z0-9\- ]", "", s or "")).strip()[:40]


def related_paths(name: str, where: str = "") -> list:
    """The transcript, its audio and its pre-edit original. where="" or TRASH."""
    return [os.path.join(TRANSCRIPT_DIR, where, name),
            os.path.join(RECORDING_DIR, where, name[:-4] + ".ogg"),
            os.path.join(ORIGINALS_DIR, where, name)]


def move_related(name: str, new_name: str = None, src: str = "", dst: str = ""):
    for a, b in zip(related_paths(name, src), related_paths(new_name or name, dst)):
        if os.path.exists(a):
            os.makedirs(os.path.dirname(b), exist_ok=True)
            os.replace(a, b)


def load_library() -> dict:
    try:
        with open(LIBRARY_FILE, encoding="utf-8") as f:
            lib = json.load(f)
    except (OSError, ValueError):
        lib = {}
    lib.setdefault("folders", [])
    lib.setdefault("files", {})      # transcript name -> folder
    lib.setdefault("trash", {})      # transcript name -> when it was deleted
    return lib


def save_library(lib: dict):
    tmp = LIBRARY_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(lib, f, indent=1)
    os.replace(tmp, LIBRARY_FILE)    # never leaves a half-written file


def check_name(name: str) -> str:
    if not NAME_RE.fullmatch(name):
        raise HTTPException(400, "bad name")
    return name


def transcript_path(name: str) -> str:
    path = os.path.join(TRANSCRIPT_DIR, check_name(name))
    if not os.path.exists(path):
        raise HTTPException(404, "not found")
    return path


def refuse_if_recording(name: str):
    if session and session.file == name:
        raise HTTPException(409, "This transcript is still being recorded")


def title_of(name: str) -> str:
    m = STAMP_RE.fullmatch(name)
    return (m[2] if m else name[:-4]).replace("_", " ")


def started_of(name: str):
    m = STAMP_RE.fullmatch(name)
    return dt.datetime.strptime(m[1], "%Y-%m-%d_%H-%M-%S").isoformat() if m else None


def utc_now():
    return dt.datetime.now(dt.timezone.utc)


def parse_when(text: str) -> dt.datetime:
    when = dt.datetime.fromisoformat(text)
    return when if when.tzinfo else when.replace(tzinfo=dt.timezone.utc)


def purge_old_trash():
    with _library_lock:
        lib = load_library()
        limit = utc_now() - dt.timedelta(days=TRASH_DAYS)
        old = [name for name, when in lib["trash"].items() if parse_when(when) < limit]
        for name in old:
            for p in related_paths(name, TRASH):
                if os.path.exists(p):
                    os.remove(p)
            del lib["trash"][name]
        if old:
            save_library(lib)


@app.get("/", response_class=HTMLResponse)
def index():
    with open(os.path.join(STATIC_DIR, "index.html"), encoding="utf-8") as f:
        return f.read()


@app.get("/api/config")
def config():
    return {"default": DEFAULT_MODEL,
            "models": [{"id": m, "downloaded": model_downloaded(m), "bytes": MODEL_BYTES[m]} for m in ALLOWED_MODELS]}


_line_counts: dict = {}   # name -> (modified time, size, lines): the page asks every few seconds


def line_count(name: str) -> int:
    path = os.path.join(TRANSCRIPT_DIR, name)
    st = os.stat(path)
    cached = _line_counts.get(name)
    if cached and cached[:2] == (st.st_mtime_ns, st.st_size):
        return cached[2]
    with open(path, encoding="utf-8", errors="replace") as fh:
        n = sum(1 for ln in fh if ln.startswith("[") and ln[11:13] != ">>")   # skip notes
    _line_counts[name] = (st.st_mtime_ns, st.st_size, n)
    return n


@app.get("/api/transcripts")
def list_transcripts():
    purge_old_trash()
    lib = load_library()
    out = []
    for f in sorted((f for f in os.listdir(TRANSCRIPT_DIR) if NAME_RE.fullmatch(f)), reverse=True):
        out.append({"name": f, "title": title_of(f), "started": started_of(f), "lines": line_count(f),
                    "folder": lib["files"].get(f, ""), "active": bool(session and session.file == f),
                    "audio": os.path.exists(related_paths(f)[1])})
    return {"files": out, "folders": lib["folders"]}


@app.get("/api/transcripts/{name}")
def get_transcript(name: str):
    return FileResponse(transcript_path(name), media_type="text/plain; charset=utf-8", filename=name)


@app.get("/api/transcripts/{name}/audio")
def get_audio(name: str):
    path = related_paths(check_name(name))[1]
    if not os.path.exists(path):
        raise HTTPException(404, "This transcript has no audio")
    return FileResponse(path, media_type="audio/ogg")


@app.put("/api/transcripts/{name}")
def edit_transcript(name: str, body: dict = Body(...)):
    """Save an edit. The very first version is kept in .originals, so nothing is lost."""
    path = transcript_path(name)
    refuse_if_recording(name)
    original = related_paths(name)[2]
    if not os.path.exists(original):
        shutil.copy2(path, original)
    with open(path, "w", encoding="utf-8") as f:
        f.write(str(body.get("text", "")).replace("\r\n", "\n"))
    return {"ok": True}


@app.patch("/api/transcripts/{name}")
def update_transcript(name: str, body: dict = Body(...)):
    """Rename (body.title) and/or move to a folder (body.folder, "" = no folder)."""
    transcript_path(name)
    refuse_if_recording(name)
    new = name
    if "title" in body:
        title = clean_title(str(body["title"]))
        m = STAMP_RE.fullmatch(name)
        if m:
            new = m[1] + (f"_{title}" if title else "") + ".txt"   # keep the date so sorting still works
        elif title:
            new = title + ".txt"
        else:
            raise HTTPException(400, "Name can't be empty")
        if new != name and os.path.exists(os.path.join(TRANSCRIPT_DIR, new)):
            raise HTTPException(409, "Another transcript already has that name")
    with _library_lock:
        lib = load_library()
        folder = lib["files"].pop(name, "")
        if "folder" in body:
            folder = clean_folder(str(body["folder"]))
            if folder and folder not in lib["folders"]:
                raise HTTPException(404, "No such folder")
        if folder:
            lib["files"][new] = folder
        if new != name:
            move_related(name, new)
        save_library(lib)
    return {"name": new}


@app.delete("/api/transcripts/{name}")
def delete_transcript(name: str):
    """Moves it to the trash; it is deleted for good after TRASH_DAYS days."""
    transcript_path(name)
    refuse_if_recording(name)
    with _library_lock:
        lib = load_library()
        move_related(name, src="", dst=TRASH)
        lib["trash"][name] = utc_now().isoformat(timespec="seconds")   # with timezone, so the page shows local time
        save_library(lib)
    return {"ok": True}


@app.get("/api/trash")
def list_trash():
    purge_old_trash()
    lib = load_library()
    out = []
    for name, when in sorted(lib["trash"].items(), key=lambda kv: kv[1], reverse=True):
        left = TRASH_DAYS - (utc_now() - parse_when(when)).days
        out.append({"name": name, "title": title_of(name), "deleted": when, "days_left": max(0, left)})
    return out


@app.post("/api/trash/{name}/restore")
def restore_from_trash(name: str):
    check_name(name)
    with _library_lock:
        lib = load_library()
        if name not in lib["trash"]:
            raise HTTPException(404, "Not in the trash")
        if os.path.exists(os.path.join(TRANSCRIPT_DIR, name)):
            raise HTTPException(409, "A transcript with this name already exists")
        move_related(name, src=TRASH, dst="")
        del lib["trash"][name]
        save_library(lib)
    return {"ok": True}


@app.delete("/api/trash/{name}")
def delete_forever(name: str):
    check_name(name)
    with _library_lock:
        lib = load_library()
        for p in related_paths(name, TRASH):
            if os.path.exists(p):
                os.remove(p)
        lib["trash"].pop(name, None)
        save_library(lib)
    return {"ok": True}


@app.delete("/api/trash")
def empty_trash():
    for name in list(load_library()["trash"]):
        delete_forever(name)
    return {"ok": True}


@app.post("/api/folders")
def create_folder(body: dict = Body(...)):
    name = clean_folder(str(body.get("name", "")))
    if not name:
        raise HTTPException(400, "Folder name can't be empty")
    with _library_lock:
        lib = load_library()
        if name in lib["folders"]:
            raise HTTPException(409, "That folder already exists")
        lib["folders"].append(name)
        save_library(lib)
    return {"name": name}


@app.patch("/api/folders/{name}")
def rename_folder(name: str, body: dict = Body(...)):
    new = clean_folder(str(body.get("name", "")))
    if not new:
        raise HTTPException(400, "Folder name can't be empty")
    with _library_lock:
        lib = load_library()
        if name not in lib["folders"]:
            raise HTTPException(404, "No such folder")
        if new != name and new in lib["folders"]:
            raise HTTPException(409, "That folder already exists")
        lib["folders"][lib["folders"].index(name)] = new
        lib["files"] = {f: (new if d == name else d) for f, d in lib["files"].items()}
        save_library(lib)
    return {"name": new}


@app.delete("/api/folders/{name}")
def delete_folder(name: str):
    """Removes the folder only. Its transcripts stay, without a folder."""
    with _library_lock:
        lib = load_library()
        if name in lib["folders"]:
            lib["folders"].remove(name)
        lib["files"] = {f: d for f, d in lib["files"].items() if d != name}
        save_library(lib)
    return {"ok": True}


@app.get("/api/search")
def search(q: str):
    """Plain text search through all transcripts. Transcripts are small (about 60 KB per hour),
    so reading them on demand is fast and needs no background index."""
    q = q.strip().lower()
    if len(q) < 2:
        return []
    results = []
    for f in sorted((f for f in os.listdir(TRANSCRIPT_DIR) if NAME_RE.fullmatch(f)), reverse=True):
        hits = 0
        with open(os.path.join(TRANSCRIPT_DIR, f), encoding="utf-8", errors="replace") as fh:
            for line in fh:
                m = LINE_RE.match(line.rstrip("\n"))
                if m and q in m[4].lower():
                    results.append({"name": f, "title": title_of(f), "time": line[1:9], "text": m[4][:200]})
                    hits += 1
                    if hits == 5 or len(results) >= 100:
                        break
        if len(results) >= 100:
            break
    return results


# =====================================================================
# 6. Live session
# Flow: the page creates a session (POST /api/session), then audio arrives on
# /ws/audio from the Audio Bridge (or from the page when sharing a tab). The page
# follows along on /ws/events and can close or reload without stopping the recording.
# =====================================================================

session = None            # the one live Session, or None
NO_AUDIO_TIMEOUT_S = 40   # give up if no audio arrives this long after Start


def clock_text(base: dt.datetime, seconds: float) -> str:
    return (base + dt.timedelta(seconds=seconds)).strftime("%H:%M:%S")


def write_header(f, started, model_name, lang, task, audio_start, source=""):
    f.write(f"Meeting transcript - {started:%d %b %Y, %I:%M %p}\n")
    f.write(f"Model: {model_name} | Language: {lang} | Mode: {task}" + (f" | Source: {source}" if source else "") + "\n")
    f.write(f"Audio starts: {audio_start}\n\n")


def sort_transcript(path: str, audio_start: str):
    """Notes are written when typed, text when transcribed (later), so put lines in time order."""
    with open(path, encoding="utf-8") as f:
        lines = f.read().splitlines()
    first = next((i for i, ln in enumerate(lines) if LINE_RE.match(ln)), len(lines))
    h, m, s = map(int, audio_start.split(":"))
    base = h * 3600 + m * 60 + s

    def offset(ln):
        mm = LINE_RE.match(ln)
        return (int(mm[1]) * 3600 + int(mm[2]) * 60 + int(mm[3]) - base) % 86400 if mm else 0

    body = sorted(lines[first:], key=offset)   # stable: same-second lines keep their order
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines[:first] + body) + "\n")


class Session:
    def __init__(self, model_name, lang, task, title, tz_min, source):
        self.id = secrets.token_urlsafe(12)
        self.model_name, self.lang, self.task, self.source = model_name, lang, task, source
        # the container runs in UTC; use the browser's clock offset so times match the laptop
        self.started = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None) + dt.timedelta(minutes=tz_min)
        self.started_mono = time.monotonic()
        self.title = title
        self.file = self.started.strftime("%Y-%m-%d_%H-%M-%S") + (f"_{title}" if title else "") + ".txt"
        self.path = os.path.join(TRANSCRIPT_DIR, self.file)
        self.audio_start = self.started.strftime("%H:%M:%S")
        with open(self.path, "w", encoding="utf-8") as f:
            write_header(f, self.started, model_name, lang, task, self.audio_start, source)
        self.audio = AudioWriter(related_paths(self.file)[1])
        self.lines = []                      # every line so far, for pages that join later
        self.state, self.pct, self.backlog = "waiting", 0, 0
        self.listeners: set = set()          # one message queue per open page
        self.producer = None                 # the websocket sending audio
        self.got_audio = False
        self.finishing = False
        self.detector = PauseDetector()
        self.queue: asyncio.Queue = asyncio.Queue()
        self.last_level = 0.0
        self.last_noise_line = False
        self.worker = asyncio.create_task(self.run_worker())
        self.watchdog = asyncio.create_task(self.no_audio_watchdog())

    def info(self):
        return {"id": self.id, "file": self.file, "title": self.title, "model": self.model_name,
                "lang": self.lang, "source": self.source, "audio_start": self.audio_start,
                "elapsed": time.monotonic() - self.started_mono, "state": self.state, "pct": self.pct,
                "backlog": self.backlog, "lines": self.lines, "finishing": self.finishing}

    def emit(self, msg: dict):
        """Queue a message for every open page. Never waits: a slow or frozen page
        must not hold up the incoming audio or the transcription."""
        text = json.dumps(msg, ensure_ascii=False)
        for q in list(self.listeners):
            try:
                q.put_nowait(text)
            except asyncio.QueueFull:            # that page stopped reading: close its connection,
                self.listeners.discard(q)        # so it reconnects and gets a fresh snapshot
                while not q.empty():
                    q.get_nowait()
                q.put_nowait(None)

    def set_state(self, state, pct=0):
        self.state, self.pct = state, pct
        self.emit({"type": "status", "state": state, "pct": pct})

    def append_line(self, time_text, kind, text):
        line = {"time": time_text, "kind": kind, "text": text}
        self.lines.append(line)
        if kind == "note":
            body = f">> NOTE: {text}"
        elif kind == "bookmark":
            body = ">> BOOKMARK" + (f": {text}" if text else "")
        else:
            body = text
        with open(self.path, "a", encoding="utf-8") as f:
            f.write(f"[{time_text}] {body}\n")
        return line

    async def add_mark(self, kind, text):
        line = self.append_line(clock_text(self.started, time.monotonic() - self.started_mono), kind, text)
        self.emit({"type": "line", **line})

    async def feed(self, data: bytes):
        pcm = np.frombuffer(data, dtype=np.int16)
        if not len(pcm):
            return
        self.got_audio = True
        try:
            self.audio.write(pcm)
        except Exception as e:
            self.emit({"type": "error", "msg": f"Audio could not be saved: {e}"})
        x = pcm.astype(np.float32) / 32768.0
        for chunk in self.detector.feed(x):
            self.queue.put_nowait(chunk)
        now = time.monotonic()
        if now - self.last_level > 0.2:            # level meter, 5 times a second
            self.last_level = now
            self.emit({"type": "level", "v": float(np.sqrt(np.mean(x * x)))})

    async def run_worker(self):
        loop = asyncio.get_running_loop()
        downloading = not model_downloaded(self.model_name)
        self.set_state("downloading" if downloading else "loading")
        fut = loop.run_in_executor(None, get_model, self.model_name)
        while not fut.done():
            await asyncio.wait({fut}, timeout=1)
            if downloading and not fut.done():
                if model_downloaded(self.model_name):
                    downloading = False
                    self.set_state("loading")
                else:
                    pct = min(99, int(100 * model_bytes_on_disk(self.model_name) / MODEL_BYTES[self.model_name]))
                    self.set_state("downloading", pct)
        try:
            model = fut.result()
        except Exception as e:
            log(f"Model load failed: {e}", "error")
            self.emit({"type": "fatal", "msg": f"Model load failed: {e}"})
            return
        self.set_state("ready")
        prompt = hint_prompt(self.title.replace("_", " "))
        while True:
            item = await self.queue.get()
            if item is None:
                break
            t0, audio = item
            self.backlog = self.queue.qsize() + 1
            self.emit({"type": "backlog", "n": self.backlog})
            try:
                segs, _ = await loop.run_in_executor(None, transcribe, model, audio, self.lang, self.task, prompt)
                for start, text in segs:
                    if text == NOISE and self.last_noise_line:
                        continue                # one noise marker per noisy stretch is enough
                    self.last_noise_line = text == NOISE
                    line = self.append_line(clock_text(self.started, t0 + start), "text", text)
                    self.emit({"type": "line", **line})
            except Exception as e:              # one bad chunk must never stop the rest
                log(f"Transcription error: {e}", "error")
                self.emit({"type": "error", "msg": f"Transcription error: {e}"})
            self.backlog = self.queue.qsize()
            self.emit({"type": "backlog", "n": self.backlog})

    async def no_audio_watchdog(self):
        await asyncio.sleep(NO_AUDIO_TIMEOUT_S)
        if not self.got_audio and not self.finishing:
            log("No audio arrived within 40 s, so the recording was stopped", "warn")
            self.emit({"type": "error", "msg": "No audio arrived, so the recording was stopped."})
            # finish() in its own task: it cancels this watchdog, which would otherwise cancel finish() halfway
            asyncio.create_task(self.finish())

    async def finish(self):
        """Transcribe what's left, save everything, end the session. Safe to call twice.
        Whatever goes wrong on the way, the session always ends, so the page never stays on "Saving…"."""
        global session
        if self.finishing:
            return
        self.finishing = True
        file = self.file
        try:
            self.watchdog.cancel()
            if self.producer:
                try:
                    await self.producer.close()  # tells the Audio Bridge to stop recording
                except Exception:
                    pass
            for chunk in self.detector.flush():
                self.queue.put_nowait(chunk)
            self.queue.put_nowait(None)
            self.emit({"type": "status", "state": "finishing", "pct": 0})
            try:
                await self.worker
            except Exception as e:
                log(f"Transcription stopped early: {e}", "error")
            try:
                self.audio.close()
            except Exception:
                pass
            sort_transcript(self.path, self.audio_start)
            if not self.lines and self.audio.seconds < 5:
                for p in related_paths(self.file):   # nothing was recorded: don't leave empty files
                    if os.path.exists(p):
                        os.remove(p)
                file = None
        except Exception as e:
            log(f"Problem while saving the recording: {e}", "error")
        finally:
            session = None
            model_finished()
            log(f"Recording saved: {len(self.lines)} lines, {self.audio.seconds / 60:.1f} min of audio" if file
                else "Recording ended with nothing said, so nothing was saved")
            self.emit({"type": "done", "file": file})
            for q in list(self.listeners):
                try:
                    q.put_nowait(None)           # each page's sender closes its connection
                except asyncio.QueueFull:
                    pass


@app.post("/api/session")
async def start_session(body: dict = Body(...)):
    global session
    if session:
        raise HTTPException(409, "A recording is already running")
    if job and job["state"] in ("uploading", "working"):
        raise HTTPException(409, "An imported file is being transcribed. Wait for it or cancel it first.")
    model_name = body.get("model") if body.get("model") in ALLOWED_MODELS else DEFAULT_MODEL
    lang = body.get("lang") if body.get("lang") in ("auto", "hi", "en") else "auto"
    task = "translate" if body.get("task") == "translate" else "transcribe"
    source = "bridge" if body.get("source") == "bridge" else "share"
    try:
        tz_min = max(-840, min(840, int(body.get("tz", 0))))
    except (TypeError, ValueError):
        tz_min = 0
    session = Session(model_name, lang, task, clean_title(str(body.get("title", ""))), tz_min, source)
    log(f"Recording started ({'Laptop audio' if source == 'bridge' else 'shared tab'}, {model_name} model, {lang})")
    return session.info()


@app.get("/api/session")
def current_session():
    return session.info() if session else None


@app.post("/api/session/stop")
async def stop_session():
    if session:
        asyncio.create_task(session.finish())   # finishing can take a while; don't make the page wait
    return {"ok": True}


@app.post("/api/session/mark")
async def mark(body: dict = Body(...)):
    """A bookmark or a one-line note at the current moment of the recording."""
    if not session or session.finishing:
        raise HTTPException(409, "Nothing is being recorded")
    kind = "note" if body.get("kind") == "note" else "bookmark"
    text = re.sub(r"\s+", " ", str(body.get("text", ""))).strip()[:300]
    if kind == "note" and not text:
        raise HTTPException(400, "The note is empty")
    await session.add_mark(kind, text)
    return {"ok": True}


@app.websocket("/ws/audio")
async def ws_audio(ws: WebSocket):
    """Audio in: 16 kHz mono 16-bit PCM, from the Audio Bridge or the page."""
    if not await accept_local(ws):
        return
    s = session
    if not s or s.finishing or s.producer or ws.query_params.get("session") != s.id:
        await ws.close(1008, "No recording is waiting for audio")
        return
    s.producer = ws
    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("bytes"):
                await s.feed(msg["bytes"])
    except Exception:
        pass
    finally:
        s.producer = None
        if not s.finishing:
            log("The audio source disconnected; saving what was recorded", "warn")
            s.emit({"type": "source_lost"})   # the audio source stopped on its own
            asyncio.create_task(s.finish())


@app.websocket("/ws/events")
async def ws_events(ws: WebSocket):
    """Live updates for the page. The first message is a snapshot of everything so far."""
    if not await accept_local(ws):
        return
    s = session
    if not s:
        await ws.send_text(json.dumps({"type": "none"}))
        await ws.close()
        return
    q = asyncio.Queue(maxsize=2000)
    q.put_nowait(json.dumps({"type": "snapshot", **s.info()}, ensure_ascii=False))
    s.listeners.add(q)                     # same moment as the snapshot, so no line is missed or doubled

    async def send():
        while (text := await q.get()) is not None:
            await ws.send_text(text)

    async def receive():
        while (await ws.receive())["type"] != "websocket.disconnect":
            pass

    tasks = [asyncio.create_task(send()), asyncio.create_task(receive())]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        s.listeners.discard(q)
        for t in tasks:
            t.cancel()
        try:
            await ws.close()
        except Exception:
            pass


# =====================================================================
# 7. Import
# One file at a time, in a background thread. Not allowed during a live recording,
# so it can never slow one down.
# =====================================================================

job = None   # {"state", "pct", "file", "error", "name", "cancel"}


def run_import(upload_path, display_name, title, model_name, lang, task, tz_min):
    global job
    try:
        job.update(state="working", step="Reading the audio", pct=0)
        audio = decode_audio(upload_path, sampling_rate=SR)
        duration = len(audio) / SR
        if duration < 1:
            raise ValueError("The file has no audio")
        now = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None) + dt.timedelta(minutes=tz_min)   # laptop time
        base = dt.datetime(2000, 1, 1)            # imported audio is timed from 00:00:00
        name = now.strftime("%Y-%m-%d_%H-%M-%S") + "_" + (clean_title(title) or clean_title(display_name.rsplit(".", 1)[0]) or "Imported") + ".txt"
        path = os.path.join(TRANSCRIPT_DIR, name)
        job["step"] = "Saving the audio"
        writer = AudioWriter(related_paths(name)[1])
        pcm = (np.clip(audio, -1, 1) * 32767).astype(np.int16)
        for i in range(0, len(pcm), SR * 10):
            writer.write(pcm[i:i + SR * 10])
        writer.close()
        job["step"] = "Loading the model"
        model = get_model(model_name)
        with open(path, "w", encoding="utf-8") as f:
            write_header(f, now, model_name, lang, task, "00:00:00", "imported file")
        job.update(step="Transcribing", file=name)
        with _infer_lock:
            language = lang if lang in ("hi", "en") else pick_language(model, audio[:SR * 30])
            segments, _ = model.transcribe(audio, language=language, task=task, vad_filter=True, **CAREFUL)
            last_noise = False
            with open(path, "a", encoding="utf-8") as f:
                for s in segments:
                    if job["cancel"]:
                        break
                    text = segment_text(s)
                    if text and not (text == NOISE and last_noise):
                        last_noise = text == NOISE
                        f.write(f"[{clock_text(base, s.start)}] {text}\n")
                        f.flush()
                    job["pct"] = min(99, int(100 * s.end / duration))
        if job["cancel"]:
            for p in related_paths(name):
                if os.path.exists(p):
                    os.remove(p)
            job.update(state="cancelled", file=None)
            log("Import cancelled")
        else:
            job.update(state="done", pct=100)
            log(f"Import finished: {duration / 60:.1f} min transcribed")
    except Exception as e:
        job.update(state="error", error=str(e))
        log(f"Import failed: {e}", "error")
    finally:
        if os.path.exists(upload_path):
            os.remove(upload_path)
        model_finished()


@app.post("/api/import")
async def import_file(request: Request, name: str = "file", title: str = "", model: str = DEFAULT_MODEL,
                      lang: str = "auto", task: str = "transcribe", tz: int = 0):
    """The page sends the file as the raw request body (no extra upload library needed)."""
    global job
    if session:
        raise HTTPException(409, "A recording is running. Import after it has finished.")
    if job and job["state"] in ("uploading", "working"):
        raise HTTPException(409, "Another file is being transcribed")
    job = {"state": "uploading", "step": "Uploading", "pct": 0, "file": None, "error": None,
           "name": name[:100], "cancel": False}
    upload_path = os.path.join(IMPORT_DIR, "upload.tmp")
    size = 0
    try:
        with open(upload_path, "wb") as f:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_IMPORT_BYTES:
                    raise HTTPException(413, "The file is larger than 2 GB")
                f.write(chunk)
    except BaseException:
        if os.path.exists(upload_path):
            os.remove(upload_path)
        job = None
        raise
    log(f"Import started ({size / 1e6:.0f} MB, {model if model in ALLOWED_MODELS else DEFAULT_MODEL} model)")
    threading.Thread(target=run_import, daemon=True, args=(
        upload_path, name, title, model if model in ALLOWED_MODELS else DEFAULT_MODEL,
        lang if lang in ("auto", "hi", "en") else "auto",
        "translate" if task == "translate" else "transcribe", max(-840, min(840, tz)))).start()
    return {"ok": True}


@app.get("/api/import")
def import_status():
    return {k: v for k, v in job.items() if k != "cancel"} if job else None


@app.post("/api/import/cancel")
def cancel_import():
    if job:
        job["cancel"] = True
    return {"ok": True}


# =====================================================================
# 8. Monitor
# Memory and CPU come from the container's own counters (Linux cgroups), so they show
# what this app uses. The laptop's total memory is reported by the Audio Bridge.
# =====================================================================

_cpu_last = None   # (time, cpu microseconds) of the previous reading


def read_number(path: str, key: str = None):
    try:
        with open(path) as f:
            for line in f:
                parts = line.split()
                if key is None:
                    return int(parts[0]) if parts[0].isdigit() else None
                if parts[0] == key:
                    return int(parts[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def app_usage() -> dict:
    """Memory used by this app (like 'docker stats'), and CPU as a % of the whole laptop."""
    global _cpu_last
    cg = "/sys/fs/cgroup/"
    mem = read_number(cg + "memory.current")
    cache = read_number(cg + "memory.stat", "inactive_file") or 0
    limit = read_number(cg + "memory.max") or (read_number("/proc/meminfo", "MemTotal:") or 0) * 1024
    used_us, now, cpu = read_number(cg + "cpu.stat", "usage_usec"), time.monotonic(), None
    if used_us is not None:
        if _cpu_last and now > _cpu_last[0]:
            cpu = round(100 * (used_us - _cpu_last[1]) / 1e6 / (now - _cpu_last[0]) / (os.cpu_count() or 1), 1)
        _cpu_last = (now, used_us)
    return {"memory": max(0, mem - cache) if mem is not None else None, "memory_limit": limit, "cpu": cpu,
            "model_loaded": next(iter(_models), None)}


@app.get("/api/monitor")
def monitor():
    return {**app_usage(), "busy": "recording" if session else
            "importing" if job and job["state"] in ("uploading", "working") else None}


@app.get("/api/logs")
def logs():
    return list(LOGS)


def folder_bytes(path: str, skip_hidden: bool = False) -> int:
    total = 0
    for root, dirs, files in os.walk(path):
        if skip_hidden:
            dirs[:] = [d for d in dirs if not d.startswith(".")]
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


@app.get("/api/storage")
def storage():
    return {
        "transcripts": folder_bytes(TRANSCRIPT_DIR, skip_hidden=True),
        "recordings": folder_bytes(RECORDING_DIR, skip_hidden=True),
        "originals": folder_bytes(ORIGINALS_DIR),
        "trash": folder_bytes(os.path.join(TRANSCRIPT_DIR, TRASH)) + folder_bytes(os.path.join(RECORDING_DIR, TRASH)),
        "models": [{"id": m, "bytes": model_bytes_on_disk(m), "downloaded": model_downloaded(m),
                    "default": m == DEFAULT_MODEL} for m in ALLOWED_MODELS],
    }


@app.delete("/api/models/{model_id}")
def delete_model(model_id: str):
    if model_id not in ALLOWED_MODELS:
        raise HTTPException(404, "Unknown model")
    if session or (job and job["state"] in ("uploading", "working")):
        raise HTTPException(409, "Wait until the recording or import has finished")
    with _model_lock:
        _models.pop(model_id, None)
        for d in model_dirs(model_id):
            shutil.rmtree(d, ignore_errors=True)
    log(f"Deleted the {model_id} model")
    return {"ok": True}


log("Meeting Companion started")
