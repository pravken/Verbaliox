"""The home page: the latest recordings with a line of their overview, the meetings of the working
day from the calendar, the dictation button."""

import re
from datetime import datetime, timedelta
from typing import Any, Dict, List

from fastapi import APIRouter, HTTPException

from app.database import fill_durations, get_connection, list_meetings

router = APIRouter()

_MD_RE = re.compile(r"[#*_`>\[\]]|^\s*[-•]\s*", re.M)


def _first_line(summaries: Dict[str, Any]) -> str:
    """The first sentence of the short summary (or of the protocol), plain text, for one line."""
    for key in ("tldr", "protocol"):
        text = summaries.get(key)
        if isinstance(text, str) and text.strip():
            for line in text.splitlines():
                if line.lstrip().startswith("#"):  # a heading ("Итоги"), not what was said
                    continue
                line = _MD_RE.sub("", line).strip()
                if len(line) > 3:
                    return line[:200]
    return ""


@router.get("/api/home/recent")
def api_home_recent(limit: int = 8) -> List[Dict[str, Any]]:
    """The latest recordings with a line of their overview and their open tasks."""
    from app import commitments

    limit = max(1, min(30, limit))
    rows = sorted(list_meetings(), key=lambda m: str(m.get("recorded_at") or m.get("created_at") or ""), reverse=True)[:limit]
    ids = [m["id"] for m in rows]
    lines: Dict[int, str] = {}
    if ids:
        conn = get_connection()
        try:
            marks = ",".join("?" * len(ids))
            from app.speaker_refs import resolve_raw

            for r in conn.execute(f"SELECT id, summaries_json, speakers_json FROM meetings WHERE id IN ({marks})", ids).fetchall():
                # the speakers named in it by their current names (app/speaker_refs)
                lines[r["id"]] = _first_line(resolve_raw(r["summaries_json"], r["speakers_json"]))
        finally:
            conn.close()
    open_tasks: Dict[int, int] = {}
    for c in commitments.for_meetings(ids, status="open") if ids else []:
        open_tasks[c["meeting_id"]] = open_tasks.get(c["meeting_id"], 0) + 1
    return [{"id": m["id"], "title": m.get("title") or "", "status": m.get("status"), "progress": m.get("progress"),
             "duration": m.get("duration") or 0, "is_video": m.get("is_video"), "source": m.get("source"),
             "recorded_at": m.get("recorded_at") or m.get("created_at") or "", "summary": lines.get(m["id"], ""),
             "tasks": open_tasks.get(m["id"], 0)} for m in rows]


def _parse_local(value: str) -> datetime:
    try:
        t = datetime.fromisoformat(value.strip())
    except ValueError:
        raise HTTPException(status_code=400, detail="Нужна дата и время вида 2026-10-24T09:00")
    # with a zone: the local time (the calendar's are without one); compared as given, it was a 500 (a review)
    return t.astimezone().replace(tzinfo=None) if t.tzinfo else t


def _recorded_local(m: Dict[str, Any]) -> Any:
    """When a recording was made, as local time without a zone (the calendar's), or None."""
    at = str(m.get("recorded_at") or "")
    try:
        t = datetime.fromisoformat(at.replace("Z", "+00:00")) if at else None
    except ValueError:
        return None
    if t and t.tzinfo:  # a time with its zone (an imported recording): the local time, as the day is
        t = t.astimezone().replace(tzinfo=None)
    return t


# a recording begun a little before its meeting (joined early) is still that meeting's
EARLY = timedelta(minutes=10)


@router.get("/api/calendar/range")
def api_calendar_range(start: str, end: str, refresh: bool = False, lang: str = "ru", user: bool = False) -> Dict[str, Any]:
    """The calendar's meetings and the recordings of a week or a month (start…end, local time): a
    meeting carries the recording made during it, the other recordings come on their own."""
    from app import calendar_ics
    from app.database import get_all_settings

    a, b = _parse_local(start), _parse_local(end)
    if not a < b or (b - a).days > 45:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    if refresh or user:  # user: a refresh the user asked for (calendar_ics.events), not a page reload
        calendar_ics.events(force=True, user=user)
    items = calendar_ics.day(a, b)
    made = sorted(((t, m) for m in list_meetings() if (t := _recorded_local(m)) and a <= t < b), key=lambda x: x[0])
    fill_durations([m for _t, m in made])  # a recording still in the queue has a length too, as «Обзор» counts it
    used = set()
    for it in items:
        s, e = datetime.fromisoformat(it["start"]), datetime.fromisoformat(it["end"])
        found = next(((t, m) for t, m in made if s.replace(second=0) - EARLY <= t < e and m["id"] not in used), None)
        hit = found[1] if found else None
        # its start and length too: «Нагрузка недели» counts what of it lies outside the meeting (app/dashboard.busy_days)
        it["recording"] = {"id": hit["id"], "title": hit.get("title") or "", "status": hit.get("status"),
                           "at": found[0].isoformat(timespec="seconds"), "duration": hit.get("duration") or 0} if hit else None
        if hit:
            used.add(hit["id"])
    recordings = [{"id": m["id"], "title": m.get("title") or "", "at": t.isoformat(timespec="minutes"),
                   "duration": m.get("duration") or 0, "status": m.get("status")}
                  for t, m in made if m["id"] not in used]
    return {"configured": bool((get_all_settings().get("calendar_ics") or "").strip()), "events": items,
            "recordings": recordings, "holidays": _holidays(a, b, lang), **calendar_ics.status()}


def _holidays(a: datetime, b: datetime, lang: str) -> Dict[str, str]:
    """{"YYYY-MM-DD": name}: the public holidays of the days of a…b (Settings → Календарь → Праздники)."""
    from datetime import timedelta

    from app import holidays_cal

    last = b.date() if b == datetime.combine(b.date(), datetime.min.time()) else b.date() + timedelta(days=1)
    return holidays_cal.between(a.date(), last, "en" if lang == "en" else "ru")


@router.post("/api/meeting/join")
def api_meeting_join(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Joins the call of a calendar meeting (app/meeting_join.py): only a link of Teams, Zoom, Meet or Webex."""
    from app import meeting_join

    if not meeting_join.open_link(str(payload.get("url") or "")):
        raise HTTPException(status_code=400, detail="Это не ссылка на звонок")
    return {"ok": True}


@router.get("/api/calendar/day")
def api_calendar_day(start: str, end: str, refresh: bool = False, user: bool = False) -> Dict[str, Any]:
    """The meetings of the working day (start…end, local time; past midnight for a night shift), each
    with the recording made during it, if any, and the recordings made outside any meeting (a day gone by
    shows them on its timeline)."""
    from app import calendar_ics
    from app.database import get_all_settings

    a, b = _parse_local(start), _parse_local(end)
    if not a < b or (b - a).days > 2:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    if refresh or user:  # user: a refresh the user asked for (calendar_ics.events), not a page reload
        calendar_ics.events(force=True, user=user)
    items = calendar_ics.day(a, b)
    made = []
    library = list_meetings()
    for m in library:
        at = str(m.get("recorded_at") or "")
        try:
            t = datetime.fromisoformat(at.replace("Z", "+00:00")) if at else None
        except ValueError:
            t = None
        if t and t.tzinfo:  # a time with its zone (an imported recording): the local time, as the day is
            t = t.astimezone().replace(tzinfo=None)
        if t and a <= t <= b:
            made.append((t, m))
    from app import series

    index = series.EventIndex(library) if items else None  # made once for all the events of the day
    from app import work_modes

    modes = [m for m in work_modes.load() if (m.get("rules") or {}).get("title") or (m.get("rules") or {}).get("people")] \
        if items else []
    now = datetime.now()
    used = set()
    for it in items:
        s, e = datetime.fromisoformat(it["start"]), datetime.fromisoformat(it["end"])
        hit = next((m for t, m in made if s.replace(second=0) - EARLY <= t < e), None)
        it["recording"] = {"id": hit["id"], "status": hit.get("status"), "progress": hit.get("progress")} if hit else None
        if hit:
            used.add(hit["id"])
        # A meeting ahead that continues a series: its last time and the tasks still open (the brief)
        it["before"] = series.before_meeting(it["title"], it.get("attendees") or [], index=index) if e > now else None
        # The work mode its own rule gives it (app/work_modes.py): the chip of its card in «Сегодня»
        own = work_modes.meeting_mode(modes, it["title"], it.get("attendees") or []) if modes else None
        it["mode"] = own["id"] if own else ""
    recordings = [{"id": m["id"], "title": m.get("title") or "", "at": t.isoformat(timespec="minutes"),
                   "duration": m.get("duration") or 0, "status": m.get("status"), "progress": m.get("progress")}
                  for t, m in sorted(made, key=lambda x: x[0]) if m["id"] not in used]
    return {"configured": bool((get_all_settings().get("calendar_ics") or "").strip()), "events": items,
            "recordings": recordings, **calendar_ics.status()}


# --- Dictation from the home page: the text is shown, not typed (app/dictation.py) ---
@router.get("/api/dictation")
def api_dictation_status() -> Dict[str, Any]:
    from app import dictation

    st = dictation.status()
    return {k: st.get(k) for k in ("active", "busy", "error", "last_text", "started_at")}


@router.post("/api/dictation/toggle")
def api_dictation_toggle() -> Dict[str, Any]:
    from app import dictation

    return {"state": dictation.toggle(type_out=False)}


@router.post("/api/dictation/cancel")
def api_dictation_cancel() -> Dict[str, Any]:
    from app import dictation

    dictation.cancel()
    return {"ok": True}
