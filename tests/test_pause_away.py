import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from app.database import create_meeting, get_meeting, init_db, update_meeting_progress

try:
    import numpy as np
    import soundfile as sf

    from app import asr_onnx, transcriber
except ImportError:  # the release CI runs without the app's packages
    transcriber = None


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class PauseAwayTest(unittest.TestCase):
    """Asked by the user: «Пауза» frees the memory — the transcription running leaves the worker, its models are
    let go, and «Продолжить» goes on from where it was: only the rest of the sound is recognized."""

    def setUp(self):
        init_db()

    def test_a_pause_sends_the_transcription_back_first_and_lets_its_models_go(self):
        mid = create_meeting(title="Длинная встреча", filename="a.wav", media_path="")["id"]
        other = create_meeting(title="Следующая", filename="b.wav", media_path="")["id"]
        done = [{"start": 0.0, "end": 61.5, "text": "Начало", "words": []}]

        def job(meeting_id):
            if meeting_id != mid:
                return
            transcriber._pause_away.add(mid)
            transcriber._resume[mid] = {"model": "gigaam-v3", "segments": done, "until": 61.5}
            transcriber._check_cancel(mid)  # the queue is paused: away

        transcriber.pause_queue(True)
        try:
            with mock.patch.object(transcriber, "_process_meeting_job", side_effect=job) as run, \
                    mock.patch.object(transcriber, "_let_models_go") as let_go:
                self.assertTrue(transcriber.enqueue_meeting_job(other))
                with transcriber._jobs_lock:
                    transcriber._active_jobs.add(mid)
                    token = transcriber._queue_add(mid, "transcribe")
                transcriber._run_job(mid, token)
                let_go.assert_called_once()
                self.assertEqual(get_meeting(mid)["status"], "queued")
                self.assertEqual(get_meeting(mid)["stage_text"], transcriber.PAUSED_STAGE)
                order = [q["id"] for q in transcriber.queue_snapshot()]
                self.assertEqual(order[:2], [mid, other])  # first when the queue goes on
                self.assertEqual(run.call_count, 1)  # the queue paused: it waits
                # cancelled while it waits: what it recognized stays, as after a cancel
                self.assertTrue(transcriber.cancel_waiting(mid))
                self.assertNotIn(mid, transcriber._resume)
                self.assertEqual(get_meeting(mid)["status"], "cancelled")
                transcriber.cancel_waiting(other)
        finally:
            transcriber.pause_queue(False)
            transcriber._resume.pop(mid, None)
            transcriber._pause_away.discard(mid)
        time.sleep(0.3)
        self.assertEqual(transcriber.queue_snapshot(), [])

    def test_a_job_that_cannot_go_away_waits_where_it_is(self):
        mid = create_meeting(title="Дубляж", filename="a.wav", media_path="")["id"]
        update_meeting_progress(mid, status="dubbing", stage_text="Озвучивание")
        saved = transcriber._running_id
        transcriber._running_id = mid
        transcriber.pause_queue(True)
        got = []
        th = threading.Thread(target=lambda: got.append(transcriber._check_cancel(mid)))
        try:
            th.start()
            time.sleep(0.3)
            self.assertTrue(th.is_alive())
        finally:
            transcriber.pause_queue(False)
            th.join(3)
            transcriber._running_id = saved
        self.assertEqual(got, [None])

    def test_only_the_rest_of_the_sound_is_recognized_with_the_times_of_the_recording(self):
        sr = 16000
        heard = []

        class FakeAsr:
            def recognize(self, audio, sample_rate):
                heard.append(len(audio))
                yield SimpleNamespace(text="Продолжение разговора", start=1.0, end=3.0, tokens=None, timestamps=None)

        with tempfile.TemporaryDirectory() as d:
            wav = Path(d) / "a.wav"
            sf.write(str(wav), np.zeros(sr * 100, dtype="float32"), sr)
            before = [{"start": 0.0, "end": 60.0, "text": "Начало", "words": []}]
            seen = []
            out = asr_onnx._transcribe_with(FakeAsr(), wav, 100.0, seen.append, lambda: None, before, False, 60.0)
            self.assertEqual(heard, [sr * 40])  # the 40 seconds after the pause
            self.assertEqual([(x["start"], x["end"]) for x in out], [(0.0, 60.0), (61.0, 63.0)])
            self.assertAlmostEqual(seen[-1], 0.63)
            # Whisper: the rest of the sound in a file of its own, its phrases shifted back
            rest = transcriber._rest_of_sound(wav, 60.0)
            self.assertAlmostEqual(sf.info(str(rest)).duration, 40.0, places=2)
            # copied in blocks of a minute (not read at once): the sound itself, past a block's end
            tone = Path(d) / "tone.wav"
            samples = (np.arange(sr * 150) % 30000 - 15000).astype("int16")
            sf.write(str(tone), samples, sr, subtype="PCM_16")
            got_rest, _ = sf.read(str(transcriber._rest_of_sound(tone, 10.0)), dtype="int16")
            self.assertTrue(np.array_equal(got_rest, samples[sr * 10:]))
            word = SimpleNamespace(start=0.5, end=0.9, word=" да", probability=0.9)
            seg = SimpleNamespace(text="Да", start=0.5, end=0.9, words=[word], no_speech_prob=0.0, avg_logprob=-0.1,
                                  compression_ratio=1.0)
            got = transcriber._collect_segments(-1, iter([seg]), 100.0, report=lambda r: None,
                                                out=[dict(before[0])], offset=60.0)
            self.assertEqual([(x["start"], x["end"]) for x in got], [(0.0, 60.0), (60.5, 60.9)])
            self.assertEqual((got[1]["words"][0]["start"], got[1]["words"][0]["end"]), (60.5, 60.9))


if __name__ == "__main__":
    unittest.main()
