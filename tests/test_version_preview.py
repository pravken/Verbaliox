"""A version made already, read while the recording is still processed by its other models (asked by the user: two
of three models ready and not one could be opened): GET /api/meetings/{id}/transcript-versions/{model} gives it
without changing what the recording shows."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest

try:
    from fastapi.testclient import TestClient

    from app import main
    from app.database import create_meeting, get_meeting, init_db, save_transcript_version, update_meeting_progress
except ImportError:  # app dependencies are not installed
    main = None


@unittest.skipIf(main is None, "app dependencies not installed")
class VersionPreviewTest(unittest.TestCase):
    def setUp(self):
        init_db()
        self.mid = create_meeting("Планёрка", "a.m4a", "/tmp/a.m4a", language="ru")["id"]
        update_meeting_progress(self.mid, status="transcribing", progress=60)
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        self.c.cookies.set("vs_session_8790", main.SESSION_TOKEN)

    def test_a_version_is_read_while_processed_and_nothing_changes(self):
        seg = {"id": 1, "start": 0.0, "end": 2.0, "speaker": "SPEAKER_00", "text": "Добрый день, коллеги"}
        save_transcript_version(self.mid, "large-v3", {"segments": [seg], "speakers": {"SPEAKER_00": {"name": "Анна"}},
                                                       "language": "ru", "at": "2026-12-08 10:00:00"})
        before = get_meeting(self.mid)
        r = self.c.get(f"/api/meetings/{self.mid}/transcript-versions/large-v3")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["model"], "large-v3")
        self.assertEqual([s["text"] for s in body["segments"]], ["Добрый день, коллеги"])
        self.assertEqual(body["speakers"]["SPEAKER_00"]["name"], "Анна")
        after = get_meeting(self.mid)
        self.assertEqual((after["status"], after.get("transcript_model")), (before["status"], before.get("transcript_model")))

    def test_no_such_version(self):
        self.assertEqual(self.c.get(f"/api/meetings/{self.mid}/transcript-versions/gigaam-v3").status_code, 404)
        self.assertEqual(self.c.get("/api/meetings/999999/transcript-versions/large-v3").status_code, 404)


if __name__ == "__main__":
    unittest.main()
