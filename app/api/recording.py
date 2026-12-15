"""Recording: system audio, the page, the screen; finishing a recording; live captions."""

import re
import shutil
import subprocess
import threading
import time
import traceback
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from app.paths import UPLOADS_DIR
from app import speech_route
from app.settings_schema import as_int
from app.database import create_meeting, get_all_settings, get_meeting
from app.transcriber import enqueue_meeting_job

from fastapi import APIRouter

from app.main import (  # noqa: E402 - shared helpers live in app/main.py
    _free_bytes, _live_target, _recording_folder, _recordings_dir, _salvage_parts, disk_state, record_mix_command, screen_mix_command,
)

router = APIRouter()

# --- System audio recorded by the app itself (app/system_audio.py): no screen-share prompt ---
class RecordStartPayload(BaseModel):
    system: bool = True

@router.post("/api/record/start")
def api_record_start(payload: RecordStartPayload) -> Dict[str, Any]:
    from app.system_audio import start_capture

    if not payload.system:
        return {"capture_id": None}
    if disk_state()["critical"]:
        raise HTTPException(status_code=507, detail="Недостаточно места на диске для записи")
    try:
        cap = start_capture(UPLOADS_DIR / f"system_{uuid.uuid4().hex[:8]}.wav")
    except Exception as e:  # the page falls back to the browser's screen-share capture
        raise HTTPException(status_code=503, detail=str(e)[:300])
    return {"capture_id": cap.id}

@router.get("/api/record/{capture_id}/level")
def api_record_level(capture_id: str) -> Dict[str, Any]:
    from app.system_audio import get_capture

    cap = get_capture(capture_id)
    if not cap:
        raise HTTPException(status_code=404, detail="Запись не найдена")
    return {"level": cap.level, "error": cap.error}

@router.post("/api/record/{capture_id}/cancel")
def api_record_cancel(capture_id: str) -> Dict[str, Any]:
    from app.system_audio import finish_capture

    cap = finish_capture(capture_id)
    if cap:
        cap.path.unlink(missing_ok=True)
    return {"ok": True}

# --- What the page records (microphone, and the screen or a window), streamed to the server ---
# The page sends its MediaRecorder output every second, so a long recording with video never has to
# fit into the window's memory, and what was recorded survives if the window is closed.
_page_recordings: Dict[str, Path] = {}
# The number of the next chunk each page recording expects: a chunk sent again (its answer was lost,
# the page retried) is not written twice, and none is written out of its place
_page_next_seq: Dict[str, int] = {}

_page_lock = threading.Lock()

def _page_part(page_id: str) -> Path:
    p = _page_recordings.get(page_id)  # a dict read: not under the lock a chunk being written holds
    if p is None:
        raise HTTPException(status_code=404, detail="Запись не найдена")
    return p

@router.post("/api/record/page/start")
def api_record_page_start() -> Dict[str, Any]:
    if disk_state()["critical"]:
        raise HTTPException(status_code=507, detail="Недостаточно места на диске для записи")
    page_id = uuid.uuid4().hex
    part = _recordings_dir() / f".page_{page_id[:12]}.webm.part"
    part.write_bytes(b"")
    with _page_lock:
        _page_recordings[page_id] = part
    return {"page_id": page_id}

@router.post("/api/record/page/{page_id}/chunk")
async def api_record_page_chunk(page_id: str, request: Request) -> Dict[str, Any]:
    from starlette.concurrency import run_in_threadpool

    part = _page_part(page_id)
    data = await request.body()
    if len(data) > 64 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Слишком большой фрагмент записи")
    raw_seq = request.headers.get("x-chunk-seq")
    seq = int(raw_seq) if raw_seq and re.fullmatch(r"[0-9]{1,9}", raw_seq) else None  # «²» is a digit to isdigit()
    gap = request.headers.get("x-chunk-after-gap") == "1"  # the page gave up on a chunk before this one

    def append() -> Dict[str, Any]:  # off the event loop: a slow disk or a virus scan held every request
        with _page_lock:  # one chunk of a page at a time, in its order
            if _page_recordings.get(page_id) is not part:  # finished or cancelled meanwhile: not written into the mix
                raise HTTPException(status_code=404, detail="Запись не найдена")
            if seq is not None:
                expected = _page_next_seq.get(page_id, 0)
                if seq < expected:  # written already: its answer was lost and the page sent it again
                    return {"ok": True, "duplicate": True, "size": part.stat().st_size, "free_bytes": _free_bytes(part.parent)}
                if seq > expected:
                    if not gap:
                        raise HTTPException(status_code=409, detail=f"Ожидается фрагмент {expected}")
                    print(f"[record] chunks {expected}..{seq - 1} of {page_id[:8]} lost: the recording goes on past them", flush=True)
            with part.open("ab") as f:
                f.write(data)
            if seq is not None:
                _page_next_seq[page_id] = seq + 1
        return {"ok": True, "size": part.stat().st_size, "free_bytes": _free_bytes(part.parent)}

    return await run_in_threadpool(append)

@router.post("/api/record/page/{page_id}/cancel")
def api_record_page_cancel(page_id: str) -> Dict[str, Any]:
    with _page_lock:
        part = _page_recordings.pop(page_id, None)
        _page_next_seq.pop(page_id, None)
    if part:
        part.unlink(missing_ok=True)
    return {"ok": True}

# --- The screen or a window recorded by the app (app/screen_capture.py), when the window's own
# screen picker is not available ---
class ScreenStartPayload(BaseModel):
    target: str = "desktop"  # "desktop" or the exact title of a window

@router.get("/api/record/screen/windows")
def api_screen_windows() -> Dict[str, Any]:
    from app import screen_capture

    return {"supported": screen_capture.supported(), "windows": screen_capture.list_windows()}

@router.get("/api/record/screen/meeting-window")
def api_screen_meeting_window() -> Dict[str, Any]:
    """The window of the call going on (a work mode's «Окно встречи»): its exact title, or "" (the whole screen)."""
    from app import screen_capture

    return {"supported": screen_capture.supported(), "title": screen_capture.meeting_window()}

@router.post("/api/record/screen/start")
def api_screen_start(payload: ScreenStartPayload) -> Dict[str, Any]:
    from app import screen_capture
    from app.ffmpeg_manager import find_tool

    ffmpeg = find_tool("ffmpeg")
    if not ffmpeg:
        raise HTTPException(status_code=503, detail="Для записи экрана нужен FFmpeg (Настройки → Общие)")
    if disk_state()["critical"]:
        raise HTTPException(status_code=507, detail="Недостаточно места на диске для записи")
    path = _recordings_dir() / f".screen_{uuid.uuid4().hex[:12]}.mkv.part"
    try:
        cap = screen_capture.start_capture(ffmpeg, path, payload.target.strip()[:300] or "desktop")
    except RuntimeError as e:
        path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"Не удалось начать запись экрана: {e}")
    return {"screen_id": cap.id}

@router.post("/api/record/screen/{screen_id}/cancel")
def api_screen_cancel(screen_id: str) -> Dict[str, Any]:
    from app import screen_capture

    cap = screen_capture.finish_capture(screen_id)
    if cap:
        cap.path.unlink(missing_ok=True)
    return {"ok": True}

class TeamsStartPayload(BaseModel):
    started_at: float = 0           # when the recording began (unix seconds): the marks count from it
    names: List[str] = []           # the people of the calendar meeting: known as names in the captions

@router.post("/api/teams/start")
def api_teams_start(payload: TeamsStartPayload) -> Dict[str, Any]:
    """Reads who is speaking from the Teams captions while recording (setting teams_captions)."""
    from app import teams_captions

    if not teams_captions.enabled():
        return {"state": "off"}
    teams_captions.start(payload.started_at, payload.names[:50])
    return teams_captions.status()

@router.post("/api/teams/stop")
def api_teams_stop() -> Dict[str, Any]:
    """A recording cancelled: the reading of the captions ends, its marks go nowhere."""
    from app import teams_captions

    st = teams_captions.stop()
    st.pop("marks", None)
    return st

@router.post("/api/teams/check")
async def api_teams_check() -> Dict[str, Any]:
    """«Проверить» in Settings → Recording: what is seen in Teams right now (no recording needed)."""
    from starlette.concurrency import run_in_threadpool

    from app import teams_captions

    return await run_in_threadpool(teams_captions.check)

@router.get("/api/teams/meeting")
def api_teams_meeting() -> Dict[str, Any]:
    """The Teams meeting open now, by its window's title (app/meeting_watch.py): the page starts a new
    recording when it changes and stops the recording when the meeting is over."""
    from app import meeting_watch

    return meeting_watch.current()

@router.get("/api/teams/status")
def api_teams_status() -> Dict[str, Any]:
    from app import teams_captions

    st = teams_captions.status()
    marks = st.pop("marks", None) or []  # all of them go with the recording; the page gets the latest
    st["recent"] = [{"at": m["at"], "name": m["name"], "text": (m.get("text") or "")[:200]} for m in marks[-40:]]
    return st

class RecordFinishPayload(BaseModel):
    title: str = "Запись"
    page_id: Optional[str] = None     # what the page recorded (microphone and/or video)
    capture_id: Optional[str] = None  # system audio recorded by the app
    screen_id: Optional[str] = None   # the screen or a window recorded by the app
    has_video: bool = False           # the page recording has a video track (screen, window, tab)
    has_mic: bool = False             # the page recording has an audio track
    notes: str = ""                   # what the user wrote in the studio during the recording
    started_at: float = 0             # when the recording began (unix seconds): the calendar meeting
    page_started_at: float = 0        # when the page's recorder began (unix seconds): lines up the system audio
    speakers_hint: int = 0            # how many people, chosen in the studio (0: found by the voices)
    speaker_marks: List[Dict[str, Any]] = []  # «Сейчас говорит»: [{at: seconds into the recording, name}]
    call_app: str = ""                # the call that started it ("teams", "telegram"...; app/call_watch.py)

def _run_ffmpeg(cmd: List[str]) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except OSError as e:  # FFmpeg missing: reported like a failed run, so the parts are kept
        return subprocess.CompletedProcess(cmd, 1, "", str(e))

@router.post("/api/record/finish")
async def api_record_finish(payload: RecordFinishPayload) -> Dict[str, Any]:
    """Ends a recording: stops the system-audio capture, joins it with what the page recorded
    (microphone, video) and queues the result for transcription."""
    from starlette.concurrency import run_in_threadpool

    # Off the event loop: the capture threads are joined, the database lock and the files are waited for
    return await run_in_threadpool(finish_recording, payload)


def finish_recording(payload: RecordFinishPayload, recovered: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """The end of a recording, from the page («Стоп»), from the watchdog (the page that recorded is gone)
    or at start from a crash (`recovered`: the parts' files, the captures are not running any more)."""
    page: Optional[Path] = None
    system: Optional[Path] = None
    screen: Optional[Path] = None
    cap_started = 0.0
    if recovered is None:
        from app import teams_captions
        from app.system_audio import finish_capture

        # «Speaking now» read from the Teams captions during the recording join the ones clicked in the studio
        teams = teams_captions.stop()
        if teams.get("marks"):
            payload.speaker_marks = [*payload.speaker_marks,
                                     *({"at": m["at"], "name": m["name"], "text": m.get("text", "")} for m in teams["marks"])]
            print(f"[teams] {len(teams['marks'])} caption line(s), {len(teams['names'])} name(s) read", flush=True)
        if payload.page_id:
            with _page_lock:
                _page_next_seq.pop(payload.page_id, None)
                page = _page_recordings.pop(payload.page_id, None)
        cap = finish_capture(payload.capture_id) if payload.capture_id else None  # its thread joined (up to 5 s)
        if cap and cap.path.is_file():
            system, cap_started = cap.path, cap.started_at
            if cap._thread.is_alive():  # its thread did not end in time: the file is not closed
                from app.system_audio import repair_rf64

                repair_rf64(system)
        if payload.screen_id:
            from app import screen_capture

            scap = screen_capture.finish_capture(payload.screen_id)
            if scap and scap.path.is_file():
                screen = scap.path
    else:
        page = Path(recovered["page"]) if recovered.get("page") else None
        system = Path(recovered["system"]) if recovered.get("system") else None
        screen = Path(recovered["screen"]) if recovered.get("screen") else None
        cap_started = float(recovered.get("system_started") or 0)
        if system is not None and system.is_file():
            from app.system_audio import repair_rf64

            repair_rf64(system)
    session = _drop_session(payload)
    if page is not None and (not page.is_file() or page.stat().st_size == 0):
        page.unlink(missing_ok=True)
        page = None
    if system is not None and not system.is_file():
        system = None
    if screen is not None and (not screen.is_file() or screen.stat().st_size == 0):
        screen = None
    if not page and not system and not screen:
        _end_session(session)
        raise HTTPException(status_code=404, detail="Запись пуста: звук не был получен")

    # The system audio begins before the page's recorder (the microphone is asked for meanwhile)
    system_skip = 0.0
    if system and page and payload.page_started_at > 0 and cap_started > 0:
        system_skip = min(30.0, max(0.0, payload.page_started_at - cap_started))
    safe_stem = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", payload.title.strip() or "Запись")[:100]

    # The recording is in the library at once, «Сведение дорожек»: the echo removal and the mix (minutes
    # for an hour-long meeting) run in the background, and it queues itself for transcription when done
    settings = get_all_settings()
    # when the recording began, not when «Стоп» was pressed (found in the audit: the calendar meeting, the
    # day, the file name and the due dates said «from now» all count from the start)
    from datetime import datetime

    began = ""
    if 0 < payload.started_at <= time.time() + 60 and time.time() - payload.started_at < 3 * 86400:
        began = datetime.fromtimestamp(payload.started_at).strftime("%Y-%m-%d %H:%M:%S")
    m = create_meeting(
        title=payload.title.strip()[:300] or safe_stem,
        recorded_at=began,
        filename=safe_stem,
        media_path="",
        language=settings.get("language", "auto"),
        model_name=speech_route.default_choice(settings),
        num_speakers_hint=payload.speakers_hint if 0 < payload.speakers_hint <= 20 else as_int(settings.get("num_speakers"), 0),
        source="recording",
        owns_media=False,  # its file comes with the mix
        title_is_default=True,
        has_video=bool(screen or (payload.has_video and page)),
    )
    from app import app_status
    from app.database import update_meeting_progress

    with _mix_lock:
        app_status.mixing.add(m["id"])
        _mixes[m["id"]] = {"session": session, "parts": {"page": page, "system": system, "screen": screen},
                           "seconds": _recorded_seconds(payload, recovered), "wake": threading.Event(), "delete": None}
    update_meeting_progress(m["id"], status="mixing", progress=1, stage_text="Сведение дорожек записи...")
    _attach_recording_info(m["id"], payload)
    threading.Thread(target=_mix_in_background, args=(m["id"], payload, page, system, screen, system_skip, safe_stem, session),
                     daemon=True, name="record_mix").start()
    return {"created": [get_meeting(m["id"]) or m]}


# --- The watchdog of a recording ---
# The page tells the server every 10 s that it still records, with its notes and marks; they are kept in a
# small file next to the parts. The page gone (the window closed or reloaded, WebView2 crashed) the
# capture of the computer's sound and of the screen went on for hours with nobody to stop it; now it is
# saved as one recording with the notes. After a crash of the app the file pairs the parts at the next
# start: one recording instead of two «Восстановленная запись» without notes.
ORPHAN_AFTER_SEC = 180.0
_beats: Dict[str, float] = {}


def _session_key(payload: RecordFinishPayload) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "", payload.page_id or payload.capture_id or payload.screen_id or "")[:64]


def _sidecar(key: str) -> Path:
    return _recordings_dir() / f".rec_{key}.json"


def _drop_session(payload: RecordFinishPayload) -> Optional[str]:
    """The recording is finished: no more heartbeats are waited for. Its file of notes and parts stays
    until the mix is over (_end_session): a crash meanwhile recovers it whole, with its notes."""
    key = _session_key(payload)
    if key:
        _beats.pop(key, None)
    return key


def _end_session(key: Optional[str]) -> None:
    if key:
        try:
            _sidecar(key).unlink(missing_ok=True)
        except OSError:
            pass


@router.post("/api/record/heartbeat")
def api_record_heartbeat(payload: RecordFinishPayload) -> Dict[str, Any]:
    """The page still records: what it knows of the recording, kept in case it is gone before «Стоп»."""
    import json

    from app.system_audio import get_capture

    key = _session_key(payload)
    if not key:
        raise HTTPException(status_code=400, detail="Запись не найдена")
    paths: Dict[str, Any] = {}
    if payload.page_id and payload.page_id in _page_recordings:
        paths["page"] = str(_page_recordings[payload.page_id])
    cap = get_capture(payload.capture_id) if payload.capture_id else None
    if cap:
        paths["system"], paths["system_started"] = str(cap.path), cap.started_at
    if payload.screen_id:
        from app import screen_capture

        scap = screen_capture._captures.get(payload.screen_id)
        if scap:
            paths["screen"] = str(scap.path)
    if not paths:
        raise HTTPException(status_code=404, detail="Запись не найдена")
    _beats[key] = time.time()
    data = {"payload": payload.model_dump(), "paths": paths, "beat": _beats[key]}
    target = _sidecar(key)
    part = target.with_suffix(".tmp")
    try:
        part.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        part.replace(target)
    except OSError as e:
        print(f"[record] heartbeat not kept: {e}", flush=True)
    return {"ok": True}


def save_orphans(older_than: float = ORPHAN_AFTER_SEC) -> int:
    """Recordings whose page stopped telling it records (for `older_than` seconds) are finished and saved."""
    import json

    from app import events

    n = 0
    for key, beat in list(_beats.items()):
        if time.time() - beat < older_than:
            continue
        _beats.pop(key, None)
        try:
            data = json.loads(_sidecar(key).read_text(encoding="utf-8"))
            payload = RecordFinishPayload(**data["payload"])
            print(f"[record] the page of recording {key} is gone: saved by the watchdog", flush=True)
            finish_recording(payload)
            n += 1
        except Exception:
            traceback.print_exc()
    if n:
        events.publish({"type": "notice", "kind": "recording_saved_orphan", "count": n})
        events.publish({"type": "list"})
    return n


# A page opening saves the recordings whose page has been silent this long. The page tells every 10 s; 12 s
# was too close: a second page (another window) opening while a heartbeat was a little late finished a
# recording that was going on
PAGE_ORPHAN_SEC = 30.0


class OrphanPayload(BaseModel):
    older_than: float = PAGE_ORPHAN_SEC


@router.post("/api/record/orphans/save")
def api_save_orphans(payload: OrphanPayload) -> Dict[str, Any]:
    """The page has just loaded: recordings of the page before it (reloaded mid-recording) are saved now."""
    return {"saved": save_orphans(max(PAGE_ORPHAN_SEC, payload.older_than))}


def watchdog_loop() -> None:
    while True:
        time.sleep(60)
        try:
            save_orphans()
        except Exception:
            traceback.print_exc()


def recover_sessions() -> List[Path]:
    """At start, after a crash: each recording's parts, paired by its file, saved as one recording with
    its notes. The parts used are returned (the rest are recovered one by one, as before)."""
    import json

    used: List[Path] = []
    try:
        sidecars = list(_recordings_dir().glob(".rec_*.json"))
    except OSError:
        return used
    for sc in sidecars:
        try:
            data = json.loads(sc.read_text(encoding="utf-8"))
            paths = dict(data.get("paths") or {})
            for k in ("page", "system", "screen"):  # only the app's own parts: the file is read in a shared folder too
                if paths.get(k) and not _own_part(k, str(paths[k])):
                    print(f"[record] {sc.name}: «{k}» is not a part of a recording, left as it is", flush=True)
                    paths.pop(k)
            parts = [Path(paths[k]) for k in ("page", "system", "screen") if paths.get(k)]
            if data.get("delete"):  # deleted during its mix (delete_when_mixed): its tracks and placeholder go
                _forget_deleted(parts, data.get("meeting_id"))
                used += parts
                sc.unlink(missing_ok=True)
                continue
            payload = RecordFinishPayload(**data["payload"])
            if not any(p.is_file() and p.stat().st_size > 4096 for p in parts):
                sc.unlink(missing_ok=True)
                continue
            payload.title = payload.title or "Восстановленная запись"
            finish_recording(payload, recovered=paths)  # its file goes when the mix is over
            used += parts
            print(f"[record] recovered a recording with its notes ({len(parts)} part(s))", flush=True)
        except Exception:
            traceback.print_exc()
            sc.unlink(missing_ok=True)
    return used


_OWN_PARTS = {"page": re.compile(r"\.page_[A-Za-z0-9]{1,32}\.webm\.part"),
              "screen": re.compile(r"\.screen_[A-Za-z0-9]{1,32}\.mkv\.part"), "system": re.compile(r"system_[A-Za-z0-9]{1,32}\.wav")}


def _own_part(kind: str, path: str) -> bool:
    """`path` is a part the app records (api_record_page_start, api_screen_start, the system sound's capture): its name
    and its folder. The sidecars are read at start from the recordings folder, which may be a shared one: a sidecar
    written there by someone else named any file to mix and delete (found in a review)."""
    try:
        p = Path(path)
        if not _OWN_PARTS[kind].fullmatch(p.name):
            return False
        folder = p.resolve().parent
        return folder in {_recordings_dir().resolve(), UPLOADS_DIR.resolve()}
    except (OSError, ValueError, KeyError):
        return False


def _forget_deleted(parts: List[Path], meeting_id: Any) -> None:
    """A recording deleted while its tracks were mixed, the app closed before it was done: its tracks and
    the recording go now (its mixed file too, when the mix had registered it)."""
    from app.database import delete_file, delete_meeting

    for p in parts:
        delete_file(str(p))
    try:
        m = get_meeting(int(meeting_id)) if meeting_id else None
    except (TypeError, ValueError):
        m = None
    if m and m.get("status") == "mixing" and m.get("source") == "recording":
        delete_meeting(int(m["id"]))
    print(f"[record] a recording deleted during its mix: {len(parts)} track(s) removed", flush=True)


def _mix_stage(meeting_id: Optional[int], progress: int, text: str) -> None:
    if meeting_id is not None:
        from app.database import update_meeting_progress

        update_meeting_progress(meeting_id, progress=progress, stage_text=text)


def _mix_parts(payload: RecordFinishPayload, page: Optional[Path], system: Optional[Path], screen: Optional[Path],
               system_skip: float, safe_stem: str, meeting_id: Optional[int] = None) -> Optional[Dict[str, Any]]:
    """The parts of a recording made one file: {"dest", "has_video"}, or None when they could not be
    joined (each part is then kept as a recording of its own, _salvage_parts, and that is returned as
    {"salvaged": ...})."""
    from app.ffmpeg_manager import tool_cmd

    # The speakers' echo taken out of the microphone (app/echo_cancel.py): the mix then uses the
    # cleaned microphone instead of the page's sound
    mic: Optional[Path] = None
    echo_done = False
    original_system: Optional[Path] = None
    if page and system and payload.has_mic and (get_all_settings().get("rec_echo_cancel") or "true").lower() == "true":
        from app.echo_cancel import clean_microphone

        cleaned = page.with_name(page.name + ".mic.wav")
        lined_up = page.with_name(page.name + ".sys.wav")
        step = {"pct": -1}

        def progress(done: float) -> None:  # «Сведение дорожек: эхо колонок 40%» instead of «1 %» for minutes
            pct = int(done * 100)
            if meeting_id is not None and pct >= step["pct"] + 5:
                step["pct"] = pct
                from app.database import update_meeting_progress

                update_meeting_progress(meeting_id, progress=max(1, min(80, int(pct * 0.8))),
                                        stage_text=f"Сведение дорожек: удаление эха колонок… {pct}%")

        if clean_microphone(tool_cmd("ffmpeg"), page, system, system_skip, cleaned, lined_up, progress=progress):
            mic, echo_done = cleaned, True
            if lined_up.is_file():
                # the system sound where the microphone heard it: mixed instead, nothing more to skip
                original_system, system, system_skip = system, lined_up, 0.0
    # The voice without its noise (app/voice_filter.py, DeepFilterNet): the microphone after the echo
    voice = "no"
    from app import economy

    # in the economy mode (recording only) the AI filter does not run: the echo is still removed
    if page and payload.has_mic and (get_all_settings().get("rec_voice_filter") or "true").lower() == "true" \
            and not economy.on():
        from app import voice_filter

        if voice_filter.find_exe():
            _mix_stage(meeting_id, 82, "Сведение дорожек: очистка голоса…")
            filtered = page.with_name(page.name + ".voice.wav")

            def voice_progress(part: Optional[float], elapsed: float) -> None:
                # «очистка голоса… 40% · 3:12»: the number moves, the stage is not stuck
                took = f"{int(elapsed) // 60}:{int(elapsed) % 60:02d}"
                if part is None:
                    _mix_stage(meeting_id, 82, f"Сведение дорожек: очистка голоса… {took}")
                else:
                    _mix_stage(meeting_id, 82 + int(part * 9), f"Сведение дорожек: очистка голоса… {int(part * 100)}% · {took}")

            if voice_filter.clean(tool_cmd("ffmpeg"), mic or page, filtered, progress=voice_progress):
                if mic:
                    mic.unlink(missing_ok=True)
                mic, voice = filtered, "cleaned"
    _mix_stage(meeting_id, 92, "Сведение дорожек: сборка файла…")
    print(f"[record] tracks: page={'yes' if page else 'no'} system={'yes' if system else 'no'} "
          f"skip={system_skip:.2f}s echo={'removed' if echo_done else 'no'} voice={voice}", flush=True)
    if screen:
        audio = [p for p in ((mic or page) if payload.has_mic else None, system) if p]
        dest = _recording_folder() / f"{uuid.uuid4().hex[:8]}_{safe_stem}.mp4"
        res = _run_ffmpeg(screen_mix_command(tool_cmd("ffmpeg"), screen, audio, dest, system_skip if len(audio) == 2 else 0.0))
        if res.returncode != 0 or not dest.is_file():
            print("[record] mix failed, parts kept:", (res.stderr or "")[-300:], flush=True)
            dest.unlink(missing_ok=True)
            if mic:
                mic.unlink(missing_ok=True)  # the cleaned microphone was made for the mix: the page's part is kept
            if original_system:  # the parts kept are the ones recorded
                system.unlink(missing_ok=True)
                system = original_system
            return {"salvaged": _salvage_parts(payload.title.strip() or "Запись",
                                               [(screen, True), *[(p, p is page and payload.has_video) for p in (page, system) if p]],
                                               payload.notes)}
        # the parts go once the mixed file is registered (a crash in between kept nothing)
        return {"dest": dest, "has_video": True, "cleanup": [p for p in (screen, page, system, mic, original_system) if p]}

    has_video = bool(payload.has_video and page)
    ext = ".webm" if page and (has_video or not system) else ".m4a"
    dest = _recording_folder() / f"{uuid.uuid4().hex[:8]}_{safe_stem}{ext}"
    cmd = record_mix_command(tool_cmd("ffmpeg"), page, system, has_video, payload.has_mic, dest, system_skip, mic=mic)
    if cmd is None:
        shutil.move(str(page), str(dest))  # the recordings folder may be on another drive
    else:
        res = _run_ffmpeg(cmd)
        if res.returncode != 0 or not dest.is_file():
            if page and not system:
                dest.unlink(missing_ok=True)
                shutil.move(str(page), str(dest))  # the original is still playable
            else:
                print("[record] mix failed, parts kept:", (res.stderr or "")[-300:], flush=True)
                dest.unlink(missing_ok=True)
                if mic:
                    mic.unlink(missing_ok=True)  # the page's own part is kept instead
                if original_system:
                    system.unlink(missing_ok=True)
                    system = original_system
                return {"salvaged": _salvage_parts(payload.title.strip() or "Запись",
                                                   [(p, has_video if p is page else False) for p in (page, system) if p],
                                                   payload.notes)}
    cleanup = [p for p in (page if cmd is not None else None, system, mic, original_system) if p]
    return {"dest": dest, "has_video": has_video, "cleanup": cleanup}


# --- The mix of a stopped recording ---
# A short recording is mixed at once: «Не мешать на встречах» held even a recording of a few seconds for
# QUIET_SEC after it (the app's own recording counts as a meeting), and the card stood at 1 % «после встречи»
# for two minutes (reported by the user). Measured (the echo removal and FFmpeg on one processor; DeepFilterNet
# adds a few seconds a minute): 30 s of tracks take 2 s, 2 min 6 s, 3 min 8 s, 10 min 28 s. Up to 3 min the
# mix takes seconds and does not load the computer; a longer one still waits for the end of the meeting.
MIX_AT_ONCE_SEC = 180.0
MIX_DELETE_LATER = "Запись удалится, как только сведутся дорожки"

_mix_lock = threading.Lock()
# meeting → {"session": its notes' file, "parts": the tracks, "seconds": how long it recorded (None: not known),
# "wake": an Event set by a deletion, "delete": the options of a deletion asked for meanwhile (None: none)}
_mixes: Dict[int, Dict[str, Any]] = {}


def _recorded_seconds(payload: RecordFinishPayload, recovered: Optional[Dict[str, Any]]) -> Optional[float]:
    """How long the recording went on, by the page's clock: None when it is not known (a recording recovered
    after a crash, a page that did not say when it began): such a recording is taken for a long one."""
    if recovered is not None:
        return None
    began = payload.started_at or payload.page_started_at
    if began <= 0:
        return None
    took = time.time() - began
    return took if 0 <= took < 3 * 86400 else None


def mix_now(meeting_id: int) -> bool:
    """«Свести сейчас»: a mix that waits for the end of a meeting begins at once (asked by the user: 8 minutes of
    «после встречи» with no way to go on). False when its mix is not waiting."""
    from app import app_status

    with _mix_lock:
        job = _mixes.get(meeting_id)
        if not job or meeting_id not in app_status.mix_wait or job.get("delete") is not None:
            return False
        job["now"] = True
        wake = job.get("wake")
    if wake is not None:
        wake.set()
    return True


@router.post("/api/meetings/{meeting_id}/mix-now")
def api_mix_now(meeting_id: int) -> Dict[str, Any]:
    if not mix_now(meeting_id):
        raise HTTPException(status_code=409, detail="Сведение этой записи не ожидает")
    return {"ok": True}


def _delete_asked(meeting_id: int) -> bool:
    with _mix_lock:
        return (_mixes.get(meeting_id) or {}).get("delete") is not None


def _mark_session_deleted(job: Dict[str, Any], meeting_id: int) -> None:
    """The notes' file of a recording deleted during its mix says so: a restart meanwhile deletes its tracks
    (recover_sessions) instead of bringing the recording back."""
    import json

    key = job.get("session")
    if not key:
        return
    target = _sidecar(key)
    try:
        data = json.loads(target.read_text(encoding="utf-8")) if target.is_file() else {}
    except (OSError, ValueError):
        data = {}
    paths = data.get("paths") or {k: str(v) for k, v in (job.get("parts") or {}).items() if v}
    data.update(delete=True, paths=paths, meeting_id=meeting_id)
    part = target.with_suffix(".tmp")
    try:
        part.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        part.replace(target)
    except OSError as e:
        print(f"[record] the deletion of recording {meeting_id} not kept: {e}", flush=True)


def delete_when_mixed(meeting_id: int, options: Dict[str, Any]) -> Optional[str]:
    """DELETE of a recording whose tracks are being mixed (app/api/library.py). None: it is not being mixed,
    deleted the usual way. "deleted": its mix was waiting for the end of a meeting, the recording and its
    tracks are gone now. "later": the mix runs (FFmpeg, DeepFilterNet), the recording is deleted as soon as
    it is over — nothing of it is left either way."""
    from app import app_status
    from app.database import update_meeting_progress

    with _mix_lock:
        if meeting_id not in app_status.mixing:
            return None
        job = _mixes.setdefault(meeting_id, {"delete": None})
        job["delete"] = dict(options)
        waiting = meeting_id in app_status.mix_wait
        app_status.mix_deleting.add(meeting_id)
        wake = job.get("wake")
        # under the lock: the mix thread removes the notes' file once it is over, not before this is written
        _mark_session_deleted(job, meeting_id)
    if wake is not None:
        wake.set()
    if waiting and wake is not None:  # its thread deletes it and ends within a moment
        deadline = time.time() + 5.0
        while time.time() < deadline:
            if meeting_id not in app_status.mixing:
                return "deleted"
            time.sleep(0.05)
    update_meeting_progress(meeting_id, stage_text="Сведение дорожек: запись удалится по окончании сведения")
    print(f"[record] meeting {meeting_id}: deleted once its mix is over", flush=True)
    return "later"


def _transcribed_at_once() -> bool:
    """The work mode's «Расшифровка: Сразу» (app/work_modes.py): not held by «Фоновая обработка»."""
    try:
        return (get_all_settings().get("record_transcribe") or "background") == "now"
    except Exception:
        return False


def _wait_for_meeting_end(meeting_id: int, seconds: Optional[float] = None) -> bool:
    """The mix (the voice cleaned by DeepFilterNet, the echo, ffmpeg: minutes of a whole processor) waits for
    the end of the meeting going on, as the transcription does («Не мешать на встречах», app/meeting_guard).
    Reported by the user: a recording ended as the next meeting began, and the computer froze during the call.
    The tracks wait on disk, a restart meanwhile recovers them (recover_sessions). A short recording
    (MIX_AT_ONCE_SEC) is mixed at once. While it waits the card counts down to the start (app_status.mix_wait).
    «Фоновая обработка» holds it the same way until the computer is free or the schedule begins
    (meeting_guard.window_hold: mix_wait 0, mix_why says which). Returns False when the recording was deleted
    meanwhile: there is nothing to mix."""
    from app import app_status, meeting_guard
    from app.database import update_meeting_progress

    if seconds is not None and seconds <= MIX_AT_ONCE_SEC:
        return not _delete_asked(meeting_id)
    with _mix_lock:
        wake = (_mixes.get(meeting_id) or {}).get("wake")
    shown: Optional[tuple] = None
    try:
        while True:
            until = meeting_guard.hold_until()
            # no meeting: «Фоновая обработка» may still hold it (the computer busy, or before the schedule),
            # unless the work mode transcribes «Сразу» (record_transcribe "now"): neither its mix nor its
            # transcription waits for «Фоновая обработка» then, a meeting still holds both
            window = meeting_guard.window_hold() if until is None and not _transcribed_at_once() else {}
            with _mix_lock:
                if (_mixes.get(meeting_id) or {}).get("delete") is not None:
                    return False
                if (_mixes.get(meeting_id) or {}).get("now"):  # «Свести сейчас»: the user lets it go now
                    print(f"[record] meeting {meeting_id}: mixed now, as asked, without waiting", flush=True)
                    until, window = None, {}
                if until is None and not window:
                    app_status.mix_wait.pop(meeting_id, None)  # from now on a deletion waits for the mix
                    return True
                app_status.mix_wait[meeting_id] = until or 0.0
                if window:
                    app_status.mix_why[meeting_id] = {k: v for k, v in window.items() if k in ("kind", "from")}
                elif not until:
                    app_status.mix_why[meeting_id] = meeting_guard.hold_reason()
                else:
                    app_status.mix_why.pop(meeting_id, None)
            now_shown = (until, window.get("kind") or "", window.get("from") or "")
            if now_shown != shown:
                if shown is None:
                    print(f"[record] meeting {meeting_id}: the mix waits ({window.get('kind') or 'meeting'})", flush=True)
                text = (f"Сведение дорожек: ждёт, пока компьютер свободен, или расписания: с {window['from']}"
                        if window.get("kind") == "idle" and window.get("from")
                        else "Сведение дорожек: ждёт, пока компьютер свободен" if window.get("kind") == "idle"
                        else "Сведение дорожек: ждёт расписания" if window
                        else "Сведение дорожек: начнётся после встречи" if not until
                        else "Сведение дорожек: пауза на случай следующей встречи")
                update_meeting_progress(meeting_id, stage_text=text)
                shown = now_shown
            if wake is not None:
                wake.wait(2.0)
            else:
                time.sleep(2.0)
    finally:
        with _mix_lock:
            app_status.mix_wait.pop(meeting_id, None)
            app_status.mix_why.pop(meeting_id, None)
        if shown is not None and not _delete_asked(meeting_id):
            update_meeting_progress(meeting_id, stage_text="Сведение дорожек записи...")


def _drop_now(meeting_id: int, options: Optional[Dict[str, Any]] = None) -> None:
    """A recording deleted while its tracks were mixed: deleted now, a transcription queued for it dropped."""
    from app.database import delete_meeting
    from app.transcriber import cancel_waiting, is_job_active

    if is_job_active(meeting_id):
        cancel_waiting(meeting_id)
    delete_meeting(meeting_id, **(options or {}))


def _mix_in_background(meeting_id: int, payload: RecordFinishPayload, page: Optional[Path], system: Optional[Path],
                       screen: Optional[Path], system_skip: float, safe_stem: str, session: Optional[str] = None) -> None:
    """The mix of a stopped recording, then its transcription queued; the recording waits as «mixing».
    Deleted meanwhile (delete_when_mixed): no file, track or recording of it is left."""
    import traceback

    from app import app_status, events
    from app.database import delete_file, delete_meeting, set_recording_media, update_meeting_progress
    from app.naming import rename_recording_file

    with _mix_lock:
        seconds = (_mixes.get(meeting_id) or {}).get("seconds")
    done: Optional[Dict[str, Any]] = None
    try:
        if not _wait_for_meeting_end(meeting_id, seconds):
            for p in (page, system, screen):  # deleted while it waited: its tracks go with it
                if p:
                    delete_file(str(p))
            return
        done = _mix_parts(payload, page, system, screen, system_skip, safe_stem, meeting_id)
        if done is None or done.get("salvaged") is not None:  # kept part by part: they are the recordings now
            if _delete_asked(meeting_id):  # unless it was deleted meanwhile
                for made in ((done or {}).get("salvaged") or {}).get("created") or []:
                    _drop_now(int(made["id"]))
            delete_meeting(meeting_id)
            return
        if _delete_asked(meeting_id):  # deleted during the mix: neither its file nor its tracks stay
            for p in [done["dest"], *(done.get("cleanup") or [])]:
                delete_file(str(p))
            return
        set_recording_media(meeting_id, str(done["dest"]), bool(done["has_video"]))

        # The recording has its file now: a part still held open (an antivirus, the capture thread) is
        # deleted at the next start, and a failed rename leaves the file under its first name. Neither
        # is a reason to mark the recording failed and keep it from transcription
        for p in done.get("cleanup") or []:
            delete_file(str(p))
        try:
            rename_recording_file(meeting_id)  # "2026-10-20 Запись 14-05.m4a"; renamed again once titled
        except Exception:
            traceback.print_exc()
        with _mix_lock:  # a deletion asked until now is done below; from now on it is an ordinary one
            if (_mixes.get(meeting_id) or {}).get("delete") is None:
                app_status.mixing.discard(meeting_id)
                # «Свести сейчас»: its transcription is not held by «Фоновая обработка» either (a meeting still holds it)
                asked_now = bool((_mixes.get(meeting_id) or {}).get("now"))
                # the work mode's «Расшифровка» (app/work_modes.py): «Сразу» is not held by «Фоновая обработка»,
                # «Вручную» leaves the recording added, for «Расшифровать»
                how = get_all_settings().get("record_transcribe") or "background"
                if how == "manual" and not asked_now:
                    update_meeting_progress(meeting_id, status="added", progress=0, stage_text="")
                else:
                    update_meeting_progress(meeting_id, status="queued", progress=0, stage_text="В очереди на распознавание")
                    enqueue_meeting_job(meeting_id, manual=asked_now or how == "now")
    except Exception as e:
        traceback.print_exc()
        if not (done and done.get("dest") and (get_meeting(meeting_id) or {}).get("media_path")):
            if _delete_asked(meeting_id):  # deleted meanwhile: what was recorded goes, it is not kept
                for p in [(done or {}).get("dest"), screen, page, system]:
                    if p:
                        delete_file(str(p))
                return
            # failed before the recording had its file: what was recorded is kept part by part, now
            try:
                if done and done.get("dest"):
                    Path(done["dest"]).unlink(missing_ok=True)
                left = [(p, (p is page and payload.has_video) or p is screen) for p in (screen, page, system)
                        if p and Path(p).is_file()]
                from app.main import _salvage_parts

                _salvage_parts(payload.title.strip() or "Запись", left, payload.notes)
                delete_meeting(meeting_id)
                return
            except Exception:
                traceback.print_exc()
        update_meeting_progress(meeting_id, status="failed", progress=0, stage_text="",
                                error_message=f"Не удалось свести дорожки записи: {e}"[:500])
    finally:
        with _mix_lock:
            asked = (_mixes.get(meeting_id) or {}).get("delete")
        if asked is not None:  # deleted meanwhile: gone before «mixing» ends (the deletion waits for that)
            try:
                _drop_now(meeting_id, asked)
            except Exception:
                traceback.print_exc()
        with _mix_lock:
            app_status.mixing.discard(meeting_id)
            app_status.mix_wait.pop(meeting_id, None)
            app_status.mix_deleting.discard(meeting_id)
            _mixes.pop(meeting_id, None)
        _end_session(session)  # the mix is over, one way or the other: the parts are the library's now
        events.publish({"type": "list"})


def _attach_recording_info(meeting_id: int, payload: RecordFinishPayload) -> None:
    """What the studio knew of the recording: the notes, the «Сейчас говорит» marks, the Teams captions
    as a transcript version, the calendar meeting it was."""
    from app.database import update_meeting_fields

    if payload.notes.strip():
        update_meeting_fields(meeting_id, user_notes=payload.notes[:50000])
    if payload.speaker_marks:
        from app.database import save_transcript_version, set_speaker_marks
        from app.teams_captions import TEAMS, as_transcript

        set_speaker_marks(meeting_id, payload.speaker_marks)
        # The Teams captions are a transcript of their own: shown by their chip, a voice in the merging
        teams_version = as_transcript([mk for mk in payload.speaker_marks if mk.get("text")])
        if teams_version:
            save_transcript_version(meeting_id, TEAMS, teams_version)
    def by_calendar() -> None:
        try:
            from datetime import datetime

            from app import calendar_ics

            # what the recording says of itself: is it the meeting, or someone who called meanwhile
            heard = [str(mk.get("name") or "") for mk in payload.speaker_marks or []]
            calendar_ics.apply_to_recording(meeting_id, datetime.fromtimestamp(payload.started_at) if payload.started_at > 0 else None,
                                            title=payload.title, names=heard, call_app=payload.call_app)
        except Exception as e:
            print("[calendar]", e, flush=True)

    # Its name from the calendar comes a moment later: reading the calendar (a link, Outlook) takes up to
    # a minute and a half, and the next recording (the next Teams meeting) must not wait for it
    threading.Thread(target=by_calendar, daemon=True, name="record_calendar").start()

class UiLangPayload(BaseModel):
    lang: str = "ru"

@router.post("/api/ui/lang")
def api_ui_lang(payload: UiLangPayload) -> Dict[str, Any]:
    """Remembers the UI language for the launcher's splash screen (read by Verbaliox.exe) and for what
    Windows shows from the tray side (app/ui_lang.py)."""
    from app import ui_lang

    return {"lang": ui_lang.save(payload.lang)}

# --- What the page is doing, for the tray icon (see app/app_status.py) ---
class UiStatePayload(BaseModel):
    recording: bool = False
    # the recording is of a meeting (a call or the calendar started it, or it follows a Teams meeting); a page of
    # an older version sends nothing: taken for a meeting, as before
    meeting: Optional[bool] = None

class AutoRecordNoticePayload(BaseModel):
    started: bool
    source: str = "call"   # "call" (app/call_watch.py) or "calendar"
    name: str = ""         # the app of the call or the title of the meeting

@router.post("/api/ui/auto-record")
def api_auto_record_notice(payload: AutoRecordNoticePayload) -> Dict[str, Any]:
    """The page started or stopped a recording by itself: a Windows notification says so."""
    from app.app_status import auto_recording_notice

    return auto_recording_notice(payload.started, payload.source, payload.name)

@router.post("/api/ui/state")
def api_ui_state(payload: UiStatePayload) -> Dict[str, Any]:
    from app.app_status import set_recording, snapshot

    set_recording(payload.recording, payload.meeting)
    from app import meeting_guard

    meeting_guard.kick()  # a recording began: an analysis running is broken off now, not at the next poll
    st = snapshot()
    return {"state": st["state"], "text": st["text"]}

# --- Live captions while recording (see app/live.py) ---
class LiveStartPayload(BaseModel):
    lang: Optional[str] = None
    translate_to: Optional[str] = None
    capture_id: Optional[str] = None  # system audio recorded by the app is mixed into the captions
    speed: str = "quality"            # "quality": the configured model, "fast": a small installed one
    pair: Optional[List[str]] = None  # with translate_to="auto": the two languages, e.g. ["ru", "en"]
    draft: bool = False               # translate the phrase still being spoken too

@router.post("/api/live/start")
def api_live_start(payload: LiveStartPayload) -> Dict[str, Any]:
    from app import economy
    from app.live import start_session

    if economy.on():
        raise HTTPException(status_code=409, detail="Пауза обработки: субтитры во время записи выключены")
    target, pair = _live_target(payload.translate_to, payload.pair)
    s = start_session(payload.lang, target, payload.capture_id, payload.speed, pair)
    s.draft = payload.draft
    return s.state()

@router.post("/api/live/{session_id}/audio")
async def api_live_audio(session_id: str, request: Request, since: int = 0, v: Optional[int] = None) -> JSONResponse:
    """Body: 16 kHz mono 16-bit little-endian PCM. Returns new final lines, translations and the draft; with `v` (the
    version of the page's last answer) only the lines changed since. The answer is made in the thread pool, ready to
    send: nothing of it is encoded on the event loop."""
    from starlette.concurrency import run_in_threadpool

    from app.live import get_session

    s = get_session(session_id)
    if not s:
        raise HTTPException(status_code=404, detail="Сеанс субтитров не найден")
    data = await request.body()
    if len(data) > 4 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Слишком большой фрагмент звука")
    s.add_pcm16(data)

    def answer() -> JSONResponse:
        s.step()
        return JSONResponse(s.state(since, v))

    return await run_in_threadpool(answer)

class LiveConfigPayload(BaseModel):
    translate_to: Optional[str] = None
    speed: Optional[str] = None
    speech_lang: Optional[str] = None  # "auto" or a language code; None keeps the current one
    pair: Optional[List[str]] = None
    draft: Optional[bool] = None
    caption_model: Optional[str] = None    # "auto" or a model id; None keeps the current one
    translate_model: Optional[str] = None  # "" for auto or an Ollama model, saved for the speed in use; None keeps it

class LiveEarlierLine(BaseModel):
    at: float = 0
    text: str = ""

class LiveAskPayload(BaseModel):
    question: str
    lang: str = "ru"
    # Captions switched off and on again: the lines of the sessions before (the page keeps them) and
    # where the current session begins in the recording
    earlier: List[LiveEarlierLine] = []
    offset: float = 0

@router.post("/api/live/{session_id}/ask")
def api_live_ask(session_id: str, payload: LiveAskPayload) -> Dict[str, Any]:
    """A question about what was said so far in a running recording (its live captions)."""
    from app.audio_utils import format_timestamp
    from app.live import get_session
    from app.llm import LlmError, target
    from app.ollama_client import _lang_phrase

    s = get_session(session_id)
    if not s:
        raise HTTPException(status_code=404, detail="Субтитры этой записи не идут")
    question = payload.question.strip()[:500]
    if not question:
        raise HTTPException(status_code=400, detail="Пустой вопрос")
    offset = max(0.0, float(payload.offset or 0))
    lines = [f"[{format_timestamp(max(0.0, e.at))}] {e.text.strip()[:500]}" for e in payload.earlier[-3000:] if e.text.strip()]
    lines += [f"[{format_timestamp(ln['start'] + offset)}] {ln['text']}" for ln in s.lines if (ln.get("text") or "").strip()]
    if s.partial:
        lines.append(f"[сейчас] {s.partial}")
    if not lines:
        raise HTTPException(status_code=400, detail="Пока ничего не сказано")
    try:
        llm = target(None)
    except LlmError as e:
        raise HTTPException(status_code=503, detail=str(e))
    text = "\n".join(lines)[-max(6000, llm.max_chars - 2000):]  # the latest part if the call is long
    system = ("Ты помогаешь во время идущего разговора. Отвечай ТОЛЬКО по расшифровке ниже (она из живых субтитров и может "
              "содержать ошибки распознавания). Если ответа нет — так и скажи. Коротко, по делу, 1–4 предложения, "
              f"ссылайся на время в квадратных скобках. Отвечай {_lang_phrase(payload.lang)}.")
    try:
        answer = llm.chat(system, f"Расшифровка разговора:\n{text}\n\nВопрос: {question}")
    except Exception as e:
        raise HTTPException(status_code=503, detail=str(e)[:300])
    return {"answer": answer, "model": llm.label}

@router.post("/api/live/{session_id}/config")
def api_live_config(session_id: str, payload: LiveConfigPayload) -> Dict[str, Any]:
    """Changes the caption translation while recording (language, fast or quality model)."""
    from app.live import get_session

    s = get_session(session_id)
    if not s:
        raise HTTPException(status_code=404, detail="Сеанс субтитров не найден")
    target, pair = _live_target(payload.translate_to, payload.pair)
    if payload.draft is not None:
        s.draft = payload.draft
    speed = payload.speed if payload.speed in ("quality", "fast") else None
    try:
        # both choices are saved as settings: the next recordings and Settings have them too
        if payload.caption_model is not None:
            s.set_caption_model(payload.caption_model)
        if payload.translate_model is not None:
            s.set_translate_model(payload.translate_model, speed)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    s.configure(target, speed, payload.speech_lang, pair)
    return s.state(0)

@router.get("/api/live/models")
def api_live_models() -> Dict[str, Any]:
    from app.live_translate import model_choices

    return model_choices(known=True)  # Ollama stopped or busy: the models it has, not none

@router.post("/api/live/{session_id}/stop")
def api_live_stop(session_id: str) -> Dict[str, Any]:
    from app.live import stop_session

    stop_session(session_id)
    return {"ok": True}

class LibraryAskPayload(BaseModel):
    question: str
    lang: str = "ru"
    model: Optional[str] = None
    folder_id: Optional[int] = None  # only recordings in this folder and the folders inside it
    meeting_ids: Optional[List[int]] = None  # only these recordings
    history: List[Dict[str, str]] = []  # the conversation so far: {question, answer}, the last few
    ask_id: Optional[str] = None  # the stages of the answer go to the page over /api/events with this id

@router.post("/api/library/ask")
def api_library_ask(payload: LibraryAskPayload) -> Dict[str, Any]:
    """Answers a question from the transcripts of all recordings, a folder or chosen ones (app/library_qa.py)."""
    from app.database import get_folder, meeting_ids_in_folder
    from app.library_qa import ask_library

    scope: Optional[List[int]] = None
    if payload.folder_id is not None:
        if not get_folder(payload.folder_id):
            raise HTTPException(status_code=404, detail="Папка не найдена")
        scope = meeting_ids_in_folder(payload.folder_id)
    if payload.meeting_ids is not None:
        ids = [int(i) for i in payload.meeting_ids][:500]
        scope = ids if scope is None else [i for i in scope if i in ids]
    try:
        return ask_library(payload.question, answer_lang=payload.lang, model_name=payload.model, meeting_ids=scope,
                           history=payload.history, ask_id=payload.ask_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))
