"""Tests for the transcript library: list, rename, delete.

They run against a temporary folder, never the real transcripts.
Run inside the container:  docker compose exec meeting-companion python -m unittest discover tests
"""

import os
import tempfile
import unittest

# Point the app at empty temporary folders BEFORE importing it (it reads these on import).
TMP = tempfile.mkdtemp()
os.environ["TRANSCRIPT_DIR"] = os.path.join(TMP, "transcripts")
os.environ["MODEL_DIR"] = os.path.join(TMP, "models")

from fastapi import HTTPException  # noqa: E402

from app import server  # noqa: E402

FOLDER = os.environ["TRANSCRIPT_DIR"]


def make_file(name, lines=("[10:00:01] Hello there.", "[10:00:05] Second line.")):
    with open(os.path.join(FOLDER, name), "w", encoding="utf-8") as f:
        f.write("Meeting transcript - 11 Dec 2026, 10:00 AM\nModel: medium | Language: en | Mode: transcribe\n\n")
        f.write("\n".join(lines) + "\n")


class LibraryTests(unittest.TestCase):
    def setUp(self):
        for f in os.listdir(FOLDER):
            os.remove(os.path.join(FOLDER, f))
        server._active.clear()

    def test_list_reads_title_date_and_line_count(self):
        make_file("2026-12-11_10-00-00_Team_sync.txt")
        [item] = server.list_transcripts()
        self.assertEqual(item["title"], "Team sync")
        self.assertEqual(item["started"], "2026-12-11T10:00:00")
        self.assertEqual(item["lines"], 2)

    def test_rename_keeps_the_date(self):
        make_file("2026-12-11_10-00-00.txt")
        result = server.rename_transcript("2026-12-11_10-00-00.txt", {"title": "Quarterly review"})
        self.assertEqual(result["name"], "2026-12-11_10-00-00_Quarterly_review.txt")
        self.assertTrue(os.path.exists(os.path.join(FOLDER, result["name"])))

    def test_rename_strips_path_tricks(self):
        make_file("2026-12-11_10-00-00.txt")
        result = server.rename_transcript("2026-12-11_10-00-00.txt", {"title": "../../etc/passwd"})
        self.assertEqual(result["name"], "2026-12-11_10-00-00_etcpasswd.txt")

    def test_rename_refuses_existing_name(self):
        make_file("2026-12-11_10-00-00_A.txt")
        make_file("2026-12-11_10-00-00_B.txt")
        with self.assertRaises(HTTPException) as e:
            server.rename_transcript("2026-12-11_10-00-00_A.txt", {"title": "B"})
        self.assertEqual(e.exception.status_code, 409)

    def test_delete_removes_file(self):
        make_file("2026-12-11_10-00-00.txt")
        server.delete_transcript("2026-12-11_10-00-00.txt")
        self.assertEqual(os.listdir(FOLDER), [])

    def test_recording_file_cannot_be_renamed_or_deleted(self):
        make_file("2026-12-11_10-00-00.txt")
        server._active.add("2026-12-11_10-00-00.txt")
        for action in (lambda: server.delete_transcript("2026-12-11_10-00-00.txt"),
                       lambda: server.rename_transcript("2026-12-11_10-00-00.txt", {"title": "x"})):
            with self.assertRaises(HTTPException) as e:
                action()
            self.assertEqual(e.exception.status_code, 409)

    def test_bad_names_are_rejected(self):
        for name in ("../server.py", "notes.md", "a/b.txt", ""):
            with self.assertRaises(HTTPException):
                server.transcript_path(name)


if __name__ == "__main__":
    unittest.main()
