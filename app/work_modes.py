"""
Work modes («Режимы работы», asked by the user): a mode is a saved scenario — when to record, what runs during a
meeting, what happens after it. One mode is in force for the whole program.

The pieces a mode decides are ordinary settings, read by their own code as before (the governed keys, GOVERNED):
applying a mode writes them, so every consumer just works and Settings shows the true values. A governed setting
changed anywhere else (Settings, the «Сегодня» switch, the studio, the tray) is written back into the mode in
force (settings_written, called by app/database.update_settings), so the mode and the settings never disagree.

Four built-in modes and the user's own (work_modes, JSON). The mode in force:
1. picked by hand while a rule is in force: held until that rule's window ends (work_mode_hold);
2. a calendar meeting matching a mode's meeting rule (words of its title, text of its participants): that mode,
   from PREROLL_SEC before the meeting's start to its end, and after it while its recording goes on (_keep_meeting);
3. a mode's schedule (weekdays and a time range);
4. the mode picked by hand (work_mode).
A small loop (TICK_SEC) applies the mode in force when it changes and tells the page («work_mode» event). Changing
the mode never stops a recording going on: the next recording, the captions and what follows the meeting change.
"""

import json
import re
import threading
import time
import traceback
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

TICK_SEC = 30.0
PREROLL_SEC = 3 * 60  # the automatic recording of a meeting starts up to 2 minutes before it (static/js/home.js)
# A meeting's mode stays in force after the meeting's end while its recording goes on, is mixed and (with
# «Расшифровка: сразу») transcribed and analysed: what follows the meeting is that mode's. At most this long
KEEP_MAX_SEC = 3 * 3600
MAX_MODES = 20
MAX_WORDS = 20

RECORD = ("none", "manual", "calendar", "calendar_calls", "calls")
SCREEN = ("none", "desktop", "window")
TRANSCRIBE = ("now", "background", "manual")
ICONS = ("off", "rec", "sum", "sub", "custom")
# Templates the summary may add after the protocol (app/ollama_client.SUMMARY_TEMPLATES), or the user's «tpl:<id>»
EXTRA_SUMMARIES = ("tldr", "followup", "notes", "decisions")

# The parts of the note (app/obsidian.PARTS) without their «obsidian_» prefix
PARTS = ("props", "participants_line", "contents", "summary", "decisions", "tasks", "tasks_checklist", "promises",
         "chapters", "since_last", "followup", "synopsis", "templates", "answers", "stats", "notes", "transcript",
         "transcript_times", "transcript_speakers")

BUILTIN_NAMES = {"off": ("Без записи", "No recording"), "rec": ("Только запись", "Recording only"),
                 "sum": ("Запись и итоги", "Record and summarize"), "sub": ("Субтитры и перевод", "Captions and translation")}

# What each built-in mode decides; the parts of the note, the presets and the language of the translation are the
# user's own (taken from the settings when the modes are made)
BUILTINS: List[Dict[str, Any]] = [
    {"id": "off", "icon": "off", "record": "none", "screen": "none", "captions": False, "translate": "", "quiet": True,
     "transcribe": "manual", "summary": "", "note": False},  # as the user's mockup: nothing works by itself
    {"id": "rec", "icon": "rec", "record": "calendar", "screen": "none", "captions": False, "translate": "", "quiet": True,
     "transcribe": "background", "summary": "", "note": False},
    {"id": "sum", "icon": "sum", "record": "calendar_calls", "screen": "none", "captions": False, "translate": "",
     "quiet": False, "transcribe": "now", "summary": "protocol", "note": True},
    {"id": "sub", "icon": "sub", "record": "calendar", "screen": "none", "captions": True, "translate": "ru",
     "quiet": False, "transcribe": "now", "summary": "tldr", "note": False},
]
BUILTIN_IDS = tuple(m["id"] for m in BUILTINS)

# The settings a mode decides
GOVERNED = ("meet_auto_all", "call_auto_record", "record_default_preset", "call_preset", "record_screen",
            "live_captions_auto", "live_translate_to", "analysis_after_meetings", "record_transcribe", "auto_summary",
            "auto_summary_extra", "obsidian_auto", *(f"obsidian_{p}" for p in PARTS))

# The keys this module keeps (written by the program, never by POST /api/settings)
STORE_KEYS = ("work_modes", "work_mode", "work_mode_hold", "work_mode_applied")

_lock = threading.RLock()
_local = threading.local()  # .applying: the settings written now are the mode's own (no write back)
# eff: the mode in force at the last step; kept: a meeting's rule kept in force after its end (_keep_meeting) and
# kept_ids: the recordings mixed meanwhile
_state: Dict[str, Any] = {"started": False, "last": None, "eff": None, "kept": None, "kept_ids": set()}


def _on(v: Any, default: bool = False) -> bool:
    if v is None or v == "":
        return default
    return str(v).lower() == "true"


# --- The modes ---
def _personal(settings: Dict[str, str]) -> Dict[str, Any]:
    """What every mode takes from the settings when it is made: the presets and the parts of the note."""
    return {"preset": settings.get("record_default_preset") or "call", "call_preset": settings.get("call_preset") or "call",
            "parts": {p: _on(settings.get(f"obsidian_{p}"), True) for p in PARTS},
            "rules": {"schedule": [], "title": [], "people": []}}


def builtin(mode_id: str, settings: Dict[str, str]) -> Dict[str, Any]:
    base = next(m for m in BUILTINS if m["id"] == mode_id)
    return {**_personal(settings), **base, "name": "", "builtin": True}


def from_settings(settings: Dict[str, str]) -> Dict[str, Any]:
    """The fields of a mode as the settings now hold them."""
    meet, calls = _on(settings.get("meet_auto_all")), _on(settings.get("call_auto_record"))
    record = "calendar_calls" if meet and calls else "calendar" if meet else "calls" if calls else "manual"
    screen = settings.get("record_screen") or "none"
    transcribe = settings.get("record_transcribe") or "background"
    extra = (settings.get("auto_summary_extra") or "").strip()
    summary = (extra or "protocol") if _on(settings.get("auto_summary"), True) else ""
    return {"record": record, "preset": settings.get("record_default_preset") or "call",
            "call_preset": settings.get("call_preset") or "call", "screen": screen if screen in SCREEN else "none",
            "captions": _on(settings.get("live_captions_auto")), "translate": settings.get("live_translate_to") or "",
            "quiet": _on(settings.get("analysis_after_meetings"), True),
            "transcribe": transcribe if transcribe in TRANSCRIBE else "background", "summary": summary,
            "note": _on(settings.get("obsidian_auto")),
            "parts": {p: _on(settings.get(f"obsidian_{p}"), True) for p in PARTS}}


def governed_values(mode: Dict[str, Any]) -> Dict[str, str]:
    """The settings a mode writes."""
    b = lambda x: "true" if x else "false"  # noqa: E731
    record, summary = mode["record"], mode["summary"]
    out = {"meet_auto_all": b(record in ("calendar", "calendar_calls")),
           "call_auto_record": b(record in ("calendar_calls", "calls")),
           "record_default_preset": mode["preset"], "call_preset": mode["call_preset"], "record_screen": mode["screen"],
           "live_captions_auto": b(mode["captions"]), "live_translate_to": mode["translate"],
           "analysis_after_meetings": b(mode["quiet"]), "record_transcribe": mode["transcribe"],
           "auto_summary": b(bool(summary)), "auto_summary_extra": summary if summary not in ("", "protocol") else "",
           "obsidian_auto": b(mode["note"])}
    out.update({f"obsidian_{p}": b(mode["parts"].get(p, True)) for p in PARTS})
    return out


def _words(value: Any) -> List[str]:
    if isinstance(value, str):
        value = value.replace(";", ",").split(",")
    if not isinstance(value, list):
        raise ValueError("Режим: неверный список слов")
    out = []
    for w in value:
        w = str(w).strip()
        if w and w.lower() not in (x.lower() for x in out):
            out.append(w[:80])
    if len(out) > MAX_WORDS:
        raise ValueError("Режим: слишком много слов в правиле")
    return out


def _time(value: Any) -> str:
    text = str(value or "").strip()
    if len(text) == 4 and text[1] == ":":
        text = "0" + text
    # digits only: int() also took «-0:05» and «09: 5», which the page's time field cannot show
    if re.fullmatch(r"([01][0-9]|2[0-3]):[0-5][0-9]", text):
        return text
    raise ValueError("Режим: время нужно в виде ЧЧ:ММ")


def _day(d: Any) -> Optional[int]:
    """A weekday of a schedule rule (0 Monday … 6 Sunday), a number or its digits; None for another value."""
    if isinstance(d, int) and not isinstance(d, bool):
        n = d
    elif isinstance(d, str) and re.fullmatch(r"[0-9]", d.strip()):
        n = int(d)
    else:
        return None
    return n if 0 <= n <= 6 else None


def clean(raw: Dict[str, Any], base: Dict[str, Any]) -> Dict[str, Any]:
    """A mode checked: `raw` changes `base` (a whole mode). ValueError with a message for the page."""
    from app.translation import TEXT_LANGUAGES

    m = json.loads(json.dumps(base))  # a copy
    for k, v in (raw or {}).items():
        if k in ("id", "builtin"):
            continue
        if k == "name":
            name = " ".join(str(v or "").split())[:60]
            if not name and not m.get("builtin"):
                raise ValueError("Режим: нужно название")
            m["name"] = name
        elif k == "icon":
            if v not in ICONS:
                raise ValueError("Режим: недопустимое значение")
            m["icon"] = v
        elif k in ("record", "screen", "transcribe"):
            allowed = {"record": RECORD, "screen": SCREEN, "transcribe": TRANSCRIBE}[k]
            if v not in allowed:
                raise ValueError("Режим: недопустимое значение")
            m[k] = v
        elif k in ("preset", "call_preset"):
            v = str(v or "").strip()
            if not v or len(v) > 64:
                raise ValueError("Режим: недопустимое значение")
            m[k] = v
        elif k in ("captions", "quiet", "note"):
            m[k] = bool(v) if isinstance(v, bool) else _on(v)
        elif k == "translate":
            v = str(v or "").strip()
            if v and v != "auto" and v not in TEXT_LANGUAGES:
                raise ValueError("Режим: недопустимое значение")
            m[k] = v
        elif k == "summary":
            v = str(v or "").strip()
            if v not in ("", "protocol", *EXTRA_SUMMARIES) and not (v.startswith("tpl:") and 4 < len(v) <= 68):
                raise ValueError("Режим: недопустимое значение")
            m[k] = v
        elif k == "parts":
            if not isinstance(v, dict):
                raise ValueError("Режим: недопустимое значение")
            m["parts"] = {p: (bool(v[p]) if isinstance(v.get(p), bool) else _on(v.get(p), m["parts"].get(p, True)))
                          if p in v else m["parts"].get(p, True) for p in PARTS}
        elif k == "rules":
            m["rules"] = _clean_rules(v)
    return m


def _clean_rules(v: Any) -> Dict[str, Any]:
    if not isinstance(v, dict):
        raise ValueError("Режим: недопустимое значение")
    schedule = []
    rules = v.get("schedule") or []
    if not isinstance(rules, list):  # a number here was an error 500
        raise ValueError("Режим: недопустимое значение")
    for x in rules:
        if not isinstance(x, dict) or not isinstance(x.get("days") or [], list):
            raise ValueError("Режим: недопустимое значение")
        days = sorted({n for n in map(_day, x.get("days") or []) if n is not None})
        a, b = _time(x.get("from")), _time(x.get("to"))
        if not days:
            raise ValueError("Режим: выберите дни расписания")
        if a == b:
            raise ValueError("Режим: начало и конец расписания совпадают")
        schedule.append({"days": days, "from": a, "to": b})
    if len(schedule) > 10:
        raise ValueError("Режим: слишком много правил расписания")
    return {"schedule": schedule, "title": _words(v.get("title") or []), "people": _words(v.get("people") or [])}


def _normalize(m: Dict[str, Any], settings: Dict[str, str]) -> Optional[Dict[str, Any]]:
    """A stored mode made whole (a field added later takes the default); None when it cannot be read."""
    if not isinstance(m, dict) or not isinstance(m.get("id"), str) or not m["id"]:
        return None
    base = builtin(m["id"], settings) if m["id"] in BUILTIN_IDS else \
        {**_personal(settings), **BUILTINS[2], "id": m["id"], "icon": "custom", "name": "", "builtin": False}
    try:
        out = clean({k: v for k, v in m.items() if k != "name"}, base)
    except (ValueError, TypeError):
        out = base
    out["name"] = " ".join(str(m.get("name") or "").split())[:60] or ("" if out["builtin"] else _tr("Мой режим", "My mode"))
    return out


_MINE_NAMES = ("Мои настройки", "My settings")  # the name of the mode made from the settings (ensure): ru, en


def load(settings: Optional[Dict[str, str]] = None) -> List[Dict[str, Any]]:
    """The modes, built-in first. Made once from the settings (ensure)."""
    if settings is None:
        from app.database import get_all_settings

        settings = get_all_settings()
    try:
        raw = json.loads(settings.get("work_modes") or "[]")
    except ValueError:
        raw = []
    modes = [x for x in (_normalize(m, settings) for m in (raw if isinstance(raw, list) else [])) if x]
    for m in modes:
        # the name the program gave it, kept in the language of that day: shown in today's (the English page
        # said «Мои настройки», found on a PC); a name the user typed stays as typed
        if m["id"] == "mine" and m.get("name") in _MINE_NAMES:
            m["name"] = _tr(*_MINE_NAMES)
    have = {m["id"] for m in modes}
    for b in BUILTIN_IDS:
        if b not in have:
            modes.append(builtin(b, settings))
    order = {b: i for i, b in enumerate(BUILTIN_IDS)}
    return sorted(modes, key=lambda m: order.get(m["id"], len(order)))


def by_id(modes: List[Dict[str, Any]], mode_id: str) -> Optional[Dict[str, Any]]:
    return next((m for m in modes if m["id"] == mode_id), None)


def display_name(m: Dict[str, Any], lang: Optional[str] = None) -> str:
    if lang is None:
        from app.ui_lang import current

        lang = current()
    if m.get("name") in _MINE_NAMES and m["id"] == "mine":
        return _MINE_NAMES[1] if lang == "en" else _MINE_NAMES[0]
    if m.get("name"):
        return m["name"]
    ru, en = BUILTIN_NAMES.get(m["id"], ("Режим", "Mode"))
    return en if lang == "en" else ru


def _store(values: Dict[str, Any]) -> None:
    from app.database import update_settings

    _local.applying = True
    try:
        update_settings(values)
    finally:
        _local.applying = False


def _save_modes(modes: List[Dict[str, Any]]) -> None:
    _store({"work_modes": json.dumps(modes, ensure_ascii=False)})


def _same_scenario(a: Dict[str, Any], b: Dict[str, Any]) -> bool:
    """Two modes write the same settings (none and manual both write «nothing by itself»)."""
    rec = lambda r: "manual" if r == "none" else r  # noqa: E731
    return rec(a["record"]) == rec(b["record"]) and governed_values({**a, "record": "manual"}) == \
        governed_values({**b, "record": "manual"})


def ensure() -> None:
    """The modes made once (an update to the version with modes, or a new install): the built-in ones take the
    user's presets and note parts; the mode in force is the built-in one that holds what the settings hold now,
    else «Мои настройки», a mode of the user's made from them — so nothing changes by the update itself."""
    from app.database import get_all_settings

    with _lock:
        settings = get_all_settings()
        if settings.get("work_modes"):
            return
        modes = [builtin(b, settings) for b in BUILTIN_IDS]
        now = {**_personal(settings), **from_settings(settings)}
        found = next((m for m in modes if _same_scenario(m, {**m, **now})), None)
        if found:
            active = found["id"]
        else:
            own = {**now, "id": "mine", "icon": "custom", "name": _tr(*_MINE_NAMES), "builtin": False}
            modes.append(own)
            active = own["id"]
        _store({"work_modes": json.dumps(modes, ensure_ascii=False), "work_mode": active,
                "work_mode_applied": active, "work_mode_hold": ""})
        print(f"[modes] made: in force «{active}»", flush=True)


# --- The rules ---
def _minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def schedule_window(rule: Dict[str, Any], now: datetime) -> Optional[Tuple[datetime, datetime]]:
    """The window of a schedule rule holding `now` ((start, end)), or None. A range past midnight («22:00–06:00»)
    belongs to the day it starts on."""
    a, b = _minutes(rule["from"]), _minutes(rule["to"])
    for back in (0, 1):
        day = (now - timedelta(days=back)).replace(hour=0, minute=0, second=0, microsecond=0)
        if day.weekday() not in rule["days"]:
            continue
        start = day + timedelta(minutes=a)
        end = day + timedelta(minutes=b) + (timedelta(days=1) if b <= a else timedelta())
        if start <= now < end:
            return start, end
    return None


def meeting_matches(mode: Dict[str, Any], title: str, attendees: List[str]) -> bool:
    rules = mode.get("rules") or {}
    low = (title or "").lower()
    if any(w.lower() in low for w in rules.get("title") or []):
        return True
    people = [str(a).lower() for a in attendees or []]
    return any(w.lower() in p for w in rules.get("people") or [] for p in people)


def meeting_mode(modes: List[Dict[str, Any]], title: str, attendees: List[str]) -> Optional[Dict[str, Any]]:
    """The first mode whose meeting rule matches a meeting."""
    return next((m for m in modes if meeting_matches(m, title, attendees)), None)


def _calendar_meetings(now: datetime) -> List[Dict[str, Any]]:
    """The calendar's meetings around now, by the calendar read already (never a read here: Outlook takes long)."""
    try:
        from app import calendar_ics

        return [e for e in calendar_ics.window(now - timedelta(hours=12), now + timedelta(hours=1), cached=True)
                if calendar_ics.is_meeting(e)]
    except Exception:
        traceback.print_exc()
        return []


def _hold(settings: Dict[str, str]) -> Optional[Dict[str, Any]]:
    try:
        h = json.loads(settings.get("work_mode_hold") or "null")
    except ValueError:
        return None
    return h if isinstance(h, dict) and h.get("id") and isinstance(h.get("until"), (int, float)) else None


def rule_in_force(modes: List[Dict[str, Any]], now: datetime, meetings: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The rule deciding the mode now: a matching meeting first, then a schedule. {id, reason, title, until}."""
    found = []
    for e in meetings:
        if e["start"] - timedelta(seconds=PREROLL_SEC) <= now < e["end"]:
            m = meeting_mode(modes, e.get("title") or "", e.get("attendees") or [])
            if m:
                found.append((e["start"], m, e))
    if found:
        _s, m, e = min(found, key=lambda x: x[0])
        return {"id": m["id"], "reason": "meeting", "title": e.get("title") or "", "until": e["end"].timestamp(),
                "since": e["start"].timestamp()}
    for m in modes:
        for rule in (m.get("rules") or {}).get("schedule") or []:
            w = schedule_window(rule, now)
            if w:
                return {"id": m["id"], "reason": "schedule", "title": "", "until": w[1].timestamp(),
                        "from": rule["from"], "to": rule["to"]}
    return None


def effective(now: Optional[float] = None, settings: Optional[Dict[str, str]] = None,
              meetings: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """The mode in force: {id, reason: hand | held | meeting | schedule, title, until}."""
    if settings is None:
        from app.database import get_all_settings

        settings = get_all_settings()
    now = time.time() if now is None else now
    modes = load(settings)
    hand = settings.get("work_mode") or ""
    if not by_id(modes, hand):
        hand = modes[0]["id"]
    hold = _hold(settings)
    if hold and hold["until"] > now and by_id(modes, hold["id"]):
        return {"id": hold["id"], "reason": "held", "title": "", "until": float(hold["until"])}
    at = datetime.fromtimestamp(now)
    rule = rule_in_force(modes, at, _calendar_meetings(at) if meetings is None else meetings)
    kept = _state.get("kept")
    if kept and by_id(modes, kept["id"]) and not (rule and rule["reason"] == "meeting"):
        return dict(kept)  # the meeting is over, its recording is not (_keep_meeting)
    if rule:
        return rule
    return {"id": hand, "reason": "hand", "title": "", "until": 0.0}


def _meeting_work_goes_on(kept: Dict[str, Any], mode: Optional[Dict[str, Any]]) -> bool:
    """The recording of a meeting whose rule has ended still goes on: recorded, mixed or, with «Сразу», transcribed
    and analysed now (its transcription, summary and note read the settings of the mode in force then)."""
    from app import app_status

    ui = app_status._ui
    ids = _state["kept_ids"]
    if ui.get("recording") and ui.get("meeting", True) and float(ui.get("since") or 0) < float(kept["until"]):
        return True
    if app_status.mixing:
        ids.update(app_status.mixing)
        return True
    if not ids or not mode or mode.get("transcribe") != "now":
        return False
    from app.database import get_meeting

    _state["kept_ids"] = {i for i in ids if (get_meeting(i) or {}).get("status") in _WORKING}
    return bool(_state["kept_ids"])


_WORKING = ("queued", "extracting_audio", "transcribing", "diarizing", "summarizing")


def _recorded_during(rule: Dict[str, Any]) -> set:
    """The recordings begun during the meeting (from 10 minutes before it) whose processing goes on."""
    since = float(rule.get("since") or 0)
    if not since:
        return set()
    from app.database import _db_lock, get_connection

    try:
        with _db_lock:
            conn = get_connection()
            try:
                rows = conn.execute(f"SELECT id, recorded_at, created_at FROM meetings WHERE status IN ({','.join('?' * len(_WORKING))})"
                                    f" AND source != 'dictation'", _WORKING).fetchall()
            finally:
                conn.close()
    except Exception:
        return set()
    found = set()
    for mid, rec, made in rows:
        try:
            at = datetime.fromisoformat(str(rec or made or "").replace("Z", "")).timestamp()
        except ValueError:
            continue
        if since - 600 <= at <= float(rule.get("until") or 0):
            found.add(int(mid))
    return found


def _keep_meeting(eff: Dict[str, Any], now: float, settings: Dict[str, str],
                  meetings: Optional[List[Dict[str, Any]]]) -> Dict[str, Any]:
    """The mode in force once a meeting's rule has ended (found in the audit: the automatic recording stops a
    minute after the meeting, and its mix, transcription, summary and note took the settings of the mode after
    it — a meeting of «Запись и итоги» in a day of «Без записи» was never transcribed). The meeting's mode is kept
    while its recording goes on (_meeting_work_goes_on), up to KEEP_MAX_SEC after the meeting; a mode picked by
    hand or another meeting's rule ends it."""
    prev = _state.get("kept") or _state.get("eff")

    def goes_on() -> bool:
        mode = by_id(load(settings), prev["id"])
        return bool(mode) and now - float(prev.get("until") or 0) < KEEP_MAX_SEC and _meeting_work_goes_on(prev, mode)

    if eff["reason"] == "meeting":
        # the recordings mixed while the meeting's rule is in force are its own: kept in mind now, as a call that ended
        # before the slot has its mix done before the rule ends (found in a review: at the end of the slot nothing was
        # recording or mixing, the transcription was under way, and the mode after the meeting made its summary)
        from app import app_status

        if not (prev and prev.get("reason") == "meeting" and prev.get("until") == eff.get("until")
                and prev.get("title") == eff.get("title")):
            _state["kept_ids"] = set()  # another meeting
        _state["kept_ids"].update(app_status.mixing)
    if eff.get("kept"):
        if goes_on():
            return eff
        _state["kept"], _state["kept_ids"] = None, set()
        eff = effective(now, settings, meetings)
    elif prev and prev.get("reason") == "meeting" and eff["reason"] in ("hand", "schedule") and eff["id"] != prev["id"]:
        _state["kept_ids"].update(_recorded_during(prev))  # a mix shorter than the look between two refreshes
        if goes_on():
            _state["kept"] = {**prev, "kept": True}
            print(f"[modes] «{prev['id']}» kept after its meeting: its recording goes on", flush=True)
            return dict(_state["kept"])
    _state["eff"] = eff
    return eff


# --- Applying ---
def apply(mode: Dict[str, Any], settings: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """The mode's settings written (only those that differ); the mode recorded as applied. Returns what changed."""
    from app.database import get_all_settings

    with _lock:
        settings = get_all_settings() if settings is None else settings
        values = governed_values(mode)
        changed = {k: v for k, v in values.items() if (settings.get(k) or "") != v}
        if settings.get("work_mode_applied") != mode["id"]:
            changed_all = {**changed, "work_mode_applied": mode["id"]}
        else:
            changed_all = changed
        if changed_all:
            _store(changed_all)
    if "analysis_after_meetings" in changed:
        try:  # «Тихо во время встречи» changed during a meeting: the analysis waits or goes on now
            from app import meeting_guard

            meeting_guard.kick()
        except Exception:
            traceback.print_exc()
    if changed:
        print(f"[modes] «{mode['id']}» applied: {len(changed)} setting(s)", flush=True)
    return changed


def _publish() -> None:
    try:
        from app import events

        events.publish({"type": "work_mode"})
    except Exception:
        traceback.print_exc()


def refresh(now: Optional[float] = None, meetings: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """The mode in force worked out again and applied when it changed; the page told. The loop's step."""
    from app.database import get_all_settings

    with _lock:
        settings = get_all_settings()
        now = time.time() if now is None else now
        hold = _hold(settings)
        if hold and hold["until"] <= now:  # the hand's hold is over: the rules go on
            _store({"work_mode_hold": ""})
            settings = get_all_settings()
        eff = _keep_meeting(effective(now, settings, meetings), now, settings, meetings)
        mode = by_id(load(settings), eff["id"])
        if mode and (settings.get("work_mode_applied") != mode["id"]):
            apply(mode, settings)
        key = (eff["id"], eff["reason"], eff.get("title"), eff.get("until"))
        told = _state["last"] != key
        _state["last"] = key
    if told:
        _publish()
    return eff


def pick(mode_id: str, now: Optional[float] = None) -> Dict[str, Any]:
    """A mode picked by hand (the page, the tray): in force now; while a rule is in force, held until its
    window ends. ValueError for an unknown mode."""
    from app.database import get_all_settings

    ensure()  # the tray answers before the server: a pick before the modes are made would write over the settings
    with _lock:
        settings = get_all_settings()
        modes = load(settings)
        mode = by_id(modes, mode_id)
        if not mode:
            raise ValueError("Режим не найден")
        now = time.time() if now is None else now
        at = datetime.fromtimestamp(now)
        rule = rule_in_force(modes, at, _calendar_meetings(at))
        hold = ""
        if rule and rule["id"] != mode_id:
            hold = json.dumps({"id": mode_id, "until": rule["until"]})
        _store({"work_mode": mode_id, "work_mode_hold": hold})
        _state.update(eff=None, kept=None, kept_ids=set())  # by hand: a meeting's mode is kept no more
        apply(mode)
    return refresh(now)


def settings_written(keys) -> None:
    """Settings were written (app/database.update_settings): a governed one changed elsewhere goes into the mode in
    force, so the mode and the settings agree."""
    if getattr(_local, "applying", False):
        return
    keys = [k for k in keys if k in GOVERNED]
    if not keys:
        return
    try:
        from app.database import get_all_settings

        with _lock:
            settings = get_all_settings()
            if not settings.get("work_modes"):
                return
            modes = load(settings)
            mode = by_id(modes, settings.get("work_mode_applied") or "") or by_id(modes, settings.get("work_mode") or "")
            if not mode:
                return
            now = from_settings(settings)
            fields = set()
            for k in keys:
                if k in ("meet_auto_all", "call_auto_record"):
                    if not (now["record"] == "manual" and mode["record"] == "none"):  # both: nothing by itself
                        fields.add("record")
                elif k.startswith("obsidian_") and k != "obsidian_auto":
                    mode["parts"][k[len("obsidian_"):]] = now["parts"][k[len("obsidian_"):]]
                else:
                    fields.add({"record_default_preset": "preset", "call_preset": "call_preset", "record_screen": "screen",
                                "live_captions_auto": "captions", "live_translate_to": "translate",
                                "analysis_after_meetings": "quiet", "record_transcribe": "transcribe",
                                "auto_summary": "summary", "auto_summary_extra": "summary",
                                "obsidian_auto": "note"}[k])
            for f in fields:
                mode[f] = now[f]
            _save_modes(modes)
        _publish()
    except Exception:
        traceback.print_exc()


# --- The user's modes ---
def update(mode_id: str, raw: Dict[str, Any]) -> Dict[str, Any]:
    """A mode changed from the editor (saved at once); applied when it is the one in force."""
    from app.database import get_all_settings

    ensure()
    with _lock:
        settings = get_all_settings()
        modes = load(settings)
        mode = by_id(modes, mode_id)
        if not mode:
            raise ValueError("Режим не найден")
        new = clean(raw, mode)
        modes[modes.index(mode)] = new
        _save_modes(modes)
        if settings.get("work_mode_applied") == mode_id:
            apply(new)
    _state["last"] = None  # a rule may have changed: worked out again and told
    refresh()
    return new


def create(source_id: Optional[str] = None, name: str = "") -> Dict[str, Any]:
    """A new mode («Новый режим»: as «Только запись») or a copy of one («Дублировать»)."""
    from app.database import get_all_settings
    from app.ui_lang import tr

    ensure()
    with _lock:
        settings = get_all_settings()
        modes = load(settings)
        if len(modes) >= MAX_MODES:
            raise ValueError("Режимов слишком много")
        src = by_id(modes, source_id or "") if source_id else None
        base = json.loads(json.dumps(src or by_id(modes, "rec")))
        if src:
            name = name or tr(f"{display_name(src, 'ru')} (копия)", f"{display_name(src, 'en')} (copy)")
        new = {**base, "id": f"m{int(time.time() * 1000):x}"[-12:], "icon": "custom", "builtin": False,
               "name": (" ".join(name.split())[:60] or tr("Новый режим", "New mode")),
               "rules": {"schedule": [], "title": [], "people": []}}
        while by_id(modes, new["id"]):
            new["id"] += "x"
        modes.append(new)
        _save_modes(modes)
    _publish()
    return new


def delete(mode_id: str) -> None:
    """A mode of the user's removed (a built-in one stays); the mode in force worked out again."""
    from app.database import get_all_settings

    ensure()
    with _lock:
        settings = get_all_settings()
        modes = load(settings)
        mode = by_id(modes, mode_id)
        if not mode:
            raise ValueError("Режим не найден")
        if mode["builtin"]:
            raise ValueError("Встроенный режим нельзя удалить")
        modes.remove(mode)
        values: Dict[str, Any] = {"work_modes": json.dumps(modes, ensure_ascii=False)}
        if settings.get("work_mode") == mode_id:
            values["work_mode"] = BUILTIN_IDS[0]
        hold = _hold(settings)
        if hold and hold["id"] == mode_id:
            values["work_mode_hold"] = ""
        if settings.get("work_mode_applied") == mode_id:
            values["work_mode_applied"] = ""  # applied again below
        _store(values)
    _state["last"] = None
    refresh()


# --- What the page and the tray show ---
def reason_text(eff: Dict[str, Any], lang: Optional[str] = None) -> str:
    """Why the mode is in force, for the tray: «включён по расписанию», «для встречи «…»»; "" when by hand."""
    if lang is None:
        from app.ui_lang import current

        lang = current()
    en = lang == "en"
    if eff["reason"] == "schedule":
        return "on by schedule" if en else "включён по расписанию"
    if eff["reason"] == "meeting":
        title = (eff.get("title") or ("meeting" if en else "встреча"))[:40]
        return f"for the meeting “{title}”" if en else f"для встречи «{title}»"
    if eff["reason"] == "held":
        hm = time.strftime("%H:%M", time.localtime(eff["until"]))
        return f"chosen by hand until {hm}" if en else f"выбран вручную до {hm}"
    return ""


def menu_text(text: str) -> str:
    """A user's text (a mode's name, a meeting's title, a preset) as an item of the tray's menu shows it: Windows
    takes «&» for the underlined key («R&D» showed «RD») and a tab for the column of the shortcut."""
    return " ".join(str(text).replace("&", "&&").split())


def tray_items(lang: Optional[str] = None) -> List[tuple]:
    """The «Режим» submenu of the tray: the modes, the one in force checked (MF_CHECKED); why, when not by hand.
    The tray is up before the server: the modes are made first (else it shows «Без записи», not the user's settings)"""
    ensure()
    eff = effective()
    modes = load()
    lang = lang or _lang()
    reason = reason_text(eff, lang)
    items: List[tuple] = []
    if reason:
        items += [(menu_text(reason[:1].upper() + reason[1:]), None, 0x1), (None, None, 0)]  # MF_GRAYED
    items += [(menu_text(display_name(m, lang)), f"mode:{m['id']}", 0x8 if m["id"] == eff["id"] else 0) for m in modes]
    return items


def tray_label(lang: Optional[str] = None) -> str:
    ensure()
    eff = effective()
    mode = by_id(load(), eff["id"])
    lang = lang or _lang()
    en = lang == "en"
    name = display_name(mode, lang) if mode else ""
    label = (f"Mode: {name}" if en else f"Режим: {name}") if name else ("Mode" if en else "Режим")
    reason = reason_text(eff, lang) if eff["reason"] in ("schedule", "meeting") else ""
    return menu_text(f"{label} · {reason}" if reason else label)


def _lang() -> str:
    from app.ui_lang import current

    return current()


def _tr(ru: str, en: str) -> str:
    """A name the program gives a mode of the user's, in the language of the interface."""
    return en if _lang() == "en" else ru


def state(settings: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """What the page needs: the modes, the one picked by hand, the one in force and why, the governed settings."""
    from app.database import get_all_settings

    settings = get_all_settings() if settings is None else settings
    modes = load(settings)
    eff = effective(settings=settings)
    try:
        from app import screen_capture

        screen = screen_capture.supported()
    except Exception:
        screen = False
    return {"modes": modes, "hand": settings.get("work_mode") or modes[0]["id"], "effective": eff,
            "governed": {k: settings.get(k, "") for k in GOVERNED}, "screen_supported": screen}


# --- The loop ---
def _tick() -> None:
    """One look of the loop (a test stubs it: the loop of a server started by another test looked on the clock of now
    between two looks of a test on its own clock, and the meeting's mode was dropped)."""
    refresh()


def _loop() -> None:
    while True:
        try:
            _tick()
        except Exception:
            traceback.print_exc()
        time.sleep(TICK_SEC)


def start() -> None:
    with _lock:
        if _state["started"]:
            return
        _state["started"] = True
    try:
        ensure()
    except Exception:
        traceback.print_exc()
    threading.Thread(target=_loop, daemon=True, name="work_modes").start()
