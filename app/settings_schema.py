"""
What a setting may hold, checked when the page (or anything with the session) saves settings.

A setting decides where transcripts are sent (Ollama, an OpenAI-compatible service), what the app
reads (the calendar) and where it writes (recordings, exports, notes): those take only addresses
and folders of the right kind. Numbers and switches are checked so a bad value cannot stop the
recording or the queue later. Other keys of the page are kept as text of a reasonable size.
"""

import ipaddress
import re
from pathlib import Path, PureWindowsPath
from typing import Any, Dict
from urllib.parse import urlparse

KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
MAX_VALUE_CHARS = 256 * 1024  # summary templates: up to 30 prompts of 4000 characters

BOOLS = {
    "diarization_enabled", "auto_summary", "analysis_after_meetings", "mcp_local_only", "show_disputed", "economy_mode", "live_captions_auto", "hint_studio_entry_seen", "vad_filter", "language_guard", "audio_enhance", "clean_fillers", "batched_inference",
    "keep_model_loaded", "onnx_gpu", "onnx_gpu_vad", "voice_profiles", "update_check", "quiet_mode",
    "call_auto_record", "semantic_search", "auto_title", "obsidian_auto", "summary_grounding", "analysis_chain", "auto_commitments", "auto_chapters", "dictionary_fuzzy", "asr_ensemble", "rec_echo_cancel", "teams_captions", "rec_sounds", "meeting_follow", "import_copy", "rec_voice_filter",
    "delete_media_after", "update_auto", "update_beta", "obsidian_summary", "obsidian_tasks", "obsidian_chapters",
    "obsidian_transcript", "obsidian_generate", "obsidian_feature_folders", "obsidian_stats",
    "obsidian_props", "obsidian_participants_line", "obsidian_contents", "obsidian_decisions", "obsidian_tasks_checklist",
    "obsidian_promises", "obsidian_since_last", "obsidian_followup", "obsidian_synopsis", "obsidian_templates",
    "obsidian_answers", "obsidian_notes", "obsidian_transcript_times", "obsidian_transcript_speakers", "watch_folder_recursive",
    "dub_keep_original_track", "dub_denoise", "dub_room_tone", "dub_keep_workdir", "dictation_save",
    "start_with_windows", "close_to_tray", "ask_import_params", "proc_denoise", "proc_loudnorm", "proc_leveling",
    "meet_auto_all", "meet_ask_inperson", "meet_notify", "calendar_title", "worktime_track", "apps_track", "work_day_fit", "device_auto",
}
INTS = {"num_speakers": (0, 20), "idle_unload_minutes": (0, 24 * 60), "media_retention_days": (0, 3650),
        "onnx_gpu_batch": (1, 256), "work_day_start": (0, 23), "work_day_end": (0, 24),
        # when the automatic work of the queue may start (app/queue_window.py)
        "queue_cpu_max": (5, 95), "queue_gpu_max": (5, 95)}
FLOATS = {"dub_voice_cfg": (1.0, 3.0), "work_remind_hours": (0.0, 16.0)}  # VoxCPM2 guidance (cfg_value)
CHOICES = {"date_folders": {"off", "day", "month", "year_month"},
           "ui_scale": {"75", "90", "100", "115", "130", "150"},
           # the accent colour (static/js/core.js THEME_ACCENTS)
           # the interface: every tool («Всё») or the main ones («Основное», static/js/shell.js applyUiLevel)
           "ui_level": {"full", "basic"},
           "ui_accent": {"steel", "lavender", "slate", "turquoise", "emerald", "sage", "ochre", "cherry"},
           # the memory left to the system (app/mem_reserve.py)
           # GigaAM / Parakeet on the video card or always on the processor (app/onnx_gpu.gpu_for_job)
           "economy_for": {"0", "30", "60", "120", "240", "day"},
           # how long before a calendar meeting its reminder comes, seconds (app/brief_notice.py)
           "meet_notify_before": {"0", "30", "60", "120", "300", "600", "900"},
           # «Качество / Скорость» of the captions' translation (the studio)
           "live_speed": {"quality", "fast"},
           # when the automatic work of the queue may start (app/queue_window.py)
           "queue_when": {"always", "idle", "schedule", "idle_or_schedule"},
           # what follows a recording, the screen recorded with it (app/work_modes.py)
           "record_transcribe": {"now", "background", "manual"}, "record_screen": {"none", "desktop", "window"},
           "cpu_threads": {"auto", "2", "4", "6", "8", "12", "16", "all"},
           "onnx_gigaam_device": {"auto", "cpu"}, "onnx_parakeet_device": {"auto", "cpu"},
           "mem_reserve_ram": {"auto", "2", "3", "4", "6", "8", "12", "16"},
           "mem_reserve_vram": {"auto", "0.5", "1", "1.5", "2", "3", "4"}}
# Times of the day, "HH:MM" (the schedule of the queue, app/queue_window.py)
TIMES = {"queue_from", "queue_to"}
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
SPEECH_MODELS = {"whisper_model", "speech_model_ru", "live_whisper_model"}
FOLDERS = {"recordings_dir", "export_dir", "obsidian_vault", "watch_folder"}
# Ollama models chosen by name (app/live_translate.CHOICE_KEYS): empty is «Авто»
OLLAMA_MODELS = {"live_translate_model_quality", "live_translate_model_fast"}
OLLAMA_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$")
# Written by the program itself, never by the page: what it counts (crashes, interrupted jobs, the speed of
# the voice filter), what it told already, and the summary templates, which have their own checked route
# (/api/summary-templates). POST /api/settings leaves them alone
SERVER_KEYS = frozenset({"clean_exit", "interrupted_job_runs", "economy_until", "voice_filter_rate", "update_notified",
                         "update_ready_notified", "tray_told", "work_reminded_day", "watch_folder_baseline",
                         "summary_templates", "diarizer_engine",
                         # the work modes: their own routes (/api/work-modes, app/work_modes.py)
                         "work_modes", "work_mode", "work_mode_hold", "work_mode_applied"})
# Names of a computer of the local network (http is fine there): one word ("nas") or a local suffix
_LOCAL_SUFFIXES = (".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain")


def _is_local_host(host: str) -> bool:
    host = (host or "").lower().rstrip(".")
    if host == "localhost" or host.endswith(".localhost") or host.endswith(_LOCAL_SUFFIXES):
        return True
    if host and "." not in host and ":" not in host and not host.strip("[]").replace(".", "").isdigit():
        return True
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    return ip.is_loopback or ip.is_private or ip.is_link_local


def _url(value: str, key: str, plain_http: str) -> str:
    """plain_http: "any" (Ollama on another computer of the network), "local" (http only to this
    computer or the local network: an API key must not travel in clear text over the internet)."""
    u = urlparse(value)
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
        raise ValueError(f"{key}: нужен адрес вида http(s)://сервер[:порт]")
    if u.scheme == "http" and plain_http == "local" and not _is_local_host(u.hostname):
        raise ValueError(f"{key}: адрес в интернете должен начинаться с https://")
    return value


def _folder(value: str, key: str) -> str:
    # a control character (NUL) passed and broke /api/system, which the Settings page reads (found in a review)
    if re.search(r"[\x00-\x1f]", value):
        raise ValueError(f"{key}: в пути к папке недопустимые символы")
    if not (Path(value).is_absolute() or PureWindowsPath(value).is_absolute()):
        raise ValueError(f"{key}: нужен полный путь к папке")
    return value


def _calendar(value: str) -> str:
    if re.match(r"^(https?|webcal)://", value, re.I):
        _url(re.sub(r"^webcal://", "https://", value, flags=re.I), "calendar_ics", "any")
        return value
    if value.lower() == "outlook":
        return value
    p = Path(value)
    if p.suffix.lower() != ".ics" or not p.is_file():
        raise ValueError("calendar_ics: нужна ссылка на календарь или файл .ics")
    return value


def clean(key: str, value: Any) -> str:
    """The value to store, or ValueError with a message for the user."""
    if not KEY_RE.match(str(key)) or key in SERVER_KEYS:
        raise ValueError(f"Неизвестная настройка: {str(key)[:40]}")
    if isinstance(value, bool):
        text = "true" if value else "false"
    elif value is None:
        text = ""
    else:
        text = str(value)
    if len(text) > MAX_VALUE_CHARS:
        raise ValueError(f"{key}: слишком длинное значение")
    text_s = text.strip()
    if key in BOOLS:
        if text_s.lower() not in ("true", "false"):
            raise ValueError(f"{key}: нужно true или false")
        return text_s.lower()
    if key in INTS:
        lo, hi = INTS[key]
        try:
            n = int(float(text_s or 0))
        except (ValueError, OverflowError):  # "inf", "1e999"
            raise ValueError(f"{key}: нужно число")
        return str(min(hi, max(lo, n)))
    if key in FLOATS:
        lo, hi = FLOATS[key]
        try:
            x = float(text_s)
            if x != x:  # "nan"
                raise ValueError
        except ValueError:
            raise ValueError(f"{key}: нужно число")
        return str(min(hi, max(lo, x)))
    if key in CHOICES:
        if text_s not in CHOICES[key]:
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key in TIMES:
        if len(text_s) == 4 and text_s[1] == ":":  # "8:00"
            text_s = "0" + text_s
        if not TIME_RE.match(text_s):
            raise ValueError(f"{key}: нужно время ЧЧ:ММ")
        return text_s
    if key in SPEECH_MODELS:
        if not is_speech_model(text_s):
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key in OLLAMA_MODELS:
        if text_s and not OLLAMA_NAME_RE.match(text_s):
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key == "live_translate_to":  # the language of the captions' translation: "" none, "auto" the pair
        from app.translation import TEXT_LANGUAGES

        if text_s and text_s != "auto" and text_s not in TEXT_LANGUAGES:
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key == "auto_summary_extra":  # a template made after the automatic protocol (app/work_modes.EXTRA_SUMMARIES)
        from app.work_modes import EXTRA_SUMMARIES

        if text_s and text_s not in EXTRA_SUMMARIES and not (text_s.startswith("tpl:") and len(text_s) <= 68):
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key == "analysis_lang":  # «Как в записи» or a language the prompts name (app/analysis_lang.py)
        from app.analysis_lang import AUTO, supported

        if text_s != AUTO and text_s not in supported():
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key == "dictation_translate_to":
        from app.translation import TEXT_LANGUAGES

        if text_s not in TEXT_LANGUAGES:
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    if key == "ollama_url":  # the transcripts go there: over the internet only encrypted
        return _url(text_s, key, "local") if text_s else ""
    if key == "calendar_ics":
        return _calendar(text_s) if text_s else ""
    if key in FOLDERS:
        return _folder(text_s, key) if text_s else ""
    if key == "meet_overrides":
        return _meet_overrides(text_s)
    if key == "meet_never":
        return _meet_never(text_s)
    if key == "meet_ignore":
        return _meet_ignore(text_s)
    if key == "setup_done":  # the steps of the setup after an update already answered (static/js/settings.js)
        return _setup_done(text_s)
    if key == "days_off":  # the user's own days off and vacations (app/holidays_cal.py)
        return _days_off(text_s)
    if key == "holiday_country":  # ISO code of the country of the public holidays (app/holidays_cal.py)
        if text_s and not re.fullmatch(r"[A-Za-z]{2}", text_s):
            raise ValueError(f"{key}: недопустимое значение")
        return text_s.upper()
    if key == "holiday_subdiv":
        if text_s and not re.fullmatch(r"[A-Za-z0-9-]{1,10}", text_s):
            raise ValueError(f"{key}: недопустимое значение")
        return text_s
    return text


def _meet_overrides(text: str) -> str:
    """{meeting key: "rec" | "skip"}: the calendar meetings recorded or skipped by hand (home page)."""
    import json

    try:
        data = json.loads(text or "{}")
    except ValueError:
        raise ValueError("meet_overrides: нужен объект JSON")
    if not isinstance(data, dict) or len(data) > 500 or \
            any(not isinstance(k, str) or len(k) > 300 or v not in ("rec", "skip") for k, v in data.items()):
        raise ValueError("meet_overrides: нужен объект JSON")
    return json.dumps(data, ensure_ascii=False)


def _days_off(text: str) -> str:
    """[{from, to, title}]: the user's own days off and vacations, dates YYYY-MM-DD, `to` not before `from`."""
    import json
    from datetime import date

    try:
        data = json.loads(text or "[]")
        if not isinstance(data, list) or len(data) > 300:
            raise ValueError
        out = []
        for x in data:
            a, b = date.fromisoformat(x["from"]), date.fromisoformat(x.get("to") or x["from"])
            title = str(x.get("title") or "")
            if b < a or (b - a).days > 366 or len(title) > 80:
                raise ValueError
            out.append({"from": a.isoformat(), "to": b.isoformat(), "title": title})
    except (ValueError, TypeError, KeyError):
        raise ValueError("days_off: нужен список периодов")
    return json.dumps(sorted(out, key=lambda x: x["from"]), ensure_ascii=False)


def _setup_done(text: str) -> str:
    import json

    try:
        data = json.loads(text or "[]")
    except ValueError:
        raise ValueError("setup_done: нужен список JSON")
    if not isinstance(data, list) or len(data) > 100 or any(not isinstance(x, str) or not re.fullmatch(r"[a-z0-9_-]{1,40}", x) for x in data):
        raise ValueError("setup_done: нужен список JSON")
    return json.dumps(data)


def _meet_ignore(text: str) -> str:
    """[{id, key, title}]: calendar events that are no meeting (asked by the user): one (key: its id and
    start) or a whole series (id: its id in the calendar, or its title). app/calendar_ics.is_meeting."""
    import json

    try:
        data = json.loads(text or "[]")
    except ValueError:
        raise ValueError("meet_ignore: нужен список JSON")
    if not isinstance(data, list) or len(data) > 300 or any(
            not isinstance(x, dict) or any(not isinstance(x.get(k, ""), str) or len(x.get(k, "")) > 300 for k in ("id", "key", "title"))
            for x in data):
        raise ValueError("meet_ignore: нужен список JSON")
    return json.dumps([{"id": x.get("id", ""), "key": x.get("key", ""), "title": x.get("title", "")} for x in data], ensure_ascii=False)


def _meet_never(text: str) -> str:
    """[{id, title}]: the calendar meetings (a whole series, or one meeting) never recorded nor asked
    about — «Никогда» before a meeting. id: the event's id in the calendar (or its title)."""
    import json

    try:
        data = json.loads(text or "[]")
    except ValueError:
        raise ValueError("meet_never: нужен список JSON")
    if not isinstance(data, list) or len(data) > 300 or any(
            not isinstance(x, dict) or not isinstance(x.get("id", ""), str) or not isinstance(x.get("title", ""), str)
            or len(x.get("id", "")) > 300 or len(x.get("title", "")) > 300 for x in data):
        raise ValueError("meet_never: нужен список JSON")
    return json.dumps([{"id": x.get("id", ""), "title": x.get("title", "")} for x in data], ensure_ascii=False)


def as_int(value: Any, default: int = 0) -> int:
    """A stored number that may be anything (a database from an old version or a backup)."""
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return default


def clean_all(settings: Dict[str, Any]) -> Dict[str, str]:
    return {str(k): clean(str(k), v) for k, v in settings.items()}


def check_together(values: Dict[str, str], stored: Dict[str, str]) -> None:
    """The settings that make sense only together, as they would be after saving values; ValueError otherwise.
    The schedule of «Фоновая обработка»: its start equal to its end would be the whole day, which holds nothing."""
    if "queue_from" in values or "queue_to" in values:
        start = values.get("queue_from", stored.get("queue_from") or "19:00")
        end = values.get("queue_to", stored.get("queue_to") or "08:00")
        if start == end:
            raise ValueError("Начало и конец расписания совпадают: укажите разное время")


# «Хранить звук записей» (Settings → Библиотека): one choice held in two settings — delete_media_after (the
# sound deleted once transcribed, app/transcriber.py) and media_retention_days (deleted after N days,
# app/main._retention_loop). The first made the second do nothing, while both stayed switchable.
AUDIO_KEEP = ("0", "transcribed", "7", "30", "90", "365")


def audio_keep_choice(settings: Dict[str, str]) -> str:
    """The choice the settings hold: "transcribed" (until transcribed), else the days ("0": always). Days not
    in the list are taken up to the next one (the sound is never deleted sooner than before); more than a year: always."""
    if (settings.get("delete_media_after") or "false").lower() == "true":
        return "transcribed"
    days = as_int(settings.get("media_retention_days"), 0)
    if days <= 0:
        return "0"
    return next((c for c in AUDIO_KEEP[2:] if int(c) >= days), "0")


def audio_keep_settings(choice: str) -> Dict[str, str]:
    """The two settings of a choice of «Хранить звук записей»."""
    if choice == "transcribed":
        return {"delete_media_after": "true", "media_retention_days": "0"}
    if choice not in AUDIO_KEEP:
        raise ValueError("Неверный срок хранения звука")
    return {"delete_media_after": "false", "media_retention_days": choice}


def one_audio_decision(values: Dict[str, str]) -> None:
    """A save that sets one of the two settings sets the other to match (an older page sends them apart):
    deleting once transcribed keeps no days; days chosen turn off deleting once transcribed."""
    if values.get("delete_media_after") == "true":
        values["media_retention_days"] = "0"
    elif as_int(values.get("media_retention_days"), 0) > 0:
        values["delete_media_after"] = "false"


def is_speech_model(name: str) -> bool:
    """A model of the catalog, "auto" or nothing (the settings decide). faster-whisper would take any
    other name as a Hugging Face repository and download it: a model nobody checked, under any license."""
    from app.asr_onnx import ONNX_MODELS
    from app.model_manager import WHISPER_CATALOG, WHISPER_REPLACED

    known = {m["id"] for m in WHISPER_CATALOG} | set(ONNX_MODELS) | set(WHISPER_REPLACED) | {"", "auto"}
    return (name or "").strip() in known
