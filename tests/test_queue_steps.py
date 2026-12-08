"""«Голоса» and «Итоги» of a transcription in the queue, off or on before the step begins (asked by the user: the steps
of the card «Сейчас» chosen there): kept as the recording's processing, which the job reads when it comes to the step
(app/transcriber.set_queue_step, POST /api/queue/{id}/step)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import time
import unittest

try:
    from fastapi.testclient import TestClient

    from app import main, meeting_guard, transcriber
    from app.database import create_meeting, get_meeting, init_db, meeting_processing, update_meeting_progress
except ImportError:  # app dependencies are not installed
    transcriber = None


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class QueueStepsTest(unittest.TestCase):
    def setUp(self):
        init_db()
        self.mid = create_meeting("Планёрка", "a.m4a", "/tmp/a.m4a", language="ru")["id"]
        update_meeting_progress(self.mid, status="queued", progress=0)
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        self.c.cookies.set("vs_session_8790", main.SESSION_TOKEN)
        # a transcription waiting with its analysis after it, as enqueue_meeting_job leaves them (no worker runs them)
        with transcriber._jobs_lock:
            n = transcriber._queue_add(self.mid, "transcribe")
            transcriber._add_follow(self.mid, n)

    def tearDown(self):
        with transcriber._jobs_lock:
            transcriber._queue[:] = [q for q in transcriber._queue if q["id"] != self.mid]
            transcriber._analysis_cancelled.discard(self.mid)
        meeting_guard.unskip(self.mid)

    def _step(self, step, on):
        return self.c.post(f"/api/queue/{self.mid}/step", json={"step": step, "on": on})

    def _mine(self):
        return [q for q in transcriber.queue_snapshot() if q["id"] == self.mid]

    def _follows(self):
        return any(q.get("follows") for q in self._mine())

    def test_the_voices_are_turned_off_and_on_again_and_kept_for_the_recording(self):
        self.assertTrue(meeting_processing(self.mid)["diarization"])
        self.assertTrue(next(q for q in self._mine() if q["kind"] == "transcribe")["voices"])
        self.assertEqual(self._step("voices", False).status_code, 200)
        self.assertFalse(meeting_processing(self.mid)["diarization"])
        self.assertFalse(next(q for q in self._mine() if q["kind"] == "transcribe")["voices"])
        self.assertTrue(self._follows(), "the analysis went with the voices")
        self.assertEqual(self._step("voices", True).status_code, 200)
        self.assertTrue(meeting_processing(self.mid)["diarization"])

    def test_the_summary_turned_off_leaves_the_queue_and_comes_back_when_turned_on(self):
        self.assertEqual(self._step("summary", False).status_code, 200)
        self.assertFalse(self._follows())
        self.assertFalse(meeting_processing(self.mid)["summary"])
        self.assertTrue(transcriber.analysis_cancelled(self.mid))
        self.assertTrue(meeting_guard.skipped(self.mid))
        self.assertEqual(self._step("summary", True).status_code, 200)
        self.assertTrue(self._follows())
        self.assertTrue(meeting_processing(self.mid)["summary"])
        self.assertFalse(transcriber.analysis_cancelled(self.mid))
        self.assertFalse(meeting_guard.skipped(self.mid))
        self.assertEqual(sum(1 for q in self._mine() if q.get("follows")), 1)
        self.assertEqual(self._step("summary", True).status_code, 200)  # on twice: still one row
        self.assertEqual(sum(1 for q in self._mine() if q.get("follows")), 1)

    def test_turning_the_voices_off_keeps_a_summary_turned_off(self):
        self._step("summary", False)
        self._step("voices", False)
        self.assertTrue(meeting_guard.skipped(self.mid))
        self.assertFalse(self._follows())

    def test_a_step_begun_is_not_changed(self):
        with transcriber._jobs_lock:
            for q in transcriber._queue:
                if q["id"] == self.mid:
                    q["started_at"] = time.time()  # the transcription runs, its analysis too
        update_meeting_progress(self.mid, status="diarizing", progress=70)
        self.assertEqual(self._step("voices", False).status_code, 409)
        self.assertTrue(meeting_processing(self.mid)["diarization"])
        self.assertEqual(self._step("summary", False).status_code, 409)
        self.assertTrue(meeting_processing(self.mid)["summary"])

    def test_while_the_text_is_recognized_the_voices_can_still_be_turned_off(self):
        with transcriber._jobs_lock:
            next(q for q in transcriber._queue if q["id"] == self.mid and not q.get("follows"))["started_at"] = time.time()
        update_meeting_progress(self.mid, status="transcribing", progress=30)
        self.assertEqual(self._step("voices", False).status_code, 200)
        self.assertFalse(meeting_processing(self.mid)["diarization"])

    def test_a_recording_not_in_the_queue_or_an_unknown_step_is_refused(self):
        other = create_meeting("Другая", "b.m4a", "/tmp/b.m4a", language="ru")["id"]
        self.assertEqual(self.c.post(f"/api/queue/{other}/step", json={"step": "voices", "on": False}).status_code, 409)
        self.assertEqual(self._step("title", False).status_code, 400)


    # --- the settings of a recording waiting in the queue (POST /api/meetings/{id}/queued-settings) ---
    def _settings(self, **body):
        body = {"model_name": "large-v3-turbo", "language": "en", "num_speakers_hint": 3,
                "processing": {"diarization": False, "summary": False}, **body}
        return self.c.post(f"/api/meetings/{self.mid}/queued-settings", json=body)

    def test_the_settings_of_a_waiting_recording_are_stored_and_it_is_not_queued_again(self):
        before = [q["n"] for q in transcriber._queue if q["id"] == self.mid and not q.get("follows")]
        self.assertEqual(self._settings().status_code, 200)
        m = get_meeting(self.mid)
        self.assertEqual((m["model_name"], m["language"], m["language_choice"], m["num_speakers_hint"]),
                         ("large-v3-turbo", "en", "en", 3))
        self.assertFalse(meeting_processing(self.mid)["diarization"])
        self.assertFalse(meeting_processing(self.mid)["summary"])
        self.assertFalse(self._follows(), "«Итоги» off left the analysis in the queue")
        self.assertEqual([q["n"] for q in transcriber._queue if q["id"] == self.mid and not q.get("follows")], before)
        self.assertEqual(m["status"], "queued")
        # «Итоги» on again: its row comes back
        self.assertEqual(self._settings(processing={"diarization": True, "summary": True}).status_code, 200)
        self.assertTrue(self._follows())
        self.assertFalse(transcriber.analysis_cancelled(self.mid))

    def test_the_settings_of_a_recording_begun_are_refused(self):
        with transcriber._jobs_lock:
            next(q for q in transcriber._queue if q["id"] == self.mid and not q.get("follows"))["started_at"] = time.time()
        r = self._settings()
        self.assertEqual(r.status_code, 409)
        self.assertNotEqual(get_meeting(self.mid)["language_choice"], "en")

    def test_an_unknown_model_is_refused(self):
        self.assertEqual(self._settings(model_name="no-such-model").status_code, 400)

@unittest.skipIf(transcriber is None, "app dependencies not installed")
class QueuedSettingsPausedTest(unittest.TestCase):
    """Settings of a paused transcription (found in a review): the part recognized before the pause is not mixed
    with a new language or processing, and a job begun meanwhile writes nothing."""

    def setUp(self):
        init_db()
        self.mid = create_meeting("Синк", "a.m4a", "/tmp/a.m4a", language="ru")["id"]
        update_meeting_progress(self.mid, status="queued", progress=0)
        with transcriber._jobs_lock:
            transcriber._queue_add(self.mid, "transcribe")
        transcriber._resume[self.mid] = {"model": "large-v3-turbo", "segments": [{"start": 0, "end": 5, "text": "а"}], "until": 5.0}

    def tearDown(self):
        with transcriber._jobs_lock:
            transcriber._queue[:] = [q for q in transcriber._queue if q["id"] != self.mid]
        transcriber._resume.pop(self.mid, None)

    def test_a_changed_language_drops_the_part_before_the_pause(self):
        wrote = []
        self.assertTrue(transcriber.edit_waiting(self.mid, lambda: wrote.append(1), restart=False))
        self.assertTrue(transcriber.resumes(self.mid))  # the speakers only: it goes on from the same place
        self.assertTrue(transcriber.edit_waiting(self.mid, lambda: wrote.append(2), restart=True))
        self.assertFalse(transcriber.resumes(self.mid))
        self.assertEqual(wrote, [1, 2])

    def test_a_job_begun_writes_nothing(self):
        with transcriber._jobs_lock:
            for q in transcriber._queue:
                if q["id"] == self.mid:
                    q["started_at"] = time.time()
        wrote = []
        self.assertFalse(transcriber.edit_waiting(self.mid, lambda: wrote.append(1), restart=True))
        self.assertEqual(wrote, [])
        self.assertTrue(transcriber.resumes(self.mid))


if __name__ == "__main__":
    unittest.main()
