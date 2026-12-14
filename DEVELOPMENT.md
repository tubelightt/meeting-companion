# Development rules

Read this before changing any code. The goal: a small app that anyone can open, understand and change safely.

## Keep it simple
- Use the simplest thing that works. One clear way to do each job.
- No new libraries unless Python's standard library, the browser, or a library we already use can't do it.
  Ask before adding one, and write down why in this file.
- Short functions with plain names. A comment explains **why** whenever the code isn't obvious.
- No frameworks or build steps for the page: plain HTML, CSS and JavaScript in `app/static/`.

## Never put the live transcript at risk
- Nothing may slow down live transcription. Heavy work (cleanup, exports, future AI features) runs only
  after Stop, or when the user clicks a button.
- Live transcription is one pass per chunk (`LIVE` in `server.py`): no per-word confidence, no retries, and a
  prompt that never changes during the recording (only words from the title). Feeding recent text or notes
  back as the prompt made one garbled chunk garble the next ones, and the text fell far behind (a 26-minute
  meeting took 35 minutes to save). Imported files use the slower, careful settings (`CAREFUL`).
- Messages to the page are queued, never awaited, so a slow page can't hold up the audio.
- Memory: the speech model is unloaded after 3 idle minutes. Docker Desktop's VM keeps memory it once used;
  `%UserProfile%\.wslconfig` can cap it (`memory=6GB`) and, under `[experimental]`, return it
  (`autoMemoryReclaim=dropCache`).
- Never rebuild the container or restart the Audio Bridge while a recording is running.
- Every automatic feature also has a manual way to do it.

## Local and private
- Everything runs on this laptop. The page is only reachable at `127.0.0.1`.
- The only internet use is the one-time model download, plus share buttons the user clicks themselves.
- The app only reads and writes its own folders (`transcripts/`, `recordings/`, `models/`).
- Transcripts and recordings are never committed to git (see `.gitignore`).

## Structure
| Part | Where | Runs |
|---|---|---|
| Server: transcription, files, API | `app/server.py` | Docker |
| Page: recorder, library, player | `app/static/` (`index.html`, `app.css`, `app.js`) | Browser |
| Audio Bridge: records laptop sound | `bridge/audio_bridge.py` | Windows (`audio-bridge.bat`) |

`server.py`, `app.js` and `app.css` are split into numbered sections (listed at the top of each file).
Each feature lives in its own section, so new features (like AI summaries later)
are added as a new section instead of rewriting existing code.

Page conventions:
- **Themes** (Tape deck, Windows 95, Windows 11, Paper; each light and dark) are sets of CSS variables at the
  top of `app.css`, plus a short "theme touches" section at the end. Layout and features are the same in
  every theme. Use the variables (`--accent`, `--rec`, `--line`, ...) in new styles, never fixed colours,
  so a new screen works in all eight looks.
- **Icons** are drawn once in `index.html` (`<symbol id="i-name">`) and used with `icon('name')` in `app.js`.
  An icon-only button always has a `title` and `aria-label`.
- **Menus** (menu bar, right-click, share) all use `openMenu()` with a plain list of items. To add an action
  to a transcript, add it to `fileMenu()`.
- **Logs**: call `log("...")` in the server (or the bridge) for things worth seeing on the Logs screen.
  Never log meeting text or titles.

How a recording flows: the page creates a session (`POST /api/session`); audio arrives on `/ws/audio`
from the Audio Bridge (or from the page when sharing a tab); the page follows along on `/ws/events`.
The server owns the recording, so the page can close without stopping it.

Transcript files are plain text, one line per sentence: `[HH:MM:SS] text`, plus `>> NOTE: ...` and
`>> BOOKMARK` lines. Audio for `name.txt` is `recordings/name.ogg`.

## Before saving a version
1. Run the tests: `docker compose exec meeting-companion python -m unittest discover tests`
2. Try the change in the real app.
3. Commit with a short message saying what changed and why.

## Planned for later (not in this version)
AI summaries and questions, AI topic chapters, speaker labels, a native (non-Docker) app,
auto-start when a meeting begins.
