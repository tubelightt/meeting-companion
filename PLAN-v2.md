# Version 2 plan

Built one step at a time. Each step is tested, tried in the real app, and saved as its own commit,
so any step can be undone on its own.

## Step 0 - Foundation
- [x] Split the page into `index.html`, `app.css`, `app.js` (same code, easier to find things).
- [x] Small automatic tests in `tests/` (library: list, rename, delete; trash and cleanup tests come with those features).

## Step 1 - Reliable recording
- [x] 1.1 Bridge sends audio straight to the app, so closing the browser tab doesn't stop recording.
- [x] 1.2 Save the meeting audio (compressed, about 11 MB per hour) next to its transcript.
- [x] 1.3 Audio device switch: a manual switch, plus a pop-up when a new device is connected
      ("Switch to Headphones?" / "Keep current").
- [x] 1.6 "Stop Audio Bridge" button in the app.
- [x] 1.7 Model and language locked while recording (page and server both refuse a change).
- [x] 5.5 Short sound cue if recording stops unexpectedly.
- [x] In-app warnings when the bridge is off or the audio device changes.

## Step 2 - Transcript quality
- [x] 1.4 Titles: date and time by default, or a manual rename (English letters and numbers only).
- [x] 1.5 Unclear parts marked inline: `[unclear: noise or overlapping voices - check audio at 10:32:05]`,
      clickable to jump the player there.
- [x] 2.2 Cleanup: remove "um/uh" and repeated words, group lines into paragraphs (after Stop only).
- [x] 3.3 Words from the title and notes used as spelling hints; unsure words get a dotted underline
      that plays that moment when clicked.

## Step 3 - Reading and notes
- [x] 1.2 Audio player at the bottom of each transcript: play/pause, click a timestamp to jump,
      the current line is highlighted.
- [x] 2.3 + 2.5 Bookmarks: a button while recording; shown as marks on the audio bar, like YouTube chapters.
- [x] 2.6 One-line notes while recording, shown in italics and a different color in the transcript.
- [x] 4.4 Edit mode: only via an Edit button, with Save / Cancel. The original is kept as a backup.
- [x] 4.7 Word count, duration and line count at the bottom right, like Word.

## Step 4 - Library
- [x] 4.1 Search inside transcripts (plain text search, no background indexing).
- [x] 4.2 Export to Markdown.
- [x] 4.3 Share: open in Obsidian, copy for Notion or an AI chat site, Windows share window.
- [x] 4.5 Folders with drag and drop.
- [x] 4.6 Trash: deleted items are kept 10 days, then removed for good.
- [x] 4.8 Import page: drop in an audio or video file to transcribe it.

## Step 5 - Storage
- [x] Storage panel: space used by transcripts, audio and models; delete a model you don't use.
- [x] Remove old Docker builds after each update (`docker image prune -f`, in the README update command).
- [x] Imported files are deleted once transcribed; upload size limit.

## Not in this version
AI summaries and questions, AI topic chapters, speaker labels, re-transcribe button,
native (non-Docker) app, tray app, auto-start on meetings, keyboard shortcuts.
