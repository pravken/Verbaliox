"""«Отменить» on a recording waiting in the queue takes effect at once, not when the job before it ends."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import threading
import unittest
from unittest import mock

try:
    from app import database, transcriber
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    transcriber = None


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class CancelWaitingTest(unittest.TestCase):
    def setUp(self):
        import tests

        database.init_db()
        tests.idle_queue()  # the jobs other tests left in the queue: these count on an empty one

    def test_a_queued_status_is_written_before_a_cancel_can_see_the_job(self):
        """Found in a review: the status of a job queued was written after its entry was published; a cancel in between
        wrote «cancelled» and the late write put «translating» back on a recording with no job. It is written under
        the lock the entry is added by."""
        mid = database.create_meeting("Перевод", "t.wav", "t.wav")["id"]
        database.update_meeting_progress(mid, status="completed")
        held, gate = [], threading.Event()
        real = transcriber.update_meeting_progress

        def watch(meeting_id, **kw):
            if kw.get("status") == "translating":
                held.append(transcriber._jobs_lock.locked())
            return real(meeting_id, **kw)

        with mock.patch.object(transcriber, "update_meeting_progress", watch), \
                mock.patch.dict(transcriber._SIDE_JOB_NAMES, {len: ("перевод", "Перевод отменён")}), \
                mock.patch.object(transcriber, "_run_pending_exports"):
            busy = transcriber._executor.submit(gate.wait, 5, priority=-5)
            try:
                self.assertTrue(transcriber._enqueue_side_job(mid, "translate", "en", "translating", "Перевод в очереди...", len))
                self.assertTrue(transcriber.cancel_waiting(mid))
            finally:
                gate.set()
            busy.result(5)
            transcriber._executor.submit(lambda: None, priority=9).result(5)
        self.assertEqual(held, [True])
        self.assertEqual(database.get_meeting(mid)["status"], "completed")  # given back by the cancel, not «translating»

    def test_stop_all_stops_an_analysis_still_waiting(self):
        """«Остановить и выгрузить всё» while an analysis waits: it does not load the model and run once its turn comes
        (found in a review: the runner looks at the cancel only after its work, which loaded Ollama again)."""
        mid = database.create_meeting("Ждёт анализа", "w.wav", "w.wav")["id"]
        database.update_meeting_progress(mid, status="completed", stage_text="Готово")
        gate, ran = threading.Event(), []

        def runner(meeting_id):
            ran.append(meeting_id)
            return "Анализ готов"

        with mock.patch.dict(transcriber._SIDE_JOB_NAMES, {runner: ("анализ", "Анализ отменён")}), \
                mock.patch.object(transcriber, "_run_pending_exports"):
            busy = transcriber._executor.submit(gate.wait, 5, priority=-5)
            try:
                self.assertTrue(transcriber._enqueue_side_job(mid, "analysis", "", "summarizing", "Анализ в очереди...", runner))
                self.assertEqual(transcriber.stop_all_jobs(), 1)
            finally:
                gate.set()
            busy.result(5)
            transcriber._executor.submit(lambda: None, priority=9).result(5)
        self.assertEqual(ran, [])
        m = database.get_meeting(mid)
        self.assertEqual((m["status"], m["stage_text"]), ("completed", "Анализ отменён"))

    def test_a_waiting_job_leaves_the_queue_at_once_and_never_runs(self):
        database.init_db()
        a = database.create_meeting("Первая", "a.wav", "a.wav")["id"]
        b = database.create_meeting("Вторая", "b.wav", "b.wav")["id"]
        release, ran = threading.Event(), []

        def job(mid):
            ran.append(mid)
            if mid == a:
                release.wait(5)

        with mock.patch.object(transcriber, "_process_meeting_job", job), \
                mock.patch.object(transcriber, "_run_pending_exports"), \
                mock.patch.object(transcriber, "release_whisper_model"):
            transcriber.enqueue_meeting_job(a)
            transcriber.enqueue_meeting_job(b)
            for _ in range(50):
                if ran:
                    break
                threading.Event().wait(0.05)
            self.assertFalse(transcriber.cancel_waiting(a))  # running: cancelled the usual way
            self.assertTrue(transcriber.cancel_waiting(b))
            self.assertEqual(database.get_meeting(b)["status"], "cancelled")
            self.assertFalse(transcriber.is_job_active(b))  # can be deleted or started again now
            release.set()
            transcriber._executor.submit(lambda: None).result(5)
        self.assertEqual(ran, [a])

    def test_a_job_queued_after_a_cancelled_one_of_higher_priority_runs_and_the_cancelled_does_not(self):
        # the executor takes jobs by priority: a translation (2) given after a cancelled dub (3) of the
        # same recording comes up first; it must run, and the cancelled dub must not
        database.init_db()
        a = database.create_meeting("Первая", "a.wav", "a.wav")["id"]
        b = database.create_meeting("Вторая", "b.wav", "b.wav")["id"]
        release, ran = threading.Event(), []

        def job(mid):
            ran.append(("transcribe", mid))
            release.wait(5)

        def translate(mid, lang):
            ran.append(("translate", mid))
            return "готово"

        def dub(meeting, lang, progress, check):
            ran.append(("dub", meeting["id"]))
            return {"path": "x.wav"}

        with mock.patch.object(transcriber, "_process_meeting_job", job), \
                mock.patch.object(transcriber, "_run_pending_exports"), \
                mock.patch.object(transcriber, "release_whisper_model"), \
                mock.patch.object(transcriber, "save_meeting_dub"), \
                mock.patch.object(transcriber, "clear_vram"), \
                mock.patch("app.dubbing.run_dub_job", dub):
            transcriber.enqueue_meeting_job(a)
            for _ in range(50):
                if ran:
                    break
                threading.Event().wait(0.05)
            self.assertTrue(transcriber.enqueue_dub_job(b, "en"))
            self.assertTrue(transcriber.cancel_waiting(b))
            self.assertTrue(transcriber._enqueue_side_job(b, "translate", "en", "translating", "в очереди", translate, "en"))
            release.set()
            transcriber._executor.submit(lambda: None, priority=9).result(5)
        self.assertEqual(ran, [("transcribe", a), ("translate", b)])
        self.assertFalse(transcriber.is_job_active(b))

    def test_a_cancelled_waiting_job_gives_back_the_status_the_recording_had(self):
        """Found in review: a translation or a dub of a failed recording, cancelled while it waited, made it
        «completed» (the retention setting deletes the sound of completed recordings)."""
        database.init_db()
        a = database.create_meeting("Первая", "a.wav", "a.wav")["id"]
        b = database.create_meeting("Сбой", "b.wav", "b.wav")["id"]
        database.update_meeting_progress(b, status="failed", progress=0, error_message="сбой")
        release, ran = threading.Event(), []

        def job(mid):
            ran.append(mid)
            release.wait(5)

        with mock.patch.object(transcriber, "_process_meeting_job", job), \
                mock.patch.object(transcriber, "_run_pending_exports"), \
                mock.patch.object(transcriber, "release_whisper_model"):
            transcriber.enqueue_meeting_job(a)
            for _ in range(50):
                if ran:
                    break
                threading.Event().wait(0.05)
            self.assertTrue(transcriber._enqueue_side_job(b, "translate", "en", "translating", "в очереди", lambda m, l: "", "en"))
            self.assertEqual(database.get_meeting(b)["status"], "translating")
            self.assertTrue(transcriber.cancel_waiting(b))
            self.assertEqual(database.get_meeting(b)["status"], "failed")
            release.set()
            transcriber._executor.submit(lambda: None, priority=9).result(5)


    def test_a_cancelled_run_now_does_not_outlive_the_cancel(self):
        """Found in review: «Начать сейчас» on a waiting recording and then «Отменить»: the recording queued again
        went past the meeting and the captions without being asked."""
        database.init_db()
        a = database.create_meeting("Первая", "a.wav", "a.wav")["id"]
        b = database.create_meeting("Вторая", "b.wav", "b.wav")["id"]
        release, ran = threading.Event(), []

        def job(mid):
            ran.append(mid)
            release.wait(5)

        self.addCleanup(transcriber._forced.discard, b)
        self.addCleanup(transcriber._forced_captions.discard, b)
        with mock.patch.object(transcriber, "_process_meeting_job", job), \
                mock.patch.object(transcriber, "_run_pending_exports"), \
                mock.patch.object(transcriber, "release_whisper_model"):
            transcriber.enqueue_meeting_job(a)
            for _ in range(50):
                if ran:
                    break
                threading.Event().wait(0.05)
            transcriber.enqueue_meeting_job(b)
            self.assertTrue(transcriber.run_now(b))
            self.assertIn(b, transcriber._forced)
            self.assertTrue(transcriber.cancel_waiting(b))
            self.assertNotIn(b, transcriber._forced)
            self.assertNotIn(b, transcriber._forced_captions)
            release.set()
            transcriber._executor.submit(lambda: None, priority=9).result(5)

if __name__ == "__main__":
    unittest.main()
