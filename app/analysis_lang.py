"""The language a recording's analysis is written in: the overview, the chapters, the tasks, the other sections
and the title made from the transcript.

One answer for the automatic analysis after a transcription and for the one started from the page («Анализ»):
the language chosen for the recording itself (its «Язык» chip), else the setting «Язык анализа» (a language,
or «auto» — as in the recording), else the language of the transcript, else Russian. A recording in several
languages («mixed», or «auto» with no language found) gives MIXED: the model is told to write in the language
of the recording (app/ollama_client._lang_phrase), as the automatic analysis did before this order. The page no longer sends
the language of its interface: an English recording got its overview in English after the transcription and in
Russian when made again (found by the user).
"""

import re
from typing import Any, Dict, Optional, Tuple

AUTO = "auto"  # the setting «Как в записи»
MIXED = "mixed"  # a recording in several languages: «на том же языке, на котором ведётся запись»
DEFAULT = "ru"
_CODE_RE = re.compile(r"^[a-z]{2,3}$")  # a language the transcript was found in ("mixed", "auto": none)


def supported() -> Tuple[str, ...]:
    """The languages the prompts can name (app/ollama_client._LANG_PHRASES): those a recording or the setting
    may choose."""
    from app.ollama_client import _LANG_PHRASES

    return tuple(_LANG_PHRASES)


def chosen(code: Any) -> str:
    """A choice as stored: a supported code, or "" (none: the next in the order decides)."""
    base = str(code or "").strip().lower().split("-")[0]
    return base if base in supported() else ""


def heard(code: Any) -> str:
    """The language of the transcript as a code, or "" ("auto", "mixed", nothing)."""
    base = str(code or "").strip().lower().split("-")[0]
    return base if _CODE_RE.match(base) else ""


def _several(code: Any) -> bool:
    """The transcript's language says «several» ("mixed") or «not found» ("auto")."""
    return str(code or "").strip().lower() in (MIXED, AUTO)


def _made_mixed(meeting: Dict[str, Any]) -> bool:
    """The transcript was recognized as «Несколько языков» (its language is then the most frequent one)."""
    import json

    try:
        return (json.loads(meeting.get("transcript_made_with") or "{}") or {}).get("language") == MIXED
    except (ValueError, TypeError, AttributeError):
        return False


def resolve(meeting: Optional[Dict[str, Any]], settings: Optional[Dict[str, str]] = None,
            transcript_lang: Optional[str] = None) -> str:
    """The language of the recording's analysis: its own choice → the setting → the transcript's language
    (transcript_lang when the caller has just found it, else the recording's) → Russian. A language the
    prompts do not name (Polish...) is kept: the model is asked to write as the recording is spoken; so is a
    recording in several languages (MIXED), not Russian (asked by the user)."""
    m = meeting or {}
    own = chosen(m.get("analysis_lang"))
    if own:
        return own
    if settings is None:
        from app.database import get_all_settings

        settings = get_all_settings()
    fixed = chosen((settings or {}).get("analysis_lang"))
    if fixed:
        return fixed
    if _made_mixed(m):
        return MIXED
    for code in (transcript_lang, m.get("language")):
        if heard(code):
            return heard(code)
        if _several(code):
            return MIXED
    return DEFAULT


def for_meeting(meeting_id: int, transcript_lang: Optional[str] = None,
                settings: Optional[Dict[str, str]] = None) -> str:
    """resolve() for a recording by its id (read without its transcript)."""
    from app.database import meeting_langs

    return resolve(meeting_langs(meeting_id), settings, transcript_lang)
