"""Tests for the server's library, text cleanup, pause detection and security check.

They run against temporary folders, never the real transcripts or recordings.
Run inside the container:  docker compose exec meeting-companion python -m unittest discover tests
"""

import datetime as dt
import json
import os
import shutil
import tempfile
import types
import unittest

import numpy as np

# Point the app at empty temporary folders BEFORE importing it (it reads these on import).
TMP = tempfile.mkdtemp()
os.environ["TRANSCRIPT_DIR"] = os.path.join(TMP, "transcripts")
os.environ["RECORDING_DIR"] = os.path.join(TMP, "recordings")
os.environ["MODEL_DIR"] = os.path.join(TMP, "models")

from fastapi import HTTPException  # noqa: E402

from app import server  # noqa: E402

T, R = os.environ["TRANSCRIPT_DIR"], os.environ["RECORDING_DIR"]
NAME = "2026-12-11_10-00-00_Team_sync.txt"


def make_file(name=NAME, lines=("[10:00:01] Hello there.", "[10:00:05] Second line."), audio=False):
    with open(os.path.join(T, name), "w", encoding="utf-8") as f:
        f.write("Meeting transcript - 11 Dec 2026, 10:00 AM\nModel: medium | Language: en | Mode: transcribe\n")
        f.write("Audio starts: 10:00:00\n\n" + "\n".join(lines) + "\n")
    if audio:
        with open(os.path.join(R, name[:-4] + ".ogg"), "wb") as f:
            f.write(b"ogg")


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def exists(*parts):
    return os.path.exists(os.path.join(*parts))


class Base(unittest.TestCase):
    def setUp(self):
        for d in (T, R):
            shutil.rmtree(d, ignore_errors=True)
            os.makedirs(d)
        os.makedirs(server.ORIGINALS_DIR)
        server.session = None


class LibraryTests(Base):
    def test_list_reads_title_date_line_count_and_audio(self):
        make_file(lines=("[10:00:01] Hi.", "[10:00:02] >> NOTE: not a line", "[10:00:03] Bye."), audio=True)
        [item] = server.list_transcripts()["files"]
        self.assertEqual((item["title"], item["started"], item["lines"], item["audio"]),
                         ("Team sync", "2026-12-11T10:00:00", 2, True))

    def test_rename_keeps_the_date_and_moves_the_audio(self):
        make_file(audio=True)
        result = server.update_transcript(NAME, {"title": "Quarterly review"})
        self.assertEqual(result["name"], "2026-12-11_10-00-00_Quarterly_review.txt")
        self.assertTrue(exists(R, "2026-12-11_10-00-00_Quarterly_review.ogg"))

    def test_titles_are_plain_english_and_safe(self):
        make_file()
        result = server.update_transcript(NAME, {"title": "../../etc/पासवर्ड  Plan"})
        self.assertEqual(result["name"], "2026-12-11_10-00-00_etc_Plan.txt")

    def test_rename_refuses_existing_name(self):
        make_file()
        make_file("2026-12-11_10-00-00_B.txt")
        with self.assertRaises(HTTPException) as e:
            server.update_transcript(NAME, {"title": "B"})
        self.assertEqual(e.exception.status_code, 409)

    def test_recording_file_is_protected(self):
        make_file()
        server.session = types.SimpleNamespace(file=NAME)
        for action in (lambda: server.delete_transcript(NAME),
                       lambda: server.update_transcript(NAME, {"title": "x"}),
                       lambda: server.edit_transcript(NAME, {"text": "x"})):
            with self.assertRaises(HTTPException) as e:
                action()
            self.assertEqual(e.exception.status_code, 409)

    def test_bad_names_are_rejected(self):
        for name in ("../server.py", "notes.md", "a/b.txt", "", ".trash"):
            with self.assertRaises(HTTPException):
                server.transcript_path(name)

    def test_edit_keeps_the_first_version(self):
        make_file()
        server.edit_transcript(NAME, {"text": "first edit"})
        server.edit_transcript(NAME, {"text": "second edit"})
        self.assertIn("Hello there.", read(os.path.join(server.ORIGINALS_DIR, NAME)))
        self.assertEqual(read(os.path.join(T, NAME)), "second edit")

    def test_search_finds_text_and_time(self):
        make_file()
        self.assertEqual([(r["time"], r["text"]) for r in server.search("second")], [("10:00:05", "Second line.")])
        self.assertEqual(server.search("x"), [])           # too short to search


class TrashTests(Base):
    def test_delete_moves_everything_to_trash_and_restore_brings_it_back(self):
        make_file(audio=True)
        server.delete_transcript(NAME)
        self.assertFalse(exists(T, NAME))
        self.assertTrue(exists(T, ".trash", NAME) and exists(R, ".trash", NAME[:-4] + ".ogg"))
        self.assertEqual([t["days_left"] for t in server.list_trash()], [10])
        server.restore_from_trash(NAME)
        self.assertTrue(exists(T, NAME) and exists(R, NAME[:-4] + ".ogg"))
        self.assertEqual(server.list_trash(), [])

    def test_items_older_than_ten_days_are_deleted_for_good(self):
        make_file(audio=True)
        server.delete_transcript(NAME)
        lib = server.load_library()
        lib["trash"][NAME] = (dt.datetime.now() - dt.timedelta(days=11)).isoformat()
        server.save_library(lib)
        self.assertEqual(server.list_trash(), [])
        self.assertFalse(exists(T, ".trash", NAME) or exists(R, ".trash", NAME[:-4] + ".ogg"))

    def test_empty_trash(self):
        make_file()
        server.delete_transcript(NAME)
        server.empty_trash()
        self.assertFalse(exists(T, ".trash", NAME))


class FolderTests(Base):
    def test_folders_create_move_rename_delete(self):
        make_file()
        server.create_folder({"name": "Webinars"})
        server.update_transcript(NAME, {"folder": "Webinars"})
        self.assertEqual(server.list_transcripts()["files"][0]["folder"], "Webinars")
        server.rename_folder("Webinars", {"name": "Talks"})
        self.assertEqual(server.list_transcripts()["files"][0]["folder"], "Talks")
        server.delete_folder("Talks")
        listing = server.list_transcripts()
        self.assertEqual((listing["folders"], listing["files"][0]["folder"]), ([], ""))
        self.assertTrue(exists(T, NAME))                    # deleting a folder keeps its transcripts

    def test_rename_keeps_folder(self):
        make_file()
        server.create_folder({"name": "Webinars"})
        server.update_transcript(NAME, {"folder": "Webinars"})
        new = server.update_transcript(NAME, {"title": "Renamed"})["name"]
        self.assertEqual(json.loads(read(server.LIBRARY_FILE))["files"], {new: "Webinars"})


class TextTests(unittest.TestCase):
    def test_cleanup_removes_fillers_and_repeats(self):
        self.assertEqual(server.clean_text("Um, so the the plan is, uh, ready"), "so the plan is, ready")

    def test_sort_puts_notes_in_time_order(self):
        path = os.path.join(TMP, "sort.txt")
        with open(path, "w") as f:
            f.write("Header\nAudio starts: 23:59:50\n\n[00:00:05] after midnight\n[23:59:55] >> NOTE: before\n")
        server.sort_transcript(path, "23:59:50")
        self.assertEqual(read(path).splitlines()[3:], ["[23:59:55] >> NOTE: before", "[00:00:05] after midnight"])


class PauseDetectorTests(unittest.TestCase):
    def test_short_sentences_are_grouped_into_one_chunk(self):
        sr = server.SR
        speech = (0.1 * np.sin(np.arange(sr * 4) * 0.3)).astype(np.float32)   # 4 s of "speech"
        pause = np.zeros(sr, dtype=np.float32)                                    # 1 s pause
        d = server.PauseDetector()
        chunks = []
        for _ in range(5):                       # 5 sentences of 4 s with pauses
            chunks += d.feed(speech) + d.feed(pause)
        chunks += d.flush()
        self.assertTrue(all(len(a) / sr >= server.MIN_UTTER_S or a is chunks[-1][1] for _, a in chunks))
        self.assertLess(len(chunks), 5)          # grouped, not one chunk per sentence


class SecurityTests(unittest.TestCase):
    def test_only_this_laptops_pages(self):
        self.assertTrue(server.is_local("localhost:8000", "http://localhost:8000"))
        self.assertTrue(server.is_local("127.0.0.1:8000", None))              # the Audio Bridge
        self.assertFalse(server.is_local("localhost:8000", "https://evil.example"))
        self.assertFalse(server.is_local("evil.example:8000", None))          # DNS rebinding



class MonitorTests(Base):
    def test_logs_keep_the_latest_messages_only(self):
        for i in range(server.LOGS.maxlen + 5):
            server.log(f"message {i}")
        logs = server.logs()
        self.assertEqual(len(logs), server.LOGS.maxlen)
        self.assertEqual(logs[-1]["msg"], f"message {server.LOGS.maxlen + 4}")

    def test_monitor_reports_usage_without_failing(self):
        result = server.monitor()
        for key in ("memory", "memory_limit", "cpu", "model_loaded", "busy"):
            self.assertIn(key, result)
        self.assertIsNone(result["busy"])


if __name__ == "__main__":
    unittest.main()
