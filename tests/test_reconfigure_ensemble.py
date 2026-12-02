"""«Распознать заново» with several models: the models chosen for one recording are checked by the server
(of the catalog, downloaded, at least two), kept with its processing and used by its job instead of the
settings' list."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

try:
    from fastapi.testclient import TestClient

    from app import main
    from app.database import create_meeting, effective_processing, get_meeting, init_db, set_meeting_processing
except ImportError:  # app dependencies are not installed
    main = None

INSTALLED = {"gigaam-v3", "parakeet-v3", "large-v3"}


@unittest.skipIf(main is None, "app dependencies not installed")
class ReconfigureEnsembleTest(unittest.TestCase):
    def setUp(self):
        init_db()
        self.mid = create_meeting("Планёрка", "a.wav", "/tmp/a.wav")["id"]
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8791")
        self.c.cookies.set("vs_session_8791", main.SESSION_TOKEN)
        from app import asr_onnx

        for p in (mock.patch("app.api.library.enqueue_meeting_job"),
                  mock.patch.object(asr_onnx, "is_installed", side_effect=lambda m: m in INSTALLED),
                  mock.patch("app.model_manager.is_whisper_model_installed", side_effect=lambda m: m in INSTALLED)):
            p.start()
            self.addCleanup(p.stop)

    def post(self, **body):
        return self.c.post(f"/api/meetings/{self.mid}/reconfigure", json={"language": "ru", **body})

    def test_the_models_are_kept_and_the_recordings_model_leads(self):
        r = self.post(model_name="gigaam-v3", processing={"ensemble": True, "denoise": False},
                      ensemble_models=["large-v3", "gigaam-v3", "large-v3"])
        self.assertEqual(r.status_code, 200, r.text)
        m = get_meeting(self.mid)
        self.assertEqual(m["model_name"], "gigaam-v3")
        self.assertEqual(m["processing"]["ensemble_models"], ["gigaam-v3", "large-v3"])
        self.assertFalse(m["processing"]["denoise"])

    def test_the_first_model_leads_when_the_main_one_is_not_chosen(self):
        r = self.post(model_name="large-v3-turbo", processing={"ensemble": True}, ensemble_models=["parakeet-v3", "large-v3"])
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(get_meeting(self.mid)["model_name"], "parakeet-v3")

    def test_refused(self):
        cases = [(["gigaam-v3"], "хотя бы две"), (["gigaam-v3", "no-such-model"], "Неизвестная модель"),
                 (["gigaam-v3", "large-v3-turbo"], "не скачана"), (["gigaam-v3", "merged"], "Неизвестная модель")]
        for models, why in cases:
            r = self.post(model_name="gigaam-v3", processing={"ensemble": True}, ensemble_models=models)
            self.assertEqual(r.status_code, 400, models)
            self.assertIn(why, r.json()["detail"])
        self.assertNotIn("ensemble_models", get_meeting(self.mid)["processing"])

    def test_one_model_drops_the_list(self):
        self.post(model_name="gigaam-v3", processing={"ensemble": True}, ensemble_models=["gigaam-v3", "large-v3"])
        r = self.post(model_name="large-v3", processing={"ensemble": False}, ensemble_models=["gigaam-v3", "large-v3"])
        self.assertEqual(r.status_code, 200, r.text)
        m = get_meeting(self.mid)
        self.assertEqual(m["model_name"], "large-v3")
        self.assertFalse(m["processing"]["ensemble"])
        self.assertNotIn("ensemble_models", m["processing"])

    def test_the_list_only_goes_with_the_precise_mode(self):
        set_meeting_processing(self.mid, {"ensemble": False, "ensemble_models": ["gigaam-v3", "large-v3"]})
        self.assertNotIn("ensemble_models", effective_processing({"ensemble": True, "ensemble_models": "gigaam-v3"}, {}))
        self.assertNotIn("ensemble_models", get_meeting(self.mid)["processing"])
