"""How a recording was processed, for «Сведения» (the chain «Звук → Текст → Голоса → Итоги» of the page).

Built from what the recording keeps (no log of its own): the sound processing the text was made with
(transcript_made_with, else the processing chosen for it), the model of the text and its versions, the speakers
and the sections of the analysis. Each stage says whether it is done; the page offers to do it again with the
actions the program already has (recognition, the split by voices, the analysis).
"""
import json
import re
from typing import Any, Dict, List, Optional

# A speaker still without a name: the diarizer's own (SPEAKER_00) or the page's default (static/js/people.js spIsDefault)
_DEFAULT_NAME = re.compile(r"^(Участник|Speaker|SPEAKER)[ _]?\d+$", re.IGNORECASE)
# The statuses of a job that is going on; the stage it works on is told by the status
_RUNNING = {"queued": "sound", "downloading": "sound", "extracting_audio": "sound", "transcribing": "text",
            "diarizing": "voices", "summarizing": "summary"}
STAGES = ("sound", "text", "voices", "summary")


def _loads(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    try:
        out = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return out if isinstance(out, dict) else {}


def unnamed(name: Any) -> bool:
    text = str(name or "").strip()
    return not text or bool(_DEFAULT_NAME.match(text))


def processing_history(m: Dict[str, Any]) -> Dict[str, Any]:
    """{"stages": [{"key", "state", "at", "facts": {...}}], "running": stage or ""}. state: done, todo (not done
    yet), off (turned off for this recording), failed, running."""
    segments = m.get("segments") or []
    has_text = bool(segments) or bool(m.get("has_transcript"))
    status = str(m.get("status") or "")
    running = _RUNNING.get(status, "")
    made = _loads(m.get("transcript_made_with"))
    proc = m.get("processing") if isinstance(m.get("processing"), dict) else {}
    # what the text shown was made with; a text from before this was kept: the processing chosen for the recording
    src = made if made else proc
    flag = lambda key: bool(src.get(key, True))  # noqa: E731 - on unless turned off, as effective_processing

    def state(key: str, done: bool, off: bool = False) -> str:
        if running == key:
            return "running"
        if done:
            return "done"
        if key == first_missing and (status == "failed" or key == "summary" and sums.get("error")):
            return "failed"
        return "off" if off else "todo"

    speakers = m.get("speakers") or {}
    named = [str(s.get("name")).strip() for s in speakers.values() if isinstance(s, dict) and not unnamed(s.get("name"))]
    no_name = [str(s.get("name") or k).strip() for k, s in speakers.items() if isinstance(s, dict) and unnamed(s.get("name"))]
    diar = bool(made.get("diarization", proc.get("diarization", True))) if made or proc else True
    sums = m.get("summaries") or {}
    sections = sorted(k for k, v in sums.items() if k != "error" and isinstance(v, str) and v.strip())
    versions = [str(v.get("model")) for v in m.get("transcript_versions") or [] if isinstance(v, dict) and v.get("model")]
    words = sum(len(str(s.get("text") or "").split()) for s in segments)

    done = {"sound": has_text, "text": has_text, "voices": has_text and diar and bool(speakers), "summary": bool(sections)}
    first_missing: Optional[str] = next((k for k in STAGES if not done[k]), None)
    at_text = m.get("transcript_at") or m.get("completed_at") or ""
    stages: List[Dict[str, Any]] = [
        {"key": "sound", "state": state("sound", done["sound"]), "at": at_text if has_text else "",
         "facts": {"denoise": flag("denoise"), "loudnorm": flag("loudnorm"), "vad": flag("vad"),
                   "leveling": bool(proc.get("leveling", True)), "source": m.get("source") or "import",
                   "work_audio": bool(m.get("audio_path"))}},
        {"key": "text", "state": state("text", done["text"]), "at": at_text if has_text else "",
         "facts": {"model": m.get("transcript_model") or (m.get("model_name") if has_text else "") or "",
                   "versions": versions, "merged": list(m.get("merged_models") or []),
                   "language": made.get("language") or m.get("language") or "", "segments": len(segments), "words": words,
                   "verified": bool(m.get("transcript_verified"))}},
        {"key": "voices", "state": state("voices", done["voices"], off=has_text and not diar), "at": "",
         "facts": {"speakers": len(speakers), "named": sorted(named), "unnamed": no_name,
                   "hint": int(m.get("num_speakers_hint") or 0)}},
        {"key": "summary", "state": state("summary", done["summary"], off=has_text and not proc.get("summary", True) and not sections),
         "at": (m.get("completed_at") or "") if sections else "",
         "facts": {"sections": sections, "lang": m.get("summary_lang") or "", "error": bool(sums.get("error"))}},
    ]
    return {"stages": stages, "running": running}
