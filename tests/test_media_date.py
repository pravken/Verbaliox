"""The date of a recording apart from the date it was added (app/media_date.py): the time in the file's
metadata, else the file's date; where it came from is kept in recorded_from, older imports are gone through once."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from app import media_date

try:
    from fastapi.testclient import TestClient

    from app import main
    from app.api import library
    from app.database import _db_lock, create_meeting, delete_meeting, get_connection, get_meeting, init_db
except ImportError:  # app dependencies are not installed
    main = None


def _local(utc_text: str) -> str:
    dt = datetime.fromisoformat(utc_text).replace(tzinfo=timezone.utc)
    return datetime.fromtimestamp(dt.timestamp()).strftime("%Y-%m-%d %H:%M:%S")


def _fmt(**tags):
    return {"format": {"tags": tags}}


class CreationTimeTest(unittest.TestCase):
    def test_creation_time_in_utc_becomes_local(self):
        self.assertEqual(media_date.creation_time(_fmt(creation_time="2025-03-14T08:05:09.000000Z")),
                         _local("2025-03-14T08:05:09"))

    def test_quicktime_date_with_its_zone_comes_first(self):
        info = _fmt(creation_time="2025-03-14T08:05:09.000000Z", **{"com.apple.quicktime.creationdate": "2025-03-14T12:00:00+0300"})
        self.assertEqual(media_date.creation_time(info), _local("2025-03-14T09:00:00"))

    def test_tag_names_in_any_case_and_long_fractions(self):
        self.assertEqual(media_date.creation_time(_fmt(CREATION_TIME="2024-11-02T10:00:00.123456789Z")), _local("2024-11-02T10:00:00"))

    def test_date_tags_of_audio_files(self):
        self.assertEqual(media_date.creation_time(_fmt(date="2024-05-06")), "2024-05-06 12:00:00")
        self.assertEqual(media_date.creation_time(_fmt(date="20240506")), "2024-05-06 12:00:00")
        local = datetime(2024, 5, 6, 9, 30).strftime("%Y-%m-%d %H:%M:%S")
        self.assertEqual(media_date.creation_time(_fmt(date="2024-05-06T09:30:00")), local)  # no zone: local time

    def test_stream_tags_when_the_format_has_none(self):
        info = {"format": {"tags": {"encoder": "Lavf"}}, "streams": [{"tags": {"language": "rus"}},
                                                                    {"tags": {"creation_time": "2023-01-02T03:04:05Z"}}]}
        self.assertEqual(media_date.creation_time(info), _local("2023-01-02T03:04:05"))

    def test_bogus_dates_are_not_taken(self):
        for v in ("1904-01-01T00:00:00.000000Z", "1970-01-01T00:00:00Z", "2099-01-01T00:00:00Z", "2024", "вчера", "", "0000-00-00"):
            self.assertEqual(media_date.creation_time(_fmt(creation_time=v)), "", v)
        # a bogus one does not hide a good one after it
        self.assertEqual(media_date.creation_time({"format": {"tags": {"creation_time": "1970-01-01T00:00:00Z"}},
                                                   "streams": [{"tags": {"creation_time": "2022-02-02T02:02:02Z"}}]}),
                         _local("2022-02-02T02:02:02"))

    def test_nothing_in_the_file(self):
        self.assertEqual(media_date.creation_time({}), "")
        self.assertEqual(media_date.creation_time({"format": {}, "streams": [{}]}), "")

    def test_recorded_time_falls_back_to_the_file_date(self):
        with mock.patch.object(media_date, "probe", return_value="2025-01-01 10:00:00"):
            self.assertEqual(media_date.recorded_time(Path("x.mp4"), "2025-02-02 09:00:00"), ("2025-01-01 10:00:00", "meta"))
        for got in ("", None):
            with mock.patch.object(media_date, "probe", return_value=got):
                self.assertEqual(media_date.recorded_time(Path("x.mp4"), "2025-02-02 09:00:00"), ("2025-02-02 09:00:00", "file"))
                self.assertEqual(media_date.recorded_time(Path("x.mp4")), ("", "added"))

    def test_the_path_is_given_as_the_input_not_as_an_option(self):
        """A file whose name starts with «-» (a relative path) is read as a file, not taken by ffprobe for an option."""
        done = subprocess.CompletedProcess([], 0, stdout="{}", stderr="")
        with mock.patch("app.ffmpeg_manager.find_tool", return_value="ffprobe"), \
                mock.patch.object(media_date.subprocess, "run", return_value=done) as run:
            media_date.probe(Path("-report.m4a"))
        args = run.call_args.args[0]
        self.assertEqual(args[-2:], ["-i", "-report.m4a"])

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "no ffmpeg on PATH")
    def test_a_real_file_read_with_ffprobe(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "a.m4a"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "0.2",
                            "-metadata", "creation_time=2024-06-01T07:08:09Z", str(out)], check=True, timeout=60)
            self.assertEqual(media_date.probe(out), _local("2024-06-01T07:08:09"))
            plain = Path(d) / "b.wav"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "0.2",
                            "-fflags", "+bitexact", str(plain)], check=True, timeout=60)
            self.assertEqual(media_date.probe(plain), "")


@unittest.skipIf(main is None, "app dependencies not installed")
class ImportPathsTest(unittest.TestCase):
    def setUp(self):
        init_db()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = Path(self.tmp.name) / "Планёрка.mp4"
        self.src.write_bytes(b"0" * 1024)
        ts = datetime(2024, 4, 5, 6, 7, 8).timestamp()
        os.utime(self.src, (ts, ts))
        self.ids = []
        self.addCleanup(lambda: [delete_meeting(i) for i in self.ids])

    def _local_path(self, meta):
        with mock.patch.object(library, "enqueue_meeting_job"), mock.patch.object(media_date, "read_soon") as soon, \
                mock.patch.object(media_date, "probe", return_value=meta) as probe:
            out = library.api_add_local_path(library.LocalPathPayload(path=str(self.src)))
            probe.assert_not_called()  # the import answers without reading the file: listed with the file's date
            soon.assert_called_once()
            mid = out["created"][0]["id"]
            self.ids.append(mid)
            first = get_meeting(mid)
            self.assertEqual((first["recorded_at"], first["recorded_from"]), ("2024-04-05 06:07:08", ""))
            media_date.backfill_once(pause=0)  # what read_soon does a moment later
        return get_meeting(mid)

    def test_read_soon_reads_in_the_background(self):
        done = threading.Event()
        with mock.patch.object(media_date, "backfill_once", side_effect=lambda pause: done.set()):
            media_date.read_soon()
            self.assertTrue(done.wait(5))

    def test_import_by_path_takes_the_metadata(self):
        m = self._local_path("2024-04-01 10:00:00")
        self.assertEqual((m["recorded_at"], m["recorded_from"]), ("2024-04-01 10:00:00", "meta"))
        self.assertNotEqual(m["created_at"], m["recorded_at"])

    def test_import_by_path_without_metadata_takes_the_file_date(self):
        m = self._local_path("")
        self.assertEqual((m["recorded_at"], m["recorded_from"]), ("2024-04-05 06:07:08", "file"))

    def test_upload_metadata_then_browser_date(self):
        c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        c.cookies.set("vs_session_8790", main.SESSION_TOKEN)
        ms = str(int(datetime(2024, 2, 3, 4, 5, 6).timestamp() * 1000))
        for meta, want in (("2024-01-01 09:00:00", ("2024-01-01 09:00:00", "meta")), ("", ("2024-02-03 04:05:06", "file"))):
            with mock.patch.object(library, "enqueue_meeting_job"), mock.patch.object(media_date, "probe", return_value=meta):
                r = c.post("/api/meetings/upload", files={"files": ("a.mp4", b"0" * 512, "video/mp4")},
                           data={"last_modified": ms})
            self.assertEqual(r.status_code, 200, r.text)
            mid = r.json()["created"][0]["id"]
            self.ids.append(mid)
            m = get_meeting(mid)
            self.assertEqual((m["recorded_at"], m["recorded_from"]), want)
            listed = next(x for x in c.get("/api/meetings").json() if x["id"] == mid)
            self.assertEqual(listed["recorded_from"], want[1])

    def test_studio_upload_is_the_start_of_the_recording(self):
        c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        c.cookies.set("vs_session_8790", main.SESSION_TOKEN)
        with mock.patch.object(library, "enqueue_meeting_job"), mock.patch.object(media_date, "probe") as probe:
            r = c.post("/api/meetings/upload", files={"files": ("rec.webm", b"0" * 512, "audio/webm")}, data={"source": "recording"})
        probe.assert_not_called()
        mid = r.json()["created"][0]["id"]
        self.ids.append(mid)
        self.assertEqual(get_meeting(mid)["recorded_from"], "recording")

    def test_watch_folder_import(self):
        from app import watch_folder

        with mock.patch("app.main.enqueue_meeting_job"), mock.patch.object(media_date, "probe", return_value="2023-12-31 23:00:00"):
            watch_folder._add_file(self.src)
        with _db_lock:
            conn = get_connection()
            row = conn.execute("SELECT id, recorded_at, recorded_from FROM meetings ORDER BY id DESC LIMIT 1").fetchone()
            conn.close()
        self.ids.append(row["id"])
        self.assertEqual((row["recorded_at"], row["recorded_from"]), ("2023-12-31 23:00:00", "meta"))


class _WinDatetime(datetime):
    """datetime as on Windows, whose C library knows local time only from 1970 to 3000: outside them
    astimezone() of a naive time and fromtimestamp() raise OSError [Errno 22] (found by an outside review)."""

    def astimezone(self, tz=None):
        if self.tzinfo is None and not 1970 < self.year < 3001:
            raise OSError(22, "Invalid argument")
        return super().astimezone(tz)

    def timestamp(self):
        if self.tzinfo is None and not 1970 < self.year < 3001:
            raise OSError(22, "Invalid argument")
        return super().timestamp()

    @classmethod
    def fromtimestamp(cls, t, tz=None):
        if not 0 <= t <= 32536799999:
            raise OSError(22, "Invalid argument")
        return super().fromtimestamp(t, tz)


class WindowsClockTest(unittest.TestCase):
    """Dates a file can carry that Windows cannot put in local time: no date, not an error of the import."""

    def setUp(self):
        patcher = mock.patch.object(media_date, "datetime", _WinDatetime)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_placeholder_and_far_dates_are_no_date(self):
        for tag in ("date", "date_recorded", "creation_date", "com.apple.quicktime.creationdate"):
            for v in ("1970-01-01", "1904-01-01", "9999-12-31", "1970-01-01T00:00:00", "1950-06-01 10:00:00", "3500-01-01T00:00:00"):
                self.assertEqual(media_date.creation_time(_fmt(**{tag: v})), "", f"{tag}={v}")

    def test_a_good_date_after_a_bad_one_is_still_taken(self):
        info = {"format": {"tags": {"date": "1970-01-01"}}, "streams": [{"tags": {"date": "2024-05-06"}}]}
        self.assertEqual(media_date.creation_time(info), "2024-05-06 12:00:00")

    def test_probe_of_such_a_file_is_read_with_no_date(self):
        done = subprocess.CompletedProcess([], 0, stdout='{"format": {"tags": {"date": "1904-01-01"}}}', stderr="")
        with mock.patch("app.ffmpeg_manager.find_tool", return_value="ffprobe"), \
                mock.patch.object(media_date.subprocess, "run", return_value=done):
            self.assertEqual(media_date.probe(Path("x.m4a")), "")
            self.assertEqual(media_date.recorded_time(Path("x.m4a"), "2025-02-02 09:00:00"), ("2025-02-02 09:00:00", "file"))


@unittest.skipIf(main is None, "app dependencies not installed")
class BackfillTest(unittest.TestCase):
    def setUp(self):
        init_db()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ids = []
        self.addCleanup(lambda: [delete_meeting(i) for i in self.ids])

    def _old(self, name, source="import", recorded_at="2024-05-05 05:05:05", exists=True):
        """A recording as an older version stored it: recorded_from empty."""
        path = Path(self.tmp.name) / name
        if exists:
            path.write_bytes(b"0" * 64)
        m = create_meeting(name, name, str(path), source=source, recorded_at=recorded_at)
        self.ids.append(m["id"])
        with _db_lock:
            conn = get_connection()
            conn.execute("UPDATE meetings SET recorded_from = '' WHERE id = ?", (m["id"],))
            conn.commit()
            conn.close()
        return m["id"], path

    def test_backfill_reads_the_imports_once(self):
        with_meta, p1 = self._old("a.mp4")
        without, p2 = self._old("b.mp4")
        same_day, _ = self._old("c.mp4", recorded_at="")  # its date was the day it was added
        missing, _ = self._old("d.mp4", exists=False)
        studio, _ = self._old("e.webm", source="recording")
        answers = {str(p1): "2024-01-02 03:04:05", str(p2): ""}
        calls = []

        def fake(path, timeout=5.0):
            calls.append(str(path))
            return answers.get(str(path), "")

        with mock.patch.object(media_date, "probe", side_effect=fake), mock.patch("app.events.publish") as pub:
            changed = media_date.backfill_once(pause=0)
        self.assertEqual(changed, 1)
        pub.assert_called_with({"type": "list"})
        self.assertEqual({k: get_meeting(i)[k] for i in [with_meta] for k in ("recorded_at", "recorded_from")},
                         {"recorded_at": "2024-01-02 03:04:05", "recorded_from": "meta"})
        self.assertEqual((get_meeting(without)["recorded_at"], get_meeting(without)["recorded_from"]), ("2024-05-05 05:05:05", "file"))
        self.assertEqual(get_meeting(same_day)["recorded_from"], "added")
        self.assertEqual(get_meeting(missing)["recorded_from"], "")  # no media: not touched
        self.assertEqual(get_meeting(missing)["recorded_at"], "2024-05-05 05:05:05")
        self.assertEqual(get_meeting(studio)["recorded_from"], "recording")
        self.assertNotIn(str(Path(self.tmp.name) / "e.webm"), calls)  # a studio recording is not read
        # a second run (the next start) reads nothing but the one whose file is missing
        calls.clear()
        with mock.patch.object(media_date, "probe", side_effect=fake), mock.patch("app.events.publish") as pub:
            self.assertEqual(media_date.backfill_once(pause=0), 0)
        self.assertEqual(calls, [])
        pub.assert_not_called()

    def test_one_file_that_fails_does_not_stop_the_others(self):
        bad, p1 = self._old("g.mp4")
        good, p2 = self._old("h.mp4")

        def fake(path, timeout=5.0):
            if str(path) == str(p1):
                raise OSError(22, "Invalid argument")
            return "2024-01-02 03:04:05"

        with mock.patch.object(media_date, "probe", side_effect=fake), mock.patch("app.events.publish"), \
                mock.patch("traceback.print_exc"):
            media_date.backfill_once(pause=0)
        self.assertEqual(get_meeting(good)["recorded_from"], "meta")
        self.assertEqual(get_meeting(bad)["recorded_from"], "")  # read again at the next start

    def test_without_ffprobe_nothing_is_marked(self):
        mid, _ = self._old("f.mp4")
        with mock.patch.object(media_date, "probe", return_value=None), \
                mock.patch("app.ffmpeg_manager.find_tool", return_value=None):
            media_date.backfill_once(pause=0)
        self.assertEqual(get_meeting(mid)["recorded_from"], "")


if __name__ == "__main__":
    unittest.main()
