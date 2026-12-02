"""/api/vram «busy» names the job the queue runs: the loop over the Ollama models wrote its own flag over it, and a
running transcription read as no work (found in an audit)."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

from app import transcriber, vram


class VramBusyTest(unittest.TestCase):
    def test_the_job_is_named_with_an_ollama_model_loaded(self):
        from app.database import init_db

        init_db()
        with mock.patch.object(transcriber, "running_job_kind", return_value="transcribe"), \
                mock.patch.object(vram, "job_stage", return_value="transcribing"), \
                mock.patch.object(vram, "ollama_loaded", return_value=[{"name": "qwen3:8b", "size_vram_gb": 5.0}]), \
                mock.patch.object(vram, "ollama_installed", return_value=["qwen3:8b"]), \
                mock.patch.object(vram, "remember_blobs"), \
                mock.patch.object(vram, "gpu_memory", return_value=None), \
                mock.patch("app.ollama_client.analysis_running", return_value=[]):
            snap = vram.vram_snapshot()
        self.assertEqual(snap["busy"], "transcribe")
        chip = next(c for c in snap["chips"] if c["kind"] == "ollama")
        self.assertTrue(chip["can_unload"])
        self.assertFalse(chip["in_use"])


class ProcessUtilizationTest(unittest.TestCase):
    """More processes on the video card than the 64 samples of room (a desktop with many programs): NVML answers
    NVML_ERROR_INSUFFICIENT_SIZE with the count it needs, and the load of the other programs went unread."""

    def test_more_samples_than_room_are_asked_again(self):
        import ctypes

        calls = []

        class Lib:
            def nvmlDeviceGetProcessUtilization(self, handle, samples, count_ref, since):
                count = count_ref._obj
                calls.append(count.value)
                if count.value < 70:
                    count.value = 70
                    return 7  # NVML_ERROR_INSUFFICIENT_SIZE
                for i in range(70):
                    samples[i].pid, samples[i].smUtil = 1000 + i, i
                count.value = 70
                return 0

        with mock.patch.object(vram, "_nvml_memory", return_value=(1, 2)), \
                mock.patch.dict(vram._nvml, {"lib": Lib(), "handle": ctypes.c_void_p()}):
            got = vram.gpu_process_utilization(0)
        self.assertEqual(calls, [64, 70])
        self.assertEqual(len(got), 70)
        self.assertEqual(got[1069], 69)

if __name__ == "__main__":
    unittest.main()
