"""«Пауза» during an analysis the meeting guard sent to the queue: after «Продолжить» it is sent again (found in a
review: it waited until the next meeting ended, the recording saying «Анализ — после окончания встречи»)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import time
import unittest
from unittest import mock

try:
    from app import meeting_guard, transcriber
    from app.database import create_meeting, get_meeting, init_db, save_meeting_results, update_meeting_progress
except ImportError:  # the release CI runs without the app's packages
    transcriber = None


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class PauseDuringAnalysisTest(unittest.TestCase):
    def test_an_analysis_broken_off_by_the_pause_is_done_after_it(self):
        init_db()
        mid = create_meeting(title="Обзор", filename="a.wav", media_path="")["id"]
        save_meeting_results(mid, segments=[{"id": 0, "start": 0, "end": 5, "text": "привет", "speaker": "SPEAKER_00"}],
                             speakers={"SPEAKER_00": {"name": "Анна"}})
        update_meeting_progress(mid, status="completed", progress=100)
        meeting_guard.defer(mid)
        self.addCleanup(meeting_guard.done, mid)
        self.addCleanup(transcriber.pause_queue, False)
        calls = []

        def analysis(meeting_id, *a, **k):
            calls.append(meeting_id)
            if len(calls) == 1:
                transcriber.pause_queue(True)  # «Пауза» while it runs
                time.sleep(0.1)

        with mock.patch.object(meeting_guard, "busy", return_value=""), \
                mock.patch.object(meeting_guard, "window_hold", return_value={}), \
                mock.patch.object(meeting_guard, "_unload_models", return_value=[]), \
                mock.patch("app.llm.available", return_value=True), \
                mock.patch.object(transcriber, "_auto_analysis", side_effect=analysis), \
                mock.patch.object(transcriber, "_after_transcription", return_value=[]):
            now = time.time()
            meeting_guard.check(now)
            meeting_guard.check(now + 200)  # quiet long enough: sent to the queue
            for _ in range(50):
                if (get_meeting(mid) or {}).get("stage_text") == "Анализ — после паузы":
                    break
                time.sleep(0.1)
            self.assertEqual(get_meeting(mid)["stage_text"], "Анализ — после паузы")
            transcriber.pause_queue(False)
            for i in range(30):
                meeting_guard.check(now + 300 + i * 20)
                if len(calls) >= 2 and mid not in meeting_guard.pending():
                    break
                time.sleep(0.2)
        self.assertEqual(len(calls), 2)
        self.assertNotIn(mid, meeting_guard.pending())


if __name__ == "__main__":
    unittest.main()
