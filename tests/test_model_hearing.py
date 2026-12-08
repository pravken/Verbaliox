"""«Прослушать, как слышит модель» (app/model_hearing.py, GET /api/meetings/{id}/model-hearing): a minute of the
recording processed as before recognition, with Whisper's «Пропуск тишины» dropping what the transcriber drops."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import json
import shutil
import subprocess
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

try:
    import numpy as np
    import soundfile as sf
    from fastapi.testclient import TestClient

    from app import database, main
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    main = None


def _meeting(path: Path, processing: dict, model: str = "large-v3-turbo", duration: float = 0.0) -> dict:
    return {"id": 1, "media_path": str(path), "processing": processing, "transcript_model": model,
            "duration": duration}


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class SilenceStepTest(unittest.TestCase):
    def test_vad_uses_the_parameters_of_the_transcriber(self):
        from app import model_hearing
        from app.transcriber import WHISPER_VAD_PARAMETERS

        try:
            import faster_whisper.vad  # noqa: F401
        except Exception:
            self.skipTest("faster-whisper not installed")
        seen = {}

        def fake(audio, vad_options=None, sampling_rate=16000, **kw):
            seen["options"] = vad_options
            seen["sr"] = sampling_rate
            return [{"start": 16000, "end": 32000}]

        with mock.patch("faster_whisper.vad.get_speech_timestamps", side_effect=fake):
            run = model_hearing._speech_timestamps()
            self.assertIsNotNone(run)
            self.assertEqual(run(np.ones(48000, dtype=np.float32)), [{"start": 16000, "end": 32000}])
        opts = seen["options"]
        for key, value in WHISPER_VAD_PARAMETERS.items():
            self.assertEqual(getattr(opts, key), value, key)
        self.assertEqual(seen["sr"], 16000)

    def test_the_parts_outside_speech_are_silenced(self):
        from app.model_hearing import silence_outside_speech

        out = silence_outside_speech(np.ones(10, dtype=np.float32), [{"start": 2, "end": 5}, {"start": 8, "end": 40}])
        self.assertEqual(out.tolist(), [0, 0, 1, 1, 1, 0, 0, 0, 1, 1])

    def test_without_faster_whisper_the_fragment_goes_without_vad(self):
        from app import model_hearing

        with mock.patch.object(model_hearing, "_speech_timestamps", return_value=None), \
                mock.patch("app.audio_utils.extract_audio_16k_mono", side_effect=self._fake_extract):
            with tempfile.TemporaryDirectory() as tmp:
                info = model_hearing.hear_as_model(_meeting(Path(tmp) / "a.wav", {"denoise": False, "loudnorm": False,
                                                                                  "vad": True}),
                                                   0, Path(tmp) / "out.wav")
        self.assertFalse(info["vad"])
        self.assertEqual(info["vad_note"], "unavailable")

    @staticmethod
    def _fake_extract(src, out, **kw):
        sf.write(str(out), np.zeros(16000, dtype=np.float32), 16000, subtype="PCM_16")
        return Path(out)


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
@unittest.skipUnless(shutil.which("ffmpeg"), "no ffmpeg on PATH")
class ModelHearingRouteTest(unittest.TestCase):
    def setUp(self):
        database.init_db()
        self.tmp = tempfile.TemporaryDirectory()
        self.src = Path(self.tmp.name) / "talk.wav"
        # 90 s: a tone with pauses (a stand-in for speech: the VAD is mocked where it matters)
        subprocess.run([shutil.which("ffmpeg"), "-v", "error", "-y", "-f", "lavfi", "-i",
                        "sine=frequency=220:duration=90,volume=0.3", "-ar", "44100", "-ac", "2", str(self.src)],
                       check=True)

    def tearDown(self):
        self.tmp.cleanup()

    def _client(self):
        # Used with closing(), not as a context manager: entering it runs the app's lifespan, whose queue and
        # media date reader opened talk.wav too, and on Windows its folder could not be removed (found on a PC)
        c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        c.get(f"/?token={main.SESSION_TOKEN}")
        return c

    def test_a_minute_processed_as_for_whisper(self):
        from app import model_hearing

        m = main.create_meeting(title="Hearing", filename="talk.wav", media_path=str(self.src))["id"]
        database.set_meeting_processing(m, {"denoise": True, "loudnorm": True, "leveling": True, "vad": True})
        speech = [{"start": 0, "end": 16000 * 18}]  # 18 s kept of 60
        with mock.patch.object(model_hearing, "_speech_timestamps", return_value=lambda audio: speech), \
                closing(self._client()) as c:
            r = c.get(f"/api/meetings/{m}/model-hearing?start=10")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.headers["content-type"], "audio/wav")
        info = json.loads(r.headers["x-model-hearing"])
        path = Path(self.tmp.name) / "got.wav"
        path.write_bytes(r.content)
        audio, sr = sf.read(str(path), dtype="float32")
        self.assertEqual(sr, 16000)
        self.assertAlmostEqual(len(audio) / sr, 60.0, delta=0.1)
        self.assertEqual(info["engine"], "whisper")
        self.assertTrue(info["denoise"] and info["loudnorm"] and info["vad"])
        self.assertFalse(info["leveling"])  # GigaAM / Parakeet only
        self.assertEqual(info["kept"], 18.0)
        self.assertAlmostEqual(info["dropped"], 42.0, delta=0.1)
        self.assertLess(float(np.abs(audio[16000 * 20:]).max()), 1e-4)  # dropped: silent
        self.assertGreater(float(np.abs(audio[:16000 * 17]).max()), 0.01)

    def test_all_off_is_the_raw_sound_and_onnx_levels_without_vad(self):
        m = main.create_meeting(title="Raw", filename="talk.wav", media_path=str(self.src), model_name="gigaam-v3")["id"]
        database.set_meeting_processing(m, {"denoise": False, "loudnorm": False, "leveling": False, "vad": True})
        with closing(self._client()) as c:
            r = c.get(f"/api/meetings/{m}/model-hearing?start=80")
        self.assertEqual(r.status_code, 200, r.text)
        info = json.loads(r.headers["x-model-hearing"])
        self.assertEqual(info["engine"], "onnx")
        self.assertFalse(info["denoise"] or info["loudnorm"] or info["leveling"] or info["vad"])
        self.assertEqual(info["start"], 30.0)  # the last minute, not ten seconds of it
        self.assertAlmostEqual(info["seconds"], 60.0, delta=0.1)

    def test_missing_file_is_refused(self):
        m = main.create_meeting(title="Gone", filename="gone.wav", media_path=str(Path(self.tmp.name) / "gone.wav"))["id"]
        with closing(self._client()) as c:
            r = c.get(f"/api/meetings/{m}/model-hearing")
        self.assertEqual(r.status_code, 404)
        self.assertIn("прослушать звук перед распознаванием нельзя", r.json()["detail"])


if __name__ == "__main__":
    unittest.main()
