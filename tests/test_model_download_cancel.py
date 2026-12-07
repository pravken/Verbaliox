"""«Отменить» of the drawer «Модели»: a model download the user started stops at its next piece, leaves no partial
file and is not an error; a model downloaded for a recording being processed is stopped with its job instead."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx

from app import model_manager as mm
from app import ollama_client as oc


def _wait(cond, sec=5.0):
    end = time.time() + sec
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


class WhisperDownloadCancelTest(unittest.TestCase):
    def setUp(self):
        mm._setup_cancel.clear()
        mm._setup_state.update({"active": False, "for_job": False, "cancelled": False, "error": ""})
        self.addCleanup(mm._setup_cancel.clear)
        self.addCleanup(mm._setup_state.update, {"active": False, "for_job": False})

    def test_a_cancel_stops_the_download_and_leaves_no_partial_file(self):
        target = Path(tempfile.mkdtemp())
        info = SimpleNamespace(siblings=[SimpleNamespace(rfilename="model.bin", size=4 << 20)])
        pieces = []

        def answer(req):
            return httpx.Response(200, content=b"x" * (4 << 20))

        def on_progress(done_mb, total_mb):
            pieces.append(done_mb)
            mm._setup_cancel.set()  # «Отменить» pressed after the first piece

        real = httpx.Client
        with mock.patch.object(mm.huggingface_hub, "HfApi", return_value=mock.Mock(repo_info=mock.Mock(return_value=info))), \
                mock.patch.object(mm.huggingface_hub, "hf_hub_url", return_value="https://example.invalid/model.bin"), \
                mock.patch("httpx.Client", side_effect=lambda **kw: real(transport=httpx.MockTransport(answer), **kw)):
            with self.assertRaises(mm.DownloadCancelled):
                mm._download_hf_repo_with_progress("org/repo", "abc", target, "Модель", 2, 96, on_progress=on_progress)
        self.assertEqual(len(pieces), 1)
        self.assertFalse((target / "model.bin.part").exists())
        self.assertFalse((target / "model.bin").exists())
        self.assertFalse((target / mm.COMPLETE_MARK).exists())

    def test_the_setup_ends_as_cancelled_not_as_an_error(self):
        started = threading.Event()

        def fake_download(**kw):
            started.set()
            while True:
                mm._raise_if_cancelled()
                time.sleep(0.01)

        with mock.patch.object(mm, "_download_hf_repo_with_progress", side_effect=fake_download), \
                mock.patch.object(mm, "update_settings"):
            st = mm.start_models_setup("large-v3-turbo", install_diarizer=False)
            self.assertTrue(st["active"])
            self.assertTrue(started.wait(5))
            self.assertTrue(mm.cancel_setup()["ok"])
            self.assertTrue(_wait(lambda: not mm._setup_state["active"]))
        st = dict(mm._setup_state)
        self.assertTrue(st["cancelled"])
        self.assertEqual(st["error"], "")
        self.assertEqual(st["status"], mm.CANCELLED_TEXT)
        self.assertNotEqual(st["progress"], 100)  # the page says «готова» only at 100
        self.assertFalse(mm.cancel_setup()["ok"])  # nothing runs any more

    def test_a_recording_stopped_during_its_download_is_not_an_error(self):
        """Found in a review: «Пауза» of the queue (or a cancel of the recording) while its model downloaded left
        the partial file and showed «Ошибка загрузки» in the drawer «Модели»."""
        target = Path(tempfile.mkdtemp())
        info = SimpleNamespace(siblings=[SimpleNamespace(rfilename="model.bin", size=4 << 20)])

        class Stopped(Exception):  # stands for the job's own JobCancelled / _PausedAway
            pass

        def answer(req):
            return httpx.Response(200, content=b"x" * (4 << 20))

        def on_progress(done_mb, total_mb):
            raise Stopped()

        real = httpx.Client
        item = next(x for x in mm.WHISPER_CATALOG if x["id"] == "large-v3-turbo")
        with mock.patch.object(mm.huggingface_hub, "HfApi", return_value=mock.Mock(repo_info=mock.Mock(return_value=info))), \
                mock.patch.object(mm.huggingface_hub, "hf_hub_url", return_value="https://example.invalid/model.bin"), \
                mock.patch("httpx.Client", side_effect=lambda **kw: real(transport=httpx.MockTransport(answer), **kw)), \
                mock.patch.object(mm, "is_whisper_model_installed", return_value=False), \
                mock.patch.object(mm, "_whisper_model_dir", return_value=target):
            with self.assertRaises(Stopped):
                mm.ensure_whisper_model(item["id"], on_progress)
        self.assertFalse((target / "model.bin.part").exists())
        st = dict(mm._setup_state)
        self.assertFalse(st["active"])
        self.assertEqual(st["error"], "")
        self.assertEqual(st["status"], mm.STOPPED_TEXT)

    def test_a_download_for_a_recording_is_not_cancelled_here(self):
        mm._setup_state.update({"active": True, "for_job": True})
        with self.assertRaises(RuntimeError):
            mm.cancel_setup()
        self.assertFalse(mm._setup_cancel.is_set())

    def test_the_endpoint_says_why_it_refuses(self):
        from fastapi import HTTPException

        import app.main  # noqa: F401 - the routes are loaded through the app
        from app.api import system

        mm._setup_state.update({"active": True, "for_job": True})
        with self.assertRaises(HTTPException) as e:
            system.api_models_setup_cancel()
        self.assertEqual(e.exception.status_code, 409)
        mm._setup_state.update({"active": False, "for_job": False})
        self.assertFalse(system.api_models_setup_cancel()["ok"])


class OllamaPullCancelTest(unittest.TestCase):
    def setUp(self):
        oc._pull_cancel.clear()
        oc._pull_state.update({"active": False, "cancelled": False, "error": ""})
        self.addCleanup(oc._pull_cancel.clear)

    def test_a_cancel_stops_the_pull_between_its_lines(self):
        sent = []

        def lines():
            for i in range(1, 200):
                sent.append(i)
                if i == 3:
                    oc.cancel_pull()  # «Отменить» pressed while Ollama sends its progress
                yield (f'{{"status": "pulling", "total": 1000, "completed": {i}}}\n').encode()

        def answer(req):
            return httpx.Response(200, content=lines())

        real = httpx.Client
        with mock.patch.object(oc, "ensure_ollama_running", return_value=True), \
                mock.patch.object(oc, "ollama_too_old", return_value=None), \
                mock.patch.object(oc, "update_settings") as settings, \
                mock.patch("httpx.Client", side_effect=lambda **kw: real(transport=httpx.MockTransport(answer), **kw)):
            oc.start_model_pull("qwen3:4b", base_url="http://127.0.0.1:1")
            self.assertTrue(_wait(lambda: not oc._pull_state["active"]))
        self.assertLess(len(sent), 10)
        self.assertTrue(oc._pull_state["cancelled"])
        self.assertEqual(oc._pull_state["error"], "")
        self.assertEqual(oc._pull_state["status"], oc.PULL_CANCELLED_TEXT)
        settings.assert_not_called()  # the cancelled model does not become the analysis model

    def test_nothing_to_cancel(self):
        self.assertFalse(oc.cancel_pull()["ok"])
        self.assertFalse(oc._pull_cancel.is_set())


if __name__ == "__main__":
    unittest.main()
