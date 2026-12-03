"""The Tasks page: the tasks of every recording (app/commitments.py), reassigned, moved and added by
hand, saved for other apps, and the summary of a period."""

from datetime import date
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel


router = APIRouter()


def _pick_export_path(*args: Any, **kwargs: Any) -> Any:
    # imported when called: app.main imports this router, so a module-level import would be circular
    from app.main import _pick_export_path as pick

    return pick(*args, **kwargs)


def _meetings(briefs: Dict[int, Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Title, date and the people who speak, of each recording the tasks come from (the assign menu
    offers them first)."""
    from app.commitments import participants

    return {str(mid): {"title": m.get("title") or "", "date": str(m.get("recorded_at") or m.get("created_at") or "")[:10],
                       "participants": participants(m)} for mid, m in sorted(briefs.items())}


def _dashboard_at(at: str):
    """The day a past period of «Обзор» is found by (YYYY-MM-DD); none: today. A later day means today."""
    from datetime import date

    if not at:
        return None
    try:
        day = date.fromisoformat(at)
    except ValueError:
        raise HTTPException(status_code=400, detail="Неверная дата")
    if day.year < 2000:
        raise HTTPException(status_code=400, detail="Неверная дата")
    return day


@router.get("/api/dashboard")
def api_dashboard(period: str = "week", feature: int = 0, lang: str = "ru", at: str = "", compare: str = "prev") -> Dict[str, Any]:
    """Everything the widgets of «Главная» show for a period (app/dashboard.py), with the public holidays
    of the period (they are no working days). `at`: a day of a past period to show; `compare`: «prev» (the
    period before) or «year» (the same days a year earlier)."""
    from datetime import date

    from app import holidays_cal
    from app.dashboard import build

    out = build(period, feature or None, at=_dashboard_at(at), compare=compare)
    out["holidays"] = holidays_cal.between(date.fromisoformat(out["start"]), date.fromisoformat(out["end"]), "en" if lang == "en" else "ru")
    return out


@router.get("/api/worktime")
def api_worktime(start: str, end: str) -> Dict[str, Any]:
    """The hours worked of the days start…end (YYYY-MM-DD, end not included; app/worktime.py)."""
    from datetime import date, datetime

    from app import worktime

    try:
        a, b = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    if not a < b or (b - a).days > 120:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    return {"enabled": worktime.enabled(), "supported": worktime.supported(), "norm": worktime.remind_hours(),
            "today": worktime.work_day(datetime.now()).isoformat(), "days": worktime.days(a, b)}


@router.get("/api/worktime/apps")
def api_worktime_apps(start: str, end: str) -> Dict[str, Any]:
    """«Мои программы»: the minutes in each program of the days start…end and of as many days before
    (app/worktime.py; only while apps_track is on, only on this computer)."""
    from datetime import date, timedelta

    from app import worktime

    try:
        a, b = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    if not a < b or (b - a).days > 370:  # up to a year: the widget's own period «Год»
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    now, before = worktime.apps(a, b), worktime.apps(a - (b - a), a)
    items = [{"app": k, "name": worktime.app_name(k), "minutes": v, "before": before.get(k, 0)}
             for k, v in sorted(now.items(), key=lambda x: -x[1])]
    return {"enabled": worktime.apps_enabled(), "supported": worktime.supported(), "apps": items,
            "since": worktime.apps_since()}


@router.delete("/api/worktime/apps")
def api_worktime_apps_clear() -> Dict[str, Any]:
    """«Удалить историю» of «Мои программы»."""
    from app import worktime

    worktime.clear_apps()
    return {"ok": True}


@router.get("/api/holidays/countries")
def api_holiday_countries() -> Dict[str, Any]:
    """The countries (and their regions) whose public holidays the app knows (app/holidays_cal.py)."""
    from app import holidays_cal

    return {"available": holidays_cal.available(), "countries": holidays_cal.countries(), "home": holidays_cal.home_country()}


@router.get("/api/dashboard/people")
def api_dashboard_people(start: str, end: str, feature: int = 0) -> Dict[str, Any]:
    """«Частые участники» for the widget's own period (day, week, month, year): start…end, YYYY-MM-DD,
    end not included (app/dashboard.people)."""
    from datetime import date

    from app.dashboard import people

    try:
        a, b = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    if not a < b or (b - a).days > 370:
        raise HTTPException(status_code=400, detail="Неверный промежуток времени")
    return {"start": a.isoformat(), "end": b.isoformat(), "people": people(a, b, feature or None)}


@router.get("/api/dashboard/detail")
def api_dashboard_detail(kind: str = "meetings", period: str = "week", feature: int = 0, person: str = "", at: str = "") -> Dict[str, Any]:
    """A widget of «Дэшборд» in full: the meetings, those without an outcome, the decisions, the user's tasks,
    what is promised to the user, a person (app/dashboard.detail); `at` as for /api/dashboard."""
    from app.dashboard import detail

    return detail(kind, period, feature or None, person[:120], at=_dashboard_at(at))


@router.get("/api/tasks")
def api_tasks() -> Dict[str, Any]:
    from app import commitments

    tasks = commitments.all_tasks()
    briefs = commitments.meeting_briefs(t["meeting_id"] for t in tasks)
    from app.features import feature_map

    tags = feature_map(t["meeting_id"] for t in tasks)  # a task belongs to the features of its meeting
    for t in tasks:
        t["features"] = tags.get(t["meeting_id"], [])
    from app.people import me_keys

    # "me": the spellings that mean the user (their names and the variants merged into them): «Мои задачи»
    # and «Жду от других» are found by them, as on the dashboard
    return {"tasks": tasks, "people": commitments.people(tasks, briefs), "directory": _directory(),
            "meetings": _meetings(briefs), "today": date.today().isoformat(), "me": sorted(me_keys())}


def _directory() -> List[Dict[str, Any]]:
    """Everyone of the people directory («Все люди»: the speakers of every recording, the calendar's
    invitees, the names added by hand), for giving a task to someone who was not in its meeting."""
    from app.people import directory
    from app.voice_profiles import is_default_name

    try:
        rows = directory()
    except Exception as e:  # the picker still has the meeting's people
        print(f"[tasks] directory: {e}", flush=True)
        return []
    return [{"name": d["name"], "kind": "team" if d.get("kind") == "dept" else "ext", "role": d.get("role") or ""}
            for d in rows if d.get("name") and not is_default_name(d["name"])]


class TaskPayload(BaseModel):
    what: str
    who: str = ""
    who_kind: str = ""
    due_date: str = ""
    meeting_id: int = 0
    at: Optional[float] = None
    to_whom: str = ""


@router.post("/api/tasks")
def api_create_task(payload: TaskPayload) -> Dict[str, Any]:
    from app import commitments

    try:
        return commitments.create(payload.what, payload.who, payload.who_kind, payload.due_date, payload.meeting_id, payload.at, payload.to_whom)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


class TaskChangePayload(BaseModel):
    who: Optional[str] = None
    who_kind: Optional[str] = None
    due_date: Optional[str] = None  # "" takes the due date off
    what: Optional[str] = None
    status: Optional[str] = None


@router.patch("/api/tasks/{task_id}")
def api_change_task(task_id: int, payload: TaskChangePayload) -> Dict[str, Any]:
    from app import commitments

    try:
        return commitments.update(task_id, payload.model_dump(exclude_none=True))
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/api/tasks/{task_id}")
def api_delete_task(task_id: int) -> Dict[str, Any]:
    from app import commitments

    if not commitments.delete(task_id):
        raise HTTPException(status_code=404, detail="Задача не найдена")
    return {"ok": True}


class GuessPayload(BaseModel):
    text: str


@router.post("/api/tasks/guess")
def api_guess_task(payload: GuessPayload) -> Dict[str, Any]:
    """Who and when the words of a new task name, from the people tasks already have."""
    from app import commitments

    ppl = commitments.people()
    found = commitments.guess(payload.text, [p["name"] for p in ppl])
    kind = next((p["kind"] for p in ppl if p["name"] == found["who"]), "")
    return {**found, "who_kind": kind}


def _chosen(ids: List[int]) -> List[Dict[str, Any]]:
    from app import commitments

    wanted = {int(i) for i in ids}
    items = [t for t in commitments.all_tasks() if t["id"] in wanted]
    if not items:
        raise HTTPException(status_code=404, detail="Нет задач для выгрузки")
    return items


class TaskExportPayload(BaseModel):
    fmt: str = "md"  # md | todoist | csv | obsidian
    ids: List[int] = []
    lang: str = "ru"


@router.post("/api/tasks/export")
def api_export_tasks(payload: TaskExportPayload) -> Dict[str, Any]:
    """The tasks on screen for another app: a Save as dialog, or a note in the Obsidian vault."""
    from app import commitments

    if payload.fmt not in ("md", "todoist", "csv", "obsidian"):
        raise HTTPException(status_code=400, detail="Неизвестный формат")
    items = _chosen(payload.ids)
    if payload.fmt == "obsidian":
        text = ("# Задачи\n\n" if payload.lang != "en" else "# Tasks\n\n") + commitments.export_text(items, "md", payload.lang)
        return _to_vault("Задачи Verbaliox.md" if payload.lang != "en" else "Verbaliox tasks.md", text)
    text = commitments.export_text(items, payload.fmt, payload.lang)
    ext = "md" if payload.fmt == "md" else "csv"
    name = f"{'tasks' if payload.lang == 'en' else 'задачи'}{'-todoist' if payload.fmt == 'todoist' else ''}.{ext}"
    return _save_as(name, ext, text)


def _save_as(name: str, ext: str, text: str) -> Dict[str, Any]:
    chosen = _pick_export_path(None, name, ext)
    if not chosen:
        return {"ok": False, "cancelled": True}
    out = Path(chosen)
    # Excel and Todoist read a CSV with a BOM as UTF-8
    out.write_text(text, encoding="utf-8-sig" if ext == "csv" else "utf-8")
    return {"ok": True, "path": str(out)}


def _to_vault(name: str, text: str) -> Dict[str, Any]:
    from app.obsidian import safe_filename, vault_dir

    folder = vault_dir()
    if not folder:
        raise HTTPException(status_code=400, detail="Папка хранилища Obsidian не выбрана в настройках")
    folder.mkdir(parents=True, exist_ok=True)
    out = folder / safe_filename(name)
    out.write_text(text, encoding="utf-8")
    return {"ok": True, "path": str(out)}


class ReportPayload(BaseModel):
    start: str
    end: str
    include: List[str] = ["done", "open", "over"]
    fmt: str = "short"  # short | people | mail
    people: List[str] = []  # only these assignees ("" — the tasks on nobody)
    lang: str = "ru"
    use_model: bool = True


@router.post("/api/tasks/report")
def api_tasks_report(payload: ReportPayload) -> Dict[str, Any]:
    """The summary of a period. The facts are counted here; the analysis model, when there is one,
    tells them as text (and only them). Without a model the counted text is the summary."""
    from app import commitments
    from app.llm import LlmError

    tasks = commitments.all_tasks()
    if payload.people:
        wanted = {p.casefold() for p in payload.people}
        tasks = [t for t in tasks if (t["who"] or "").casefold() in wanted]
    try:
        facts = commitments.report(tasks, payload.start, payload.end, payload.include, payload.fmt, payload.lang)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not payload.use_model or not facts["counts"]["all"]:
        return {**facts, "model": ""}
    try:
        return commitments.report_by_model(facts)
    except (LlmError, OSError, RuntimeError):
        return {**facts, "model": "", "model_failed": True}


class ReportSavePayload(BaseModel):
    text: str
    title: str = ""
    target: str = "md"  # md (Save as) | obsidian (a note in the vault)


@router.post("/api/tasks/report/save")
def api_save_tasks_report(payload: ReportSavePayload) -> Dict[str, Any]:
    from app.obsidian import safe_filename

    if not payload.text.strip():
        raise HTTPException(status_code=400, detail="Пустая сводка")
    name = safe_filename(payload.title or "Сводка по задачам") + ".md"
    body = payload.text if payload.text.lstrip().startswith("#") else "# " + payload.text.lstrip()
    if payload.target == "obsidian":
        return _to_vault(name, body + "\n")
    return _save_as(name, "md", body + "\n")
