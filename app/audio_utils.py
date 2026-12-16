import subprocess
from pathlib import Path
from typing import Callable, List, Optional

from app.ffmpeg_manager import find_tool, tool_cmd

# Speech enhancement filter chain for FFmpeg:
# 1. highpass=f=80       -> removes mic rumble, AC hum, table vibrations (< 80 Hz)
# 2. lowpass=f=7600      -> removes high-frequency electronic hiss above speech band
# 3. afftdn=nf=-25:tn=1  -> adaptive FFT spectral denoiser with automatic noise floor tracking
# 4. adeclick            -> removes keyboard clicks, mouse pops, and mouth clicks
# 5. dynaudnorm          -> levels quiet and loud speakers on a call to uniform studio volume
# The cleanup before recognition, in two parts that can be chosen apart (the "Recognition" row)
VOICE_DENOISE_FILTER = "highpass=f=80,lowpass=f=7600,afftdn=nf=-25:tn=1,adeclick"
# b=1: dynaudnorm's own boundary mode; without it the first and the last seconds fade in and out (-20 dB at
# the very start), and speech from the first second or to the last one is heard as cut
VOICE_LEVEL_FILTER = "dynaudnorm=f=150:g=15:p=0.92:b=1"
STUDIO_VOICE_FILTER = f"{VOICE_DENOISE_FILTER},{VOICE_LEVEL_FILTER}"
# Only the denoising steps of that chain (no band limit, no levelling), for full-range audio that is
# listened to: the original track and the background of a dub. Removes steady hiss and hum, not
# sudden noises; music and ambience get a little duller.
NOISE_REDUCTION_FILTER = "highpass=f=70,afftdn=nf=-25:tn=1,adeclick"


def _run_ffmpeg(cmd: List[str], creation_flags: int, check_cancel: Optional[Callable[[], None]]) -> subprocess.CompletedProcess:
    """FFmpeg that a cancel stops at once: check_cancel raising kills the process (a long recording's
    cleanup takes minutes)."""
    if check_cancel is None:
        return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                              errors="replace", creationflags=creation_flags)
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                            errors="replace", creationflags=creation_flags)
    while True:
        try:
            _out, err = proc.communicate(timeout=0.25)
            return subprocess.CompletedProcess(cmd, proc.returncode, "", err or "")
        except subprocess.TimeoutExpired:
            try:
                check_cancel()
            except BaseException:
                proc.kill()
                proc.communicate()
                raise


def extract_audio_16k_mono(
    input_media_path: str | Path,
    output_wav_path: str | Path,
    enhance_audio: bool = True,
    denoise: Optional[bool] = None,
    loudnorm: Optional[bool] = None,
    check_cancel: Optional[Callable[[], None]] = None,
    start: Optional[float] = None,
    duration: Optional[float] = None,
) -> Path:
    """
    Uses FFmpeg to convert any video/audio file into 16kHz 16-bit mono PCM WAV
    suitable for both faster-whisper and speaker diarization.
    When enhance_audio=True, applies studio voice denoising, de-clicking, and dynamic loudness leveling.
    start / duration (seconds): only that part of the file is decoded.
    """
    out_path = Path(output_wav_path)
    if not find_tool("ffmpeg"):  # nothing written: a file there already stays (a sound kept from before)
        raise RuntimeError(
            "FFmpeg не найден. Установите его в Настройках (кнопка «Скачать FFmpeg») "
            "или добавьте ffmpeg в PATH."
        )
    try:
        return _extract(input_media_path, out_path, enhance_audio, denoise, loudnorm, check_cancel, start, duration)
    except BaseException:
        # a full disk, a broken file or a cancel half way: the part written goes (found in a review: the partial
        # «meeting_12.wav» of a failed job stayed for good, hundreds of megabytes when the disk is short)
        out_path.unlink(missing_ok=True)
        raise


def _extract(input_media_path, out_path: Path, enhance_audio, denoise, loudnorm, check_cancel, start, duration) -> Path:
    in_path = Path(input_media_path)
    seek = ["-ss", f"{max(0.0, float(start)):.3f}"] if start else []
    cut = ["-t", f"{max(0.001, float(duration)):.3f}"] if duration else []
    out_path.parent.mkdir(parents=True, exist_ok=True)

    creation_flags = subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0

    # denoise / loudnorm (None: as enhance_audio): the two parts of the cleanup
    chain = ",".join(f for f, on in ((VOICE_DENOISE_FILTER, enhance_audio if denoise is None else denoise),
                                     (VOICE_LEVEL_FILTER, enhance_audio if loudnorm is None else loudnorm)) if on)
    if chain:
        enhanced_cmd = [
            tool_cmd("ffmpeg"),
            "-y", "-hide_banner", "-loglevel", "error",
            *seek,
            "-i",
            str(in_path),
            *cut,
            "-vn",
            "-af",
            chain,
            "-acodec",
            "pcm_s16le",
            "-ar",
            "16000",
            "-ac",
            "1",
            str(out_path),
        ]
        proc = _run_ffmpeg(enhanced_cmd, creation_flags, check_cancel)
        if proc.returncode == 0 and out_path.exists() and out_path.stat().st_size > 100:
            return out_path

    # Fallback: raw 16kHz mono extraction without filter chain
    cmd = [
        tool_cmd("ffmpeg"),
        "-y", "-hide_banner", "-loglevel", "error",
        *seek,
        "-i",
        str(in_path),
        *cut,
        "-vn",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "16000",
        "-ac",
        "1",
        str(out_path),
    ]

    proc = _run_ffmpeg(cmd, creation_flags, check_cancel)

    if proc.returncode != 0 or not out_path.exists():
        raise RuntimeError(f"Не удалось извлечь звук: {ffmpeg_reason(proc.stderr, in_path)}")

    return out_path


# What FFmpeg says, in words the user can act on; the rest is its last line, not its banner
_FFMPEG_REASONS = (
    # before «Invalid argument»: a video without sound says both
    (("does not contain any stream", "Output file does not contain", "matches no streams"), "в файле нет звуковой дорожки"),
    (("Invalid data found", "moov atom not found", "Invalid argument", "could not find codec",
      "Failed to read frame size", "End of file"), "файл повреждён или это не звук и не видео"),
    (("No such file", "does not exist"), "файл не найден: возможно, он перемещён или удалён"),
    (("Permission denied",), "нет доступа к файлу"),
    # the WAV of a long recording takes 115 MB an hour: a full disk stopped it halfway (audit В21)
    (("No space left on device", "Not enough space"), "на диске не осталось места"),
)


def ffmpeg_reason(stderr: str, path: Path | None = None) -> str:
    text = stderr or ""
    if path is not None and path.is_file() and path.stat().st_size == 0:
        return "файл пустой"
    for marks, reason in _FFMPEG_REASONS:
        if any(m.lower() in text.lower() for m in marks):
            return reason
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    return (lines[-1] if lines else "неизвестная ошибка FFmpeg")[:300]


def sniff_media_suffix(path: str | Path) -> str:
    """The extension a sound or video file's first bytes say it has, or "" when they say nothing known. For a file
    taken in without an extension: it was stored as «.mp4» whatever it was (a PC check), and an MP3 or WAV under that
    name misled in the data folder and «Показать файл»."""
    try:
        with open(path, "rb") as f:
            head = f.read(4096)
    except OSError:
        return ""
    if len(head) < 12:
        return ""
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return ".wav"
    if head[:4] == b"RIFF" and head[8:12] == b"AVI ":
        return ".avi"
    if head[:4] in (b"RF64", b"BW64") and head[8:12] == b"WAVE":
        return ".wav"
    if head[:4] == b"fLaC":
        return ".flac"
    if head[:4] == b"OggS":
        return ".opus" if b"OpusHead" in head[:200] else ".ogg"
    if head[:3] == b"ID3" or (head[0] == 0xFF and head[1] & 0xE0 == 0xE0 and head[1] & 0x06):
        return ".mp3"
    if head[0] == 0xFF and head[1] & 0xF6 == 0xF0:
        return ".aac"
    if head[:6] == b"#!AMR\n":
        return ".amr"
    if head[:4] == b"FORM" and head[8:12] in (b"AIFF", b"AIFC"):
        return ".aiff"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return ".webm" if b"webm" in head[:64] else ".mkv"
    if head[:4] == b"\x30\x26\xb2\x75":  # ASF: Windows Media
        return ".wma" if b"V\x00i\x00d\x00e\x00o" not in head else ".wmv"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"M4A ", b"M4B ", b"M4P "):
            return ".m4a"
        if brand == b"qt  ":
            return ".mov"
        if brand[:3] == b"3gp" or brand[:3] == b"3g2":
            return ".3gp"
        return ".mp4"
    return ""


def get_media_duration(media_path: str | Path) -> float:
    """
    Returns duration of media file in seconds using ffprobe or soundfile fallback.
    """
    cmd = [
        tool_cmd("ffprobe"),
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(media_path),
    ]
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return round(float(proc.stdout.strip()), 2)
    except Exception:
        pass

    # Fallback via soundfile if WAV
    try:
        import soundfile as sf

        info = sf.info(str(media_path))
        return round(float(info.duration), 2)
    except Exception:
        return 0.0


PEAK_BARS = 400  # the loudness envelope kept for the player's waveform (it asks for 20-400 bars)


def peaks_file(meeting_id: int) -> Path:
    from app.paths import AUDIO_DIR

    return AUDIO_DIR / f"meeting_{meeting_id}.peaks.json"


def loudness_peaks(wav: Path, bars: int = PEAK_BARS) -> List[float]:
    """RMS loudness of `bars` equal parts of a WAV, scaled to 0..1 (98th percentile = 1). Read part by part: the
    whole file was read for 400 numbers, 1.4 GB of memory for a three-hour recording (audit В21)."""
    import numpy as np
    import soundfile as sf

    with sf.SoundFile(str(wav)) as f:
        frames = int(f.frames)
        if frames < bars:
            return []
        per = frames // bars  # the frames of a bar (the last ones, fewer than `bars`, are left out as before)
        rms = np.empty(bars, dtype=np.float64)
        for i in range(bars):
            part = f.read(per, dtype="float32", always_2d=True)
            mono = part.mean(axis=1) if part.shape[1] > 1 else part[:, 0]
            rms[i] = np.sqrt(np.mean(np.square(mono))) if mono.size else 0.0
    top = float(np.percentile(rms, 98)) or 1.0
    return [round(float(v), 3) for v in np.clip(rms / top, 0.0, 1.0)]


def resample_peaks(peaks: List[float], bars: int) -> List[float]:
    """Fewer bars from the kept envelope: the loudest of each group (a short loud word stays visible)."""
    if not peaks or bars >= len(peaks):
        return list(peaks)
    step = len(peaks) / bars
    return [max(peaks[int(i * step):max(int(i * step) + 1, int((i + 1) * step))]) for i in range(bars)]


def srt_time(seconds: float) -> str:
    """HH:MM:SS,mmm of subtitles, rounded to the millisecond (1.9996 s is 00:00:02,000)."""
    ms = int(round(max(0.0, float(seconds)) * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def format_timestamp(seconds: float, srt: bool = False) -> str:
    """
    Formats seconds as HH:MM:SS or MM:SS (or HH:MM:SS,mmm for SRT subtitles).
    """
    if srt:
        return srt_time(seconds)
    seconds = max(0.0, float(seconds))
    hrs = int(seconds // 3600)
    mins = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    if hrs > 0:
        return f"{hrs:02d}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"
