"""GigaAM v4 in place of v3 (bench-report/models-2026-12.md) and onnx-asr 0.13 under it: an old onnx-asr is replaced,
the VAD cuts phrases as under 0.12, the files come from the pinned commit, settings and an installed v3 move to v4,
and the recordings v3 transcribed keep its name."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import fnmatch
import sys
import types
import unittest
from unittest import mock

from app import asr_onnx


class EnsurePackageVersionTest(unittest.TestCase):
    def test_an_older_onnx_asr_is_replaced(self):
        # 0.12 has no GigaAM v4: an update that brought the code but not the library installs 0.13
        with mock.patch.object(asr_onnx, "_onnx_asr_version", return_value=(0, 12, 0)), \
             mock.patch.object(asr_onnx, "install_pinned") as install:
            asr_onnx.ensure_package()
        install.assert_called_once_with("onnx-asr")
        self.assertEqual(asr_onnx.PINNED["onnx-asr"][0], "0.13.0")

    def test_a_current_onnx_asr_stays(self):
        with mock.patch.object(asr_onnx, "_onnx_asr_version", return_value=(0, 13, 0)), \
             mock.patch("importlib.import_module"), mock.patch.object(asr_onnx, "install_pinned") as install:
            asr_onnx.ensure_package()
        install.assert_not_called()


class VadOptionsTest(unittest.TestCase):
    def test_the_vad_cuts_phrases_as_under_onnx_asr_0_12(self):
        # 0.12 added the padding to the pause and took it off the shortest speech; 0.13 takes the numbers as they are
        self.assertEqual(asr_onnx.VAD_OPTIONS["min_silence_duration_ms"], 540)
        self.assertEqual(asr_onnx.VAD_OPTIONS["min_speech_duration_ms"], 10)
        fake = types.ModuleType("onnx_asr")
        model = mock.Mock()
        fake.load_model = mock.Mock(return_value=model)
        fake.load_vad = mock.Mock(return_value="vad")
        with mock.patch.dict(sys.modules, {"onnx_asr": fake}), mock.patch.object(asr_onnx, "ensure_package"), \
             mock.patch.object(asr_onnx, "fetch"), mock.patch.object(asr_onnx, "_main_on_disk", return_value=True), \
             mock.patch.object(asr_onnx, "_complete_async"), mock.patch.dict(asr_onnx._loaded, {}, clear=True), \
             mock.patch.dict(asr_onnx._made, {}, clear=True):
            copy = asr_onnx._load("gigaam-v4")
            copy.recognize("audio", sample_rate=16000)
        kw = model.with_vad.call_args.kwargs
        self.assertEqual((kw["min_silence_duration_ms"], kw["min_speech_duration_ms"], kw["speech_pad_ms"]), (540, 10, 120))
        self.assertNotIn("batch_size", kw)  # 0.13 refuses it here
        model.with_vad.return_value.with_timestamps.return_value.recognize.assert_called_once_with(
            "audio", sample_rate=16000, batch_size=asr_onnx.CPU_BATCH)


class PinnedCommitTest(unittest.TestCase):
    def test_the_resolver_downloads_from_the_pinned_commit(self):
        try:
            from onnx_asr import model_specs  # noqa: F401
        except ImportError:
            self.skipTest("onnx-asr 0.13 is not installed")
        d = tests.temp_dir(self)
        r = asr_onnx._resolver("asr", "gigaam-v4-e2e-rnnt", d, offline=True)
        self.assertEqual((r.repo_id, r.revision), ("istupakov/gigaam-v4-onnx", asr_onnx.REVISIONS["istupakov/gigaam-v4-onnx"]))
        v = asr_onnx._resolver("vad", asr_onnx.VAD_NAME, d, offline=True)
        self.assertEqual(v.revision, asr_onnx.REVISIONS["istupakov/silero-vad-onnx"])
        for kind, variant in asr_onnx.ONNX_MODELS["gigaam-v4"]["variants"].items():
            files = asr_onnx._resolver("asr", variant["onnx_name"], d, offline=True).model_spec.file_patterns(
                variant["quantization"]).values()
            # the files _has_files looks for are the ones onnx-asr loads the copy from
            for name in variant["files"]:
                self.assertTrue(any(fnmatch.fnmatch(name, f.removeprefix("**/")) for f in files),
                                f"{kind}: {name} not in {list(files)}")


class ReplacedV3Test(unittest.TestCase):
    def setUp(self):
        from app.database import init_db, update_settings

        init_db()
        self.root = tests.temp_dir(self)
        p = mock.patch.object(asr_onnx, "model_dir", lambda mid: self.root / mid)
        p.start()
        self.addCleanup(p.stop)
        self.addCleanup(update_settings, {"whisper_model": "large-v3-turbo", "live_whisper_model": "auto",
                                          "speech_model_ru": ""})

    def test_settings_and_an_installed_v3_move_to_v4(self):
        from app.database import get_all_settings, update_settings
        from app.model_manager import remove_retired_models

        (self.root / "gigaam-v3").mkdir()
        (self.root / "gigaam-v3" / "v3_e2e_rnnt_encoder.onnx").write_bytes(b"x")
        update_settings({"whisper_model": "gigaam-v3", "speech_model_ru": "gigaam-v3"})
        with mock.patch.object(asr_onnx, "start_download") as download:
            remove_retired_models()
        s = get_all_settings()
        self.assertEqual((s["whisper_model"], s["speech_model_ru"]), ("gigaam-v4", "gigaam-v4"))
        self.assertFalse((self.root / "gigaam-v3").exists())
        download.assert_called_once_with("gigaam-v4", load=False)  # in the background, not loaded into memory

    def test_nothing_is_downloaded_without_v3(self):
        from app.model_manager import remove_retired_models

        with mock.patch.object(asr_onnx, "start_download") as download:
            remove_retired_models()
        download.assert_not_called()

    def test_a_recording_v3_transcribed_keeps_its_name(self):
        from app.model_manager import format_whisper_model_name

        self.assertEqual(format_whisper_model_name("gigaam-v3"), "GigaAM v3")
        self.assertEqual(format_whisper_model_name("gigaam-v4"), "GigaAM v4")

    def test_the_saved_precise_mode_choice_moves_to_v4(self):
        # found on a PC: the setting kept «gigaam-v3», so Settings showed GigaAM v4 unticked in «Все модели» and the
        # next save of the settings dropped it from the precise mode
        from app.database import get_all_settings, update_settings
        from app.model_manager import remove_retired_models

        self.addCleanup(update_settings, {"asr_ensemble_models": ""})
        update_settings({"asr_ensemble_models": "large-v3-turbo, gigaam-v3,gigaam-v4,medium"})
        with mock.patch.object(asr_onnx, "start_download"):
            remove_retired_models()
        self.assertEqual(get_all_settings()["asr_ensemble_models"], "large-v3-turbo,gigaam-v4")

    def test_a_precise_mode_choice_of_v3_takes_v4(self):
        from app.transcriber import ensemble_models

        with mock.patch.object(asr_onnx, "is_installed", return_value=True):
            got = ensemble_models({"asr_ensemble_models": "gigaam-v3"}, "large-v3", "ru", False)
        self.assertEqual(got, ["gigaam-v4"])


class CaptionsCopyTest(unittest.TestCase):
    def test_the_captions_take_the_rnnt_not_the_letter_ctc(self):
        # v4's e2e-CTC writes letter by letter and dropped letters in quick live speech («осталас», «целомко»)
        live = asr_onnx.ONNX_MODELS["gigaam-v4"]["variants"]["live"]
        self.assertEqual((live["onnx_name"], live["quantization"], live["phrases"]), ("gigaam-v4-e2e-rnnt", "int8", True))
        self.assertEqual(live["files"], asr_onnx.ONNX_MODELS["gigaam-v4"]["variants"]["cpu"]["files"])  # nothing more to download

    def test_the_ctc_of_0_9_16_is_deleted_at_the_start(self):
        from app.database import init_db
        from app.model_manager import remove_retired_models

        init_db()
        root = tests.temp_dir(self)
        (root / "gigaam-v4").mkdir()
        for name in ("v4_ctc.int8.onnx", "v4_ctc_e2e_vocab.txt", "v4_rnnt_encoder.int8.onnx"):
            (root / "gigaam-v4" / name).write_bytes(b"x")
        with mock.patch.object(asr_onnx, "model_dir", lambda mid: root / mid):
            remove_retired_models()
        self.assertEqual(sorted(p.name for p in (root / "gigaam-v4").iterdir()), ["v4_rnnt_encoder.int8.onnx"])


if __name__ == "__main__":
    unittest.main()
