"""The sound of a recording extracted by FFmpeg (app/audio_utils.extract_audio_16k_mono): a part written by a failed or
cancelled extraction does not stay on the disk. Found in a review: a partial «meeting_12.wav» of a job that failed on a
full disk stayed for good (its name is never taken for an orphan), hundreds of megabytes when the disk is short."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:
    from app import audio_utils
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    audio_utils = None


@unittest.skipIf(audio_utils is None, "app dependencies not installed")
class PartialExtractionTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.out = self.dir / "meeting_12.wav"
        patches = [mock.patch.object(audio_utils, "find_tool", return_value="ffmpeg"),
                   mock.patch.object(audio_utils, "tool_cmd", return_value="ffmpeg")]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def _half_written(self, error):
        def run(cmd, flags, check_cancel):
            Path(cmd[-1]).write_bytes(b"RIFF" + b"\0" * 5000)  # a part written, then the disk is full
            if isinstance(error, BaseException):
                raise error
            return subprocess.CompletedProcess(cmd, 1, "", "No space left on device")
        return run

    def test_a_failed_extraction_leaves_no_part(self):
        with mock.patch.object(audio_utils, "_run_ffmpeg", side_effect=self._half_written(None)):
            with self.assertRaisesRegex(RuntimeError, "не осталось места"):
                audio_utils.extract_audio_16k_mono("in.m4a", self.out)
        self.assertFalse(self.out.exists())

    def test_a_cancelled_extraction_leaves_no_part(self):
        class Cancelled(Exception):
            pass

        with mock.patch.object(audio_utils, "_run_ffmpeg", side_effect=self._half_written(Cancelled())):
            with self.assertRaises(Cancelled):
                audio_utils.extract_audio_16k_mono("in.m4a", self.out)
        self.assertFalse(self.out.exists())

    def test_without_ffmpeg_a_file_there_already_stays(self):
        # found on CI: a job without FFmpeg removed the 16 kHz sound kept from before (nothing was written over it)
        self.out.write_bytes(b"RIFF" + b"\0" * 5000)
        with mock.patch.object(audio_utils, "find_tool", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "FFmpeg не найден"):
                audio_utils.extract_audio_16k_mono("in.m4a", self.out)
        self.assertTrue(self.out.exists())

    def test_a_done_extraction_is_kept(self):
        def run(cmd, flags, check_cancel):
            Path(cmd[-1]).write_bytes(b"RIFF" + b"\0" * 5000)
            return subprocess.CompletedProcess(cmd, 0, "", "")

        with mock.patch.object(audio_utils, "_run_ffmpeg", side_effect=run):
            self.assertEqual(audio_utils.extract_audio_16k_mono("in.m4a", self.out), self.out)
        self.assertTrue(self.out.exists())


if __name__ == "__main__":
    unittest.main()
