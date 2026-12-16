import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

from app import asr_onnx, onnx_gpu


def _fake_build(d: Path) -> None:
    (d / "onnxruntime" / "capi").mkdir(parents=True)
    (d / "onnxruntime" / "__init__.py").write_text("", encoding="utf-8")


class OnnxGpuTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tests.temp_dir(self)
        self.target = self.tmp / "onnxruntime-gpu"
        self.patches = [mock.patch.object(onnx_gpu, "TARGET", self.target),
                        mock.patch.object(onnx_gpu, "NEW", self.tmp / "onnxruntime-gpu.new"),
                        mock.patch.object(onnx_gpu, "REMOVE_MARK", self.tmp / "onnxruntime-gpu.remove"),
                        mock.patch.dict(onnx_gpu._state, {"installing": False, "error": "", "activated": False})]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        while str(self.target) in sys.path:
            sys.path.remove(str(self.target))

    def test_activate_only_before_import(self):
        self.assertFalse(onnx_gpu.activate())  # not installed
        _fake_build(self.target)
        with mock.patch.dict(sys.modules, {"onnxruntime": types.ModuleType("onnxruntime")}):
            self.assertFalse(onnx_gpu.activate())  # the CPU build is loaded already
        saved = sys.modules.pop("onnxruntime", None)
        try:
            self.assertTrue(onnx_gpu.activate())
            self.assertEqual(sys.path[0], str(self.target))
        finally:
            if saved is not None:
                sys.modules["onnxruntime"] = saved

    def test_a_rename_refused_by_the_antivirus_is_tried_again_or_the_build_used_from_new(self):
        # «[WinError 5] Access is denied: ...onnxruntime-gpu.new -> ...onnxruntime-gpu» right after the install
        new = self.tmp / "onnxruntime-gpu.new"
        _fake_build(new)
        real = Path.rename
        calls = []

        def flaky(src, dst):
            if src != new:  # a background thread of another test renaming its own file
                return real(src, dst)
            calls.append(src)
            if len(calls) < 3:
                raise PermissionError(5, "Access is denied")
            return real(src, dst)

        with mock.patch.object(Path, "rename", flaky), mock.patch("time.sleep"):
            onnx_gpu._finish_pending()
        self.assertTrue(onnx_gpu._complete(self.target))
        self.assertEqual(len(calls), 3)

        # still held after every try: the build runs from NEW, nothing is reported as a failure
        import shutil

        shutil.rmtree(self.target)
        _fake_build(new)
        saved = sys.modules.pop("onnxruntime", None)
        try:
            with mock.patch.object(Path, "rename", side_effect=PermissionError(5, "Access is denied")), mock.patch("time.sleep"):
                self.assertTrue(onnx_gpu.activate())
            self.assertEqual(sys.path[0], str(new))
            with mock.patch.object(onnx_gpu, "cuda_available", return_value=True), \
                    mock.patch.object(onnx_gpu, "nvidia_present", return_value=True):  # no import of the fake build
                self.assertFalse(onnx_gpu.status()["restart_needed"])
        finally:
            sys.path.remove(str(new))
            if saved is not None:
                sys.modules["onnxruntime"] = saved

    def test_install_goes_to_its_own_folder(self):
        def fake_run(cmd):
            _fake_build(Path(cmd[cmd.index("--target") + 1]))
            return mock.Mock(returncode=0, stdout="", stderr="")

        with mock.patch.object(onnx_gpu, "_cpu_version", return_value="1.23.2"), \
             mock.patch.object(onnx_gpu.sys, "version_info", mock.Mock(major=3, minor=10)), \
             mock.patch.object(onnx_gpu, "TARGET", self.target), \
             mock.patch.object(asr_onnx, "_run", side_effect=fake_run) as run, \
             mock.patch.object(asr_onnx, "_install_commands", side_effect=lambda args: iter([["uv", "pip", "install", *args]])), \
             mock.patch.object(onnx_gpu, "activate"):
            onnx_gpu._install()
        cmd = run.call_args[0][0]
        self.assertIn("--require-hashes", cmd)
        self.assertIn("--no-deps", cmd)
        req = Path(cmd[cmd.index("-r") + 1]).read_text(encoding="utf-8")
        self.assertIn("onnxruntime-gpu==1.23.2 --hash=sha256:deba091e", req)
        self.assertTrue(onnx_gpu.installed())
        self.assertEqual(onnx_gpu._state["error"], "")

    def test_unknown_version_is_not_installed(self):
        with mock.patch.object(onnx_gpu, "_cpu_version", return_value="9.9.9"):
            with self.assertRaises(RuntimeError):
                onnx_gpu._requirement()

    def test_remove_of_a_loaded_build_finishes_at_start(self):
        _fake_build(self.target)
        with mock.patch.object(onnx_gpu, "_rmtree", return_value=False):  # its DLLs are locked
            onnx_gpu.remove()
        self.assertTrue(onnx_gpu.REMOVE_MARK.exists())
        self.assertFalse(onnx_gpu.installed())
        saved = sys.modules.pop("onnxruntime", None)
        try:
            self.assertFalse(onnx_gpu.activate())  # the next start: deleted, not put on sys.path
        finally:
            if saved is not None:
                sys.modules["onnxruntime"] = saved
        self.assertFalse(self.target.exists())
        self.assertFalse(onnx_gpu.REMOVE_MARK.exists())

    def test_job_uses_gpu_only_with_room(self):
        """The room asked for is the peak of a job (8 phrases per batch, measured on a PC): GigaAM v4 3.6 GB, Parakeet
        5.5 GB. With the weights alone (1.5 and 3 GB) a job started on a card that had 2 GB free and failed there."""
        def free(gb):
            return mock.patch("app.vram.gpu_memory", return_value={"free_gb": gb, "used_gb": 1, "total_gb": 8})

        with mock.patch.object(onnx_gpu, "enabled", return_value=True):
            with free(2.0):
                self.assertFalse(onnx_gpu.gpu_for_job("gigaam-v4"))
            with free(4.0):
                self.assertTrue(onnx_gpu.gpu_for_job("gigaam-v4"))
                self.assertFalse(onnx_gpu.gpu_for_job("parakeet-v3"))
            with free(6.0):
                self.assertTrue(onnx_gpu.gpu_for_job("parakeet-v3"))
        with mock.patch.object(onnx_gpu, "enabled", return_value=False):
            self.assertFalse(onnx_gpu.gpu_for_job("gigaam-v4"))

    def test_a_model_set_to_the_processor_never_takes_the_card(self):
        """Asked by the user: GigaAM or Parakeet on the processor, the video card left free."""
        from app.database import init_db, update_settings

        init_db()
        roomy = {"free_gb": 20.0, "used_gb": 1, "total_gb": 24}
        with mock.patch.object(onnx_gpu, "enabled", return_value=True), mock.patch("app.vram.gpu_memory", return_value=roomy):
            update_settings({"onnx_gigaam_device": "cpu", "onnx_parakeet_device": "auto"})
            self.assertFalse(onnx_gpu.gpu_for_job("gigaam-v4"))
            self.assertTrue(onnx_gpu.gpu_for_job("parakeet-v3"))
            update_settings({"onnx_gigaam_device": "auto"})
            self.assertTrue(onnx_gpu.gpu_for_job("gigaam-v4"))


class OnnxLoadProvidersTest(unittest.TestCase):
    def test_gpu_and_cpu_copies(self):
        fake = types.ModuleType("onnx_asr")
        model = mock.Mock()
        fake.load_model = mock.Mock(return_value=model)
        fake.load_vad = mock.Mock(return_value="vad")
        with mock.patch.dict(sys.modules, {"onnx_asr": fake}), mock.patch.object(asr_onnx, "ensure_package"), \
             mock.patch.object(asr_onnx, "fetch"), mock.patch.object(onnx_gpu, "prepare_cuda") as prep, \
             mock.patch.dict(asr_onnx._loaded, {}, clear=True):
            gpu_copy = asr_onnx._load("gigaam-v4", gpu=True)
            cpu_copy = asr_onnx._load("gigaam-v4")
            self.assertEqual(asr_onnx.loaded_models(), ["gigaam-v4"])
            self.assertTrue(asr_onnx.on_gpu("gigaam-v4"))
            asr_onnx.release_gpu()
            self.assertFalse(asr_onnx.on_gpu("gigaam-v4"))
            self.assertEqual(asr_onnx.loaded_models(), ["gigaam-v4"])
        prep.assert_called_once()
        gpu_providers = fake.load_model.call_args_list[0].kwargs["providers"]
        self.assertEqual(gpu_providers[0][0], "CUDAExecutionProvider")
        self.assertEqual(fake.load_model.call_args_list[1].kwargs["providers"], ["CPUExecutionProvider"])
        self.assertEqual(fake.load_vad.call_args_list[0].kwargs["providers"], ["CPUExecutionProvider"])
        self.assertNotIn("batch_size", model.with_vad.call_args_list[0].kwargs)  # onnx-asr 0.13: in recognize()
        self.assertEqual(gpu_copy.batch, asr_onnx.GPU_BATCH)
        self.assertEqual(cpu_copy.batch, asr_onnx.CPU_BATCH)
        cpu_copy.recognize("audio", sample_rate=16000)
        model.with_vad.return_value.with_timestamps.return_value.recognize.assert_called_with(
            "audio", sample_rate=16000, batch_size=asr_onnx.CPU_BATCH)


class GpuBatchTest(unittest.TestCase):
    """8 phrases per batch on the GPU, not 32: measured on a PC (RTX 3090, 10 min of Russian / English), the speed
    is the same (GigaAM v4 x56-58, Parakeet x76-80 at 32, 16 and 8) and the peak of the video memory is not
    (GigaAM v4 6.1 GB -> 3.6 GB, Parakeet 7.8 GB -> 5.5 GB; GigaAM v3 took 3.4 GB at 32)."""

    def setUp(self):
        from app.database import init_db, update_settings

        init_db()
        self.addCleanup(update_settings, {"onnx_gpu_batch": str(asr_onnx.GPU_BATCH)})

    def _forget_the_switch(self):
        from app.database import get_connection

        with get_connection() as conn:
            conn.execute("DELETE FROM settings WHERE key = 'onnx_gpu_batch_v2'")

    def test_the_default_is_8(self):
        self.assertEqual(asr_onnx.GPU_BATCH, 8)
        with mock.patch("app.database.get_all_settings", return_value={}):
            self.assertEqual(asr_onnx.gpu_tuning()[0], 8)

    def test_the_former_default_stored_becomes_8_once(self):
        from app.database import get_all_settings, init_db, update_settings

        update_settings({"onnx_gpu_batch": "32"})
        self._forget_the_switch()
        init_db()
        self.assertEqual(get_all_settings()["onnx_gpu_batch"], "8")
        update_settings({"onnx_gpu_batch": "32"})  # chosen afterwards: kept
        init_db()
        self.assertEqual(get_all_settings()["onnx_gpu_batch"], "32")

    def test_another_choice_is_kept(self):
        from app.database import get_all_settings, init_db, update_settings

        update_settings({"onnx_gpu_batch": "16"})
        self._forget_the_switch()
        init_db()
        self.assertEqual(get_all_settings()["onnx_gpu_batch"], "16")


class OnnxTextTest(unittest.TestCase):
    def test_unk_is_cleaned(self):
        self.assertEqual(asr_onnx.clean_text("Всё ид<unk>т по плану <unk> да"), "Всё идет по плану да")
        self.assertEqual(asr_onnx.clean_text("обычный текст"), "обычный текст")

    def test_quiet_sound_is_raised(self):
        import numpy as np

        quiet = (np.sin(np.linspace(0, 200, 16000)) * 0.05).astype(np.float32)
        self.assertAlmostEqual(float(np.abs(asr_onnx.level(quiet)).max()), 0.9, places=1)
        loud = quiet * 10
        self.assertTrue(np.array_equal(asr_onnx.level(loud), loud))
        silence = np.zeros(16000, dtype=np.float32) + 0.0005
        self.assertTrue(np.array_equal(asr_onnx.level(silence), silence))

    def test_quiet_speaker_next_to_a_loud_one(self):
        import numpy as np

        sr = 16000
        t = np.linspace(0, 200, sr * 20, dtype=np.float32)
        loud, quiet = np.sin(t) * 0.8, np.sin(t) * 0.04
        pause = np.full(sr * 20, 0.001, dtype=np.float32)  # room noise
        out = asr_onnx.level(np.concatenate([loud, quiet, pause]), sr)
        q = out[sr * 25: sr * 35]  # the middle of the quiet speaker
        self.assertGreater(float(np.abs(q).max()), 0.5)
        self.assertLess(float(np.abs(out[sr * 50:]).max()), 0.01)  # the pause is not raised
        self.assertLessEqual(float(np.abs(out).max()), 1.0)

    def test_a_long_recording_is_levelled_without_copies(self):
        """Audit В21: the loudness of a long recording was found by np.percentile of np.abs (two copies of it), the
        quiet one raised into two more: 2.8 GB for three hours. Part by part now, as exact for the gain."""
        import tracemalloc

        import numpy as np

        sr = 16000
        rng = np.random.default_rng(1)
        a = (rng.standard_normal(sr * 600).astype(np.float32) * 0.02)  # ten quiet minutes
        a[sr * 100: sr * 110] *= 0.1  # a quieter part
        exact = float(np.percentile(np.abs(a), 99.9))
        self.assertAlmostEqual(asr_onnx._peak(a), exact, delta=exact * 1e-3)
        before = a.copy()
        tracemalloc.start()
        try:
            out = asr_onnx.level(a, sr)
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        self.assertLess(peak, a.nbytes * 2)  # one copy and its parts (four copies before)
        self.assertGreater(float(np.abs(out).max()), 0.5)
        self.assertLessEqual(float(np.abs(out).max()), 1.0)
        self.assertTrue(np.array_equal(a, before))  # the caller's array is not changed
        self.assertFalse(np.shares_memory(out, a))

    def test_word_ends_keep_pauses(self):
        # "да" at 0.0, a pause, "нет" at 3.0: the first word ends soon after its token, not at 3.0
        words = asr_onnx.words_from_text("да нет", ["▁да", "▁нет"], [0.0, 3.0], 0.0, 4.0)
        self.assertLess(words[0]["end"], 1.0)


class ClearResultsTest(unittest.TestCase):
    def test_transcript_and_analysis_go_sound_and_notes_stay(self):
        from app.database import clear_results, create_meeting, get_meeting, init_db, save_meeting_results, update_meeting_fields

        init_db()
        m = create_meeting("Встреча", "c.m4a", "/tmp/c.m4a")
        save_meeting_results(m["id"], segments=[{"id": 0, "start": 0, "end": 1, "text": "текст", "speaker": "S1"}],
                             speakers={"S1": {"name": "Анна"}}, summaries={"protocol": "## Итоги"})
        update_meeting_fields(m["id"], user_notes="мои заметки")
        update_meeting_fields(m["id"], transcript_verified=1)
        self.assertEqual(get_meeting(m["id"])["transcript_verified"], 1)
        self.assertTrue(clear_results(m["id"]))
        self.assertEqual(get_meeting(m["id"])["transcript_verified"], 0)  # nothing left to be a reference
        got = get_meeting(m["id"])
        self.assertEqual((got["segments"], got["speakers"], got["summaries"], got["status"]), ([], {}, {}, "cleared"))
        self.assertEqual((got["user_notes"], got["media_path"]), ("мои заметки", "/tmp/c.m4a"))


class ClearOneThingTest(unittest.TestCase):
    def test_one_summary_one_dub_promises(self):
        from app import commitments
        from app.database import (DATA_DIR, create_meeting, delete_meeting_dub, get_meeting, init_db, merge_summaries,
                                  save_meeting_dub)

        init_db()
        m = create_meeting("Встреча", "d.m4a", "/tmp/d.m4a")
        merge_summaries(m["id"], {"protocol": "## Обзор", "tasks": "- [ ] задача"})
        merge_summaries(m["id"], {}, remove=("tasks",))
        self.assertEqual(get_meeting(m["id"])["summaries"], {"protocol": "## Обзор"})

        dub = Path(DATA_DIR) / "dubs" / "d_en.m4a"
        dub.parent.mkdir(parents=True, exist_ok=True)
        dub.write_bytes(b"x")
        save_meeting_dub(m["id"], {"lang": "en", "path": str(dub)})
        self.assertTrue(delete_meeting_dub(m["id"], "en"))
        self.assertFalse(dub.exists())
        self.assertEqual(get_meeting(m["id"])["dubs"], [])
        self.assertFalse(delete_meeting_dub(m["id"], "en"))

        self.assertEqual(commitments.delete_for_meeting(m["id"]), 0)


class NvmlAgainTest(unittest.TestCase):
    """Audit В22: one failure of NVML (the driver not ready after sleep, a reset of the video card) left the video
    memory unknown until a restart; it is tried again after a pause, and a dead handle is opened anew."""

    def test_nvml_is_tried_again(self):
        from app import vram

        now = [1000.0]
        state = {"init": 1, "mem": 0, "inits": 0}

        class Lib:
            def nvmlInit_v2(self):
                state["inits"] += 1
                return state["init"]

            def nvmlDeviceGetHandleByIndex_v2(self, i, ref):
                return 0

            def nvmlDeviceGetMemoryInfo(self, handle, ref):
                ref._obj.used, ref._obj.total = 3, 8
                return state["mem"]

        saved = dict(vram._nvml)
        self.addCleanup(lambda: (vram._nvml.clear(), vram._nvml.update(saved)))
        vram._nvml.update(lib=None, handle=None, failed=False, failed_at=0.0)
        with mock.patch("ctypes.CDLL", return_value=Lib()), mock.patch("time.monotonic", lambda: now[0]):
            self.assertIsNone(vram._nvml_memory())  # the driver not ready
            state["init"] = 0
            self.assertIsNone(vram._nvml_memory())  # not on every poll
            now[0] += vram.NVML_RETRY_SEC
            self.assertEqual(vram._nvml_memory(), (3, 8))
            state["mem"] = 1  # the handle died (a reset of the card)
            self.assertIsNone(vram._nvml_memory())
            state["mem"] = 0
            self.assertEqual(vram._nvml_memory(), (3, 8))  # opened anew at the next poll
        self.assertEqual(state["inits"], 3)


if __name__ == "__main__":
    unittest.main()
