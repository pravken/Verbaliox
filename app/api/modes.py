"""The work modes (app/work_modes.py): the switch of «Сегодня» and the editor; the tray's submenu goes the same way."""

from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

router = APIRouter()


class PickPayload(BaseModel):
    id: str


class CreatePayload(BaseModel):
    source: Optional[str] = None  # «Дублировать»: the mode copied; none: «Новый режим»
    name: str = ""


class UpdatePayload(BaseModel):
    fields: Dict[str, Any]


def _state() -> Dict[str, Any]:
    from app import work_modes

    work_modes.ensure()
    return work_modes.state()


@router.get("/api/work-modes")
def api_work_modes() -> Dict[str, Any]:
    return _state()


@router.post("/api/work-modes/select")
def api_work_mode_select(payload: PickPayload) -> Dict[str, Any]:
    """A mode picked by hand: in force now (held until a rule's window ends while one is in force)."""
    from app import work_modes

    work_modes.ensure()
    try:
        work_modes.pick(payload.id.strip()[:64])
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))
    return _state()


@router.post("/api/work-modes")
def api_work_mode_create(payload: CreatePayload) -> Dict[str, Any]:
    from app import work_modes

    work_modes.ensure()
    try:
        made = work_modes.create(payload.source, payload.name)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {**_state(), "made": made["id"]}


@router.put("/api/work-modes/{mode_id}")
def api_work_mode_update(mode_id: str, payload: UpdatePayload) -> Dict[str, Any]:
    """A field of a mode changed in the editor: saved at once, applied when the mode is in force."""
    from app import work_modes

    work_modes.ensure()
    try:
        work_modes.update(mode_id, payload.fields)
    except ValueError as e:
        raise HTTPException(status_code=404 if str(e) == "Режим не найден" else 400, detail=str(e))
    return _state()


@router.delete("/api/work-modes/{mode_id}")
def api_work_mode_delete(mode_id: str) -> Dict[str, Any]:
    from app import work_modes

    work_modes.ensure()
    try:
        work_modes.delete(mode_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return _state()
