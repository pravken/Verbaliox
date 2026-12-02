"""The levelling of «Чистый звук» and of the cleanup before recognition keeps the first and the last seconds
(reported by the user: speech from 0:00 and up to the very end was faded out in the exported sound)."""

import math
import shutil
import subprocess
import tempfile
import unittest
from array import array
from pathlib import Path

from app.audio_utils import VOICE_LEVEL_FILTER
from app.media_cut import DENOISE_FILTER

RATE = 16000


def _levels(ffmpeg: str, src: Path, afilter: str) -> list:
    """dB of each half second of `src` through `afilter`."""
    raw = subprocess.run([ffmpeg, "-v", "error", "-i", str(src), "-af", afilter, "-f", "s16le", "-ac", "1",
                          "-ar", str(RATE), "-"], capture_output=True, check=True).stdout
    x = array("h", raw)
    step = RATE // 2
    out = []
    for i in range(len(x) // step):
        part = x[i * step:(i + 1) * step]
        out.append(20 * math.log10(math.sqrt(sum(v * v for v in part) / len(part)) + 1e-9))
    return out


@unittest.skipUnless(shutil.which("ffmpeg"), "no ffmpeg on PATH")
class LevelEdgesTest(unittest.TestCase):
    def test_the_first_and_last_seconds_keep_their_level(self):
        ffmpeg = shutil.which("ffmpeg")
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "speech.wav"
            # sound from the first sample to the last one, of a steady level (as speech that fills the recording)
            subprocess.run([ffmpeg, "-v", "error", "-y", "-f", "lavfi", "-i",
                            "anoisesrc=color=pink:duration=12:amplitude=0.3:seed=7,apulsator=hz=3",
                            "-ar", str(RATE), "-ac", "1", str(src)], check=True)
            for afilter in (DENOISE_FILTER, VOICE_LEVEL_FILTER):
                with self.subTest(afilter=afilter):
                    db = _levels(ffmpeg, src, afilter)
                    middle = sorted(db[4:-4])[len(db[4:-4]) // 2]
                    self.assertGreater(db[0], middle - 6, f"the start is faded: {db[:4]} against {middle:.1f}")
                    self.assertGreater(db[-1], middle - 6, f"the end is faded: {db[-4:]} against {middle:.1f}")


if __name__ == "__main__":
    unittest.main()
