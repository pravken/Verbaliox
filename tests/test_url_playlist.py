"""A link to a playlist: every video a recording of its own, in a folder named after it; or the first
video only (app/url_import.py)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import sys
import threading
import types
import unittest
from unittest import mock

try:
    from app import url_import
    from app.database import get_folder, get_meeting, init_db
    from app.paths import UPLOADS_DIR
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    url_import = None

VIDEOS = [("https://example.com/v/1", "Первая лекция"), ("https://example.com/v/2", "Вторая лекция"),
          ("https://example.com/v/3", "Третья лекция")]


def inline_downloads():
    """The threads of app/url_import run in place; every other thread stays real. Found in the audit: a fake
    threading.Thread for the whole process broke subprocess on Windows, which reads the pipes of ffprobe
    (media_date.probe) in threads of its own and joins them."""
    fake = types.SimpleNamespace(Thread=lambda target, args=(), **kw: types.SimpleNamespace(start=lambda: target(*args)),
                                 Event=threading.Event, Lock=threading.Lock)
    return mock.patch.object(url_import, "threading", fake)


def probe_as_on_windows(path, timeout=None):
    """media_date.probe as it runs on Windows: the output of ffprobe read by a thread started and joined; no date."""
    reader = threading.Thread(target=lambda: None)
    reader.start()
    reader.join()
    return None


class FakeYDL:
    downloaded = []

    def __init__(self, opts):
        self.opts = opts

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def extract_info(self, url, download=True):
        if self.opts.get("extract_flat") and url.endswith("/playlist"):
            return {"_type": "playlist", "title": "Курс", "entries": [{"url": u, "title": t} for u, t in VIDEOS]}
        if url.endswith("/playlist"):  # downloaded as one link: yt-dlp takes playlist_items
            assert self.opts.get("playlist_items") == "1"
            url = VIDEOS[0][0]
        self.url = url
        return {"title": dict(VIDEOS)[url], "upload_date": "20260115"}

    def process_ie_result(self, info, download=True):
        FakeYDL.downloaded.append(self.url)
        name = self.opts["outtmpl"].replace("\\\\", "/").split("/")[-1].replace("%(title).80B.%(ext)s", "v.m4a")
        path = UPLOADS_DIR / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x" * 100)
        return {**info, "requested_downloads": [{"filepath": str(path)}]}


@unittest.skipIf(url_import is None, "app dependencies not installed")
class PlaylistTest(unittest.TestCase):
    def _start(self, playlist):
        FakeYDL.downloaded = []
        with mock.patch.dict(sys.modules, {"yt_dlp": types.SimpleNamespace(YoutubeDL=FakeYDL)}), \
                mock.patch.object(url_import, "ensure_package"), \
                inline_downloads(), mock.patch("app.media_date.probe", probe_as_on_windows), \
                mock.patch("app.transcriber.enqueue_meeting_job") as enq:
            m = url_import.start("https://example.com/playlist", "large-v3-turbo", "auto", 0, playlist=playlist)
        return m, enq

    def test_every_video_is_a_recording_in_the_playlist_folder(self):
        init_db()
        m, enq = self._start(True)
        self.assertEqual(FakeYDL.downloaded, [u for u, _ in VIDEOS])
        ids = [c.args[0] for c in enq.call_args_list]
        self.assertEqual(len(ids), 3)
        got = [get_meeting(i) for i in ids]
        self.assertEqual([g["title"] for g in got], [t for _, t in VIDEOS])
        self.assertEqual(len({g["folder_id"] for g in got}), 1)
        self.assertEqual(get_folder(got[0]["folder_id"])["name"], "Курс")
        self.assertEqual(ids[0], m["id"])

    def test_a_long_link_is_kept_whole_for_a_retry(self):
        """Found in a review: the link was kept cut to 300 characters, and «Повторить» downloaded the cut link (a signed
        link of a cloud storage: a 403 or another file)."""
        init_db()
        long = "https://storage.example.com/a/meeting.mp4?X-Amz-Signature=" + "a1b2c3d4" * 60
        with mock.patch.object(url_import, "threading", types.SimpleNamespace(
                Thread=lambda **kw: types.SimpleNamespace(start=lambda: None), Event=threading.Event, Lock=threading.Lock)):
            m = url_import.start(long, "large-v3-turbo", "auto", 0)
        self.assertEqual(get_meeting(m["id"])["filename"], long)
        self.assertFalse(url_import.valid_url("https://example.com/?" + "x" * url_import.MAX_URL))

    def test_without_the_choice_only_the_first_video(self):
        init_db()
        _m, enq = self._start(False)
        self.assertEqual(FakeYDL.downloaded, [VIDEOS[0][0]])
        self.assertEqual(enq.call_count, 1)

    def test_a_file_named_outside_the_download_is_not_taken(self):
        """The path in the site's answer is taken only for the file this download wrote in the uploads folder."""
        stem = "url_9_abc"
        own = UPLOADS_DIR / f"{stem}_v.m4a"
        self.assertTrue(url_import._is_own_download(own, stem))
        for other in (UPLOADS_DIR.parent / "meetings.db", UPLOADS_DIR / "url_8_x_v.m4a", UPLOADS_DIR / f"{stem}_v.exe",
                      UPLOADS_DIR / ".." / f"{stem}_v.m4a"):
            self.assertFalse(url_import._is_own_download(other, stem), other)

    def test_probe_says_how_long_it_is(self):
        with mock.patch.dict(sys.modules, {"yt_dlp": types.SimpleNamespace(YoutubeDL=FakeYDL)}), \
                mock.patch.object(url_import, "ensure_package"):
            self.assertEqual(url_import.probe("https://example.com/playlist"), {"playlist": True, "title": "Курс", "count": 3})
            self.assertFalse(url_import.probe("https://example.com/v/1")["playlist"])

    def test_deleting_one_video_leaves_the_others(self):
        init_db()
        FakeYDL.downloaded = []
        state = {}
        real_one = url_import._download_one

        def one(mid, url, stop):
            if not state:  # while the first downloads, the user deletes it and the third one
                state["ids"] = sorted(url_import._waiting)
                url_import.drop(mid)
                url_import.drop(state["ids"][-1])
            real_one(mid, url, stop)

        with mock.patch.dict(sys.modules, {"yt_dlp": types.SimpleNamespace(YoutubeDL=FakeYDL)}), \
                mock.patch.object(url_import, "ensure_package"), \
                mock.patch.object(url_import, "_download_one", one), \
                inline_downloads(), mock.patch("app.media_date.probe", probe_as_on_windows), \
                mock.patch("app.transcriber.enqueue_meeting_job") as enq:
            url_import.start("https://example.com/playlist", "large-v3-turbo", "auto", 0, playlist=True)
        self.assertEqual(FakeYDL.downloaded, [VIDEOS[1][0]])  # the second still came
        self.assertEqual(enq.call_count, 1)
        self.assertEqual(url_import._cancel, {})


if __name__ == "__main__":
    unittest.main()
