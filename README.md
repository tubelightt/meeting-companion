# Meeting Companion

A local, offline transcriber for meetings, webinars and videos, in English and Hindi (Hinglish works too).
It records what your laptop plays, writes it down with timestamps, and keeps the audio so you can listen back.
It runs in Docker and you use it in your browser. Nothing leaves your laptop.

## Start it

1. Open **Docker Desktop** and wait until it's running.
2. In a terminal, in this folder:
   ```
   docker compose up -d --build
   ```
3. Open **http://localhost:8000** in Chrome, Edge or Brave.
4. The first time only: double-click **`audio-bridge.bat`**. It sets up the Audio Bridge (needs Python from
   python.org) and lets the page start it by itself from then on.

The first recording downloads the speech model once (about 1.5 GB for *Balanced*). After that it works offline.

## Record a meeting

1. Type a meeting name (optional), pick the language, and leave the source on **Laptop audio**.
2. Press **Start recording**. If the browser asks to open the Audio Bridge, click **Open**.
3. The step tracker shows what's happening: audio, model download/loading, recording, saving.
   Text appears in chunks every 15 to 25 seconds.
4. While recording you can:
   - press **★ Bookmark** to mark an important moment,
   - type a **note** and press Enter (it appears in the transcript in italics),
   - switch the **audio device** next to "From". If you plug in headphones, the app asks whether to switch.
5. Press **Stop**, then click again to confirm. Wait until it says **Saved**.

With **Laptop audio** you can close or reload the page while recording: the recording keeps going.
With **Share a tab**, keep the page open.

## Read, listen, organise

- Click a transcript in the sidebar to read it. The **player** at the bottom plays the meeting audio;
  click any sentence or timestamp to jump there. Bookmarks and notes show as marks on the audio bar.
- `unclear · check audio` chips and dotted-underlined words mark places the model wasn't sure about.
  Click them to listen, then fix them with **Edit** (the first version is always kept as a backup).
- **Share & export**: copy, Markdown, Obsidian, Notion, or a copy ready to paste into an AI chat for a summary.
- **Folders**: create one in the sidebar and drag transcripts into it.
- **Search** looks through titles and the text of every transcript.
- **Delete** moves a transcript to the **Trash**, where it stays 10 days before it's removed for good.
- **Import a file** transcribes an audio or video file you already have (up to 2 GB).
- **Storage** shows the space used and lets you delete speech models you don't use.

## Settings

| Setting | Choices |
|---|---|
| Accuracy | **Fast**: quickest. **Balanced**: default. **Most accurate**: slower on CPU |
| Language | **English**, **Hindi + English (auto)**, **Hindi**, **Translate everything to English** |

If "transcribing N chunks" keeps growing during a meeting, your computer can't keep up with that model:
choose **Fast** next time. Change the defaults in `docker-compose.yml` (`WHISPER_MODEL`, `PAUSE_MS`, `MIN_UTTER_S`).

## Where things are kept

| Folder | What | Size |
|---|---|---|
| `transcripts/` | Transcripts (.txt), folders, trash | about 60 KB per hour |
| `recordings/` | Meeting audio (.ogg) | about 9 MB per hour |
| `models/` | Speech models | 0.5 to 1.6 GB each |

## Update, stop, start

```
docker compose up -d --build && docker image prune -f   # update (the prune removes the old build)
docker compose down                                      # stop
docker compose up -d                                     # start again
```

## Troubleshooting

- **The page doesn't load:** Docker Desktop isn't running. Open it and wait a minute.
- **"Audio Bridge didn't start":** double-click `audio-bridge.bat` once, then press Start again.
- **No sound captured:** plug in headphones *before* starting, or switch the device next to "From".
- **Build fails with `additional privileges requested`** (Windows): `cd` into the folder with its exact
  letter case, e.g. `cd C:\Users\<you>\Downloads\meeting-companion`, and run the command again.
- **Container keeps restarting:** run `docker logs meeting-companion` to see why.

For changing the code, see [DEVELOPMENT.md](DEVELOPMENT.md).
