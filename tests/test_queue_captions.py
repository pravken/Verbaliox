"""No two copies of Parakeet fp32 at once (bench-report/asr-2026-11-check.md, «Что обсудить», item 2): while live
captions recognize with a model, a transcription that would load the same files on the processor waits for their end;
with a video card it runs there at once, and «Начать сейчас» lets it go."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import functools
import threading
import time
import unittest
from unittest import mock

from app.database import create_meeting, init_db, update_meeting_fields, update_settings

try:
    from app import asr_onnx, transcriber
except ImportError:  # the release CI runs without the app's packages
    transcriber = None


def _meeting(model: str, language: str = "en") -> int:
    m = create_meeting(title="Обзор", filename="a.wav", media_path="a.wav", language=language, model_name=model)
    update_meeting_fields(m["id"], language_choice=language)
    return m["id"]


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class CaptionsHoldTest(unittest.TestCase):
    def setUp(self):
        init_db()
        update_settings({"whisper_model": "parakeet-v3", "speech_model_ru": "gigaam-v4", "language": "auto"})
        self.captions = {"parakeet-v3"}
        self.gpu = False
        for target, value in (("app.live.has_sessions", lambda: bool(self.captions)),
                              ("app.live.onnx_models_in_use", lambda: set(self.captions)),
                              ("app.onnx_gpu.gpu_for_job", lambda model: self.gpu)):
            p = mock.patch(target, side_effect=value)
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(transcriber._forced.clear)
        self.addCleanup(transcriber._forced_captions.clear)
        self.addCleanup(transcriber._held_said.__setitem__, 0, transcriber._held_said[0])
        transcriber._held_said[0] = False

    def test_parakeet_shares_its_copy_gigaam_does_not(self):
        self.assertTrue(asr_onnx.shares_live_copy("parakeet-v3"))  # both copies fp32 of the same files
        with mock.patch("app.asr_onnx._has_files", return_value=True):
            self.assertFalse(asr_onnx.shares_live_copy("gigaam-v4"))  # RNN-T int8 for both, about 0.5 GB a copy: no wait
        self.assertFalse(asr_onnx.shares_live_copy("large-v3-turbo"))

    def test_waits_while_captions_use_its_model_on_the_processor(self):
        mid = _meeting("parakeet-v3")
        self.assertTrue(transcriber.waits_for_captions(mid))
        self.gpu = True  # the video card takes it: no wait
        self.assertFalse(transcriber.waits_for_captions(mid))
        self.gpu = False
        self.captions = {"gigaam-v4"}  # Russian captions by phrases: another model
        self.assertFalse(transcriber.waits_for_captions(mid))
        self.captions = set()  # the captions ended
        self.assertFalse(transcriber.waits_for_captions(mid))

    def test_the_model_of_the_job_as_known_before_it_starts(self):
        self.assertEqual(transcriber._job_model(_meeting("gigaam-v4", "ru")), "gigaam-v4")
        self.assertEqual(transcriber._job_model(_meeting("auto", "ru")), "gigaam-v4")
        self.assertEqual(transcriber._job_model(_meeting("auto", "en")), "parakeet-v3")
        # «auto» speech: the main model hears the language first, so it is the one loaded
        self.assertEqual(transcriber._job_model(_meeting("auto", "auto")), "parakeet-v3")
        self.assertEqual(transcriber._job_model(_meeting("canary-v2")), "parakeet-v3")  # a removed model
        self.assertFalse(transcriber.waits_for_captions(_meeting("auto", "ru")))  # GigaAM: no second Parakeet

    def test_the_queue_holds_it_and_starts_it_when_the_captions_end(self):
        mid = _meeting("parakeet-v3")
        ex = transcriber._PriorityExecutor()
        ran, by_hand = threading.Event(), threading.Event()
        # the transcription as the queue holds it: functools.partial with its token
        with mock.patch("app.transcriber._run_job", side_effect=lambda *a, **k: ran.set()) as run_job:
            ex.submit(functools.partial(run_job, token=1), mid, priority=0)
            ex.submit(by_hand.set, priority=2)
            self.assertTrue(by_hand.wait(3))  # a dub or a translation goes first
            self.assertFalse(ran.wait(0.5))
            self.assertIn(mid, transcriber._captions_held)
            self.captions = set()
            ex.wake()  # live._captions_ended wakes the queue
            self.assertTrue(ran.wait(3))
        self.assertNotIn(mid, transcriber._captions_held)

    def test_a_video_card_takes_it_at_once(self):
        mid = _meeting("parakeet-v3")
        self.gpu = True
        ex = transcriber._PriorityExecutor()
        ran = threading.Event()
        with mock.patch("app.transcriber._run_job", side_effect=lambda *a, **k: ran.set()) as run_job:
            ex.submit(functools.partial(run_job, token=1), mid, priority=0)
            self.assertTrue(ran.wait(3))
        self.assertNotIn(mid, transcriber._captions_held)

    def test_run_now_lets_it_go(self):
        mid = _meeting("parakeet-v3")
        with transcriber._jobs_lock:
            transcriber._active_jobs.add(mid)
        self.addCleanup(transcriber._active_jobs.discard, mid)
        self.assertTrue(transcriber.waits_for_captions(mid))
        self.assertTrue(transcriber.run_now(mid))
        self.assertFalse(transcriber.waits_for_captions(mid))

    def test_during_a_meeting_run_now_lets_go_of_the_meeting_first(self):
        mid = _meeting("parakeet-v3")
        with transcriber._jobs_lock:
            transcriber._active_jobs.add(mid)
        self.addCleanup(transcriber._active_jobs.discard, mid)
        transcriber._held_said[0] = True  # the window says «ждёт конца встречи»
        self.assertTrue(transcriber.run_now(mid))
        self.assertIn(mid, transcriber._forced)
        self.assertTrue(transcriber.waits_for_captions(mid))  # now it says «ждёт окончания субтитров»
        self.assertTrue(transcriber.run_now(mid))
        self.assertFalse(transcriber.waits_for_captions(mid))

    def test_run_now_of_one_asked_by_hand_lets_go_of_the_captions_under_the_window(self):
        """«Фоновая обработка» holds the automatic jobs, not one asked by hand: «Начать сейчас» of the latter
        lets go of the captions it waits for (it took the window for what held it, and the job went on waiting)."""
        mid = _meeting("parakeet-v3")
        with transcriber._jobs_lock:
            transcriber._active_jobs.add(mid)
            transcriber._manual.add(mid)
        self.addCleanup(transcriber._active_jobs.discard, mid)
        self.addCleanup(transcriber._manual.discard, mid)
        transcriber._window_said[0] = "idle"
        self.addCleanup(transcriber._window_said.__setitem__, 0, "")
        self.assertTrue(transcriber.waits_for_captions(mid))
        self.assertTrue(transcriber.run_now(mid))
        self.assertFalse(transcriber.waits_for_captions(mid))

    def test_the_queue_window_says_why_it_waits(self):
        mid = _meeting("parakeet-v3")
        with transcriber._jobs_lock:
            token = transcriber._queue_add(mid, "transcribe")
        self.addCleanup(lambda: transcriber._queue.__setitem__(
            slice(None), [q for q in transcriber._queue if q.get("n") != token]))
        item = next(q for q in transcriber.queue_snapshot() if q["id"] == mid)
        self.assertEqual(item["hold"], "captions")
        self.assertFalse(item["forced"])
        self.captions = set()
        item = next(q for q in transcriber.queue_snapshot() if q["id"] == mid)
        self.assertEqual(item["hold"], "")

    def test_the_end_of_the_captions_wakes_the_queue(self):
        from app import live

        with mock.patch("app.transcriber.wake_queue") as wake, mock.patch("app.idle_unload.work_done"):
            live._captions_ended()
        wake.assert_called_once()

    def test_release_live_drops_only_the_captions_copy(self):
        with asr_onnx._lock:
            asr_onnx._loaded.update({"parakeet-v3@live": object(), "parakeet-v3": object()})
        self.addCleanup(asr_onnx.release, "parakeet-v3")
        self.assertTrue(asr_onnx.release_live("parakeet-v3"))
        self.assertEqual(asr_onnx.copies(), ["parakeet-v3"])
        self.assertFalse(asr_onnx.release_live("parakeet-v3"))


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class CaptionsIdleOutTest(unittest.TestCase):
    """A page closed or crashed during the captions: its session ends after SESSION_IDLE_SEC without audio
    (live._drop_idle), and a transcription that waited for the captions is let go at once."""

    def setUp(self):
        from types import SimpleNamespace

        from app import live

        init_db()
        update_settings({"whisper_model": "parakeet-v3", "speech_model_ru": "gigaam-v4", "language": "auto"})
        self.live = live
        self.session = SimpleNamespace(id="idle-page", onnx_model="parakeet-v3", translator=mock.Mock(),
                                       touched=time.time())
        with live._sessions_lock:
            self.assertEqual(live._sessions, {})  # no other test left a session behind
            live._sessions[self.session.id] = self.session
        self.addCleanup(lambda: live._sessions.pop(self.session.id, None))
        for target, kw in (("app.onnx_gpu.gpu_for_job", {"return_value": False}),
                           ("app.idle_unload.work_done", {})):
            p = mock.patch(target, **kw)
            p.start()
            self.addCleanup(p.stop)
        self.wake = mock.patch("app.transcriber.wake_queue").start()
        self.addCleanup(mock.patch.stopall)

    def test_the_hold_ends_with_the_session_that_idled_out(self):
        mid = _meeting("parakeet-v3")
        self.assertTrue(transcriber.waits_for_captions(mid))  # the page still sends audio
        self.wake.assert_not_called()
        self.session.touched -= self.live.SESSION_IDLE_SEC + 1  # and then nothing for two minutes
        self.assertFalse(transcriber.waits_for_captions(mid))
        self.assertNotIn(self.session.id, self.live._sessions)
        self.session.translator.stop.assert_called_once()
        self.wake.assert_called_once()  # the queue starts the held job now, not at its next look
        self.assertFalse(self.live.has_sessions())
        self.wake.assert_called_once()  # once: the session is gone

    def test_another_session_still_open_keeps_the_hold(self):
        from types import SimpleNamespace

        mid = _meeting("parakeet-v3")
        other = SimpleNamespace(id="open-page", onnx_model="parakeet-v3", translator=None,
                                touched=time.time())
        with self.live._sessions_lock:
            self.live._sessions[other.id] = other
        self.addCleanup(lambda: self.live._sessions.pop(other.id, None))
        self.session.touched -= self.live.SESSION_IDLE_SEC + 1
        self.assertTrue(transcriber.waits_for_captions(mid))
        self.wake.assert_not_called()  # the captions go on in the other page


if __name__ == "__main__":
    unittest.main()
