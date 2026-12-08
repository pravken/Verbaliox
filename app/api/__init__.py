"""The HTTP endpoints, one router per part of the program (included by app/main.py in this order)."""

from typing import Any, Callable, Optional


def in_queue(meeting_id: int, work: Callable[[Callable[[str], None]], Any], what: str = "analysis",
             busy: Optional[str] = None) -> Any:
    """What the user makes or makes again with the analysis model for one recording (a section, the tasks, a title, a
    check) is a job of the queue: shown there with its stage, «Отменить» and «Пауза», one model at a time
    (app/transcriber.run_section_job). The request waits for it; an HTTPException raised by `work` reaches the page."""
    from fastapi import HTTPException

    from app.transcriber import JobCancelled, SectionBusy, run_section_job

    try:
        return run_section_job(meeting_id, work, what)
    except SectionBusy as e:
        raise HTTPException(status_code=409, detail=str(e) or busy or "Запись обрабатывается: дождитесь окончания задачи в очереди")
    except JobCancelled:
        raise HTTPException(status_code=409, detail="Анализ отменён")
