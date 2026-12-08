"""
Recording of the computer's own sound (what plays in the speakers) without the browser.

In the page, system audio could only come from getDisplayMedia, which asks to pick a window or
screen and to tick "share audio" every time. Here it is captured in the app through WASAPI
loopback of every output device at once (the `soundcard` package), mixed: no prompt at all, and the
sound of a call is recorded whichever device it plays on. The page still
records the microphone; when recording stops both are mixed into one file (FFmpeg) and queued for
transcription like any import. Live captions get this sound mixed into the page's microphone audio.
"""

import sys
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Dict, Optional, Tuple

import numpy as np

SR = 48000
BLOCK = SR // 10  # 100 ms

_captures: Dict[str, "SystemCapture"] = {}
_lock = threading.Lock()


GAP_SEC = 0.5     # the loopback gave nothing this long (nothing played): the pause is written as silence
LOST_MIN_SEC = 0.03  # Windows said data was lost: a gap of this much is filled already
AHEAD_MAX_SEC = 0.3  # the track never runs further ahead of the clock than this
DEVICE_CHECK_SEC = 2.0  # how often the output devices are looked at (one plugged in, one gone)


def place_block(elapsed_sec: float, written: int, block: int, waited_sec: float, lost: bool) -> Tuple[int, int]:
    """(samples of silence to put before a block just received, samples to drop from its start), so
    the system track keeps to the clock the microphone keeps to.

    Silence goes in only where sound really is missing: Windows gave the loopback nothing for a while
    (nothing played: the call to read it waited), or Windows said data was lost («data discontinuity»,
    the app was too busy to read it in time). A block that only came late (the app was busy, the
    data waited in Windows' buffer) gets no silence: written for it, the track ran 2 s ahead in 7 s,
    and the same voice came twice in the mix. Lost data left without silence made the track run ahead
    in small steps, and the echo's delay jumped all through a meeting. A track ahead of the clock
    anyway drops what is too much."""
    behind = int(elapsed_sec * SR) - written - block
    if behind > 0 and ((lost and behind > LOST_MIN_SEC * SR) or (waited_sec > GAP_SEC and behind > GAP_SEC * SR)):
        return behind, 0
    if behind < -AHEAD_MAX_SEC * SR:
        return 0, min(block, -behind - int(0.1 * SR))
    return 0, 0


def silence_to_add(elapsed_sec: float, written: int, block: int) -> int:
    """The silence before a block that waited (nothing played) — place_block with a long wait."""
    return place_block(elapsed_sec, written, block, elapsed_sec, False)[0]


SILENCE_CHUNK = 10 * SR  # silence is written in pieces of 10 s


def write_silence(out, frames: int) -> None:
    """`frames` of stereo silence, a piece at a time: a long gap (the computer woke from sleep) was one array of
    gigabytes, and the capture failed with MemoryError (found in an audit)."""
    while frames > 0:
        n = min(frames, SILENCE_CHUNK)
        out.write(np.zeros((n, 2), dtype=np.float32))
        frames -= n


# Devices that pass the sound on to another one (a virtual cable, a mixer): the sound they get is played on a real
# device as well, and recorded from both it came twice, a little apart. Recorded only when Windows plays to them.
_RELAY_WORDS = ("voicemeeter", "vb-audio", "cable input", "virtual audio", "nvidia broadcast", "steelseries sonar",
                "steam streaming", "krisp", "wave link", "fxsound", "nahimic")
RESYNC_SEC = 2.0     # a device's track behind the clock all this while ...
RESYNC_MIN_SEC = 0.05  # ... by at least this much is moved up to it (silence put in)
RETRY_SEC = 60.0     # a device that could not be opened is tried again after this long


def _com_init() -> bool:
    """COM for this thread (WASAPI): soundcard sets it up only in the thread that imported it, which may be gone."""
    if sys.platform != "win32":
        return False
    try:
        import ctypes

        return ctypes.windll.ole32.CoInitializeEx(None, 0) in (0, 1)  # S_OK, S_FALSE: to be undone
    except Exception:
        return False


def _com_done(inited: bool) -> None:
    if inited:
        try:
            import ctypes

            ctypes.windll.ole32.CoUninitialize()
        except Exception:
            pass
WAIT_SEC = 0.3  # the mix is written this far behind the clock: a device's block that comes a little late still joins
IDLE_POLL_SEC = 0.01  # how often a device with nothing to give is asked again


class _IdleTime:
    """`time` for soundcard's Windows backend: while a device gives no frames (nothing plays) it asks again every
    quarter of the device period, about 0.75 ms, and each silent device took about 3 % of a core (found on a PC). In
    the threads of the tracks the wait is at least IDLE_POLL_SEC (the buffer holds BLOCK, far more); anywhere else
    (dictation's microphone) it is left as it was."""

    def __init__(self, real):
        self._real = real

    def sleep(self, sec: float) -> None:
        if getattr(_track_thread, "on", False):
            sec = max(sec, IDLE_POLL_SEC)
        self._real.sleep(sec)

    def __getattr__(self, name):
        return getattr(self._real, name)


_track_thread = threading.local()


def _calm_idle_polling(sc) -> None:
    """Puts _IdleTime in soundcard's Windows backend, once; on other systems there is nothing to do."""
    mf = getattr(sc, "mediafoundation", None)
    t = getattr(mf, "time", None)
    if mf is not None and t is not None and not isinstance(t, _IdleTime):
        mf.time = _IdleTime(t)


def _is_relay(name: str) -> bool:
    low = (name or "").lower()
    return any(w in low for w in _RELAY_WORDS)


class _Track:
    """The loopback of one output device, read in its own thread and kept to the shared clock (place_block): the
    blocks with their place in the recording, until the mix takes them."""

    def __init__(self, cap: "SystemCapture", device_id: str, name: str):
        self.cap, self.id, self.name = cap, device_id, name
        self.items: list = []         # (frame where the block begins, block)
        self.lock = threading.Lock()
        self.opened = threading.Event()
        self.alive = True
        self.error = ""
        self.thread = threading.Thread(target=self._run, daemon=True, name="system_audio_dev")

    def _run(self) -> None:
        import warnings

        import soundcard as sc

        rec = None
        com = _com_init()
        _calm_idle_polling(sc)
        _track_thread.on = True
        try:
            mic = sc.get_microphone(id=self.id, include_loopback=True)
            rec = mic.recorder(samplerate=SR, channels=2, blocksize=BLOCK)
            rec.__enter__()
            # joined during the recording: its place counts from now, not from the start
            written = max(0, int((time.monotonic() - self.cap._t0) * SR))
            self.opened.set()
            # A device whose clock runs a little slower than the computer's (USB, Bluetooth, HDMI) falls behind slowly,
            # with no wait or lost data to show it: past WAIT_SEC its sound was left out for the rest of the recording
            # (found in a review). Behind all through RESYNC_SEC, the track is moved up to the clock.
            least_behind, since = None, time.monotonic()
            while not self.cap._stop.is_set():
                asked = time.monotonic()
                # Windows marks data it dropped (the app did not read in time): soundcard warns of it; caught
                # here (it is a gap to fill) and not written to the log thousands of times
                with warnings.catch_warnings(record=True) as caught:
                    warnings.simplefilter("always")
                    block = rec.record(numframes=BLOCK)
                lost = any("discontinuity" in str(w.message) for w in caught)
                if lost:
                    self.cap.lost += 1
                if block.ndim == 1:
                    block = np.stack([block, block], axis=1)
                now = time.monotonic()
                gap, drop = place_block(now - self.cap._t0, written, len(block), now - asked, lost)
                if drop:
                    block = block[drop:]
                    self.cap.dropped += drop
                if gap:
                    written += gap
                    self.cap.gaps += 1
                behind = int((now - self.cap._t0) * SR) - written - len(block)
                least_behind = behind if least_behind is None else min(least_behind, behind)
                if now - since >= RESYNC_SEC:
                    if least_behind > RESYNC_MIN_SEC * SR:
                        written += least_behind
                        self.cap.resyncs += 1
                    least_behind, since = None, now
                with self.lock:
                    self.items.append((written, block.astype(np.float32, copy=False)))
                    if len(self.items) > 600:  # the mix stopped taking (it cannot): a minute at most
                        del self.items[:-600]
                written += len(block)
        except Exception as e:  # unplugged, switched off, or refused: the others go on
            self.error = str(e)[:200]
            if self.opened.is_set():
                print(f"[system audio] the output device «{self.name}» stopped: {self.error}", flush=True)
        finally:
            self.alive = False
            self.opened.set()
            if rec is not None:
                try:
                    rec.__exit__(None, None, None)
                except Exception:
                    pass
            _com_done(com)

    def take(self, start: int, mix: np.ndarray) -> bool:
        """Adds what this device played over [start, start + len(mix)) to `mix`; True when it gave any.
        A block that came after its place was written is left out (it waited longer than WAIT_SEC)."""
        end, gave = start + len(mix), False
        with self.lock:
            keep = []
            for at, blk in self.items:
                b_end = at + len(blk)
                if b_end <= start:
                    continue
                if at < end:
                    lo, hi = max(at, start), min(b_end, end)
                    mix[lo - start:hi - start] += blk[lo - at:hi - at]
                    gave = True
                if b_end > end:
                    keep.append((at, blk))
            self.items = keep
        return gave


class SystemCapture:
    """The computer's sound: every output device at once, mixed into one track. Recorded from the device Windows
    plays to by default only, a call the user heard on another one (headphones while the default was a digital
    output) was missing from the recording (found in a user's log)."""

    def __init__(self, path: Path):
        self.id = uuid.uuid4().hex
        self.path = path
        self.level = 0.0          # RMS of the last block, for the record meter
        self.error = ""
        self.started_at = 0.0
        self.written = 0          # samples in the file
        self.padded = 0           # of them, silence: no device played
        self.gaps = 0             # pauses of a device the loopback did not deliver
        self.lost = 0             # blocks Windows said it lost data before
        self.dropped = 0          # samples left out: a device's track was ahead of the clock
        self.switches = 0         # output devices that came or went during the recording
        self.resyncs = 0          # times a device's track was moved up to the clock (its clock slower)
        self._tracks: Dict[str, _Track] = {}
        self._opening: Dict[str, _Track] = {}  # tracks not opened yet (a device slow to answer)
        self._failed: Dict[str, float] = {}    # device id -> when it could not be opened
        self._t0 = time.monotonic()
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._live = np.zeros(0, dtype=np.float32)  # 16 kHz mono, not yet taken by live captions
        self._live_lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, daemon=True, name="system_audio")

    def start(self) -> None:
        self._thread.start()
        if not self._ready.wait(5) or self.error:
            # Not started in time (or failed): the thread is told to stop and its file goes — a device
            # that came up later recorded into a file nothing could stop or finish
            error = self.error or "захват системного звука не начался"
            self._stop.set()
            self._thread.join(timeout=2)
            try:
                self.path.unlink(missing_ok=True)
            except OSError:
                pass
            raise RuntimeError(error)

    @staticmethod
    def _outputs(sc) -> Dict[str, str]:
        """The output devices to record, {id: name}: the default one first, then the other active ones (a device
        passing the sound on to another, only when it is the default)."""
        found: Dict[str, str] = {}
        try:
            d = sc.default_speaker()
            found[str(d.id)] = str(d.name)
            if _is_relay(str(d.name)):  # it passes the sound on to a real device: that one would give it twice
                return found
        except Exception:
            pass
        try:
            others = list(sc.all_speakers()) if hasattr(sc, "all_speakers") else []
        except Exception:
            others = []
        for d in others:
            if str(d.id) not in found and not _is_relay(str(d.name)):
                found[str(d.id)] = str(d.name)
        return found

    def _refresh(self, sc, first: bool = False) -> None:
        """Tracks for the devices there now: a new one (a headset plugged in) is added, a gone one dropped. A device
        that could not be opened is tried again after RETRY_SEC, not at every look; the waits for the devices to
        open share one deadline (start() waits 5 s)."""
        for tid in [k for k, tr in self._tracks.items() if not tr.alive and not tr.items]:  # its last blocks mixed
            self._tracks.pop(tid)
            if not first:
                self.switches += 1
        now = time.monotonic()
        for dev_id, name in self._outputs(sc).items():
            if dev_id in self._tracks or dev_id in self._opening or now - self._failed.get(dev_id, -RETRY_SEC) < RETRY_SEC:
                continue  # a gone one comes back once its old track is dropped
            tr = _Track(self, dev_id, name)
            tr.thread.start()
            self._opening[dev_id] = tr
        deadline = time.monotonic() + (3.0 if first else 1.0)
        for dev_id, tr in list(self._opening.items()):
            tr.opened.wait(max(0.0, deadline - time.monotonic()))
            if not tr.opened.is_set():
                continue  # still opening: looked at again next time
            self._opening.pop(dev_id)
            if tr.alive:
                self._failed.pop(dev_id, None)
                self._tracks[dev_id] = tr
                if not first:
                    self.switches += 1
                    print(f"[system audio] an output device came: «{tr.name}»", flush=True)
            else:
                if dev_id not in self._failed:
                    print(f"[system audio] the output device «{tr.name}» is not recorded: {tr.error}", flush=True)
                self._failed[dev_id] = time.monotonic()

    def _mix(self, start: int, frames: int) -> np.ndarray:
        mix = np.zeros((frames, 2), dtype=np.float32)
        gave = False
        for tr in list(self._tracks.values()):
            gave = tr.take(start, mix) or gave
        if not gave or not mix.any():  # no device, or only silence (soundcard gives zeros while nothing plays)
            self.padded += frames
        return np.clip(mix, -1.0, 1.0, out=mix)

    def _write(self, out, upto: int) -> None:
        """The mix written up to the frame `upto`, a second at a time (after a long sleep of the computer the
        gap is minutes: one array of them failed with MemoryError, found in an audit)."""
        while self.written < upto:
            n = min(upto - self.written, SR)
            block = self._mix(self.written, n)
            out.write(block)
            self.written += n
            mono = block.mean(axis=1).astype(np.float32)
            self.level = float(np.sqrt(np.mean(mono ** 2))) if mono.size else 0.0
            if self._live_wanted():
                with self._live_lock:
                    # 48 kHz -> 16 kHz by averaging groups of three samples (enough for captions)
                    k = mono.size // 3 * 3
                    self._live = np.concatenate([self._live, mono[:k].reshape(-1, 3).mean(axis=1)])[-16000 * 30:]

    def _run(self) -> None:
        import soundcard as sc
        import soundfile as sf

        com = _com_init()
        try:
            # the time written is counted on the monotonic clock: a change of the system clock (synced, or moved
            # by hand) put hours of silence in, or took the sound away (found in an audit)
            self._t0 = time.monotonic()
            self.started_at = time.time()  # the wall clock: the page lines its recorder up by it
            self._refresh(sc, first=True)
            if not self._tracks:
                raise RuntimeError("нет устройства вывода звука")
            if self._stop.is_set():  # start() gave up waiting meanwhile: no file left behind
                return
            # RF64: a plain WAV ends at 4 GB, about 6 hours of this sound (FFmpeg and soundfile read both)
            with sf.SoundFile(str(self.path), "w", samplerate=SR, channels=2, subtype="PCM_16", format="RF64") as out:
                self._ready.set()
                names = ", ".join(f"«{tr.name}»" for tr in self._tracks.values())
                print(f"[system audio] recording the output device(s) {names}", flush=True)
                checked = time.monotonic()
                while not self._stop.wait(0.05):
                    now = time.monotonic()
                    if now - checked > DEVICE_CHECK_SEC:
                        checked = now
                        self._refresh(sc)
                    self._write(out, int((now - self._t0 - WAIT_SEC) * SR))
                time.sleep(min(WAIT_SEC, 0.2))  # the blocks on their way join the end
                self._write(out, int((time.monotonic() - self._t0) * SR))
        except Exception as e:
            traceback.print_exc()
            self.error = f"Не удалось записать системный звук: {e}"[:300]
            self._ready.set()
        finally:
            self._stop.set()
            _com_done(com)
            for tr in [*self._tracks.values(), *self._opening.values()]:
                tr.thread.join(timeout=0.2)  # a silent device waits for sound: its thread ends when it comes

    _live_taken_at = 0.0  # when live captions last took the sound (set on the instance)

    def _live_wanted(self) -> bool:
        """Live captions take the sound now (within a few seconds): without them the 30 s buffer was
        copied ten times a second for the whole recording."""
        return time.time() - self._live_taken_at < 5.0

    def take_live(self, count: int) -> np.ndarray:
        """Up to `count` samples (16 kHz mono) captured since the last call, for live captions. What
        piled up beyond half a second (captions switched on during the recording: up to 30 s) is
        dropped, so the system sound joins the microphone's chunk it was heard with, not late."""
        self._live_taken_at = time.time()
        with self._live_lock:
            if self._live.size - count > 8000:  # behind by more than the jitter of the chunks: the newest
                self._live = self._live[self._live.size - count:]
            out, self._live = self._live[:count], self._live[count:]
        return out

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=5)
        if self.started_at:
            # what lines the tracks up later: the file against the clock, and the silence in it
            print(f"[system audio] {self.written / SR:.1f} s written over {time.time() - self.started_at:.1f} s, "
                  f"{self.padded / SR:.1f} s of it silence ({self.gaps} pause(s) of a device); Windows lost data {self.lost} time(s), "
                  f"{self.dropped / SR:.2f} s left out (ahead of the clock), {self.resyncs} catch-up(s) of a slow device, "
                  f"{self.switches} output device(s) came or went", flush=True)


def start_capture(path: Path) -> SystemCapture:
    cap = SystemCapture(path)
    cap.start()
    with _lock:
        _captures[cap.id] = cap
    return cap


def get_capture(capture_id: str) -> Optional[SystemCapture]:
    with _lock:
        return _captures.get(capture_id)


def finish_capture(capture_id: str) -> Optional[SystemCapture]:
    with _lock:
        cap = _captures.pop(capture_id, None)
    if cap:
        cap.stop()
    return cap


def repair_rf64(path: Path) -> bool:
    """A recording the app could not close (a crash, a power cut) has an RF64 header that still says
    «no data yet»: FFmpeg then decodes 0 seconds. The sizes are set from the file's own length, so it is
    read whole. True when something was set right."""
    import struct

    try:
        size = path.stat().st_size
        with open(path, "r+b") as f:
            head = f.read(12)
            if len(head) < 12 or head[:4] != b"RF64" or head[8:12] != b"WAVE":
                return False
            pos, ds64_at, data_at, block = 12, -1, -1, 4
            while pos + 8 <= size:
                f.seek(pos)
                cid, csize = struct.unpack("<4sI", f.read(8))
                if cid == b"ds64":
                    ds64_at = pos + 8
                elif cid == b"fmt ":
                    f.seek(pos + 8 + 12)
                    block = struct.unpack("<H", f.read(2))[0] or 4
                elif cid == b"data":
                    data_at = pos + 8
                    break
                pos += 8 + csize + (csize & 1)
            if ds64_at < 0 or data_at < 0:
                return False
            data = size - data_at
            data -= data % block
            f.seek(ds64_at)
            old = struct.unpack("<QQQ", f.read(24))
            new = (size - 8, data, data // block)
            if old == new:
                return False
            f.seek(ds64_at)
            f.write(struct.pack("<QQQ", *new))
        print(f"[system audio] {path.name}: header set from the file ({data / block / SR:.1f} s)", flush=True)
        return True
    except (OSError, struct.error) as e:
        print(f"[system audio] {path.name}: header not repaired: {e}", flush=True)
        return False
