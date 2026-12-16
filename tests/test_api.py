import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest

try:
    from fastapi.testclient import TestClient

    from app import main
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    main = None


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class SessionAndSearchApiTest(unittest.TestCase):
    def _client(self, port):
        return TestClient(main.app, base_url=f"http://127.0.0.1:{port}")

    def test_session_cookie_is_per_port(self):
        with self._client(8790) as c:
            r = c.get(f"/?token={main.SESSION_TOKEN}", follow_redirects=False)
            self.assertEqual(r.status_code, 303)
            self.assertIn("vs_session_8790=", r.headers["set-cookie"])
            self.assertEqual(c.get("/api/meetings").status_code, 200)
        # A cookie issued for another port (another local instance) is not accepted here
        with self._client(8799) as other:
            other.cookies.set("vs_session_8790", main.SESSION_TOKEN)
            self.assertEqual(other.get("/api/meetings").status_code, 401)

    def test_window_signs_in_without_the_token_in_an_address(self):
        with self._client(8790) as c:
            self.assertEqual(c.post("/api/session", json={"token": "wrong"}).status_code, 401)
            self.assertEqual(c.post("/api/session", content=b"not json").status_code, 401)
            self.assertEqual(c.post("/api/session", json={"token": main.SESSION_TOKEN},
                                    headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
            self.assertEqual(c.get("/api/meetings").status_code, 401)
            r = c.post("/api/session", json={"token": main.SESSION_TOKEN}, headers={"Sec-Fetch-Site": "same-origin"})
            self.assertEqual(r.status_code, 204)
            self.assertIn("vs_session_8790=", r.headers["set-cookie"])
            self.assertEqual(c.get("/api/meetings").status_code, 200)

    def test_probe_proves_the_token_without_giving_it(self):
        """The launcher asks a port whether it is our server (run.py probe_server): the answer is bound to the
        nonce and to the port the server listens on, and holds no token."""
        from app.paths import session_proof

        with self._client(8790) as c:
            self.assertEqual(c.get("/api/session/probe?n=short").status_code, 400)
            r = c.get("/api/session/probe?n=" + "a" * 32)
            self.assertEqual(r.status_code, 200)
            self.assertNotIn(main.SESSION_TOKEN, r.text)
            self.assertNotIn("set-cookie", r.headers)
            self.assertEqual(r.json()["proof"], session_proof(main.SESSION_TOKEN, "a" * 32, 8790))
            self.assertNotEqual(r.json()["proof"], session_proof(main.SESSION_TOKEN, "a" * 32, 8791))
            self.assertEqual(c.get("/api/meetings").status_code, 401)

    def test_browser_signs_in_with_a_one_time_address(self):
        """Found in the audit: the browser mode opened /?token=..., which stays in the browser's history.
        The launcher trades the token for a nonce that works once and for a minute only."""
        from unittest import mock

        with self._client(8790) as c:
            self.assertEqual(c.post("/api/session/boot", json={"token": "wrong"}).status_code, 401)
            self.assertEqual(c.post("/api/session/boot", json={"token": main.SESSION_TOKEN},
                                    headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
            boot = c.post("/api/session/boot", json={"token": main.SESSION_TOKEN}).json()["boot"]
            self.assertNotIn(main.SESSION_TOKEN, boot)
            r = c.get(f"/?boot={boot}", follow_redirects=False)
            self.assertEqual((r.status_code, r.headers["location"]), (303, "/"))
            self.assertIn("vs_session_8790=", r.headers["set-cookie"])
            self.assertEqual(c.get("/api/meetings").status_code, 200)
        with self._client(8790) as c:  # spent: the address is cleaned, no session
            r = c.get(f"/?boot={boot}", follow_redirects=False)
            self.assertEqual(r.status_code, 303)
            self.assertNotIn("set-cookie", r.headers)
            self.assertEqual(c.get("/").status_code, 401)
            late = main.issue_boot_nonce()
            with mock.patch("time.monotonic", return_value=10**9):  # past its minute
                self.assertNotIn("set-cookie", c.get(f"/?boot={late}", follow_redirects=False).headers)

    def test_requests_of_other_pages_are_refused(self):
        """Another local program's page gets the cookie sent along (same site): it is told by its headers."""
        with self._client(8790) as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            other = {"Sec-Fetch-Site": "same-site", "Origin": "http://127.0.0.1:9999"}
            self.assertEqual(c.post("/api/settings", json={"settings": {}}, headers=other).status_code, 403)
            self.assertEqual(c.get("/api/meetings", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
            self.assertEqual(c.post("/api/settings", json={"settings": {}}, headers={"Origin": "http://127.0.0.1:9999"}).status_code, 403)
            # the app's own page, a typed address, and a program without browser headers
            self.assertEqual(c.post("/api/settings", json={"settings": {}}, headers={"Sec-Fetch-Site": "same-origin"}).status_code, 200)
            self.assertEqual(c.post("/api/settings", json={"settings": {}}, headers={"Origin": "http://127.0.0.1:8790"}).status_code, 200)
            self.assertEqual(c.get("/api/meetings", headers={"Sec-Fetch-Site": "none"}).status_code, 200)
            self.assertEqual(c.get("/api/meetings").status_code, 200)
            self.assertEqual(c.get("/static/js/app.js", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 200)

    def test_every_answer_says_its_type_and_is_never_framed(self):
        with self._client(8790) as c:
            locked = c.get("/")  # the sign-in page, before the session
            self.assertEqual(locked.status_code, 401)
            c.get(f"/?token={main.SESSION_TOKEN}")
            for r in (locked, c.get("/api/meetings"), c.get("/static/js/app.js")):
                self.assertEqual(r.headers.get("x-content-type-options"), "nosniff")
                self.assertEqual(r.headers.get("x-frame-options"), "DENY")

    def test_a_mail_link_with_raw_line_breaks_or_quotes_is_refused(self):
        from unittest import mock

        with self._client(8790) as c, mock.patch("webbrowser.open") as web, mock.patch("os.startfile", create=True) as start:
            c.get(f"/?token={main.SESSION_TOKEN}")
            for bad in ('mailto:?subject=a"b', "mailto:?subject=a\r\nbcc:x@example.com", "mailto:?body=<x>"):
                self.assertEqual(c.post("/api/open-url", json={"url": bad}).status_code, 400, bad)
            self.assertEqual(c.post("/api/open-url", json={"url": "mailto:?subject=%D0%90&body=a%0Ab"}).status_code, 200)
            # a malformed address is refused, not a 500 (found in a review)
            self.assertEqual(c.post("/api/open-url", json={"url": "http://[::1"}).status_code, 400)
        self.assertEqual(web.call_count + start.call_count, 1)

    def test_a_folder_setting_with_a_control_character_is_refused(self):
        """Found in a review: a NUL in the recordings folder was saved and /api/system (read by Settings) gave 500."""
        with self._client(8790) as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            r = c.post("/api/settings", json={"settings": {"recordings_dir": "/tmp/x\u0000y"}})
            self.assertEqual(r.status_code, 400, r.text)
            self.assertEqual(c.get("/api/system").status_code, 200)
        from app.paths import DEFAULT_RECORDINGS_DIR, recordings_dir

        self.assertEqual(recordings_dir("/tmp/x\x00y"), DEFAULT_RECORDINGS_DIR)  # one saved before: the default folder

    def test_settings_the_program_writes_itself_are_not_taken_from_the_page(self):
        from app.database import get_all_settings

        with self._client(8790) as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            before = get_all_settings().get("summary_templates")
            r = c.post("/api/settings", json={"settings": {"clean_exit": "1", "summary_templates": "x", "auto_title": True}})
            self.assertEqual(r.status_code, 200)
        after = get_all_settings()
        self.assertEqual(after.get("summary_templates"), before)  # its own route checks the templates
        self.assertEqual(after.get("auto_title"), "true")

    def test_search_endpoint_and_static_revalidation(self):
        with self._client(8790) as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            m = main.create_meeting(title="Api search", filename="a.wav", media_path="a.wav")
            main.save_meeting_results(m["id"], segments=[{"id": 1, "start": 1.5, "end": 3, "speaker": "SPEAKER_00", "text": "проверка поиска"}])
            hits = c.get("/api/meetings/search", params={"q": "поиск"}).json()
            self.assertIn(m["id"], [h["meeting_id"] for h in hits])
            self.assertEqual(c.get("/static/js/app.js").headers.get("cache-control"), "no-cache")


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class TranscriptEditApiTest(unittest.TestCase):
    """PATCH of a line and of a participant, through HTTP as the page sends them."""

    def setUp(self):
        main.init_db()
        words = [{"word": " старый", "start": 0.0, "end": 0.5}, {"word": " текст", "start": 0.5, "end": 1.0}]
        m = main.create_meeting(title="Правка через API", filename="a.wav", media_path="a.wav")
        main.save_meeting_results(m["id"], segments=[{"id": 1, "start": 0.0, "end": 1.0, "speaker": "SPEAKER_00",
                                                      "text": "старый текст", "words": words}],
                                  speakers={"SPEAKER_00": {"id": "SPEAKER_00", "name": "Анна", "color": "#0A84FF"}})
        self.mid = m["id"]
        from app.database import update_meeting_progress

        update_meeting_progress(self.mid, status="completed")
        # Without "with": the app's start-up (queue restart, background loops) is not needed here
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        self.c.get(f"/?token={main.SESSION_TOKEN}")

    def test_line_text_and_speaker(self):
        url = f"/api/meetings/{self.mid}/segments/1"
        r = self.c.patch(url, json={"text": "  новый длинный текст  "})
        self.assertEqual(r.status_code, 200)
        seg = r.json()["segments"][0]
        self.assertEqual(seg["text"], "новый длинный текст")
        self.assertEqual([w["word"].strip() for w in seg["words"]], ["новый", "длинный", "текст"])  # the player follows
        self.assertEqual(self.c.patch(url, json={"text": "   "}).status_code, 400)
        self.assertEqual(self.c.patch(url, json={"speaker": "SPEAKER_99"}).status_code, 400)
        self.assertEqual(self.c.patch(f"/api/meetings/{self.mid}/segments/42", json={"text": "x"}).status_code, 404)
        self.assertEqual(self.c.patch(f"/api/meetings/999999/segments/1", json={"text": "x"}).status_code, 404)
        self.assertEqual(main.get_meeting(self.mid)["segments"][0]["text"], "новый длинный текст")

    def test_participant(self):
        url = f"/api/meetings/{self.mid}/speakers"
        r = self.c.patch(url, json={"speaker_id": "SPEAKER_00", "name": "Анна Петрова", "color": "#FF9F0A"})
        self.assertEqual(r.status_code, 200)
        spk = main.get_meeting(self.mid)["speakers"]["SPEAKER_00"]
        self.assertEqual((spk["name"], spk["color"]), ("Анна Петрова", "#FF9F0A"))
        self.assertEqual(self.c.patch(url, json={"speaker_id": "<script>", "name": "x"}).status_code, 400)
        self.assertEqual(self.c.patch(url, json={"speaker_id": "SPEAKER_00", "name": "x", "color": "red"}).status_code, 400)

    def test_a_participant_renamed_is_renamed_in_the_analysis(self):
        from app.database import merge_summaries

        merge_summaries(self.mid, {"protocol": "Задачу берёт Анна; Анне помогут."})
        r = self.c.patch(f"/api/meetings/{self.mid}/speakers", json={"speaker_id": "SPEAKER_00", "name": "Алла"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["summaries"]["protocol"], "Задачу берёт Алла; Алле помогут.")
        # «это другой человек» in the analysis: every mention and the tasks take the other name
        r = self.c.post(f"/api/meetings/{self.mid}/analysis/rename-person", json={"old": "Алла", "new": "Мария"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["summaries"]["protocol"], "Задачу берёт Мария; Марии помогут.")
        self.assertEqual(self.c.post(f"/api/meetings/{self.mid}/analysis/rename-person", json={"old": "", "new": "x"}).status_code, 400)

    def test_a_dictionary_word_is_edited(self):
        r = self.c.post("/api/dictionary", json={"term": "Верболикс", "variants": "верба ликс"})
        item = next(d for d in r.json()["items"] if d["term"] == "Верболикс")
        self.c.post("/api/dictionary", json={"term": "Фича"})
        r = self.c.patch(f"/api/dictionary/{item['id']}", json={"term": "Verbaliox", "category": "Продукт"})
        self.assertEqual(r.status_code, 200)
        d = next(x for x in self.c.get("/api/dictionary").json() if x["id"] == item["id"])
        self.assertEqual((d["term"], d["category"], d["variants"]), ("Verbaliox", "Продукт", "верба ликс"))
        self.assertEqual(self.c.patch(f"/api/dictionary/{item['id']}", json={"term": "Фича"}).status_code, 409)
        self.assertEqual(self.c.patch(f"/api/dictionary/{item['id']}", json={"term": "  "}).status_code, 400)

    def test_edits_wait_while_the_recording_is_transcribed(self):
        from unittest import mock

        with mock.patch("app.transcriber.is_transcribing", return_value=True):
            r = self.c.patch(f"/api/meetings/{self.mid}/segments/1", json={"text": "правка"})
            self.assertEqual(r.status_code, 409)
            r = self.c.patch(f"/api/meetings/{self.mid}/speakers", json={"speaker_id": "SPEAKER_00", "name": "Б"})
            self.assertEqual(r.status_code, 409)
        self.assertEqual(main.get_meeting(self.mid)["segments"][0]["text"], "старый текст")


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class StartupResumeTest(unittest.TestCase):
    """Work cut off by a restart: recognition is queued again, a dub or a link download is closed."""

    def test_interrupted_work_after_a_restart(self):
        from unittest import mock

        from app.database import delete_meeting, update_meeting_progress

        main.init_db()
        ids = {}
        for state in ("transcribing", "dubbing", "downloading", "completed"):
            m = main.create_meeting(title=f"После перезапуска {state}", filename="a.wav", media_path="a.wav")
            update_meeting_progress(m["id"], status=state)
            ids[state] = m["id"]
            # the next start of the app in another test would queue it for real
            self.addCleanup(delete_meeting, m["id"])
        with mock.patch.object(main, "enqueue_meeting_job") as enqueue:
            with TestClient(main.app, base_url="http://127.0.0.1:8790"):
                pass
        queued = {c.args[0] for c in enqueue.call_args_list}
        self.assertIn(ids["transcribing"], queued)
        self.assertNotIn(ids["completed"], queued)
        self.assertEqual(main.get_meeting(ids["dubbing"])["status"], "completed")
        self.assertEqual(main.get_meeting(ids["downloading"])["status"], "failed")


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class ConcurrentEditsTest(unittest.TestCase):
    """Edits that arrive at once (two segments, two participants) must all stay."""

    def _meeting(self):
        main.init_db()
        segs = [{"id": i, "start": i, "end": i + 1, "speaker": "SPEAKER_00", "text": f"реплика {i}"} for i in range(1, 31)]
        spk = {f"SPEAKER_0{i}": {"id": f"SPEAKER_0{i}", "name": f"Участник {i}", "color": "#0A84FF"} for i in range(4)}
        m = main.create_meeting(title="Правки сразу", filename="a.wav", media_path="a.wav")
        main.save_meeting_results(m["id"], segments=segs, speakers=spk)
        return m["id"]

    def test_segments_and_speakers_edited_at_once(self):
        from concurrent.futures import ThreadPoolExecutor

        from app.api.analysis import SegmentUpdatePayload, api_update_segment
        from app.api.library import SpeakerUpdatePayload, api_update_speaker

        mid = self._meeting()
        with ThreadPoolExecutor(16) as pool:
            jobs = [pool.submit(api_update_segment, mid, i, SegmentUpdatePayload(text=f"правка {i}")) for i in range(1, 31)]
            jobs += [pool.submit(api_update_speaker, mid, SpeakerUpdatePayload(speaker_id=f"SPEAKER_0{i}", name=f"Имя {i}"))
                     for i in range(4)]
            for j in jobs:
                j.result()
        m = main.get_meeting(mid)
        self.assertEqual([s["text"] for s in m["segments"]], [f"правка {i}" for i in range(1, 31)])
        self.assertEqual(sorted(s["name"] for s in m["speakers"].values()), [f"Имя {i}" for i in range(4)])

    def test_failed_edit_changes_nothing(self):
        from fastapi import HTTPException

        from app.api.analysis import SegmentUpdatePayload, api_update_segment

        mid = self._meeting()
        with self.assertRaises(HTTPException):
            api_update_segment(mid, 5, SegmentUpdatePayload(speaker="SPEAKER_99"))
        with self.assertRaises(HTTPException):
            api_update_segment(mid, 999, SegmentUpdatePayload(text="нет такой"))
        self.assertEqual(main.get_meeting(mid)["segments"][4]["text"], "реплика 5")
        from app.database import merge_segment_with_previous

        m = main.get_meeting(mid)
        merged = merge_segment_with_previous(mid, 2)
        self.assertEqual(merged["segments"][0]["text"], "реплика 1 реплика 2")
        self.assertEqual(len(merged["segments"]), len(m["segments"]) - 1)

    def test_merge_is_undone_while_the_line_is_unchanged(self):
        from fastapi import HTTPException

        from app.api.analysis import SegmentUpdatePayload, UnmergePayload, api_unmerge_segment, api_update_segment
        from app.database import merge_segment_with_previous

        mid = self._meeting()
        before = main.get_meeting(mid)["segments"]
        first, second = before[2], before[3]  # lines 3 and 4
        merge_segment_with_previous(mid, 4)
        back = api_unmerge_segment(mid, 3, UnmergePayload(first=first, second=second))
        self.assertEqual([s["text"] for s in back["segments"]], [s["text"] for s in before])
        self.assertEqual([s["id"] for s in back["segments"]], list(range(1, 31)))
        self.assertEqual((back["segments"][3]["start"], back["segments"][3]["end"]), (4.0, 5.0))
        # merged and then edited: «Отменить» no longer applies, nothing changes
        merge_segment_with_previous(mid, 4)
        api_update_segment(mid, 3, SegmentUpdatePayload(text="другой текст"))
        with self.assertRaises(HTTPException) as e:
            api_unmerge_segment(mid, 3, UnmergePayload(first=first, second=second))
        self.assertEqual(e.exception.status_code, 409)
        self.assertEqual(len(main.get_meeting(mid)["segments"]), 29)
        for bad in ("abc", "nan", float("inf"), -1):  # a time that is no time: refused, never stored
            with self.assertRaises(HTTPException) as e:
                api_unmerge_segment(mid, 3, UnmergePayload(first={**first, "start": bad}, second=second))
            self.assertEqual(e.exception.status_code, 400)


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class ConnectionResetFilterTest(unittest.TestCase):
    def test_only_proactor_connection_lost_resets_are_ignored(self):
        class Handle:
            def __repr__(self):
                return "<Handle _ProactorBasePipeTransport._call_connection_lost(None)>"

        self.assertTrue(main._is_proactor_connection_reset({"exception": ConnectionResetError(10054), "handle": Handle()}))
        self.assertFalse(main._is_proactor_connection_reset({"exception": ConnectionResetError(10054), "message": "other"}))
        self.assertFalse(main._is_proactor_connection_reset({"exception": ValueError(), "handle": Handle()}))


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class LibraryApiTest(unittest.TestCase):
    def _client(self):
        from unittest import mock

        # The app resumes queued recordings at start: other tests' recordings must not be processed
        patcher = mock.patch.object(main, "enqueue_meeting_job")
        patcher.start()
        self.addCleanup(patcher.stop)
        c = TestClient(main.app, base_url="http://127.0.0.1:8791")
        c.__enter__()
        c.get(f"/?token={main.SESSION_TOKEN}")
        self.addCleanup(c.__exit__, None, None, None)
        return c

    def test_recording_upload_goes_to_the_recordings_folder(self):
        c = self._client()
        r = c.post("/api/meetings/upload", files={"files": ("Запись 10-15.webm", b"webm", "audio/webm")},
                   data={"source": "recording", "title": "Созвон с командой"})
        self.assertEqual(r.status_code, 200, r.text)
        m = r.json()["created"][0]
        imp = c.post("/api/meetings/upload", files={"files": ("talk.mp4", b"mp4", "video/mp4")},
                     data={"last_modified": "1715504400000"}).json()["created"][0]
        self.assertEqual(m["title"], "Созвон с командой")
        self.assertEqual(m["source"], "recording")
        self.assertTrue(m["media_path"].startswith(str(main._recordings_dir())))
        self.assertTrue(imp["recorded_at"].startswith("2024-05-1"))
        self.assertTrue(imp["media_path"].startswith(str(main.UPLOADS_DIR)))
        folders = {f["system_key"]: f["id"] for f in c.get("/api/folders").json() if f["system_key"]}
        self.assertEqual(m["folder_id"], folders["recordings"])
        self.assertEqual(imp["folder_id"], folders["imports"])

    def test_upload_takes_media_files_only(self):
        c = self._client()
        before = len(c.get("/api/meetings").json())
        r = c.post("/api/meetings/upload", files=[("files", ("talk.opus", b"opus", "audio/ogg")),
                                                  ("files", ("tool.exe", b"MZ", "audio/mpeg"))])
        self.assertEqual(r.status_code, 400)
        self.assertEqual(len(c.get("/api/meetings").json()), before)  # nothing of the batch was stored

    def test_a_file_named_with_spaces_only_gets_a_title(self):
        # found on a PC: «  .wav» was listed with a blank title
        c = self._client()
        r = c.post("/api/meetings/upload", files={"files": ("  .wav", b"RIFF", "audio/wav")})
        self.assertEqual(r.status_code, 200, r.text)
        m = r.json()["created"][0]
        self.assertEqual(m["title"], "recording")
        self.assertTrue(m["media_path"].endswith("_recording.wav"))

    def test_a_file_without_an_extension_is_stored_with_its_real_one(self):
        # a PC check: a file without an extension was stored as «.mp4» whatever it was
        c = self._client()
        wav = b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 32
        sent = [("files", ("voice_memo", wav, "application/octet-stream")),
                ("files", ("clip", b"ID3\x04\x00\x00" + b"\x00" * 32, "application/octet-stream")),
                ("files", ("odd", b"\x00" * 40, "application/octet-stream"))]
        paths = []
        for f in sent:
            r = c.post("/api/meetings/upload", files=[f])
            self.assertEqual(r.status_code, 200, r.text)
            paths.append(r.json()["created"][0]["media_path"])
        self.assertTrue(paths[0].endswith("_voice_memo.wav"), paths)
        self.assertTrue(paths[1].endswith("_clip.mp3"), paths)
        self.assertTrue(paths[2].endswith("_odd.mp4"), paths)  # not recognized: as before, ffmpeg reads it anyway
        from pathlib import Path

        self.assertTrue(all(Path(p).is_file() for p in paths))

    def test_folder_endpoints_and_details(self):
        c = self._client()
        f = c.post("/api/folders", json={"name": "Клиенты"}).json()
        sub = c.post("/api/folders", json={"name": "Акме", "parent_id": f["id"]}).json()
        self.assertEqual(c.patch(f"/api/folders/{f['id']}", json={"parent_id": sub["id"]}).status_code, 400)
        m = main.create_meeting(title="Звонок", filename="c.wav", media_path="c.wav")
        self.assertEqual(c.patch(f"/api/meetings/{m['id']}/folder", json={"folder_id": sub["id"]}).status_code, 200)
        info = c.get(f"/api/meetings/{m['id']}/info").json()
        self.assertEqual([x["name"] for x in info["folders"]], ["Клиенты", "Акме"])
        self.assertFalse(info["media"]["exists"])
        self.assertEqual(c.delete(f"/api/folders/{f['id']}").status_code, 200)
        self.assertEqual(c.get(f"/api/meetings/{m['id']}").json()["folder_id"], sub["id"])

    def test_export_request_and_vram_system_load(self):
        c = self._client()
        m = main.create_meeting(title="Ещё обрабатывается", filename="d.wav", media_path="d.wav")
        r = c.post(f"/api/meetings/{m['id']}/export-request", json={"kind": "doc", "fmt": "docx"})
        self.assertEqual(r.status_code, 409)  # not transcribed and nothing running
        self.assertEqual(c.post(f"/api/meetings/{m['id']}/export-request", json={"kind": "bogus"}).status_code, 409)
        snap = c.get("/api/vram").json()
        self.assertIn("system", snap)
        self.assertIn("idle", snap)


if __name__ == "__main__":
    unittest.main()
