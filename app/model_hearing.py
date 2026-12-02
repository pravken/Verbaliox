"""«Прослушать, как слышит модель»: a minute of the recording's sound processed exactly as before its
recognition — the FFmpeg cleanup chosen for it (app/audio_utils.extract_audio_16k_mono), the levelling of
GigaAM / Parakeet (app/asr_onnx.level) and, for Whisper, the parts its «Пропуск тишины» drops set to silence.
Done on request in a temporary folder, removed before the answer goes; the recording's files stay as they are."""

import logging
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

logger = logging.getLogger(__name__)

HEAR_SECONDS = 60.0
SR = 16000


def recording_model(meeting: Dict[str, Any]) -> str:
    """The speech model of the recording: the one its text came from, else the one its next run takes."""
    from app import asr_onnx
    from app.model_manager import WHISPER_REPLACED
    from app.transcriber import _job_model

    shown = str(meeting.get("transcript_model") or "")
    if shown and shown not in ("merged", "teams"):
        return {**WHISPER_REPLACED, **asr_onnx.REPLACED}.get(shown, shown)
    return _job_model(int(meeting["id"]))


def _speech_timestamps() -> Optional[Callable[..., List[Dict[str, int]]]]:
    """faster-whisper's Silero VAD with the transcriber's parameters, or None when it is not installed."""
    try:
        from faster_whisper.vad import VadOptions, get_speech_timestamps
    except Exception:  # the stubs of CI, a broken install
        return None
    from app.transcriber import WHISPER_VAD_PARAMETERS

    def run(audio: Any) -> List[Dict[str, int]]:
        return get_speech_timestamps(audio, VadOptions(**WHISPER_VAD_PARAMETERS), sampling_rate=SR)

    return run


def silence_outside_speech(audio: Any, speech: List[Dict[str, int]]) -> Any:
    """The parts the VAD does not keep set to silence (speech: [{start, end}] in samples)."""
    import numpy as np

    out = np.zeros_like(audio)
    for s in speech:
        a, b = max(0, int(s["start"])), min(audio.size, int(s["end"]))
        if b > a:
            out[a:b] = audio[a:b]
    return out


def hear_as_model(meeting: Dict[str, Any], start: float, out_wav: Path,
                  seconds: float = HEAR_SECONDS) -> Dict[str, Any]:
    """Writes out_wav (16 kHz mono) and says what was done to it."""
    import numpy as np
    import soundfile as sf

    from app.audio_utils import extract_audio_16k_mono, get_media_duration
    from app import asr_onnx
    from app.database import effective_processing

    proc = meeting.get("processing") or effective_processing(None)
    denoise, loudnorm = bool(proc.get("denoise", True)), bool(proc.get("loudnorm", True))
    model = recording_model(meeting)
    onnx = asr_onnx.is_onnx_model(model)
    total = float(meeting.get("duration") or 0) or float(get_media_duration(meeting["media_path"]) or 0)
    start = max(0.0, float(start or 0))
    if total:
        start = min(start, max(0.0, total - seconds))  # near the end: the last minute, not a few seconds of it
    with tempfile.TemporaryDirectory(prefix="vs_hear_") as tmp:
        raw = Path(tmp) / "hear.wav"
        extract_audio_16k_mono(meeting["media_path"], raw, denoise=denoise, loudnorm=loudnorm,
                               start=start, duration=seconds)
        audio, sr = sf.read(str(raw), dtype="float32")
    if getattr(audio, "ndim", 1) > 1:
        audio = audio.mean(axis=1)
    audio = np.asarray(audio, dtype=np.float32)
    length = audio.size / float(sr or SR)
    leveling = bool(proc.get("leveling", True)) and onnx
    if leveling:
        audio = asr_onnx.level(audio, sr)
    vad = bool(proc.get("vad", True)) and not onnx
    kept: Optional[float] = None
    vad_note = ""
    if vad:
        speech_of = _speech_timestamps()
        if speech_of is None:
            vad, vad_note = False, "unavailable"
        else:
            try:
                speech = speech_of(audio)
            except Exception as exc:  # the Silero model missing from the install
                logger.warning("model hearing: VAD failed: %s", exc)
                vad, vad_note = False, "unavailable"
            else:
                audio = silence_outside_speech(audio, speech)
                kept = sum(min(audio.size, s["end"]) - max(0, s["start"]) for s in speech) / float(sr or SR)
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_wav), audio, sr or SR, subtype="PCM_16")
    info: Dict[str, Any] = {
        "start": round(start, 2), "seconds": round(length, 2), "model": model,
        "engine": "onnx" if onnx else "whisper",
        "denoise": denoise, "loudnorm": loudnorm, "leveling": leveling, "vad": vad,
        "vad_note": vad_note,
    }
    if kept is not None:
        info["kept"] = round(max(0.0, kept), 1)
        info["dropped"] = round(max(0.0, length - kept), 1)
    return info
