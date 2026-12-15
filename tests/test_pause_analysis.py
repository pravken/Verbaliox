"""«Пауза» during an analysis the meeting guard sent to the queue: after «Продолжить» it is sent again (found in a
review: it waited until the next meeting ended, the recording saying «Анализ — после окончания встречи»)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import time
import unittest
from unittest import mock

try:
    from app import meeting_guard, transcriber
    from app.database import (create_meeting, get_all_settings, get_meeting, init_db, save_meeting_results, update_meeting_progress,
                              update_settings)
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
        was = get_all_settings().get("auto_summary") or "true"
        update_settings({"auto_summary": "true"})  # another test may have left it off
        self.addCleanup(update_settings, {"auto_summary": was})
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


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class PauseBeforeTheAnalysisTest(unittest.TestCase):
    def test_a_pause_while_the_analysis_gets_ready_holds_it(self):
        """Found in a review: «Пауза» pressed while the analysis read the calendar or asked Ollama (before the guard the
        pause breaks off) let the whole analysis run through the pause."""
        init_db()
        mid = create_meeting(title="Ретро", filename="c.wav", media_path="")["id"]
        save_meeting_results(mid, segments=[{"id": 0, "start": 0, "end": 5, "text": "итоги", "speaker": "SPEAKER_00"}],
                             speakers={"SPEAKER_00": {"name": "Анна"}})
        update_meeting_progress(mid, status="completed", progress=100)
        was = get_all_settings().get("auto_summary") or "true"
        update_settings({"auto_summary": "true"})
        self.addCleanup(update_settings, {"auto_summary": was})
        meeting_guard.defer(mid)
        self.addCleanup(meeting_guard.done, mid)
        self.addCleanup(transcriber.pause_queue, False)

        def ollama_answers(*a, **k):  # «Пауза» pressed while Ollama is asked
            transcriber.pause_queue(True)
            return True

        with mock.patch.object(meeting_guard, "busy", return_value=""), \
                mock.patch("app.llm.available", side_effect=ollama_answers), \
                mock.patch.object(transcriber, "_auto_analysis") as analysis:
            said = transcriber._analysis_runner(mid)
        analysis.assert_not_called()
        self.assertEqual(said, "Анализ — после паузы")
        self.assertIn(mid, meeting_guard.pending())  # done after the pause


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class PausedJobRequeuedTest(unittest.TestCase):
    def test_nothing_takes_the_recording_while_it_goes_back_to_the_queue(self):
        """Found in a review: the job sent back by «Пауза» left the queue, let the models go (seconds), and only then
        was queued again; a section asked meanwhile took the recording and the transcription was lost."""
        init_db()
        mid = create_meeting(title="Планёрка", filename="b.wav", media_path="")["id"]
        runs, meanwhile = [], []

        def job(meeting_id):
            runs.append(meeting_id)
            if len(runs) == 1:
                raise transcriber._PausedAway()

        def models_go():  # another request comes while the models leave
            meanwhile.append(transcriber.enqueue_meeting_job(mid))

        with mock.patch.object(transcriber, "_process_meeting_job", side_effect=job), \
                mock.patch.object(transcriber, "_let_models_go", side_effect=models_go), \
                mock.patch.object(transcriber, "_run_pending_exports"):
            self.assertTrue(transcriber.enqueue_meeting_job(mid))
            for _ in range(50):
                if len(runs) >= 2 and mid not in transcriber._active_jobs:
                    break
                time.sleep(0.1)
        self.assertEqual(meanwhile, [False])  # still its own: not taken
        self.assertEqual(runs, [mid, mid])    # and it went on

    def test_a_cancel_during_the_pause_is_kept(self):
        init_db()
        mid = create_meeting(title="Планёрка", filename="c.wav", media_path="")["id"]
        runs = []

        def job(meeting_id):
            runs.append(meeting_id)
            transcriber._cancel_requested.add(meeting_id)  # «Отменить» pressed as the pause came
            raise transcriber._PausedAway()

        with mock.patch.object(transcriber, "_process_meeting_job", side_effect=job), \
                mock.patch.object(transcriber, "_let_models_go"), mock.patch.object(transcriber, "_run_pending_exports"):
            transcriber.enqueue_meeting_job(mid)
            for _ in range(50):
                if mid not in transcriber._active_jobs and runs:
                    break
                time.sleep(0.1)
            time.sleep(0.3)
        self.assertEqual(runs, [mid])
        self.assertEqual(get_meeting(mid)["status"], "cancelled")


if __name__ == "__main__":
    unittest.main()
