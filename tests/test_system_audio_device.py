"""The computer's sound is recorded from every output device at once (app/system_audio.py): a headset plugged in
mid-call, or a call played on a device that is not Windows' default, is in the recording."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

try:
    import numpy as np
    import soundfile as sf

    from app import system_audio
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    system_audio = None


class _Rec:
    def __init__(self, dev):
        self.dev = dev

    def __enter__(self):
        self.dev.opened += 1
        return self

    def __exit__(self, *a):
        self.dev.closed += 1

    def record(self, numframes):
        while self.dev.silent and not self.dev.gone:  # nothing plays: Windows gives the loopback nothing
            time.sleep(0.05)
        time.sleep(numframes / 48000 * self.dev.slow)
        if self.dev.gone:
            raise RuntimeError("device unplugged")
        return np.full((numframes, 2), self.dev.value, dtype=np.float32)


class _Dev:
    def __init__(self, id_, value):
        self.id, self.name, self.value = id_, f"Device {id_}", value
        self.opened = self.closed = 0
        self.gone = False
        self.silent = False
        self.slow = 1.0  # > 1: the device's clock runs slower than the computer's
        self.fails = 0   # opened this many times without success

    def recorder(self, **kw):
        if self.fails:
            self.fails -= 1
            self.tried = getattr(self, "tried", 0) + 1
            raise RuntimeError("format not supported")
        return _Rec(self)


def _fake(default, others):
    """soundcard with `default` (a _Dev) as Windows' default output and `others` (a list, may change) besides."""
    def default_speaker():
        if default["dev"] is None:
            raise RuntimeError("no device")
        return default["dev"]
    every = lambda: [d for d in [default["dev"], *others] if d is not None]  # noqa: E731
    return types.SimpleNamespace(default_speaker=default_speaker, all_speakers=every,
                                 get_microphone=lambda id, include_loopback: {d.id: d for d in every()}[id])


def _record(fake, steps, check=0.2):
    """Records with the fake soundcard; `steps`: (seconds to wait, what to change then). The samples and rate."""
    with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"soundcard": fake}), \
            mock.patch.object(system_audio, "DEVICE_CHECK_SEC", check):
        cap = system_audio.SystemCapture(Path(tmp) / "sys.wav")
        cap.start()
        for wait, change in steps:
            time.sleep(wait)
            if change:
                change()
        cap.stop()
        data, sr = sf.read(str(cap.path), dtype="float32")
    return cap, data, sr


@unittest.skipIf(system_audio is None, "app dependencies not installed")
class DevicesTest(unittest.TestCase):
    """Found in a user's log: the call played in the headphones while Windows' default output was a digital
    output, and only that one was recorded: the other person was missing from the recording. Every output
    device is recorded now, mixed."""

    def test_every_output_device_is_mixed(self):
        a, b = _Dev("A", 0.1), _Dev("B", 0.25)
        cap, data, sr = _record(_fake({"dev": a}, [b]), [(1.0, None)])
        self.assertEqual(cap.error, "")
        mid = data[len(data) // 2, 0]
        self.assertAlmostEqual(float(mid), 0.35, places=2)  # both heard
        self.assertAlmostEqual(len(data) / sr, 1.0, delta=0.35)  # kept to the clock

    def test_a_device_plugged_in_joins_the_recording(self):
        a, b = _Dev("A", 0.1), _Dev("B", 0.5)
        others = []
        cap, data, sr = _record(_fake({"dev": a}, others), [(0.6, lambda: others.append(b)), (0.9, None)])
        self.assertEqual(cap.switches, 1)
        self.assertAlmostEqual(float(data[int(0.2 * sr), 0]), 0.1, places=3)
        # the new device's sound joined: somewhere after it was plugged in, not at one sample of the very end, which
        # the mix leaves silent when a device's block is late at the stop (WAIT_SEC; a loaded CI runner)
        after = [float(x) for x in data[int(0.9 * sr):, 0]]
        self.assertTrue(any(abs(x - 0.6) < 0.01 for x in after), f"no A + B after the plug-in: {sorted(set(round(x, 2) for x in after))}")
        self.assertAlmostEqual(len(data) / sr, 1.5, delta=0.35)

    def test_an_unplugged_device_leaves_silence_and_the_recording_goes_on(self):
        a = _Dev("A", 0.2)
        default = {"dev": a}

        def unplug():
            a.gone = True
            default["dev"] = None
        cap, data, sr = _record(_fake(default, []), [(0.4, unplug), (1.5, None)])
        self.assertEqual(cap.error, "")
        self.assertAlmostEqual(float(data[int(0.2 * sr), 0]), 0.2, places=3)
        self.assertAlmostEqual(float(data[-1, 0]), 0.0)
        self.assertGreater(len(data) / sr, 1.5)
        self.assertGreater(a.closed, 0)

    def test_a_silent_device_does_not_hold_the_others(self):
        """A device nothing plays to: its loopback waits for sound. The other devices are written meanwhile."""
        a, quiet = _Dev("A", 0.3), _Dev("Q", 0.9)
        quiet.silent = True
        cap, data, sr = _record(_fake({"dev": quiet}, [a]), [(1.0, None)])
        self.assertAlmostEqual(float(data[len(data) // 2, 0]), 0.3, places=3)
        self.assertAlmostEqual(len(data) / sr, 1.0, delta=0.35)

    def test_a_virtual_cable_is_recorded_only_as_the_default(self):
        fake = types.SimpleNamespace(
            default_speaker=lambda: types.SimpleNamespace(id="R", name="Realtek Speakers"),
            all_speakers=lambda: [types.SimpleNamespace(id="R", name="Realtek Speakers"),
                                  types.SimpleNamespace(id="V", name="CABLE Input (VB-Audio Virtual Cable)")])
        self.assertEqual(system_audio.SystemCapture._outputs(fake), {"R": "Realtek Speakers"})
        fake.default_speaker = lambda: types.SimpleNamespace(id="V", name="VoiceMeeter Input")
        self.assertEqual(list(system_audio.SystemCapture._outputs(fake)), ["V"])  # the default relay alone

    def test_a_slow_device_is_kept_up_with_the_clock(self):
        """Found in a review: a device 5% slower fell behind, and past WAIT_SEC its sound was left out for the rest of
        the recording, with nothing in the log."""
        a = _Dev("A", 0.3)
        a.slow = 1.05
        with mock.patch.object(system_audio, "RESYNC_SEC", 0.5):
            cap, data, sr = _record(_fake({"dev": a}, []), [(6.0, None)])
        level = [float(np.abs(data[i * sr:(i + 1) * sr, 0]).mean()) for i in range(len(data) // sr)]
        self.assertGreater(min(level[1:-1]), 0.25, level)  # heard all through, not muted after a few seconds
        self.assertGreater(cap.resyncs, 0)

    def test_a_virtual_cable_as_the_default_is_recorded_alone(self):
        """Its sound plays on the real device as well: recorded from both, it came twice."""
        cable, real = _Dev("V", 0.2), _Dev("R", 0.2)
        cable.name = "VoiceMeeter Input"
        cap, data, sr = _record(_fake({"dev": cable}, [real]), [(0.8, None)])
        self.assertAlmostEqual(float(data[len(data) // 2, 0]), 0.2, places=3)
        self.assertEqual(real.opened, 0)

    def test_a_device_that_cannot_be_opened_is_not_tried_at_every_look(self):
        a, bad = _Dev("A", 0.1), _Dev("B", 0.5)
        bad.fails = 100
        cap, data, sr = _record(_fake({"dev": a}, [bad]), [(1.2, None)], check=0.1)
        self.assertEqual(getattr(bad, "tried", 0), 1)  # once at the start, again only after RETRY_SEC
        self.assertAlmostEqual(float(data[len(data) // 2, 0]), 0.1, places=3)

    def test_no_output_device_at_all_fails_the_start(self):
        fake = _fake({"dev": None}, [])
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"soundcard": fake}):
            cap = system_audio.SystemCapture(Path(tmp) / "sys.wav")
            with self.assertRaises(RuntimeError):
                cap.start()
            self.assertFalse(cap.path.exists())


@unittest.skipIf(system_audio is None, "app dependencies not installed")
@unittest.skipIf(system_audio is None, "app dependencies not installed")
class IdlePollingTest(unittest.TestCase):
    """Found on a PC: soundcard asks a silent device for frames every ~0.75 ms (a quarter of its period), and each
    silent output device took about 3 % of a core. In the threads of the tracks it asks at most every 10 ms."""

    def _backend(self):
        slept = []
        real = types.SimpleNamespace(sleep=lambda s: slept.append(s), perf_counter_ns=lambda: 7)
        return types.SimpleNamespace(mediafoundation=types.SimpleNamespace(time=real)), slept

    def test_a_tracks_thread_waits_longer_and_others_do_not(self):
        sc, slept = self._backend()
        system_audio._calm_idle_polling(sc)
        system_audio._calm_idle_polling(sc)  # twice: wrapped once
        t = sc.mediafoundation.time
        self.assertIsInstance(t, system_audio._IdleTime)
        self.assertNotIsInstance(t._real, system_audio._IdleTime)
        self.assertEqual(t.perf_counter_ns(), 7)  # the rest of `time` is the real one
        t.sleep(0.00075)  # this thread is not a track's (dictation's microphone): as it was
        import threading

        def track():
            system_audio._track_thread.on = True
            t.sleep(0.00075)
            t.sleep(0.05)
        th = threading.Thread(target=track)
        th.start()
        th.join()
        self.assertEqual(slept, [0.00075, system_audio.IDLE_POLL_SEC, 0.05])

    def test_the_track_reads_with_the_calm_polling(self):
        seen = []
        a = _Dev("A", 0.1)
        record = _Rec.record

        def watched(rec, numframes):
            seen.append(getattr(system_audio._track_thread, "on", False))
            return record(rec, numframes)
        sc, _ = self._backend()
        fake = _fake({"dev": a}, [])
        fake.mediafoundation = sc.mediafoundation
        with mock.patch.object(_Rec, "record", watched):
            _record(fake, [(0.5, None)])
        self.assertTrue(seen and all(seen))
        self.assertIsInstance(fake.mediafoundation.time, system_audio._IdleTime)


class ClockTest(unittest.TestCase):
    """Found in an audit: the time written was counted on the wall clock, so a clock moved forward (synced, or by
    hand) put that much silence into the track at once — after a night's sleep, one array of gigabytes."""

    def test_a_clock_moved_forward_puts_no_silence_in(self):
        a = _Dev("A", 0.3)
        fake = types.SimpleNamespace(default_speaker=lambda: a, get_microphone=lambda id, include_loopback: a)
        real, jump = time.time, {"by": 0.0}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"soundcard": fake}), \
                mock.patch.object(system_audio.time, "time", side_effect=lambda: real() + jump["by"]):
            cap = system_audio.SystemCapture(Path(tmp) / "sys.wav")
            cap.start()
            time.sleep(0.4)
            jump["by"] = 30.0
            time.sleep(0.6)
            cap.stop()
            data, sr = sf.read(str(cap.path), dtype="float32")
        self.assertAlmostEqual(len(data) / sr, 1.0, delta=0.4)
        self.assertEqual(cap.gaps, 0)

    def test_a_long_gap_is_written_in_pieces(self):
        sizes = []
        out = types.SimpleNamespace(write=lambda block: sizes.append(block.shape))
        system_audio.write_silence(out, 25 * 48000 + 7)
        self.assertEqual(sum(s[0] for s in sizes), 25 * 48000 + 7)
        self.assertLessEqual(max(s[0] for s in sizes), 10 * 48000)
        self.assertEqual({s[1] for s in sizes}, {2})


@unittest.skipIf(system_audio is None, "app dependencies not installed")
class CrashedFileTest(unittest.TestCase):
    def test_a_file_left_open_by_a_crash_is_read_whole_after_repair(self):
        import subprocess

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "system_x.wav"
            code = ("import os, numpy as np, soundfile as sf\n"
                    f"f = sf.SoundFile(r'{path}', 'w', samplerate=48000, channels=2, subtype='PCM_16', format='RF64')\n"
                    "f.write(np.full((48000 * 2, 2), 0.1, dtype=np.float32))\nos._exit(0)\n")
            subprocess.run([sys.executable, "-c", code], check=True)
            self.assertEqual(sf.info(str(path)).frames, 0)  # what FFmpeg and soundfile saw: nothing
            self.assertTrue(system_audio.repair_rf64(path))
            self.assertEqual(sf.info(str(path)).frames, 48000 * 2)
            self.assertFalse(system_audio.repair_rf64(path))  # set right already


if __name__ == "__main__":
    unittest.main()
