# Meeting Companion

A local, offline transcriber for meetings and videos, in English and Hindi (Hinglish works too).
It works like Win+H, but it listens to what your **screen is playing**. It runs in Docker and you use it from your browser.

## Run it

```
cd meeting-companion
docker compose up -d --build
```

Open **http://localhost:8000** in **Chrome or Edge**.

> The first time you press Start, it downloads the model once (about 1.5 GB for *medium*) into the `models` folder.
> After that it works with no internet.

## Use it

1. Double-click **`audio-bridge.bat`** and keep its window open (the first run takes a minute to set up; it needs
   Python from python.org). It records whatever your laptop plays, straight from Windows, so no screen sharing is needed
   and presenting in Meet/Teams/Zoom doesn't interfere.
2. Optionally, type a meeting name and pick a model and language. Leave the source on **Laptop audio**.
3. Tick **Include my mic** if you want your own voice in the transcript too. Use headphones to avoid echo.
4. Click **Start**.

Plug in headphones *before* clicking Start: the bridge records the output device that is the default at that moment.

**Without the bridge:** set the source to **Share a tab / screen**, click Start, pick the meeting **tab** and tick
**"Also share tab audio"**. Edge's compact share prompt (the "Allow localhost:8000 to see your screen?" box) has no
audio option, so this only works with the tab picker. That's why the bridge is the recommended way.

Then:
- Text appears in chunks of about 15–25 seconds (grouping sentences makes transcription about 5× faster on CPU).
- Click **Stop**. The transcript is saved as a `.txt` file in the `transcripts` folder and listed on the right side of the page.

## Options

| Setting | Choices |
|---|---|
| Model | **Small**: fastest. **Medium**: default, good balance. **Turbo**: most accurate, slower on CPU |
| Language | **Auto**: picks Hindi or English per sentence. **Hindi**. **English**. **Translate all to English** |

If you see "N pending" growing during a meeting, your CPU can't keep up with that model. Switch to **Small** for the next meeting.
Hindi comes out in Devanagari script. If a meeting is mostly English with some Hindi words, choose **English** to get it all in Roman script.

## Troubleshooting

- **Build fails with `additional privileges requested: pass "--allow=fs.read=..."`** (Windows): the folder path was typed
  with different letter case than it really has (e.g. `cd c:\users\...`). Open a new terminal and `cd` with the exact
  path, e.g. `cd C:\Users\<you>\Downloads\meeting-companion`, then run the command again.
- **Container keeps restarting:** run `docker logs meeting-companion` to see why.
- **"Translate all to English" with Turbo:** the Turbo model wasn't trained to translate. Use Medium for translation.

## Stop / start later

```
docker compose down      # stop
docker compose up -d     # start again (model already downloaded)
```

Change the default model or the pause length in `docker-compose.yml` (`WHISPER_MODEL`, `PAUSE_MS`, `MIN_UTTER_S`).
Everything stays on your laptop. The page is only reachable at 127.0.0.1.
