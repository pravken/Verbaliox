"""«Сведения» of a recording as its processing history (app/processing_history.py): the chain «Звук → Текст →
Голоса → Итоги» is built from what the recording keeps, the stages not done are told as such."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import json
import unittest

from app.processing_history import processing_history


def _seg(i, speaker="SPEAKER_00"):
    return {"id": i, "start": i * 2.0, "end": i * 2.0 + 1, "speaker": speaker, "text": "раз два три"}


def _stages(m):
    return {s["key"]: s for s in processing_history(m)["stages"]}


class ProcessingHistoryTest(unittest.TestCase):
    def test_a_finished_recording_passed_every_stage(self):
        m = {"status": "completed", "segments": [_seg(1), _seg(2, "SPEAKER_01")], "transcript_model": "gigaam-v3",
             "transcript_at": "2026-12-03 11:35:00", "completed_at": "2026-12-03 11:41:00", "source": "recording",
             "transcript_made_with": json.dumps({"language": "ru", "denoise": True, "loudnorm": False, "vad": True,
                                                 "diarization": True, "speakers": 0}),
             "speakers": {"SPEAKER_00": {"name": "Мария"}, "SPEAKER_01": {"name": "Участник 2"}},
             "summaries": {"protocol": "## Итоги\n- да", "tldr": "Кратко", "error": ""},
             "transcript_versions": [{"model": "gigaam-v3"}, {"model": "large-v3-turbo"}], "summary_lang": "ru"}
        st = _stages(m)
        self.assertEqual([s["key"] for s in processing_history(m)["stages"]], ["sound", "text", "voices", "summary"])
        self.assertTrue(all(s["state"] == "done" for s in st.values()), st)
        self.assertFalse(st["sound"]["facts"]["loudnorm"])  # what the text was made with, not today's settings
        self.assertTrue(st["sound"]["facts"]["denoise"])
        self.assertEqual(st["text"]["facts"]["model"], "gigaam-v3")
        self.assertEqual(st["text"]["facts"]["versions"], ["gigaam-v3", "large-v3-turbo"])
        self.assertEqual(st["text"]["facts"]["words"], 6)
        self.assertEqual(st["text"]["facts"]["language"], "ru")
        self.assertEqual(st["voices"]["facts"]["speakers"], 2)
        self.assertEqual(st["voices"]["facts"]["named"], ["Мария"])
        self.assertEqual(st["voices"]["facts"]["unnamed"], ["Участник 2"])
        self.assertEqual(st["summary"]["facts"]["sections"], ["protocol", "tldr"])
        self.assertEqual(st["summary"]["at"], "2026-12-03 11:41:00")

    def test_stages_not_done_are_not_done(self):
        m = {"status": "added", "segments": [], "speakers": {}, "summaries": {}, "processing": {"diarization": True}}
        st = _stages(m)
        self.assertEqual({k: s["state"] for k, s in st.items()}, {"sound": "todo", "text": "todo", "voices": "todo", "summary": "todo"})
        self.assertEqual(st["text"]["facts"]["model"], "")  # no model named for a text never made

    def test_without_the_split_by_voices_and_the_analysis(self):
        m = {"status": "completed", "segments": [_seg(1)], "speakers": {"SPEAKER_00": {"name": "SPEAKER_00"}},
             "summaries": {}, "processing": {"diarization": False, "summary": False}}
        st = _stages(m)
        self.assertEqual((st["text"]["state"], st["voices"]["state"], st["summary"]["state"]), ("done", "off", "off"))

    def test_the_stage_at_work_and_a_failed_analysis(self):
        m = {"status": "summarizing", "segments": [_seg(1)], "speakers": {"SPEAKER_00": {"name": "Олег"}}, "summaries": {}}
        self.assertEqual(_stages(m)["summary"]["state"], "running")
        self.assertEqual(processing_history(m)["running"], "summary")
        m = {"status": "completed", "segments": [_seg(1)], "speakers": {"SPEAKER_00": {"name": "Олег"}},
             "summaries": {"error": "Модель не ответила"}}
        self.assertEqual(_stages(m)["summary"]["state"], "failed")
        m = {"status": "failed", "segments": [], "speakers": {}, "summaries": {}}
        st = _stages(m)
        self.assertEqual((st["sound"]["state"], st["text"]["state"]), ("failed", "todo"))


try:
    from fastapi.testclient import TestClient

    from app import main
    from app.database import create_meeting, save_meeting_results
except ImportError:  # app dependencies are not installed
    main = None


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class InfoHistoryApiTest(unittest.TestCase):
    def test_info_carries_the_history(self):
        from unittest import mock

        with mock.patch.object(main, "enqueue_meeting_job"):
            c = TestClient(main.app, base_url="http://127.0.0.1:8791")
            c.__enter__()
            self.addCleanup(c.__exit__, None, None, None)
            c.get(f"/?token={main.SESSION_TOKEN}", follow_redirects=False)
            m = create_meeting(title="Планёрка", filename="p.wav", media_path="p.wav")
            save_meeting_results(m["id"], speakers={"SPEAKER_00": {"id": "SPEAKER_00", "name": "Анна", "color": "#64D2FF"}},
                                 segments=[_seg(1)], summaries={"protocol": "## Итоги\n- да"}, language="ru",
                                 transcript_model="gigaam-v3")
            info = c.get(f"/api/meetings/{m['id']}/info").json()
        st = {s["key"]: s for s in info["history"]["stages"]}
        self.assertEqual(st["text"]["facts"]["model"], "gigaam-v3")
        self.assertEqual(st["voices"]["facts"]["named"], ["Анна"])
        self.assertEqual(st["summary"]["state"], "done")


if __name__ == "__main__":
    unittest.main()
