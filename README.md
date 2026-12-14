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

The app opens on **Home**: start a recording, import a file, see whether everything is ready, and reopen recent
transcripts. The **menu bar** (File, View, Tools, Help) has everything else, and the **status bar** at the bottom
shows whether the app and the Audio Bridge are running, the open transcript's word count, and memory use.

**Themes:** View → Theme gives Tape deck, Windows 95, Windows 11 or Paper. View → Light or dark picks Light, Dark
or Follow Windows.

## Record a meeting

1. Press **New recording** on Home. Type a meeting name (optional), pick the language, and leave the source on **Laptop audio**.
2. Press **Start recording**. If the browser asks to open the Audio Bridge, click **Open**.
3. The step tracker shows what's happening: audio, model download/loading, recording, saving.
   Text appears in chunks every 15 to 25 seconds.
4. While recording you can:
   - press the **star** to bookmark an important moment,
   - type a **note** and press Enter (it appears in the transcript in italics),
   - switch the **audio device** in the list next to the note box. If you plug in headphones, the app asks whether to switch,
   - turn **your microphone** on or off with the mic button (turn it off when people in your room are already in
     the meeting, so their voices aren't recorded twice). A Bluetooth headset's mic is never used: opening it
     switches the headset to "call" mode and mutes your headphones. The laptop's own mic is used instead.
5. Press **Stop**, then click again to confirm. Wait until it says **Saved**.

With **Laptop audio** you can close or reload the page while recording: the recording keeps going.
With **Share a tab**, keep the page open.

## Read, listen, organise

- Click a transcript in the sidebar to read it. The **player** at the bottom plays the meeting audio;
  click any sentence or timestamp to jump there. Bookmarks and notes show as marks on the audio bar.
- `unclear · check audio` chips and dotted-underlined words mark places the model wasn't sure about.
  Click them to listen, then fix them with **Edit** (the first version is always kept as a backup).
- **Right-click a transcript** (or use its **⋯** button) to open, play, rename, move it to a folder, share or delete it.
  The buttons above an open transcript do the same; hover over an icon to see its name.
- **Share and export**: copy, Markdown, Obsidian, Notion, or a copy ready to paste into an AI chat for a summary.
- **Folders**: create one with the folder button in the sidebar, then drag transcripts into it.
- **Search** looks through titles and the text of every transcript.
- **Delete** (or drag onto **Trash**, or press the Delete key) moves a transcript to the Trash, where it stays
  10 days before it's removed for good. The message that appears has an **Undo** button.
- **Import a file** transcribes an audio or video file you already have (up to 2 GB).
- **Tools → Monitor** shows the app's memory and processor use, the laptop's memory, and disk space, and lets
  you delete speech models you don't use.
- **Tools → Logs** shows recent messages from the app and the Audio Bridge (never meeting text). Check it
  when something goes wrong.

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
- **No sound captured:** plug in headphones *before* starting, or switch the device next to the note box.
- **Bluetooth headphones go silent while recording:** something opened the headset's microphone (Windows then
  switches it to call mode). Meeting Companion avoids that mic; if another app opened it, close that app or
  reconnect the headset.
- **Memory stays high after recording:** the speech model is unloaded 3 minutes after the last recording or
  import. Docker's Linux VM (`vmmemWSL`) is slow to hand memory back to Windows; see the `.wslconfig` note in
  [DEVELOPMENT.md](DEVELOPMENT.md).
- **Something failed and you don't know why:** open Tools → Logs.
- **Build fails with `additional privileges requested`** (Windows): `cd` into the folder with its exact
  letter case, e.g. `cd C:\Users\<you>\Downloads\meeting-companion`, and run the command again.
- **Container keeps restarting:** run `docker logs meeting-companion` to see why.

For changing the code, see [DEVELOPMENT.md](DEVELOPMENT.md).
