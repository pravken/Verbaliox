"""The automatic analysis after a transcription is a row of its own in the queue (asked by the user: often only the
transcript is needed, and the analysis could not be cancelled while the transcription ran): «Отменить» on it cancels
the analysis alone, the transcript is kept, and nothing does the analysis again by itself."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import inspect
import threading
import unittest
from unittest import mock

from app import cancel_scope, meeting_guard
from app.database import (create_meeting, get_meeting, init_db, save_meeting_results, set_meeting_processing,
                          update_meeting_progress, update_settings)

try:
    from app import pending, transcriber
except ImportError:  # the release CI runs without the app's packages
    transcriber = None

SEG = [{"id": 1, "start": 0.0, "end": 3.0, "speaker": "S0", "text": "Добрый день"}]


def _wait(cond, sec=5.0):
    for _ in range(int(sec / 0.02)):
        if cond():
            return True
        threading.Event().wait(0.02)
    return cond()


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class AnalysisRowTest(unittest.TestCase):
    def setUp(self):
        init_db()
        update_settings({"auto_summary": "true", "analysis_after_meetings": "true"})
        self.busy = mock.patch.object(meeting_guard, "busy", return_value="")
        self.busy.start()
        self.addCleanup(self.busy.stop)

    def _rec(self, title="Планёрка отдела"):
        mid = create_meeting(title=title, filename="a.wav", media_path="a.wav")["id"]
        self.addCleanup(meeting_guard.unskip, mid)
        self.addCleanup(meeting_guard.done, mid)
        return mid

    def _rows(self, mid):
        return [(q["kind"], q["follows"], q["state"]) for q in transcriber.queue_snapshot() if q["id"] == mid]

    def _fake_job(self, gate, analysed, cancel_first=False):
        """A transcription that waits at `gate` (it is «transcribing»), saves its text and runs the analysis step."""

        def job(mid):
            update_meeting_progress(mid, status="transcribing", progress=40)
            gate.wait(5)
            save_meeting_results(mid, segments=SEG, speakers={"S0": {"name": "Анна"}}, language="ru")
            deferred, cancelled = transcriber._analysis_step(mid, {}, True, SEG, {}, "ru")
            analysed.append(("deferred" if deferred else "cancelled" if cancelled else "done", mid))
            update_meeting_progress(mid, status="completed", progress=100)

        return job

    def _run(self, job):
        return mock.patch.multiple(transcriber, _process_meeting_job=job, _run_pending_exports=mock.DEFAULT,
                                   release_whisper_model=mock.DEFAULT)

    def _drain(self):
        transcriber._executor.submit(lambda: None, priority=9).result(5)

    def test_a_transcription_with_analysis_is_two_rows_and_its_cancel_takes_both(self):
        a, b = self._rec("Первая"), self._rec("Вторая")
        gate, analysed = threading.Event(), []
        with self._run(self._fake_job(gate, analysed)), mock.patch.object(transcriber, "_auto_analysis"):
            transcriber.enqueue_meeting_job(a)
            self.assertTrue(_wait(lambda: get_meeting(a)["status"] == "transcribing"))
            transcriber.enqueue_meeting_job(b)
            snap = transcriber.queue_snapshot()
            # the running transcription, its analysis under it, then the next recording and its analysis
            self.assertEqual([(q["id"], q["kind"], q["follows"]) for q in snap],
                             [(a, "transcribe", False), (a, "analysis", True), (b, "transcribe", False), (b, "analysis", True)])
            self.assertEqual([q["state"] for q in snap], ["running", "waiting", "waiting", "waiting"])
            self.assertEqual(len({q["key"] for q in snap}), 4)  # each row has its own key
            # «Отменить» of the waiting transcription: both of its rows go
            self.assertTrue(transcriber.cancel_waiting(b))
            self.assertEqual(self._rows(b), [])
            self.assertEqual(get_meeting(b)["status"], "cancelled")
            gate.set()
            self._drain()
        self.assertEqual(analysed, [("done", a)])

    def test_cancelling_the_analysis_during_the_transcription_keeps_the_transcription(self):
        mid = self._rec()
        gate, analysed = threading.Event(), []
        with self._run(self._fake_job(gate, analysed)), mock.patch.object(transcriber, "_auto_analysis") as run:
            transcriber.enqueue_meeting_job(mid)
            self.assertTrue(_wait(lambda: get_meeting(mid)["status"] == "transcribing"))
            self.assertTrue(transcriber.cancel_analysis(mid))
            self.assertEqual(self._rows(mid), [("transcribe", False, "running")])  # the transcription goes on
            self.assertFalse(transcriber.cancel_analysis(mid))  # no analysis of it in the queue any more
            gate.set()
            self._drain()
        run.assert_not_called()
        self.assertEqual(analysed, [("cancelled", mid)])
        self.assertEqual(get_meeting(mid)["status"], "completed")
        self.assertTrue(meeting_guard.skipped(mid))
        self.assertNotIn(mid, meeting_guard.pending())
        self.assertFalse(transcriber.analysis_cancelled(mid))  # the job's own mark went with it

    def test_a_cancelled_analysis_does_not_come_back_by_itself(self):
        mid = self._rec()
        save_meeting_results(mid, segments=SEG, language="ru")
        update_meeting_progress(mid, status="completed", progress=100)
        meeting_guard.skip(mid)
        # a restart resumes the transcription: one row, and its analysis step does nothing
        gate, analysed = threading.Event(), []
        gate.set()
        with self._run(self._fake_job(gate, analysed)), mock.patch.object(transcriber, "_auto_analysis") as run:
            with mock.patch.object(transcriber._executor, "submit"):  # not run: only its rows are looked at
                transcriber.enqueue_meeting_job(mid)
                self.assertEqual(self._rows(mid), [("transcribe", False, "waiting")])
                with transcriber._jobs_lock:
                    transcriber._queue[:] = [q for q in transcriber._queue if q["id"] != mid]
                    transcriber._active_jobs.discard(mid)
            self.assertEqual(transcriber._analysis_step(mid, {}, True, SEG, {}, "ru"), (False, True))
        run.assert_not_called()
        # nor at the end of a meeting, nor by «Обработать всё» over all the recordings
        meeting_guard.defer(mid)
        with mock.patch.object(transcriber, "enqueue_analysis_job") as queued:
            meeting_guard._state.update(busy="", quiet_since=1.0, looked=True)
            meeting_guard.check(now=1000.0)
        queued.assert_not_called()
        self.assertNotIn(mid, meeting_guard.pending())
        self.assertNotIn(mid, pending.plan()["analyse"])
        # this recording asked for by itself (its action in the table): done as asked
        self.assertIn(mid, pending.plan([mid])["analyse"])
        # a restart during its analysis does not mark it to do later either
        from app import main

        with mock.patch.object(main, "update_meeting_progress"):
            main._interrupted_to_resume([{"id": mid, "status": "summarizing", "has_transcript": 1, "has_summary": 0}])
        self.assertNotIn(mid, meeting_guard.pending())
        # the processing chosen again for it (the dialog «Распознать заново»): its analysis follows that
        set_meeting_processing(mid, {"summary": True})
        self.assertFalse(meeting_guard.skipped(mid))

    def test_cancelling_the_analysis_while_it_runs_breaks_it_off(self):
        mid = self._rec()
        gate, analysed, seen = threading.Event(), [], {}
        began = threading.Event()

        def analysis(meeting_id, *a):
            began.set()
            _wait(lambda: cancel_scope.is_aborted())
            seen["aborted"] = cancel_scope.is_aborted()
            seen["stop"] = transcriber._analysis_stop(meeting_id)

        def after(*a, **k):
            seen["aborted_after"] = cancel_scope.is_aborted()

        gate.set()
        job = self._fake_job(gate, analysed)

        def whole(meeting_id):
            job(meeting_id)
            after()

        with self._run(whole), mock.patch.object(transcriber, "_auto_analysis", analysis):
            transcriber.enqueue_meeting_job(mid)
            self.assertTrue(began.wait(5))
            # the transcription's row is gone, the analysis runs as a row of its own
            self.assertEqual(self._rows(mid), [("analysis", True, "running")])
            self.assertTrue(transcriber.cancel_analysis(mid))
            self._drain()
        self.assertEqual(seen, {"aborted": True, "stop": True, "aborted_after": False})
        self.assertEqual(analysed, [("cancelled", mid)])
        self.assertEqual(get_meeting(mid)["status"], "completed")
        self.assertTrue(meeting_guard.skipped(mid))

    def test_cancelling_once_the_analysis_is_done_stops_only_the_steps_after_it(self):
        """Found in a review: «Отменить» on the row while the title was made after the analysis marked the finished
        analysis as cancelled by the user (meeting_guard.skip)."""
        mid = self._rec()
        gate, analysed, seen = threading.Event(), [], {}
        titling = threading.Event()
        gate.set()
        real_step = transcriber._analysis_step

        def step(*a, **k):
            out = real_step(*a, **k)
            titling.set()  # the title after it: the row is still there
            _wait(lambda: seen.get("cancelled") is not None)
            return out

        with self._run(self._fake_job(gate, analysed)), mock.patch.object(transcriber, "_auto_analysis"), \
                mock.patch.object(transcriber, "_analysis_step", step):
            transcriber.enqueue_meeting_job(mid)
            self.assertTrue(titling.wait(5))
            self.assertEqual(self._rows(mid), [("analysis", True, "running")])
            seen["cancelled"] = transcriber.cancel_analysis(mid)
            self._drain()
        self.assertTrue(seen["cancelled"])
        self.assertEqual(self._rows(mid), [])
        self.assertFalse(meeting_guard.skipped(mid))

    def test_a_meeting_still_parks_the_analysis(self):
        mid = self._rec()
        gate, analysed = threading.Event(), []
        gate.set()
        self.busy.stop()
        with mock.patch.object(meeting_guard, "busy", return_value="recording"), \
                self._run(self._fake_job(gate, analysed)), mock.patch.object(transcriber, "_auto_analysis") as run:
            transcriber.enqueue_meeting_job(mid)
            self._drain()
        self.busy.start()
        run.assert_not_called()
        self.assertEqual(analysed, [("deferred", mid)])
        self.assertIn(mid, meeting_guard.pending())  # done when the meeting is over, as a job of its own
        self.assertEqual(self._rows(mid), [])

    def test_no_analysis_row_when_the_recording_is_not_analysed(self):
        mid = self._rec()
        set_meeting_processing(mid, {"summary": False})
        with mock.patch.object(transcriber._executor, "submit"):
            transcriber.enqueue_meeting_job(mid)
            self.assertEqual(self._rows(mid), [("transcribe", False, "waiting")])
            with transcriber._jobs_lock:
                transcriber._queue[:] = [q for q in transcriber._queue if q["id"] != mid]
                transcriber._active_jobs.discard(mid)

    def test_the_analysis_runs_after_the_merge_of_the_precise_mode(self):
        src = inspect.getsource(transcriber._process_meeting_job)
        self.assertLess(src.index("_run_ensemble("), src.index("_analysis_step("))
        self.assertIn("merged_segments, speakers_meta", src[src.index("_analysis_step("):][:200])


if __name__ == "__main__":
    unittest.main()
