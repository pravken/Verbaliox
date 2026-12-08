import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import asyncio
import json
import shutil
import sqlite3
import sys
import threading
import unittest
from unittest import mock
from pathlib import Path

from app import database, events
from app import paths
from app.paths import migrate_legacy_data_dir, migrate_renamed_data_dir


class MigrationTest(unittest.TestCase):
    def setUp(self):
        self.root = tests.temp_dir(self).resolve()  # the CI runner has a short (8.3) temp path
        self.legacy = self.root / "app" / "data"
        (self.legacy / "uploads").mkdir(parents=True)
        (self.legacy / "audio").mkdir()
        (self.legacy / "uploads" / "a_call.mp4").write_bytes(b"video" * 100)
        (self.legacy / "audio" / "meeting_1.wav").write_bytes(b"wave" * 100)
        (self.legacy / ".session_token").write_text("old-token")
        conn = sqlite3.connect(self.legacy / "meetings.db")
        conn.execute("CREATE TABLE meetings (id INTEGER PRIMARY KEY, media_path TEXT, audio_path TEXT)")
        conn.execute(
            "INSERT INTO meetings VALUES (1, ?, ?)",
            (str(self.legacy / "uploads" / "a_call.mp4"), str(self.legacy / "audio" / "meeting_1.wav")),
        )
        conn.execute("INSERT INTO meetings VALUES (2, 'D:\\Calls\\external.mkv', '')")
        conn.commit()
        conn.close()
        self.target = self.root / "LocalAppData" / "Verbaliox"

    def tearDown(self):
        paths.LEGACY_CONFLICT = None
        shutil.rmtree(self.root, ignore_errors=True)

    def test_moves_files_and_rewrites_paths(self):
        self.assertTrue(migrate_legacy_data_dir(self.legacy, self.target))
        self.assertTrue((self.target / "uploads" / "a_call.mp4").is_file())
        self.assertFalse((self.target / ".session_token").exists())
        self.assertEqual(sorted(p.name for p in self.legacy.iterdir()), ["MOVED.txt"])
        conn = sqlite3.connect(self.target / "meetings.db")
        rows = dict((r[0], (r[1], r[2])) for r in conn.execute("SELECT id, media_path, audio_path FROM meetings"))
        conn.close()
        self.assertEqual(Path(rows[1][0]), self.target / "uploads" / "a_call.mp4")
        self.assertEqual(Path(rows[1][1]), self.target / "audio" / "meeting_1.wav")
        self.assertEqual(rows[2][0], r"D:\Calls\external.mkv")  # files outside data/ stay where they are
        # Second start: nothing left to migrate
        self.assertFalse(migrate_legacy_data_dir(self.legacy, self.target))

    def _target_db(self, rows):
        self.target.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.target / "meetings.db")
        conn.execute("CREATE TABLE meetings (id INTEGER PRIMARY KEY, media_path TEXT, audio_path TEXT)")
        for i in range(rows):
            conn.execute("INSERT INTO meetings VALUES (?, 'x.wav', '')", (100 + i,))
        conn.commit()
        conn.close()

    def test_never_overwrites_existing_database(self):
        self._target_db(rows=1)
        before = (self.target / "meetings.db").read_bytes()
        self.assertFalse(migrate_legacy_data_dir(self.legacy, self.target))
        self.assertTrue((self.legacy / "meetings.db").is_file())
        self.assertEqual((self.target / "meetings.db").read_bytes(), before)
        # ...but the conflict is reported so the UI can warn about the old folder
        self.assertEqual(paths.LEGACY_CONFLICT["legacy"], str(self.legacy.resolve()))
        self.assertEqual(paths.LEGACY_CONFLICT["legacy_recordings"], 2)

    def test_empty_target_database_is_backed_up_and_replaced(self):
        # e.g. the app was started once from another checkout and created an empty library
        self._target_db(rows=0)
        (self.target / "meetings.db-wal").write_bytes(b"")
        self.assertTrue(migrate_legacy_data_dir(self.legacy, self.target))
        conn = sqlite3.connect(self.target / "meetings.db")
        self.assertEqual(conn.execute("SELECT COUNT(*) FROM meetings").fetchone()[0], 2)
        conn.close()
        backups = sorted(p.name for p in self.target.glob("meetings.empty-*"))
        self.assertEqual(len(backups), 2, backups)  # .db and .db-wal
        self.assertTrue((self.target / "uploads" / "a_call.mp4").is_file())
        self.assertIsNone(paths.LEGACY_CONFLICT)


class SearchIndexTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        database.init_db()

    def _meeting(self, title, texts):
        m = database.create_meeting(title=title, filename="x.wav", media_path="x.wav")
        segs = [
            {"id": i + 1, "start": float(i * 10), "end": float(i * 10 + 5), "speaker": "SPEAKER_00", "text": t, "words": []}
            for i, t in enumerate(texts)
        ]
        database.save_meeting_results(
            m["id"], speakers={"SPEAKER_00": {"id": "SPEAKER_00", "name": "Анна"}}, segments=segs
        )
        return m["id"]

    def test_word_prefix_search_case_insensitive(self):
        mid = self._meeting("Планёрка", ["Обсудили БЮДЖЕТ на квартал", "Погода хорошая", "Бюджетный план готов"])
        res = {r["meeting_id"]: r for r in database.search_all_meetings("бюджет")}
        self.assertIn(mid, res)
        hits = res[mid]["hits"]
        self.assertEqual([h["segment_id"] for h in hits], [1, 3])
        self.assertEqual(hits[0]["speaker"], "Анна")
        # all words must match, user-typed FTS syntax is harmless
        self.assertEqual(
            [h["segment_id"] for h in {r["meeting_id"]: r for r in database.search_all_meetings('план "готов')}[mid]["hits"]],
            [3],
        )
        self.assertEqual(database.search_all_meetings('NEAR( OR *'), [])

    def test_title_match_and_index_follows_edits(self):
        mid = self._meeting("Созвон с подрядчиком", ["тест"])
        self.assertIn(mid, [r["meeting_id"] for r in database.search_all_meetings("подрядч")])
        database.save_meeting_results(mid, segments=[{"id": 1, "start": 0, "end": 1, "speaker": "SPEAKER_00", "text": "уникальнаяфраза"}])
        self.assertIn(mid, [r["meeting_id"] for r in database.search_all_meetings("уникальнаяфраза")])
        self.assertNotIn(mid, [r["meeting_id"] for r in database.search_all_meetings("тест")])
        database.delete_meeting(mid)
        self.assertEqual(database.search_all_meetings("уникальнаяфраза"), [])

    def test_mid_word_fragment_falls_back_to_substring_search(self):
        mid = self._meeting("Обед", ["Сварили борщ с капустой", "Без совпадений"])
        res = {r["meeting_id"]: r for r in database.search_all_meetings("рщ с")}
        self.assertEqual([h["segment_id"] for h in res[mid]["hits"]], [1])
        # words in any order still use the index
        res = {r["meeting_id"]: r for r in database.search_all_meetings("капуст борщ")}
        self.assertEqual([h["segment_id"] for h in res[mid]["hits"]], [1])

    def test_another_form_of_a_word_is_found(self):
        """A PC check: «сроки» did not find «По срокам нужно уточнить», «темы» did not find «вторая тема»."""
        mid = self._meeting("Формы", ["По срокам нужно уточнить", "Перейдём ко второй теме", "Отчёты готовы"])
        found = lambda q: [h["segment_id"] for h in {r["meeting_id"]: r for r in database.search_all_meetings(q)}.get(mid, {}).get("hits", [])]
        self.assertEqual(found("сроки"), [1])
        self.assertEqual(found("темы"), [2])
        self.assertEqual(found("отчёт"), [3])
        self.assertEqual(found("reports"), [])
        self.assertEqual(database._search_stem("план"), "план")  # a short word stays whole
        self.assertEqual(database._search_stem("meetings"), "meeting")
        # English: the ending only, not the word under it (a review: «notes» became «not», «cases» became «cas»)
        self.assertEqual([database._search_stem(w) for w in ("notes", "cases", "based", "series", "boxes", "tasks", "class")],
                         ["note", "case", "based", "serie", "box", "task", "class"])

    def test_the_words_of_a_query_in_lines_next_to_each_other(self):
        """A PC check: «давайте тема» did not find the recording where the two words are in replies next to each
        other; words far apart (here 90 s) do not make a hit."""
        near = self._meeting("Рядом", ["Давайте начнём", "Первая тема — бюджет", "Погода", "Погода", "Погода",
                                       "Погода", "Погода", "Погода", "Погода", "Погода", "Вторая неделя"])
        res = {r["meeting_id"]: r for r in database.search_all_meetings("давайте тема")}
        self.assertEqual([h["segment_id"] for h in res[near]["hits"]], [1, 2])
        self.assertNotIn(near, {r["meeting_id"] for r in database.search_all_meetings("давайте неделя")})

    def _index_rows(self, mid):
        conn = database.get_connection()
        try:
            fts = sorted((r[0], r[1]) for r in conn.execute(
                "SELECT segment_id, text FROM segments_fts WHERE meeting_id = ?", (mid,)))
            listed = conn.execute("SELECT count(*) FROM segments_fts_rows WHERE meeting_id = ?", (mid,)).fetchone()[0]
            return fts, listed, database._fts_rows_match(conn)
        finally:
            conn.close()

    def test_an_edit_replaces_only_its_lines_in_the_index(self):
        mid = self._meeting("Правка", ["первая строка", "вторая строка", "третья строка"])

        def change(m):
            m["segments"][1]["text"] = "исправленная строка"
            return ("segments",)

        database.edit_meeting(mid, change)
        fts, listed, match = self._index_rows(mid)
        self.assertEqual(fts, [(1, "первая строка"), (2, "исправленная строка"), (3, "третья строка")])
        self.assertEqual(listed, 3)
        self.assertTrue(match)
        self.assertEqual([h["segment_id"] for h in {r["meeting_id"]: r for r in
                          database.search_all_meetings("исправленн")}[mid]["hits"]], [2])
        self.assertNotIn(mid, [r["meeting_id"] for r in database.search_all_meetings("вторая")])
        database.clear_results(mid)
        self.assertEqual(self._index_rows(mid)[:2], ([], 0))

    def test_rowid_list_of_an_older_index_is_made_at_start(self):
        """A library indexed before segments_fts_rows existed (or by an older version) gets it listed."""
        mid = self._meeting("Старый индекс", ["слово один", "слово два"])
        conn = database.get_connection()
        conn.execute("DELETE FROM segments_fts_rows")
        conn.commit()
        conn.close()
        database.init_db()
        fts, listed, match = self._index_rows(mid)
        self.assertEqual(listed, 2)
        self.assertTrue(match)

        def change(m):
            m["segments"][0]["text"] = "другое"
            return ("segments",)

        database.edit_meeting(mid, change)
        self.assertEqual(self._index_rows(mid)[0], [(1, "другое"), (2, "слово два")])

    def test_search_does_not_wait_for_a_change_in_progress(self):
        """A search reads without the lock every change holds (with WAL), names of the hits only."""
        import threading

        mid = self._meeting("Без очереди", ["Сварили суп из чечевицы"])
        conn = database.get_connection()
        conn.close()
        if not database._wal_on:
            self.skipTest("the data folder has no WAL")
        out = []
        with database._db_lock:
            t = threading.Thread(target=lambda: out.append(database.search_all_meetings("чевиц")), daemon=True)
            t.start()
            t.join(10)
        self.assertTrue(out)
        res = {r["meeting_id"]: r for r in out[0]}
        self.assertEqual([(h["segment_id"], h["speaker"]) for h in res[mid]["hits"]], [(1, "Анна")])

    def test_hits_are_capped_per_meeting(self):
        mid = self._meeting("cap", [f"повтор {i}" for i in range(10)])
        res = {r["meeting_id"]: r for r in database.search_all_meetings("повтор")}
        self.assertEqual(len(res[mid]["hits"]), 4)


class EventBusTest(unittest.TestCase):
    def test_progress_events_are_coalesced_without_losing_status(self):
        async def scenario():
            sub = events.subscribe()
            try:
                events.publish({"type": "progress", "id": 7, "status": "transcribing", "progress": 20})
                events.publish({"type": "progress", "id": 7, "progress": 30, "stage_text": "x"})
                events.publish({"type": "list"})
                batch = await sub.next_batch(1.0)
                self.assertEqual(len(batch), 2)
                progress = next(e for e in batch if e["type"] == "progress")
                self.assertEqual(progress["status"], "transcribing")
                self.assertEqual(progress["progress"], 30)
                self.assertEqual(await sub.next_batch(0.05), [])
            finally:
                events.unsubscribe(sub)
            self.assertEqual(events.subscriber_count(), 0)

        asyncio.run(scenario())

    def test_a_new_text_of_the_same_model_is_not_checked_yet(self):
        database.init_db()
        m = database.create_meeting(title="t", filename="t.wav", media_path="t.wav")
        database.save_meeting_results(m["id"], segments=[{"id": 0, "start": 0, "end": 1, "text": "a", "speaker": "S"}],
                                      speakers={}, transcript_model="gigaam-v3")
        database.update_meeting_fields(m["id"], transcript_verified=1)
        database.stash_transcript_for(m["id"], "gigaam-v3")  # transcribed again with the same model
        self.assertFalse(database.get_meeting(m["id"])["transcript_verified"])

    def test_a_damaged_version_is_skipped_not_an_error(self):
        database.init_db()
        m = database.create_meeting(title="t", filename="t.wav", media_path="t.wav")
        database.save_meeting_results(m["id"], segments=[{"id": 0, "start": 0, "end": 1, "text": "a", "speaker": "S"}],
                                      speakers={}, transcript_model="gigaam-v3")
        database.save_transcript_version(m["id"], "large-v3", {"segments": [{"id": 0, "start": 0, "end": 1, "text": "b"}],
                                                            "speakers": {}})
        with database._db_lock:
            conn = database.get_connection()
            conn.execute("INSERT INTO transcript_versions (meeting_id, model, data) VALUES (?, ?, ?)",
                         (m["id"], "merged", "{не json"))
            conn.commit()
            conn.close()
        self.assertFalse(database.switch_transcript_version(m["id"], "merged"))
        self.assertEqual(database.get_meeting(m["id"])["transcript_model"], "gigaam-v3")  # left as it was
        # deleting the one shown: the damaged «merged» is passed over for the next good one
        self.assertTrue(database.delete_transcript_version(m["id"], "gigaam-v3"))
        got = database.get_meeting(m["id"])
        self.assertEqual(got["transcript_model"], "large-v3")
        self.assertEqual([s["text"] for s in got["segments"]], ["b"])

    def test_versions_are_listed_without_reading_them_whole(self):
        database.init_db()
        m = database.create_meeting(title="t", filename="t.wav", media_path="t.wav")
        database.save_transcript_version(m["id"], "large-v3", {"segments": [{"id": 0, "start": 0, "end": 1, "text": "a"},
                                                                         {"id": 1, "start": 1, "end": 2, "text": "b"}],
                                                            "speakers": {}, "at": "2026-11-12 10:00:00"})
        got = database.get_meeting(m["id"])["transcript_versions"]
        self.assertEqual(got, [{"model": "large-v3", "at": "2026-11-12 10:00:00", "lines": 2}])
        files = database.meeting_files(m["id"])
        self.assertEqual(files["media_path"], "t.wav")
        self.assertFalse(files["is_video"])
        self.assertIsNone(database.meeting_files(999999))

    def test_the_model_recognizing_a_recording_now_is_told(self):
        from app import app_status

        database.init_db()
        m = database.create_meeting(title="t", filename="t.wav", media_path="t.wav", model_name="auto")
        app_status.set_asr_model(m["id"], "gigaam-v3")
        try:
            self.assertEqual(database.get_meeting(m["id"])["asr_now"], "gigaam-v3")
        finally:
            app_status.set_asr_model(m["id"])
        self.assertEqual(database.get_meeting(m["id"])["asr_now"], "")

    def test_database_updates_publish_progress(self):
        async def scenario():
            database.init_db()
            m = database.create_meeting(title="t", filename="t.wav", media_path="t.wav")
            sub = events.subscribe()
            try:
                await asyncio.get_running_loop().run_in_executor(
                    None, lambda: database.update_meeting_progress(m["id"], status="transcribing", progress=150)
                )
                batch = await sub.next_batch(1.0)
                self.assertEqual(batch, [{"type": "progress", "id": m["id"], "status": "transcribing", "progress": 100}])
            finally:
                events.unsubscribe(sub)

        asyncio.run(scenario())


class RenamedDataDirTest(unittest.TestCase):
    """The data folder of the former name (VerbaScribe) becomes the Verbaliox one."""

    def setUp(self):
        self.root = tests.temp_dir(self).resolve()
        self.old = self.root / "VerbaScribe"
        self.new = self.root / "Verbaliox"
        (self.old / "uploads").mkdir(parents=True)
        (self.old / "uploads" / "call.mp4").write_bytes(b"v")
        conn = sqlite3.connect(self.old / "meetings.db")
        conn.execute("CREATE TABLE meetings (id INTEGER PRIMARY KEY, media_path TEXT, dubs_json TEXT, n INTEGER, user_notes TEXT)")
        conn.execute("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)")
        conn.execute("CREATE VIRTUAL TABLE seg_fts USING fts5(text)")
        conn.execute("INSERT INTO seg_fts VALUES (?)", (str(self.old / "uploads"),))
        media = str(self.old / "uploads" / "call.mp4")
        self.note = f"files were in {self.old / 'uploads'} before"
        conn.execute("INSERT INTO meetings VALUES (1, ?, ?, 5, ?)", (media, json.dumps([{"path": media}]), self.note))
        conn.execute("INSERT INTO meetings VALUES (2, ?, '[]', 5, '')", (str(self.root / "VerbaScribe2" / "x.mp4"),))
        conn.execute("INSERT INTO settings VALUES ('recordings_dir', ?)", (str(self.old),))
        conn.commit()
        conn.close()

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def _rows(self):
        conn = sqlite3.connect(self.new / "meetings.db")
        try:
            return (conn.execute("SELECT id, media_path, dubs_json FROM meetings ORDER BY id").fetchall(),
                    conn.execute("SELECT value FROM settings").fetchone()[0],
                    conn.execute("SELECT text FROM seg_fts").fetchone()[0])
        finally:
            conn.close()

    def test_renames_and_points_paths_to_the_new_folder(self):
        self.assertTrue(migrate_renamed_data_dir(self.old, self.new))
        self.assertFalse(self.old.exists())
        self.assertTrue((self.new / "uploads" / "call.mp4").is_file())
        meetings, setting, fts = self._rows()
        media = str(self.new / "uploads" / "call.mp4")
        self.assertEqual(meetings[0][1], media)
        self.assertEqual(json.loads(meetings[0][2]), [{"path": media}])
        self.assertEqual(meetings[1][1], str(self.root / "VerbaScribe2" / "x.mp4"))  # another folder stays
        self.assertEqual(setting, str(self.new))
        self.assertEqual(fts, str(self.old / "uploads"))  # the search index is not written to
        conn = sqlite3.connect(self.new / "meetings.db")
        self.assertEqual(conn.execute("SELECT user_notes FROM meetings WHERE id = 1").fetchone()[0], self.note)  # user text
        conn.close()
        self.assertFalse(migrate_renamed_data_dir(self.old, self.new))  # the second start: nothing to do

    def test_an_empty_new_folder_is_kept_aside(self):
        (self.new / "logs").mkdir(parents=True)
        self.assertTrue(migrate_renamed_data_dir(self.old, self.new))
        self.assertTrue((self.new / "uploads" / "call.mp4").is_file())
        self.assertEqual(len(list(self.root.glob("Verbaliox.before-rename-*"))), 1)

    def test_a_refused_rename_puts_the_aside_folder_back(self):
        from pathlib import Path
        from unittest import mock

        (self.new / "logs").mkdir(parents=True)
        real = Path.rename

        def refuse_old(p, dest):
            if Path(p) == self.old.resolve():
                raise PermissionError("in use")
            return real(p, dest)

        with mock.patch.object(Path, "rename", refuse_old):
            with self.assertRaises(OSError):
                migrate_renamed_data_dir(self.old, self.new)
        self.assertTrue((self.new / "logs").is_dir())
        self.assertEqual(list(self.root.glob("Verbaliox.before-rename-*")), [])

    def test_a_library_in_the_new_folder_is_never_overwritten(self):
        self.new.mkdir()
        conn = sqlite3.connect(self.new / "meetings.db")
        conn.execute("CREATE TABLE meetings (id INTEGER PRIMARY KEY)")
        conn.execute("INSERT INTO meetings VALUES (7)")
        conn.commit()
        conn.close()
        self.assertFalse(migrate_renamed_data_dir(self.old, self.new))
        self.assertTrue((self.old / "meetings.db").is_file())


if __name__ == "__main__":
    unittest.main()


class PendingDeleteTest(unittest.TestCase):
    """A file Windows keeps open (the player streams it) is deleted at the next start, not left forever."""

    def test_locked_file_is_deleted_later(self):
        from pathlib import Path
        from unittest import mock

        from app import database

        database.init_db()
        f = tests.temp_dir(self) / "open.wav"
        f.write_bytes(b"x")
        real_unlink = Path.unlink

        def locked(self, missing_ok=False):
            if self == f:
                raise PermissionError("used by another process")
            return real_unlink(self, missing_ok=missing_ok)

        with mock.patch.object(Path, "unlink", locked):
            self.assertFalse(database.delete_file(str(f)))
            self.assertEqual(database.retry_pending_deletes(), 0)  # still open
        self.assertTrue(f.exists())
        self.assertEqual(database.retry_pending_deletes(), 1)
        self.assertFalse(f.exists())
        self.assertEqual(database.retry_pending_deletes(), 0)


    def test_a_locked_source_file_deleted_with_its_recording_goes_later(self):
        """«Удалить исходный файл» of a recording that played: the file Windows keeps open was only logged and
        stayed on the disk for good (an outside review)."""
        from pathlib import Path
        from unittest import mock

        from app import database

        database.init_db()
        f = tests.temp_dir(self) / "source.m4a"
        f.write_bytes(b"x")
        m = database.create_meeting("Своя", f.name, str(f), source="local")
        real_unlink = Path.unlink

        def locked(self, missing_ok=False):
            if self == f:
                raise PermissionError("used by another process")
            return real_unlink(self, missing_ok=missing_ok)

        with mock.patch.object(Path, "unlink", locked):
            self.assertTrue(database.delete_meeting(m["id"], with_source=True))
        self.assertTrue(f.exists())
        self.assertGreaterEqual(database.retry_pending_deletes(), 1)
        self.assertFalse(f.exists())

class UploadDiskSpaceTest(unittest.TestCase):
    def test_upload_refused_without_room(self):
        from unittest import mock

        from fastapi.testclient import TestClient

        from app import main
        from app.api import library

        with TestClient(main.app, base_url="http://127.0.0.1:8790") as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            before = set(main.UPLOADS_DIR.iterdir())
            with mock.patch.object(library, "_free_bytes", return_value=100 * 1024 * 1024):
                r = c.post("/api/meetings/upload", files={"files": ("big.wav", b"x" * 1024, "audio/wav")})
            self.assertEqual(r.status_code, 507, r.text)
            self.assertEqual(set(main.UPLOADS_DIR.iterdir()), before)


class SubtitlesPathTest(unittest.TestCase):
    def test_the_source_picked_as_the_output_is_not_listed_as_a_copy(self):
        from fastapi import HTTPException

        import app.main  # noqa: F401 - the routers import their helpers from it
        from app.api import media as media_api

        database.init_db()
        video = tests.temp_dir(self) / "call.mp4"
        video.write_bytes(b"video")
        m = database.create_meeting("Видео", "call.mp4", str(video))
        database.save_meeting_results(m["id"], segments=[{"id": 1, "start": 0.0, "end": 2.0, "text": "Привет"}], language="ru")
        database.update_meeting_progress(m["id"], status="completed", progress=100)
        with mock.patch("app.video_subtitles.probe_media", return_value={"has_video": True}), \
                mock.patch.object(media_api, "_pick_export_path", return_value=str(video)), \
                self.assertRaises(HTTPException) as ctx:
            media_api.api_video_subtitles(m["id"], media_api.SubtitlesRequestPayload(ask_path=True))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertNotIn(str(video), database.get_meeting(m["id"]).get("exports") or [])


class ShutdownTest(unittest.TestCase):
    def test_work_processes_end_with_the_app(self):
        import subprocess
        import sys

        from app import shutdown

        proc = shutdown.track(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"]))
        shutdown.stop_all()
        self.assertIsNotNone(proc.wait(timeout=10))

    @unittest.skipUnless(sys.platform == "win32", "Windows jobs")
    def test_work_processes_end_even_when_the_app_is_killed(self):
        """A crash or Task Manager skips stop_all(): the job of the tracked processes ends them."""
        import ctypes
        import subprocess
        from pathlib import Path

        root = Path(__file__).resolve().parents[1]
        app_like = (
            "import os, subprocess, sys\n"
            "from app import shutdown\n"
            "child = shutdown.track(subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)']))\n"
            "print(child.pid, flush=True)\n"
            "os._exit(1)  # no stop_all(), as after a crash\n"
        )
        out = subprocess.run([sys.executable, "-c", app_like], capture_output=True, text=True, cwd=str(root), timeout=60)
        pid = int(out.stdout.split()[0])
        SYNCHRONIZE, WAIT_OBJECT_0 = 0x00100000, 0
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = ctypes.c_void_p
        h = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not h:
            return  # already gone
        try:
            self.assertEqual(kernel32.WaitForSingleObject(ctypes.c_void_p(h), 10000), WAIT_OBJECT_0, out.stderr)
        finally:
            kernel32.CloseHandle(ctypes.c_void_p(h))

    def test_background_work_keeps_the_app_open(self):
        from unittest import mock

        from app import app_status, backup, dub_setup

        with mock.patch("app.transcriber.queue_snapshot", return_value=[]):
            self.assertEqual(app_status.snapshot()["state"], "idle")
            with mock.patch.dict(dub_setup._state, {"active": True}):
                st = app_status.snapshot()
                self.assertEqual(st["state"], "busy")
                self.assertIn("Установка дубляжа", st["text"])
            with mock.patch.object(backup, "busy", 1):
                self.assertIn("Резервная копия", app_status.snapshot()["text"])


class SegmentsTableTest(unittest.TestCase):
    """The transcript is one row per line; older libraries kept it as JSON in the recording's row."""

    def _raw(self, sql, *args):
        with database._db_lock:
            conn = database.get_connection()
            rows = conn.execute(sql, args).fetchall()
            conn.commit()
            conn.close()
        return rows

    def test_transcripts_of_an_older_library_are_moved_once_and_found(self):
        import json

        database.init_db()
        m = database.create_meeting(title="Старая библиотека", filename="a.wav", media_path="a.wav")
        segs = [{"id": i, "start": i, "end": i + 1, "speaker": "SPEAKER_00", "text": f"строка {i}",
                 "words": [{"word": " строка", "start": i, "end": i + 0.5}]} for i in range(5)]
        # as an older version stored it (or a version this one replaced, after going back to it)
        self._raw("UPDATE meetings SET segments_json = ?, has_transcript = 1 WHERE id = ?", json.dumps(segs), m["id"])
        self._raw("DELETE FROM segments WHERE meeting_id = ?", m["id"])
        with database._db_lock:  # that version kept the search index of the text too
            conn = database.get_connection()
            database._reindex_segments(conn, m["id"], segs)
            conn.commit()
            conn.close()
        database.init_db()
        self.assertEqual(database.get_meeting(m["id"])["segments"], segs)
        self.assertEqual(self._raw("SELECT segments_json FROM meetings WHERE id = ?", m["id"])[0][0], "")
        self.assertEqual(len(self._raw("SELECT pos FROM segments WHERE meeting_id = ?", m["id"])), 5)
        self.assertIn(m["id"], [h["meeting_id"] for h in database.search_all_meetings("строка")])

        # written as JSON while the app runs (read as a fallback): an edit replaces it for good
        self._raw("UPDATE meetings SET segments_json = ? WHERE id = ?", json.dumps(segs[:3]), m["id"])
        self._raw("DELETE FROM segments WHERE meeting_id = ?", m["id"])
        self.assertEqual(len(database.get_meeting(m["id"])["segments"]), 3)

        def edit(meeting):
            meeting["segments"][0]["text"] = "правка"
            return ("segments",)

        database.edit_meeting(m["id"], edit)
        database.init_db()
        self.assertEqual(database.get_meeting(m["id"])["segments"][0]["text"], "правка")

        # an older version transcribed it again: its newer JSON replaces the rows at the next start
        self._raw("UPDATE meetings SET segments_json = ? WHERE id = ?", json.dumps(segs[:2]), m["id"])
        database.init_db()
        self.assertEqual(database.get_meeting(m["id"])["segments"], segs[:2])

    def test_editing_one_line_writes_one_row(self):
        database.init_db()
        m = database.create_meeting(title="Правка строки", filename="a.wav", media_path="a.wav")
        database.save_meeting_results(m["id"], segments=[{"id": i, "start": i, "end": i + 1, "text": f"t{i}"} for i in range(50)])
        writes = []
        real = database.get_connection

        def counting():
            conn = real()
            conn.set_trace_callback(lambda sql: writes.append(sql) if sql.lstrip().upper().startswith(("UPDATE SEGMENTS", "INSERT INTO SEGMENTS", "DELETE FROM SEGMENTS")) else None)  # the lines and their search index
            return conn

        def change(meeting):
            meeting["segments"][7]["text"] = "правка"
            return ("segments",)

        with mock.patch.object(database, "get_connection", side_effect=counting):
            database.edit_meeting(m["id"], change)
        # the line, and its search entry deleted and added (each with its place in segments_fts_rows); the
        # trigger that drops the kept talk time (speaker_talk) is reported again with the text of its statement
        writes = list(dict.fromkeys(writes))
        self.assertEqual(len(writes), 5, writes)
        self.assertTrue(any(w.startswith("DELETE FROM segments_fts WHERE rowid") for w in writes), writes)
        got = database.get_meeting(m["id"])["segments"]
        hits = [h for h in database.search_all_meetings("правка") if h["meeting_id"] == m["id"]]
        self.assertTrue(hits)
        self.assertFalse([h for h in database.search_all_meetings("t7") if h["meeting_id"] == m["id"]])
        self.assertEqual([s["text"] for s in got][6:9], ["t6", "правка", "t8"])

    def test_rows_go_with_clear_and_delete_and_talk_time_is_read_from_them(self):
        database.init_db()
        m = database.create_meeting(title="Удаление", filename="a.wav", media_path="a.wav")
        database.save_meeting_results(m["id"], segments=[
            {"id": 1, "start": 0, "end": 4, "speaker": "SPEAKER_00", "text": "а"},
            {"id": 2, "start": 4, "end": 5.5, "speaker": "SPEAKER_01", "text": "б"},
            {"id": 3, "start": 6, "end": 8, "speaker": "SPEAKER_00", "text": "в"}])
        self.assertEqual(database.speaker_seconds([m["id"]])[m["id"]], {"SPEAKER_00": 6.0, "SPEAKER_01": 1.5})
        database.clear_results(m["id"])
        self.assertEqual(self._raw("SELECT COUNT(*) FROM segments WHERE meeting_id = ?", m["id"])[0][0], 0)
        self.assertEqual(database.get_meeting(m["id"])["segments"], [])
        database.save_meeting_results(m["id"], segments=[{"id": 1, "start": 0, "end": 1, "text": "снова"}])
        database.delete_meeting(m["id"])
        self.assertEqual(self._raw("SELECT COUNT(*) FROM segments WHERE meeting_id = ?", m["id"])[0][0], 0)


    def test_talk_time_of_a_large_library_lets_the_database_go_between_steps(self):
        """The first reading after a start goes through every line of the library: seconds for thousands of
        recordings, and every other request (and the worker's progress) waited for all of it."""
        database.init_db()
        ids = []
        for n in range(3):
            m = database.create_meeting(title=f"Шаг {n}", filename="a.wav", media_path="a.wav")
            self.addCleanup(database.delete_meeting, m["id"])
            database.save_meeting_results(m["id"], segments=[{"id": 1, "start": 0, "end": n + 1, "speaker": "SPEAKER_00", "text": "а"}])
            ids.append(m["id"])
        holds = []
        real = database.get_connection
        me = threading.get_ident()

        def counting():
            if threading.get_ident() == me:  # a background thread of the app may open a connection meanwhile
                holds.append(database._db_lock._is_owned())
            return real()

        with mock.patch.object(database, "SPEAKER_SECONDS_STEP", 1), \
                mock.patch.object(database, "get_connection", side_effect=counting):
            talk = database.speaker_seconds(ids)
        self.assertEqual([talk[i] for i in ids], [{"SPEAKER_00": 1.0}, {"SPEAKER_00": 2.0}, {"SPEAKER_00": 3.0}])
        self.assertEqual(holds, [True, True, True])  # one hold of the lock per step, not one for all
        self.assertEqual(database.speaker_seconds(ids), talk)  # kept: read once


    def test_talk_time_is_kept_between_starts_and_any_change_of_the_lines_drops_it(self):
        """Worked out from every line of the library, the talk time took seconds after each start: it is kept in
        the database, and a change of the lines (also by another version of the app, written straight to the
        table) drops what was kept."""
        database.init_db()
        m = database.create_meeting(title="Хранение", filename="a.wav", media_path="a.wav")
        self.addCleanup(database.delete_meeting, m["id"])
        mid = m["id"]
        database.save_meeting_results(mid, segments=[{"id": 1, "start": 0, "end": 4, "speaker": "SPEAKER_00", "text": "а"}])
        self.assertEqual(database.speaker_seconds([mid])[mid], {"SPEAKER_00": 4.0})
        database._speaker_seconds_cache.clear()  # a new start
        reads = []
        real = database.get_connection

        def watching():
            conn = real()
            conn.set_trace_callback(reads.append)
            return conn

        with mock.patch.object(database, "get_connection", side_effect=watching):
            self.assertEqual(database.speaker_seconds([mid])[mid], {"SPEAKER_00": 4.0})
        self.assertFalse([q for q in reads if "FROM segments" in q], reads)  # read from what was kept
        line = json.dumps({"start": 6, "end": 7, "speaker": "SPEAKER_01"})
        for sql, args, want in (
                ("UPDATE segments SET data = json_set(data, '$.end', 6) WHERE meeting_id = ?", (mid,), {"SPEAKER_00": 6.0}),
                ("INSERT INTO segments (meeting_id, pos, data) VALUES (?, 1, ?)", (mid, line), {"SPEAKER_00": 6.0, "SPEAKER_01": 1.0}),
                ("DELETE FROM segments WHERE meeting_id = ? AND pos = 0", (mid,), {"SPEAKER_01": 1.0})):
            conn = real()
            conn.execute(sql, args)
            conn.commit()
            conn.close()
            database._speaker_seconds_cache.clear()
            self.assertEqual(database.speaker_seconds([mid])[mid], want, sql)


class TranscriptVersionsTest(unittest.TestCase):
    """Each model's transcript of a recording is kept; the dropdown above the text switches to one."""

    def setUp(self):
        database.init_db()
        m = database.create_meeting(title="Версии", filename="v.wav", media_path="v.wav")
        self.mid = m["id"]
        self.addCleanup(database.delete_meeting, self.mid)

    def _transcribe(self, model, text):
        # what the job does at its end (app/transcriber.py)
        database.stash_transcript_for(self.mid, model)
        database.save_meeting_results(self.mid, speakers={"SPEAKER_00": {"name": model, "color": "#0A84FF"}},
                                      segments=[{"id": 0, "start": 0, "end": 1, "speaker": "SPEAKER_00", "text": text}],
                                      language="ru", transcript_model=model)

    def _texts(self):
        return [s["text"] for s in database.get_meeting(self.mid)["segments"]]

    def test_another_model_keeps_the_first_transcript_with_its_edits(self):
        self._transcribe("large-v3", "текст whisper")
        database.edit_meeting(self.mid, lambda m: (m["segments"][0].update(text="правка whisper"), ["segments"])[1])
        database.save_meeting_results(self.mid, summaries={})
        with database._db_lock:
            conn = database.get_connection()
            conn.execute("UPDATE meetings SET translations_json = '{\"en\": {}}', transcript_verified = 1 WHERE id = ?", (self.mid,))
            conn.commit()
            conn.close()
        self._transcribe("gigaam-v3", "текст gigaam")
        m = database.get_meeting(self.mid)
        self.assertEqual(m["transcript_model"], "gigaam-v3")
        self.assertEqual(self._texts(), ["текст gigaam"])
        self.assertFalse(m["transcript_verified"])  # the check was of the other text
        self.assertEqual([v["model"] for v in m["transcript_versions"]], ["large-v3"])

        self.assertTrue(database.switch_transcript_version(self.mid, "large-v3"))
        m = database.get_meeting(self.mid)
        self.assertEqual(self._texts(), ["правка whisper"])
        self.assertEqual(m["speakers"]["SPEAKER_00"]["name"], "large-v3")
        self.assertTrue(m["transcript_verified"])
        self.assertEqual(m["model_name"], "large-v3")  # the next Transcribe uses it too
        self.assertEqual([v["model"] for v in m["transcript_versions"]], ["gigaam-v3"])
        # the search finds the text shown, not the one put aside
        hits = database.search_all_meetings("правка")
        self.assertTrue(any(h["meeting_id"] == self.mid for h in hits))
        self.assertFalse(any(h["meeting_id"] == self.mid for h in database.search_all_meetings("gigaam")))

    def test_the_same_model_again_replaces_its_transcript(self):
        self._transcribe("large-v3", "первый")
        self._transcribe("large-v3", "второй")
        m = database.get_meeting(self.mid)
        self.assertEqual(self._texts(), ["второй"])
        self.assertEqual(m["transcript_versions"], [])

    def test_a_model_done_again_replaces_its_stored_version(self):
        self._transcribe("large-v3", "whisper 1")
        self._transcribe("gigaam-v3", "gigaam")
        database.switch_transcript_version(self.mid, "large-v3")
        self._transcribe("gigaam-v3", "gigaam 2")
        m = database.get_meeting(self.mid)
        self.assertEqual(self._texts(), ["gigaam 2"])
        self.assertEqual([v["model"] for v in m["transcript_versions"]], ["large-v3"])

    def test_unknown_version_and_clearing(self):
        self._transcribe("large-v3", "whisper")
        self._transcribe("gigaam-v3", "gigaam")
        self.assertFalse(database.switch_transcript_version(self.mid, "parakeet-v3"))
        database.clear_results(self.mid)
        m = database.get_meeting(self.mid)
        self.assertEqual((m["segments"], m["transcript_versions"], m["transcript_model"]), ([], [], ""))

    def test_deleting_the_shown_transcript_shows_the_best_other(self):
        self._transcribe("large-v3-turbo", "turbo")
        self._transcribe("large-v3", "pro")
        self._transcribe("gigaam-v3", "gigaam")
        self.assertTrue(database.delete_transcript_version(self.mid, "gigaam-v3"))
        m = database.get_meeting(self.mid)
        self.assertEqual((m["transcript_model"], self._texts()), ("large-v3", ["pro"]))  # more accurate than Turbo
        self.assertEqual([v["model"] for v in m["transcript_versions"]], ["large-v3-turbo"])
        self.assertFalse(any(h["meeting_id"] == self.mid for h in database.search_all_meetings("gigaam")))
        # a stored one is just deleted
        self.assertTrue(database.delete_transcript_version(self.mid, "large-v3-turbo"))
        self.assertFalse(database.delete_transcript_version(self.mid, "large-v3-turbo"))
        self.assertEqual(self._texts(), ["pro"])

    def test_deleting_the_last_transcript_keeps_the_analysis(self):
        self._transcribe("large-v3", "pro")
        database.save_meeting_results(self.mid, summaries={"protocol": "итоги"})
        self.assertTrue(database.delete_transcript_version(self.mid, "large-v3"))
        m = database.get_meeting(self.mid)
        self.assertEqual((m["segments"], m["transcript_model"], m["status"]), ([], "", "cleared"))
        self.assertEqual(m["summaries"], {"protocol": "итоги"})
        self.assertFalse(m["has_transcript"])

    def test_the_merged_text_does_not_become_the_model_to_transcribe_with(self):
        self._transcribe("large-v3", "pro")
        database.stash_transcript_for(self.mid, "merged")
        database.save_meeting_results(self.mid, segments=[{"id": 0, "start": 0, "end": 1, "text": "сведённый"}], transcript_model="merged")
        database.switch_transcript_version(self.mid, "large-v3")
        database.switch_transcript_version(self.mid, "merged")
        self.assertEqual(database.get_meeting(self.mid)["model_name"], "large-v3")

    def test_a_transcript_made_before_the_versions_is_filed_under_its_model(self):
        database.save_meeting_results(self.mid, segments=[{"id": 0, "start": 0, "end": 1, "text": "старая"}])
        with database._db_lock:
            conn = database.get_connection()
            conn.execute("UPDATE meetings SET transcript_model = '', model_name = 'large-v3', status = 'completed' "
                         "WHERE id = ?", (self.mid,))
            conn.commit()
            conn.close()
        database.init_db()
        self.assertEqual(database.get_meeting(self.mid)["transcript_model"], "large-v3")


class OrphanFilesTest(unittest.TestCase):
    def test_only_old_files_of_no_recording_are_found(self):
        import os
        import time

        from app.paths import DATA_DIR

        database.init_db()
        m = database.create_meeting(title="Живая", filename="a.wav", media_path=str(DATA_DIR / "uploads" / "kept.wav"))
        old = time.time() - 3 * 86400

        def put(rel, age=old):
            p = DATA_DIR / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"x" * 100)
            os.utime(p, (age, age))
            return p

        kept = [put("uploads/kept.wav"), put(f"thumbs/{m['id']}.jpg"), put(f"audio/meeting_{m['id']}.peaks.json"),
                put("uploads/system_123.wav"), put("uploads/fresh.wav", age=time.time())]
        orphans = [put("uploads/lost.mp4"), put("thumbs/999999.jpg"), put("audio/meeting_999999.wav"),
                   put("dubs/work_meeting_999999_en/clip_1.wav")]
        self.addCleanup(lambda: [p.unlink(missing_ok=True) for p in kept])
        found = set(database.orphan_files())
        for p in orphans:
            self.assertIn(p, found)
        for p in kept:
            self.assertNotIn(p, found)

        res = database.delete_orphan_files()
        self.assertGreaterEqual(res["files"], len(orphans))
        self.assertGreaterEqual(res["bytes"], 400)
        self.assertTrue(all(p.exists() for p in kept))
        self.assertFalse(any(p.exists() for p in orphans))
        self.assertFalse((DATA_DIR / "dubs" / "work_meeting_999999_en").exists())  # its folder too


class ClearResultsTest(unittest.TestCase):
    def test_dubs_and_waiting_exports_go_with_the_results(self):
        from app.paths import DATA_DIR

        database.init_db()
        m = database.create_meeting(title="Очистка", filename="a.wav", media_path="a.wav")
        dub = DATA_DIR / "dubs" / f"{m['id']}_en.m4a"
        dub.parent.mkdir(parents=True, exist_ok=True)
        dub.write_bytes(b"x")
        database.save_meeting_dub(m["id"], {"lang": "en", "path": str(dub)})
        database.set_pending_exports(m["id"], [{"kind": "transcript", "fmt": "txt"}])
        database.clear_results(m["id"])
        after = database.get_meeting(m["id"])
        self.assertEqual(after["dubs"], [])
        self.assertEqual(after["pending_exports"], [])
        self.assertFalse(dub.exists())


class FolderSortMigrationTest(unittest.TestCase):
    def test_sorting_cut_off_is_done_at_the_next_start(self):
        """The column came (autocommit) but the sorting did not: the next start sorts."""
        database.init_db()
        m = database.create_meeting(title="Старая", filename="a.wav", media_path="a.wav")
        with database._db_lock:
            conn = database.get_connection()
            conn.execute("UPDATE meetings SET folder_id = NULL")
            conn.execute("DELETE FROM settings WHERE key = 'folders_sorted_v1'")
            conn.commit()
            conn.close()
        database.init_db()
        self.assertIsNotNone(database.get_meeting(m["id"])["folder_id"])
        # sorted once: a recording the user moves to the top level stays there
        database.set_meeting_folder(m["id"], None)
        database.init_db()
        self.assertIsNone(database.get_meeting(m["id"])["folder_id"])


class WhisperModelFilesTest(unittest.TestCase):
    def test_cut_off_download_is_not_installed_and_delete_is_whole(self):
        from app import model_manager as mm

        mid = next(iter(mm._WHISPER_REPOS))
        d = mm._whisper_model_dir(mid)
        d.mkdir(parents=True, exist_ok=True)
        (d / "model.bin").write_bytes(b"w")
        (d / "config.json").write_text("{}")
        self.assertFalse(mm.is_whisper_model_installed(mid))  # the tokenizer never came
        (d / "tokenizer.json").write_text("{}")
        self.assertTrue(mm.is_whisper_model_installed(mid))  # an older complete download
        (d / "tokenizer.json").unlink()
        (d / mm.COMPLETE_MARK).write_text("repo")
        self.assertTrue(mm.is_whisper_model_installed(mid))
        self.assertTrue(mm.delete_whisper_model(mid))
        self.assertFalse(d.exists())
        self.assertEqual(list(d.parent.glob(d.name + ".deleting-*")), [])


class ListFlagsTest(unittest.TestCase):
    def test_flags_follow_the_transcript_and_summary(self):
        database.init_db()
        m = database.create_meeting(title="Флаги", filename="a.wav", media_path="a.wav")
        flags = lambda: next((x["has_transcript"], x["has_summary"]) for x in database.list_meetings() if x["id"] == m["id"])
        self.assertEqual(flags(), (False, False))
        database.save_meeting_results(m["id"], segments=[{"id": 1, "start": 0, "end": 1, "text": "да"}])
        database.merge_summaries(m["id"], {"protocol": "# Итог"})
        self.assertEqual(flags(), (True, True))
        database.clear_results(m["id"])
        self.assertEqual(flags(), (False, False))
        # a library from before the flags: filled in once at the start
        database.save_meeting_results(m["id"], segments=[{"id": 1, "start": 0, "end": 1, "text": "да"}])
        with database._db_lock:
            conn = database.get_connection()
            conn.execute("UPDATE meetings SET has_transcript = 0")
            conn.execute("DELETE FROM settings WHERE key = 'meeting_flags_v1'")
            conn.commit()
            conn.close()
        database.init_db()
        self.assertEqual(flags(), (True, False))


class SniffMediaSuffixTest(unittest.TestCase):
    def test_the_first_bytes_name_the_format(self):
        import tempfile
        from pathlib import Path

        from app.audio_utils import sniff_media_suffix

        cases = {
            b"RIFF\x00\x00\x00\x00WAVE": ".wav", b"ID3\x04" + b"\x00" * 8: ".mp3", b"\xff\xfb\x90\x00" + b"\x00" * 8: ".mp3",
            b"\xff\xf1\x50\x80" + b"\x00" * 8: ".aac", b"fLaC" + b"\x00" * 8: ".flac", b"OggS" + b"\x00" * 24 + b"OpusHead": ".opus",
            b"OggS" + b"\x00" * 24 + b"\x01vorbis": ".ogg", b"\x00\x00\x00\x20ftypM4A " + b"\x00" * 4: ".m4a",
            b"\x00\x00\x00\x20ftypisom" + b"\x00" * 4: ".mp4", b"\x00\x00\x00\x14ftypqt  " + b"\x00" * 4: ".mov",
            b"\x1a\x45\xdf\xa3\x01\x00\x00\x00\x42\x82\x84webm": ".webm", b"\x1a\x45\xdf\xa3" + b"\x00" * 8 + b"matroska": ".mkv",
            b"\x00" * 16: "", b"ab": "",
        }
        with tempfile.TemporaryDirectory() as d:
            for i, (head, want) in enumerate(cases.items()):
                f = Path(d) / f"f{i}"
                f.write_bytes(head)
                self.assertEqual(sniff_media_suffix(f), want, head)
            self.assertEqual(sniff_media_suffix(Path(d) / "missing"), "")
