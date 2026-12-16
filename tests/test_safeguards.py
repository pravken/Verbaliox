import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

from app import database as db

try:
    from app import llm
except ImportError:
    llm = None
needs_deps = unittest.skipIf(llm is None, "app dependencies not installed")


@needs_deps
class DiskApiTest(unittest.TestCase):
    def setUp(self):
        try:
            from fastapi.testclient import TestClient

            from app import main
        except ImportError:
            self.skipTest("fastapi not installed")
        self.main, self.TestClient = main, TestClient

    def test_recording_refused_when_disk_is_full(self):
        main = self.main
        full = mock.Mock(free=100 * 1024 * 1024)
        with mock.patch.object(main, "enqueue_meeting_job"), \
                self.TestClient(main.app, base_url="http://127.0.0.1:8793") as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            self.assertFalse(c.get("/api/disk").json()["critical"])
            with mock.patch("app.main.shutil.disk_usage", return_value=full):
                st = c.get("/api/disk").json()
                self.assertTrue(st["critical"] and st["low"])
                self.assertEqual(c.post("/api/record/page/start").status_code, 507)


@needs_deps
class GpuSharingTest(unittest.TestCase):
    def test_caption_model(self):
        from app.live import caption_model

        installed = {"large-v3-turbo", "large-v3"}
        with mock.patch("app.model_manager.is_whisper_model_installed", side_effect=lambda m: m in installed):
            hw = {"vram_total_gb": 8, "recommended_device": "cuda"}
            s = {"whisper_model": "large-v3", "device": "cuda"}
            self.assertEqual(caption_model(s, hw), "large-v3-turbo")
            self.assertEqual(caption_model({**s, "live_whisper_model": "large-v3"}, hw), "large-v3")
            self.assertEqual(caption_model({**s, "live_whisper_model": "gigaam-v4"}, hw), "large-v3-turbo")
            installed.discard("large-v3-turbo")
            self.assertEqual(caption_model(s, hw), "large-v3")

    def test_job_waits_while_captions_hold_the_gpu(self):
        from app import transcriber

        calls = {"n": 0}

        def sessions():
            calls["n"] += 1
            return 1 if calls["n"] <= 2 else 0  # the recording ends after two checks

        with mock.patch("app.live.active_session_count", side_effect=sessions), \
                mock.patch.object(transcriber, "_free_vram_gb", return_value=1.0), \
                mock.patch.object(transcriber, "update_meeting_progress") as progress, \
                mock.patch.object(transcriber, "_check_cancel"), \
                mock.patch.object(transcriber.time, "sleep") as sleep:
            transcriber._wait_for_vram_after_live(1, "large-v3")
        self.assertEqual(sleep.call_count, 2)
        self.assertIn("субтитрами", progress.call_args_list[0].kwargs["stage_text"])
        with mock.patch("app.live.active_session_count", return_value=1), \
                mock.patch.object(transcriber, "_free_vram_gb", return_value=20.0), \
                mock.patch.object(transcriber.time, "sleep") as sleep:
            transcriber._wait_for_vram_after_live(1, "large-v3")
        sleep.assert_not_called()


class ModelDownloadForJobTest(unittest.TestCase):
    """A recording processed with a Whisper model that is not downloaded yet downloads it first."""

    def setUp(self):
        from app import model_manager

        self.mm = model_manager
        self.addCleanup(self.mm._setup_state.update, {"active": False, "error": ""})

    def test_downloads_into_the_app_folder_with_progress(self):
        seen = []

        def download(repo_id, revision, target_dir, label, base_pct, span_pct, on_progress=None):
            self.assertTrue(self.mm._setup_state["active"])  # the settings show this download
            on_progress(10.0, 100.0)

        with mock.patch.object(self.mm, "is_whisper_model_installed", return_value=False), \
                mock.patch.object(self.mm, "_download_hf_repo_with_progress", side_effect=download) as dl:
            self.mm.ensure_whisper_model("large-v3", lambda mb, total: seen.append((mb, total)))
        self.assertEqual(dl.call_args.kwargs["repo_id"], "Systran/faster-whisper-large-v3")
        self.assertRegex(dl.call_args.kwargs["revision"], r"^[0-9a-f]{40}$")  # a fixed commit, not main
        self.assertEqual(seen, [(10.0, 100.0)])
        self.assertFalse(self.mm._setup_state["active"])

    def test_a_failure_frees_the_downloader(self):
        with mock.patch.object(self.mm, "is_whisper_model_installed", return_value=False), \
                mock.patch.object(self.mm, "_download_hf_repo_with_progress", side_effect=OSError("no network")):
            with self.assertRaises(OSError):
                self.mm.ensure_whisper_model("large-v3")
        self.assertFalse(self.mm._setup_state["active"])
        self.assertIn("no network", self.mm._setup_state["error"])

    def test_waits_for_a_download_already_running(self):
        self.mm._setup_state["active"] = True
        checks = {"n": 0}

        def installed(model_id):
            checks["n"] += 1
            return checks["n"] > 2  # the other download (the same model) ends meanwhile

        with mock.patch.object(self.mm, "is_whisper_model_installed", side_effect=installed), \
                mock.patch.object(self.mm.time, "sleep"), \
                mock.patch.object(self.mm, "_download_hf_repo_with_progress") as dl:
            self.mm.ensure_whisper_model("large-v3")
        dl.assert_not_called()

    def test_a_downloaded_model_is_left_alone(self):
        with mock.patch.object(self.mm, "is_whisper_model_installed", return_value=True), \
                mock.patch.object(self.mm, "_download_hf_repo_with_progress") as dl:
            self.mm.ensure_whisper_model("large-v3")
        dl.assert_not_called()


class ScreenCaptureTest(unittest.TestCase):
    def test_capture_command(self):
        from pathlib import Path

        from app.screen_capture import capture_command

        cmd = capture_command("ffmpeg", "desktop", Path("out.mkv"))
        self.assertEqual(cmd[cmd.index("-i") + 1], "desktop")
        self.assertIn("gdigrab", cmd)
        cmd = capture_command("ffmpeg", "Zoom Meeting", Path("out.mkv"))
        self.assertEqual(cmd[cmd.index("-i") + 1], "title=Zoom Meeting")

    @unittest.skipUnless(__import__("shutil").which("ffmpeg"), "no ffmpeg on PATH")
    def test_screen_is_joined_with_both_sounds(self):
        import json
        import subprocess

        try:
            from app.main import screen_mix_command
        except ImportError:
            self.skipTest("fastapi not installed")
        d = tests.temp_dir(self)
        run = lambda *a: subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *a], check=True)
        run("-f", "lavfi", "-i", "testsrc=size=320x240:rate=10", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(d / "s.mkv"))
        run("-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", str(d / "mic.webm"))
        run("-f", "lavfi", "-i", "sine=frequency=880", "-t", "2", str(d / "sys.wav"))
        for audio in ([], [d / "sys.wav"], [d / "mic.webm", d / "sys.wav"]):
            dest = d / f"out{len(audio)}.mp4"
            subprocess.run(screen_mix_command("ffmpeg", d / "s.mkv", audio, dest), check=True)
            probe = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(dest)],
                                   capture_output=True, text=True, check=True)
            kinds = sorted(st["codec_type"] for st in json.loads(probe.stdout)["streams"])
            self.assertEqual(kinds, ["audio", "video"] if audio else ["video"])


@needs_deps
class UpdateSourceTest(unittest.TestCase):
    def test_only_this_repository_and_digests_must_agree(self):
        import httpx

        from app import updater

        base = updater.DOWNLOAD_PREFIX + "v9.0.0/"
        release = {"tag_name": "v9.0.0", "assets": [
            {"name": "Verbaliox-v9.0.0.zip", "browser_download_url": base + "Verbaliox-v9.0.0.zip", "digest": "sha256:" + "a" * 64},
            {"name": "SHA256SUMS.txt", "browser_download_url": "https://evil.example/SHA256SUMS.txt"},
        ]}
        real = httpx.Client
        transport = httpx.MockTransport(lambda req: httpx.Response(200, json=release))
        db.init_db()
        with mock.patch("httpx.Client", side_effect=lambda **kw: real(transport=transport, **kw)):
            latest = updater.check(force=True)["latest"]
        self.assertEqual(latest["zip_url"], base + "Verbaliox-v9.0.0.zip")
        self.assertIsNone(latest["sums_url"])  # a file from another host is ignored
        self.assertEqual(latest["zip_digest"], "a" * 64)

        sums = f"{'b' * 64}  Verbaliox-v9.0.0.zip\n"
        transport = httpx.MockTransport(lambda req: httpx.Response(200, text=sums))
        # the checksums are compared here; the signature has its tests in tests/test_updater.py
        with mock.patch("httpx.Client", side_effect=lambda **kw: real(transport=transport, **kw)), \
                mock.patch.object(updater, "check_signature"):
            updater._download({**latest, "sums_url": base + "SHA256SUMS.txt"})
        self.assertIn("не совпадают", updater.status()["download"]["error"])


if __name__ == "__main__":
    unittest.main()


class PinnedDownloadsTest(unittest.TestCase):
    """What the app downloads is fixed: the GPU wheel by a hash, Hugging Face models by a commit."""

    def test_the_gpu_wheel_has_a_hash_for_the_pinned_onnxruntime(self):
        import re
        from pathlib import Path

        from app.onnx_gpu import WHEEL_HASHES

        req = (Path(__file__).resolve().parents[1] / "requirements.txt").read_text(encoding="utf-8")
        version = re.search(r"^onnxruntime==([\w.]+)", req, flags=re.M).group(1)
        self.assertIn((version, "cp311"), WHEEL_HASHES)  # setup.bat and the release build use Python 3.11

    def test_hugging_face_downloads_name_a_revision(self):
        import re
        from pathlib import Path

        root = Path(__file__).resolve().parents[1] / "app"
        # Not pinned yet: the commit has to be read on the PC (Hugging Face is closed to the cloud session)
        known = set()
        loose = []
        for f in sorted(root.glob("*.py")):
            for m in re.finditer(r"\b(?:hf_hub_download|snapshot_download)\(([^()]*(?:\([^()]*\)[^()]*)*)\)", f.read_text(encoding="utf-8")):
                args = m.group(1)
                if "revision=" not in args and "*args" not in args and (f.name, args.strip()) not in known:
                    loose.append(f"{f.name}: {args.strip()[:80]}")
        self.assertEqual(loose, [])


class FfmpegOnStartTest(unittest.TestCase):
    """FFmpeg is fetched by itself at the start when there is none (Windows)."""

    def test_downloads_only_when_missing_on_windows(self):
        from app import ffmpeg_manager as fm

        with mock.patch.object(fm.sys, "platform", "win32"), mock.patch.object(fm, "start_ffmpeg_download") as start, \
                mock.patch.dict(fm.os.environ, {"VERBALIOX_NO_FFMPEG_AUTO": ""}):
            with mock.patch.object(fm, "find_tool", return_value=None):
                self.assertTrue(fm.ensure_on_start())
            with mock.patch.object(fm, "find_tool", return_value="C:/bin/ffmpeg.exe"):
                self.assertFalse(fm.ensure_on_start())
        self.assertEqual(start.call_count, 1)
        with mock.patch.object(fm.sys, "platform", "linux"), mock.patch.object(fm, "find_tool", return_value=None), \
                mock.patch.object(fm, "start_ffmpeg_download") as start:
            self.assertFalse(fm.ensure_on_start())
            start.assert_not_called()


class SetupWindowTest(unittest.TestCase):
    """The setup window of the launcher (build_exe.py) reads the steps setup.bat writes."""

    def test_setup_bat_speaks_to_the_window(self):
        from pathlib import Path

        root = Path(__file__).resolve().parent.parent
        for f in root.glob("*.bat"):  # cmd needs CRLF for its labels (goto, call :label)
            self.assertNotIn(b"\n", f.read_bytes().replace(b"\r\n", b""), f.name)
        bat = (root / "setup.bat").read_bytes()
        text = bat.decode("ascii")
        for step in ("uv", "venv", "packages"):
            self.assertIn(f"echo ##STEP {step}", text)
            self.assertIn(f'"##STEP {step}"', (root / "build_exe.py").read_text(encoding="utf-8"))
        self.assertIn('if not defined QUIET pause', text)
        # uv found also where winget leaves it; when winget gives none, a pinned uv release archive checked
        # by its SHA-256 goes into the program folder (found in the audit: an unpinned script was piped to
        # iex). Without uv only a Python 3.11 makes the environment (a Python 2.7 on PATH failed with "No
        # module named venv")
        self.assertIn(":find_uv", text)
        self.assertIn(r"WinGet\Packages\astral-sh.uv*", text)
        self.assertNotIn("install.ps1", text)
        self.assertNotIn("iex", text)
        self.assertRegex(text, r'set "UV_ZIP_URL=https://github\.com/astral-sh/uv/releases/download/\d+\.\d+\.\d+/uv-x86_64-pc-windows-msvc\.zip"')
        self.assertRegex(text, r'set "UV_ZIP_SHA256=[0-9a-f]{64}"')
        self.assertIn("Get-FileHash -Algorithm SHA256", text)
        self.assertIn('set "UV_DIR=%~dp0.uv"', text)
        self.assertIn('"%UV_DIR%\\uv.exe"', text)  # :find_uv looks there
        from app.pyenv import APP_UV

        self.assertEqual(APP_UV.parent.name, ".uv")  # and so does the app (the updater installs with it)
        self.assertIn("sys.version_info[:2] == (3, 11)", text)
        self.assertNotIn("python -m venv", text)
        self.assertIn("goto :venv_failed", text)
        # A uv that is found but does not run is skipped, and an environment uv made whose Python does
        # not run (a policy blocking programs in AppData) is made again on Python 3.11 of python.org
        self.assertIn('"%~1" --version >nul 2>nul', text)
        # twice where the environment is made, once for a kept one and once after mending its link (a moved
        # program folder, found in the audit: the environment is mended or made again, not left failing)
        self.assertEqual(text.count("call :venv_runs"), 4)
        moved = text.split("if defined UPDATE (")[1].split("\r\n)\r\n")[0]
        self.assertIn("call :venv_relink", moved)
        self.assertIn('rmdir /s /q ".venv"', moved)
        self.assertIn("UTF8Encoding $false", text)  # pyvenv.cfg stays UTF-8 without a BOM
        fallback = text.split("uv could not make a working environment")[1]
        self.assertIn('set "UV="', fallback[:fallback.index("if defined UV (")])
        self.assertIn("--accept-package-agreements\r\n", text)  # winget's answer goes to the log, not to nul
        # uv's downloads and Python stay in the program folder, not on the system disk / in AppData
        self.assertIn('set "UV_CACHE_DIR=%~dp0.uv-cache"', text)
        self.assertIn('set "UV_PYTHON_INSTALL_DIR=%~dp0python"', text)
        self.assertIn('rmdir /s /q ".uv-cache"', text)
        dub = (root / "setup_dub.bat").read_text(encoding="ascii")
        self.assertIn('"%UV%" pip install', dub)
        self.assertNotIn("where uv >nul", dub)

    def test_ollama_window_is_closed_after_its_install(self):
        from app import ollama_client as oc

        with mock.patch.object(oc.sys, "platform", "win32"), mock.patch.object(oc.subprocess, "run") as run, \
                mock.patch.object(oc.time, "sleep"):
            oc._close_ollama_app(seconds=0.01)
        self.assertTrue(run.called)
        self.assertEqual(run.call_args[0][0], ["taskkill", "/F", "/IM", "ollama app.exe"])


class InstallerTest(unittest.TestCase):
    """installer/verbaliox.iss: per user, and its file goes out with the release and its checksums."""

    def test_installer_is_per_user_and_released(self):
        from pathlib import Path

        root = Path(__file__).resolve().parent.parent
        iss = (root / "installer" / "verbaliox.iss").read_text(encoding="utf-8")
        self.assertIn("PrivilegesRequired=lowest", iss)  # no administrator rights; the app updates itself
        self.assertNotIn("PrivilegesRequiredOverridesAllowed", iss)  # and no switch to Program Files
        self.assertTrue((root / "installer" / "verbaliox.iss").read_bytes().startswith(b"\xef\xbb\xbf"))  # Russian texts as UTF-8
        from app.autostart import FORMER_VALUE_NAME, VALUE_NAME

        for name in (VALUE_NAME, FORMER_VALUE_NAME):  # "Start with Windows" goes with the program
            self.assertIn(f'ValueName: "{name}"; Flags: uninsdeletevalue', iss)
        self.assertIn("AppMutex=Local\\Verbaliox.Desktop.Window", iss)
        from app.autostart import UNINSTALL_KEY

        app_id = UNINSTALL_KEY.rsplit("\\", 1)[1].removesuffix("_is1")
        self.assertIn("AppId={" + app_id + "\n", iss)  # the program updates this entry's version
        self.assertIn('"Local\\\\Verbaliox.Desktop.Window"', (root / "run.py").read_text(encoding="utf-8"))
        self.assertIn("OutputBaseFilename=Verbaliox-Installer-v{#AppVersion}", iss)
        wf = (root / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("installer\\verbaliox.iss", wf)
        self.assertIn("Verbaliox-Installer-*.exe", wf)
        self.assertIn('$setup.FullName -Algorithm SHA256', wf)  # in SHA256SUMS.txt, so signed

    def test_a_move_removes_the_old_folder_only_by_the_program_s_name(self):
        """Found in a review: after a move the old folder chosen at the install («D:\\Tools», shared with other
        programs) was deleted whole. As the uninstall does, only a folder named Verbaliox or VerbaScribe goes."""
        import re
        from pathlib import Path

        iss = (Path(__file__).resolve().parent.parent / "installer" / "verbaliox.iss").read_text(encoding="utf-8")
        step = iss[iss.index("procedure CurStepChanged"):iss.index("function InitializeUninstall")]
        branches = re.split(r"\belse if\b", step)
        removing = [b for b in branches if "DelTree(OldAppDir" in b]
        self.assertEqual(len(removing), 1)
        self.assertIn("not OwnFolder(OldAppDir)", step[:step.index("DelTree(OldAppDir")])
        self.assertIn("ru.OldShared=", iss)
        self.assertIn("en.OldShared=", iss)

    def test_the_signing_key_never_shares_a_runner_with_third_party_packages(self):
        """release.yml: packages from PyPI (hash-locked) only in the test job; build and sign-publish
        install nothing; the secret and the write token only in sign-publish, which runs only with a tag."""
        import re
        from pathlib import Path

        root = Path(__file__).resolve().parent.parent
        wf = (root / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        head, jobs = wf.split("\njobs:\n", 1)
        parts = re.split(r"^  ([a-z-]+):\n", jobs, flags=re.M)
        job = dict(zip(parts[1::2], parts[2::2]))
        self.assertEqual(list(job), ["test", "build", "sign-publish"])
        self.assertIn("permissions:\n  contents: read", head)
        self.assertIn("pip install --require-hashes -r requirements-test.txt", job["test"])
        for name in ("build", "sign-publish"):
            self.assertNotRegex(job[name], r"pip install|uv pip|pipx|uvx")
        for name in ("test", "build"):
            self.assertNotIn("secrets.", job[name])
            self.assertNotIn("github.token", job[name])
            self.assertIn("contents: read", job[name])
        self.assertIn("RELEASE_SIGNING_KEY: ${{ secrets.RELEASE_SIGNING_KEY }}", job["sign-publish"])
        self.assertIn("contents: write", job["sign-publish"])
        self.assertIn("needs: build", job["sign-publish"])
        self.assertIn("if: startsWith(github.ref, 'refs/tags/') || inputs.tag != ''", job["sign-publish"])
        self.assertIn("does not match SHA256SUMS.txt", job["sign-publish"])
        self.assertEqual(wf.count("persist-credentials: false"), 3)
        for action in re.findall(r"uses: (\S+)", wf):  # every action pinned by its commit
            self.assertRegex(action, r"@[0-9a-f]{40}$")
        lock = (root / "requirements-test.txt").read_text(encoding="utf-8")
        self.assertIn("--generate-hashes", lock.splitlines()[1])
        for line in (root / "requirements-test.in").read_text(encoding="utf-8").splitlines():
            name = re.match(r"[A-Za-z0-9_.-]+", line)
            if name and not line.startswith("#"):
                self.assertRegex(lock, rf"(?im)^{re.escape(name.group(0))}==")

    def test_installer_shows_the_folder_and_moves_the_program(self):
        """The folder page says where Verbaliox is installed; another folder takes the environment, the
        models and uv's Python along, and pyvenv.cfg and OLLAMA_MODELS follow."""
        from pathlib import Path

        iss = (Path(__file__).resolve().parent.parent / "installer" / "verbaliox.iss").read_text(encoding="utf-8-sig")
        self.assertIn("DisableDirPage=no", iss)
        self.assertIn("ru.AlreadyInstalled=", iss)
        self.assertIn("en.AlreadyInstalled=", iss)
        for name in (".venv", ".venv-dub", "models", "python"):
            self.assertIn(f"MoveHeavy('{name}');", iss)
        self.assertIn("FixVenv('.venv');", iss)
        self.assertIn("FixOllamaModels();", iss)
        for name in (".uv-cache", ".uv", "python"):
            self.assertIn(f'Name: "{{app}}\\{name}"', iss)


class DisplaySanitizeTest(unittest.TestCase):
    """Colours, times and ids from the database reach markup only as #rrggbb and numbers (a backup
    restored from elsewhere could carry markup in them)."""

    def test_hostile_values_are_neutralized(self):
        from app.database import _sanitize_display

        d = {"speakers": {"S1": {"name": "A", "color": '"><button data-click="fetch">'}, "S2": {"color": "#30D158"}},
             "segments": [{"id": "1 onclick", "start": '"><b>', "end": "12.5", "text": "x"}]}
        _sanitize_display(d)
        self.assertEqual(d["speakers"]["S1"]["color"], "#0A84FF")
        self.assertEqual(d["speakers"]["S2"]["color"], "#30D158")
        self.assertEqual((d["segments"][0]["id"], d["segments"][0]["start"], d["segments"][0]["end"]), (0, 0.0, 12.5))


class ModelSetupSelectTest(unittest.TestCase):
    """A Whisper model downloaded as the Russian model (select=False) does not replace the main one."""

    def _run(self, select):
        from app import model_manager as mm

        class _Now:
            def __init__(self, target, daemon=None):
                self.target = target

            def start(self):
                self.target()

        with mock.patch.object(mm, "_download_hf_repo_with_progress"), \
                mock.patch.object(mm, "update_settings") as upd, \
                mock.patch.object(mm.threading, "Thread", _Now):
            mm._setup_state["active"] = False
            mm.start_models_setup(mm.WHISPER_CATALOG[0]["id"], install_diarizer=False, select=select)
        return upd

    def test_select_flag(self):
        self.assertTrue(self._run(True).called)
        self.assertFalse(self._run(False).called)


class RequirementsMarkTest(unittest.TestCase):
    """.venv records the requirements.txt it was installed from; the launcher updates it on a mismatch."""

    def test_mark_written_and_kept(self):
        import tempfile
        from pathlib import Path

        from app.pyenv import REQUIREMENTS_MARK, mark_requirements, requirements_hash

        with tempfile.TemporaryDirectory() as d:
            app = Path(d)
            (app / "requirements.txt").write_text("a==1\n", encoding="utf-8")
            mark_requirements(app)  # no .venv: nothing to mark
            self.assertFalse((app / REQUIREMENTS_MARK).exists())
            (app / ".venv").mkdir()
            mark_requirements(app, only_if_missing=True)
            first = (app / REQUIREMENTS_MARK).read_text(encoding="ascii")
            self.assertEqual(first, requirements_hash(app))
            (app / "requirements.txt").write_text("a==2\n", encoding="utf-8")
            mark_requirements(app, only_if_missing=True)  # a mark from an older install stays as it is
            self.assertEqual((app / REQUIREMENTS_MARK).read_text(encoding="ascii"), first)
            mark_requirements(app)
            self.assertNotEqual((app / REQUIREMENTS_MARK).read_text(encoding="ascii"), first)

    def test_setup_and_launcher_use_the_same_mark(self):
        from pathlib import Path

        import build_exe
        from app.pyenv import REQUIREMENTS_MARK

        root = Path(__file__).resolve().parent.parent
        bat = (root / "setup.bat").read_text(encoding="utf-8")
        self.assertIn(REQUIREMENTS_MARK.name, bat)
        self.assertIn("if not defined UPDATE if exist .venv rmdir /s /q .venv", bat)  # an update never removes .venv
        self.assertIn('"' + REQUIREMENTS_MARK.name + '"', build_exe.CS_SOURCE)
        self.assertIn("RequirementsChanged(baseDir)", build_exe.CS_SOURCE)


class SpeechModelSettingTest(unittest.TestCase):
    """The speech model settings take only models of the catalog (D3)."""

    def test_only_catalog_models(self):
        from app.settings_schema import clean as validate_setting

        self.assertEqual(validate_setting("whisper_model", "large-v3-turbo"), "large-v3-turbo")
        self.assertEqual(validate_setting("speech_model_ru", "gigaam-v4"), "gigaam-v4")
        self.assertEqual(validate_setting("speech_model_ru", ""), "")
        self.assertEqual(validate_setting("live_whisper_model", "auto"), "auto")
        for key in ("whisper_model", "speech_model_ru", "live_whisper_model"):
            with self.assertRaises(ValueError):
                validate_setting(key, "someone/evil-repo")


class PartialTranscriptModelTest(unittest.TestCase):
    """A fragment a cancelled run left gets no model at the next start, so it never becomes a version."""

    def test_fragment_of_a_cancelled_run(self):
        from app.database import (create_meeting, get_connection, get_meeting, init_db, save_meeting_results,
                                  update_meeting_fields, update_meeting_progress)

        init_db()
        m = create_meeting(title="x", filename="x.wav", media_path="")
        update_meeting_fields(m["id"], model_name="auto")
        save_meeting_results(m["id"], segments=[{"id": 0, "start": 0, "end": 1, "speaker": "S", "text": "обрывок"}],
                             speakers={"S": {"name": "A", "color": "#0A84FF"}})
        update_meeting_progress(m["id"], status="cancelled")
        conn = get_connection()
        conn.execute("UPDATE meetings SET transcript_model = 'auto' WHERE id = ?", (m["id"],))  # an older start
        conn.commit()
        conn.close()
        init_db()
        self.assertEqual(get_meeting(m["id"])["transcript_model"], "")


class OnnxDeleteTest(unittest.TestCase):
    """Deleting one GigaAM / Parakeet model leaves the other loaded and waits for live captions."""

    def test_only_the_deleted_model_is_released(self):
        from app import asr_onnx

        with mock.patch.dict(asr_onnx._loaded, {"gigaam-v4": object(), "parakeet-v3": object()}, clear=True):
            asr_onnx.delete_model("gigaam-v4")
            self.assertEqual(list(asr_onnx._loaded), ["parakeet-v3"])

    def test_its_files_are_no_longer_taken_for_present(self):
        """Found in an audit: the files seen on disk were remembered past the delete, and a variant of the deleted
        model read as there."""
        from app import asr_onnx

        d = tests.temp_dir(self)
        (d / "model.onnx").write_bytes(b"x")
        variant = {"files": ["model.onnx"]}
        with mock.patch.object(asr_onnx, "model_dir", return_value=d), \
                mock.patch.object(asr_onnx, "_present", {("parakeet-v3", "model.onnx")}) as present:
            self.assertTrue(asr_onnx._has_files("gigaam-v4", variant))
            asr_onnx.delete_model("gigaam-v4")
            self.assertFalse(d.exists())
            self.assertFalse(asr_onnx._has_files("gigaam-v4", variant))
            self.assertEqual(present, {("parakeet-v3", "model.onnx")})  # the other model's stay

    def test_refused_while_live_captions_use_it(self):
        from fastapi import HTTPException

        from app import live
        import app.main  # noqa: F401 - the routers import from it
        from app.api.system import api_onnx_delete

        with mock.patch.object(live, "model_in_use", return_value=True), \
                mock.patch("app.asr_onnx.delete_model") as delete:
            with self.assertRaises(HTTPException) as e:
                api_onnx_delete("parakeet-v3")
        self.assertEqual(e.exception.status_code, 409)
        delete.assert_not_called()


class UrlImportRestartTest(unittest.TestCase):
    """A download by link still running is not started a second time."""

    def test_running_download_is_not_doubled(self):
        import threading

        from app import url_import

        with mock.patch.dict(url_import._cancel, {77: threading.Event()}), \
                mock.patch.object(url_import.threading, "Thread") as thread:
            self.assertFalse(url_import.restart(77, "https://example.com/v"))
        thread.assert_not_called()


class ProgramFolderDownloadsTest(unittest.TestCase):
    """uv's cache and Python, and Ollama's models when the app installs Ollama, go next to the program."""

    def test_uv_inherits_the_program_folder(self):
        import os

        from app import paths

        self.assertEqual(os.environ.get("UV_CACHE_DIR"), str(paths.UV_CACHE_DIR))
        self.assertEqual(os.environ.get("UV_PYTHON_INSTALL_DIR"), str(paths.UV_PYTHON_DIR))
        self.assertEqual(paths.UV_PYTHON_DIR.parent, paths.APP_DIR)

    def test_ollama_models_next_to_the_program_only_when_nothing_is_chosen(self):
        import os
        import tempfile
        from pathlib import Path

        from app import ollama_client as oc

        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as models:
            env = {k: v for k, v in os.environ.items() if k != "OLLAMA_MODELS"}
            with mock.patch.object(oc.sys, "platform", "win32"), mock.patch.dict(oc.os.environ, env, clear=True), \
                    mock.patch.object(oc, "_user_env", return_value=""), \
                    mock.patch.object(oc.Path, "home", return_value=Path(home)), \
                    mock.patch("app.paths.MODELS_DIR", Path(models)), \
                    mock.patch.object(oc.subprocess, "run") as run:
                oc.use_program_folder_for_ollama_models()
                self.assertEqual(oc.os.environ["OLLAMA_MODELS"], str(Path(models) / "ollama"))
                self.assertEqual(run.call_args[0][0][:2], ["setx", "OLLAMA_MODELS"])
            # Models already in Ollama's own folder: nothing changes, they would be left behind
            (Path(home) / ".ollama" / "models").mkdir(parents=True)
            with mock.patch.object(oc.sys, "platform", "win32"), mock.patch.dict(oc.os.environ, env, clear=True), \
                    mock.patch.object(oc, "_user_env", return_value=""), \
                    mock.patch.object(oc.Path, "home", return_value=Path(home)), \
                    mock.patch.object(oc.subprocess, "run") as run:
                oc.use_program_folder_for_ollama_models()
                self.assertNotIn("OLLAMA_MODELS", oc.os.environ)
                run.assert_not_called()


class OllamaForceUnloadTest(unittest.TestCase):
    """Unloading waits until Ollama has really let the model go; one it keeps has its runner stopped."""

    def _run(self, loaded_seq, local=True):
        from app import vram

        seq = iter(loaded_seq)
        last = [loaded_seq[-1]]
        clock = [1000.0]

        def loaded():
            try:
                last[0] = next(seq)
            except StopIteration:
                pass
            return [{"name": n} for n in last[0]]

        with mock.patch.object(vram, "OLLAMA_UNLOAD_WAIT_SEC", 1.0), mock.patch.object(vram, "OLLAMA_AFTER_STOP_SEC", 1.0), \
                mock.patch.object(vram, "_ollama_ps", side_effect=lambda timeout=0.8: loaded()), \
                mock.patch.object(vram, "_retry_unload_later"), \
                mock.patch.object(vram, "_stop_ollama_runners") as stop, \
                mock.patch.object(vram, "_ollama_base", return_value="http://127.0.0.1:11434"), \
                mock.patch("app.ollama_client._ollama_address", return_value=("127.0.0.1" if local else "10.0.0.5", 11434)), \
                mock.patch.object(vram.httpx, "Client"), \
                mock.patch("time.time", side_effect=lambda: clock[0]), \
                mock.patch("time.sleep", side_effect=lambda sec: clock.__setitem__(0, clock[0] + sec)):
            left = vram.ollama_unload(["qwen3.5:4b"])
        return left, stop

    def test_gone_after_asking(self):
        left, stop = self._run([["qwen3.5:4b"], []])
        self.assertEqual(left, [])
        stop.assert_not_called()

    def test_kept_model_has_its_runner_stopped(self):
        left, stop = self._run([["qwen3.5:4b"]] * 3 + [[]])
        stop.assert_called_once_with(["qwen3.5:4b"])  # this model's runner, not every one on the computer

    def test_the_runners_are_found_by_the_models_weights(self):
        from app import vram

        show = mock.Mock()
        show.json.return_value = {"modelfile": "FROM C:\\Users\\me\\.ollama\\models\\blobs\\sha256-2bada8a74506abcdef\nTEMPLATE x"}
        client = mock.MagicMock()
        client.__enter__.return_value.post.return_value = show
        with mock.patch.object(vram.httpx, "Client", return_value=client), \
                mock.patch.object(vram, "_ollama_base", return_value="http://127.0.0.1:11434"), \
                mock.patch("subprocess.run") as run:
            vram._stop_ollama_runners(["qwen3.5:4b"])
        cmd = " ".join(run.call_args[0][0])
        self.assertIn("sha256-2bada8a74506abcdef", cmd)
        with mock.patch.object(vram, "_model_blobs", return_value=[]), mock.patch("subprocess.run") as run:
            vram._stop_ollama_runners(["unknown"])
        run.assert_not_called()  # not found: nothing is stopped

    def test_ollama_on_another_computer_is_never_stopped(self):
        left, stop = self._run([["qwen3.5:4b"]], local=False)
        self.assertEqual(left, ["qwen3.5:4b"])
        stop.assert_not_called()


class TorchCudaArchTest(unittest.TestCase):
    """A card PyTorch has no kernels for ("no kernel image is available") runs the speaker model on the
    processor, and a failure on the card is done again there."""

    def test_arch_support(self):
        from app.hardware import _arch_supported

        cu126 = ["sm_50", "sm_60", "sm_61", "sm_70", "sm_75", "sm_80", "sm_86", "sm_90"]
        self.assertTrue(_arch_supported((8, 6), cu126))   # RTX 30
        self.assertTrue(_arch_supported((8, 9), cu126))   # RTX 40 runs the sm_86 binary (same major)
        self.assertFalse(_arch_supported((12, 0), cu126))  # RTX 50: none for it, no PTX
        self.assertTrue(_arch_supported((12, 0), cu126 + ["compute_90"]))  # PTX compiled for the card
        self.assertFalse(_arch_supported((3, 5), cu126))  # a card older than the build

    def test_card_failure_is_done_again_on_the_processor(self):
        import numpy as np

        from app import diarizer

        devices = []

        def get_encoder(device="cpu"):
            devices.append(device)
            diarizer._ecapa_device = "cuda:0" if device.startswith("cuda") else "cpu"
            diarizer._ecapa_model = object()
            return diarizer._ecapa_model

        calls = []

        def embed(encoder, chunks, progress=None):
            calls.append(diarizer._ecapa_device)
            if diarizer._ecapa_device != "cpu":
                raise RuntimeError("CUDA error: no kernel image is available for execution on the device")
            return [np.ones(4, dtype=np.float32) for _ in chunks]

        segs = [{"start": 0.0, "end": 3.0, "text": "раз два три", "words": []},
                {"start": 3.0, "end": 6.0, "text": "четыре пять", "words": []}]
        with mock.patch.object(diarizer, "_get_ecapa_encoder", side_effect=get_encoder), \
                mock.patch.object(diarizer, "_embed_slices", side_effect=embed), \
                mock.patch.object(diarizer.sf, "read", return_value=(np.random.default_rng(0).uniform(-0.3, 0.3, 16000 * 6).astype(np.float32), 16000)):
            speakers, merged = diarizer.diarize_and_merge_segments("x.wav", segs, device="cuda")
        self.assertEqual(calls, ["cuda:0", "cpu"])
        self.assertEqual(devices[-1], "cpu")
        self.assertTrue(merged)


class TaskPruneTest(unittest.TestCase):
    """Tasks are found with a second look at each one; a renamed speaker's tasks follow the name."""

    def test_repeats_go_and_none_is_cut_by_count(self):
        from app.commitments import prune

        items = [{"what": "Подготовить отчёт к пятнице", "who": "Иван", "due": "пятница"},
                 {"what": "подготовить отчёт к пятнице.", "who": "Иван", "due": ""},
                 {"what": "Отправить отчёт Петру", "who": "Анна", "due": ""},
                 {"what": "Отправить отчёт Марии", "who": "Анна", "due": ""}]
        self.assertEqual([x["what"] for x in prune(items)],
                         ["Подготовить отчёт к пятнице", "Отправить отчёт Петру", "Отправить отчёт Марии"])
        verbs = ["Отправить", "Подготовить", "Проверить", "Согласовать", "Обновить", "Созвониться о", "Написать про",
                 "Собрать", "Посчитать", "Найти"]
        topics = ["бюджет", "договор с поставщиком", "макет главной", "план релиза"]
        many = [{"what": f"{v} {tp}", "who": "Иван", "due": ""} for tp in topics for v in verbs]
        self.assertEqual(len(prune(many)), 40)  # no limit: what is a task is decided by the second look
        moment = [{"what": "Отправить отчёт Петру", "who": "Анна", "due": "", "at": 100.0},
                  {"what": "Отправить Петру отчёт", "who": "Анна", "due": "", "at": 102.0},
                  {"what": "Проверить отчёт Петру", "who": "Анна", "due": "", "at": 400.0}]
        self.assertEqual(len(prune(moment)), 2)  # the same moment in other words: once

    def test_second_look_keeps_only_what_it_confirms(self):
        from app.commitments import verify

        items = [{"who": "Иван", "what": "Отправить отчёт", "quote": "я отправлю отчёт завтра", "at": 60.0, "due": ""},
                 {"who": "Анна", "what": "Работать над макетом", "quote": "я сейчас делаю макет", "at": 120.0, "due": ""},
                 {"who": "", "what": "Обсудить бюджет", "quote": "надо бы обсудить бюджет", "at": None, "due": ""}]
        m = {"segments": [{"start": 55.0, "speaker": "S1", "text": "я отправлю отчёт завтра"},
                          {"start": 118.0, "speaker": "S2", "text": "я сейчас делаю макет"}],
             "speakers": {"S1": {"name": "Иван"}, "S2": {"name": "Анна"}}}
        asked = []

        class Llm:
            def chat(self, system, user, short=False):
                asked.append(user)
                return "1: да\n2: нет\n3: нет"

        self.assertEqual([x["what"] for x in verify(items, m, Llm())], ["Отправить отчёт"])
        self.assertIn("я отправлю отчёт завтра", asked[0])  # the lines around the moment go with it

        class Mute:
            def chat(self, system, user, short=False):
                return "не знаю"

        self.assertEqual(len(verify(items, m, Mute())), 3)  # no readable answer: the first pass stands

        class Reword:  # reported by the user: tasks read as words of the talk glued together
            def chat(self, system, user, short=False):
                return "1: да — прислать отчёт по проекту завтра\n2: нет\n3: да — x"

        got = verify(items, m, Reword())
        self.assertEqual([x["what"] for x in got], ["Прислать отчёт по проекту завтра", "Обсудить бюджет"])  # «x»: too short, kept as it was
        self.assertEqual(got[0]["quote"], "я отправлю отчёт завтра")  # the words of the recording stay

    def test_rename_moves_the_tasks(self):
        from app import commitments
        from app.database import create_meeting, init_db

        init_db()
        m = create_meeting(title="Задачи", filename="t.wav", media_path="")
        t = commitments.create("Сделать макет", who="Участник 2", meeting_id=m["id"])
        commitments.rename_person(m["id"], "участник 2", "Ольга")
        self.assertEqual(commitments.get_task(t["id"])["who"], "Ольга")


class TaskPartsTest(unittest.TestCase):
    """A long meeting is read for tasks part by part, to its end; a promise on a border is seen whole."""

    def test_parts_cover_everything_and_overlap(self):
        from app.commitments import PART_OVERLAP_LINES, transcript_parts

        lines = [f"[{i // 60:02d}:{i % 60:02d}] Иван: реплика номер {i} " + "слово " * 20 for i in range(300)]
        parts = transcript_parts(lines, 8000)
        self.assertGreater(len(parts), 3)
        self.assertTrue(all(len(p) <= 8000 + 200 for p in parts))
        self.assertIn(lines[-1], parts[-1])  # the end of the meeting is read
        for a, b in zip(parts, parts[1:]):
            self.assertEqual(a.split("\n")[-PART_OVERLAP_LINES:], b.split("\n")[:PART_OVERLAP_LINES])
        self.assertEqual(transcript_parts(lines[:3], 8000), ["\n".join(lines[:3])])

    def test_every_part_is_asked(self):
        from app import commitments
        from app.database import create_meeting, init_db, save_meeting_results

        init_db()
        m = create_meeting(title="Длинная", filename="l.wav", media_path="")
        segs = [{"id": i, "start": i * 30.0, "end": i * 30.0 + 25, "speaker": "S1", "text": f"фраза {i} " + "текст " * 30}
                for i in range(120)]
        save_meeting_results(m["id"], segments=segs, speakers={"S1": {"name": "Иван", "color": "#0A84FF"}})
        asked = []

        class Llm:
            max_chars = 11000

            def chat(self, system, user, short=False):
                asked.append(user)
                return ""

        with mock.patch("app.llm.target", return_value=Llm()):
            commitments.extract(m["id"])
        self.assertGreater(len(asked), 1)
        self.assertIn("фраза 119", asked[-1])  # the last minutes too


class OllamaAnswerLengthTest(unittest.TestCase):
    """A small model caught in a loop stops at a set length instead of writing for many minutes."""

    def test_num_predict_is_sent(self):
        from app import ollama_client as oc
        from app.database import init_db

        init_db()

        sent = {}

        class Resp:
            status_code = 200

            def json(self):
                return {"message": {"content": "ответ"}}

        class Client:
            def __init__(self, *a, **k):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def post(self, url, json=None):
                sent.update(json)
                return Resp()

        with mock.patch.object(oc.httpx, "Client", Client), mock.patch.object(oc, "raise_for_ollama"), \
                mock.patch("app.hardware._gpu_probe", return_value=("RTX 3080", 10.0, 9.0)):
            self.assertEqual(oc._ollama_chat("http://127.0.0.1:11434", "qwen2.5:1.5b", "s", "u"), "ответ")
        self.assertEqual(sent["options"]["num_predict"], oc.LLM_MAX_ANSWER_TOKENS_LARGE)  # room with 32k
        self.assertEqual(sent["options"]["num_ctx"], 32768)  # a card of 10 GB reads 32k at once
        self.assertLess(oc.LLM_MAX_ANSWER_TOKENS, oc.LLM_NUM_CTX)
        self.assertLess(oc.LLM_MAX_ANSWER_TOKENS_LARGE, oc.LLM_RETRY_ANSWER_TOKENS)  # a cut answer still gets more


class CutAnswerTest(unittest.TestCase):
    def test_a_cut_answer_is_asked_again_with_room_and_short_ones_do_not_reason(self):
        from app import ollama_client as oc

        db.init_db()  # the settings are read (idle_unload): not left to a test run before this one

        sent = []

        class Resp:
            status_code = 200

            def __init__(self, data):
                self._d = data

            def json(self):
                return self._d

        answers = iter([{"message": {"content": "оборв"}, "done_reason": "length"},
                        {"message": {"content": "целиком"}, "done_reason": "stop"}])

        class Client:
            def __init__(self, *a, **k):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def post(self, url, json=None):
                sent.append({**json, "options": dict(json["options"])})
                return Resp(next(answers))

        with mock.patch.object(oc.httpx, "Client", Client), mock.patch.object(oc, "raise_for_ollama"), \
                mock.patch("app.llm_text._ask_ollama", return_value=True):
            self.assertEqual(oc._ollama_chat("http://127.0.0.1:11434", "gemma4:e4b", "s", "u"), "целиком")
        self.assertEqual([x["options"]["num_predict"] for x in sent], [oc.llm_max_answer_tokens(), oc.LLM_RETRY_ANSWER_TOKENS])
        self.assertNotIn("think", sent[0])  # gemma4 reasons over a summary
        sent.clear()
        answers = iter([{"message": {"content": "Название"}, "done_reason": "stop"}])
        with mock.patch.object(oc.httpx, "Client", Client), mock.patch.object(oc, "raise_for_ollama"), \
                mock.patch("app.llm_text._ask_ollama", return_value=True):
            oc._ollama_chat("http://127.0.0.1:11434", "gemma4:e4b", "s", "u", short=True)
        self.assertEqual(sent[0]["think"], False)  # a title: no reasoning first
        sent.clear()
        loop = "\n".join(["- пункт"] * 20)
        answers = iter([{"message": {"content": loop}, "done_reason": "length"}])
        with mock.patch.object(oc.httpx, "Client", Client), mock.patch.object(oc, "raise_for_ollama"), \
                mock.patch("app.llm_text._ask_ollama", return_value=True):
            oc._ollama_chat("http://127.0.0.1:11434", "gemma4:e4b", "s", "u")
        self.assertEqual(len(sent), 1)  # gone round in circles: more room would give more of the same

    def test_a_loaded_model_shows_its_size_when_ollama_says_too_little(self):
        from app.vram import _shown_size

        self.assertEqual(_shown_size({"size": 5.4e9, "size_vram": 0.5e9}), 5.4e9)  # gemma4 on the PC
        self.assertEqual(_shown_size({"size": 5.4e9, "size_vram": 5.0e9}), 5.0e9)

    def test_a_loaded_model_is_never_shown_smaller_than_its_file(self):
        """Reported by the user: gemma always showed 0.5 GB (Ollama said that much for both its sizes)."""
        from unittest import mock

        from app import vram

        ps = [{"name": "gemma4:e4b", "size": 0.5 * 2**30, "size_vram": 0.5 * 2**30}]
        with mock.patch.object(vram, "_ollama_ps", return_value=ps), \
                mock.patch.object(vram, "_disk_sizes", return_value={"gemma4:e4b": 9.6 * 2**30}):
            self.assertEqual(vram.ollama_loaded()[0]["size_vram_gb"], 9.6)
        ps = [{"name": "gemma4:e4b", "size": 10.2 * 2**30, "size_vram": 10.2 * 2**30}]
        with mock.patch.object(vram, "_ollama_ps", return_value=ps), \
                mock.patch.object(vram, "_disk_sizes", return_value={"gemma4:e4b": 9.6 * 2**30}):
            self.assertEqual(vram.ollama_loaded()[0]["size_vram_gb"], 10.2)  # what it says, when it is believable

    def test_reasoning_without_its_opening_tag_is_dropped(self):
        from app.llm_text import strip_think

        self.assertEqual(strip_think("думаю, думаю</think>\nОтвет"), "Ответ")
        self.assertEqual(strip_think("<think>a</think>Ответ"), "Ответ")


class EditsDuringMergeTest(unittest.TestCase):
    def test_a_merge_of_versions_holds_the_edits_like_a_transcription(self):
        from app import transcriber

        with transcriber._jobs_lock:
            transcriber._queue.append({"id": 424242, "kind": "merge", "lang": None, "queued_at": 0, "started_at": None})
        try:
            self.assertTrue(transcriber.is_transcribing(424242))
        finally:
            with transcriber._jobs_lock:
                transcriber._queue[:] = [q for q in transcriber._queue if q["id"] != 424242]
        self.assertFalse(transcriber.is_transcribing(424242))


class TranslateKeepAliveTest(unittest.TestCase):
    def test_translation_keeps_the_model_as_long_as_the_settings_say(self):
        from app import llm_translate, ollama_client

        sent = {}

        class Answer:
            status_code = 200

            def json(self):
                return {"message": {"content": "1. hi"}}

        class Client:
            def __init__(self, **kw):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *a):
                pass

            def post(self, url, json):
                sent.update(json)
                return Answer()

        with mock.patch.object(llm_translate.httpx, "Client", Client), mock.patch.object(llm_translate, "raise_for_ollama"), \
                mock.patch("app.idle_unload.ollama_keep_alive", return_value="10m"), \
                mock.patch.object(ollama_client, "_work_started"), mock.patch.object(ollama_client, "_work_done") as done:
            self.assertEqual(llm_translate.ollama_chat("http://127.0.0.1:11434", "qwen3:8b", "s", "u"), "1. hi")
        self.assertEqual(sent["keep_alive"], "10m")  # not a fixed 5 min
        done.assert_called_once()  # counted as work: the model leaves after it like after an overview
