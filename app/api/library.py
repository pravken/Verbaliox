"""The library: recordings, search, import, backup, comparison, calendar, the GPU build."""

import hashlib
import os
import re
import shutil
import traceback
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from fastapi import File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel
from app import __version__
from app import media_date, speech_route
from app.paths import UPLOADS_DIR
from app.settings_schema import as_int
from app.database import create_meeting, delete_meeting, edit_meeting, get_all_settings, get_meeting, list_meetings, update_meeting_fields, update_meeting_progress, update_settings
from app.transcriber import enqueue_meeting_job, is_job_active, request_cancel

from fastapi import APIRouter

from app.main import (  # noqa: E402 - shared helpers live in app/main.py
    DISK_STOP_BYTES, SUPPORTED_EXTENSIONS, _COLOR_RE, _SPEAKER_ID_RE, _ensure_not_processing, _ensure_not_transcribing, _file_time, _free_bytes, _local_time, _recordings_dir, api_get_meeting, disk_state,
)

router = APIRouter()

# --- Meetings & Batch Processing ---
@router.get("/api/meetings")
def api_list_meetings(request: Request) -> Response:
    """The whole list, with an ETag of its body: the page's background poll sends it back
    (If-None-Match) and gets 304 when nothing changed, not megabytes of the same JSON to parse and
    draw again. A hash of the answer itself, so no write anywhere can be missed."""
    resp = JSONResponse(list_meetings(), headers={"Cache-Control": "no-cache"})
    etag = '"' + hashlib.blake2b(resp.body, digest_size=12).hexdigest() + '"'
    if etag in [t.strip() for t in request.headers.get("if-none-match", "").split(",")]:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "no-cache"})
    resp.headers["ETag"] = etag
    return resp

@router.get("/api/meetings/search")
def api_search_meetings(q: str = "") -> List[Dict[str, Any]]:
    from app import semantic
    from app.database import search_all_meetings

    results = search_all_meetings(q)
    # A phrase is also looked up by meaning: its hits come after the keyword ones, marked
    if len(q.split()) >= 2 and semantic.enabled():
        by_id = {r["meeting_id"]: r for r in results}
        for hit in semantic.search(q, limit=8):
            r = by_id.get(hit["meeting_id"])
            if r is None:
                m = get_meeting(hit["meeting_id"])
                if not m:
                    continue
                r = by_id[hit["meeting_id"]] = {"meeting_id": m["id"], "title": m["title"], "duration": m.get("duration") or 0.0,
                                                "status": m.get("status") or "completed", "hits": []}
                results.append(r)
            if any(abs(h["start"] - hit["start"]) < 20 for h in r["hits"]):
                continue
            first = hit["text"].split("\n", 1)[0]
            r["hits"].append({"segment_id": None, "start": hit["start"], "speaker": hit["speaker"],
                              "text": first.split(": ", 1)[-1], "semantic": True})
    return results

@router.get("/api/semantic/status")
def api_semantic_status() -> Dict[str, Any]:
    from app import semantic

    return semantic.status()

@router.post("/api/semantic/index")
def api_semantic_index() -> Dict[str, Any]:
    """Builds the meaning index now (an explicit action: Ollama may be started for it)."""
    from app import semantic
    from app.ollama_client import ensure_ollama_running

    settings = get_all_settings()
    if not ensure_ollama_running((settings.get("ollama_url") or "http://127.0.0.1:11434").replace("localhost", "127.0.0.1")):
        raise HTTPException(status_code=503, detail="Ollama не запущена: установите её в «Настройки → Анализ»")
    semantic.start_indexer()
    return semantic.status()

router.get('/api/meetings/{meeting_id}')(api_get_meeting)


@router.get("/api/calls/status")
def api_calls_status() -> Dict[str, Any]:
    from app import call_watch

    return call_watch.status()

# --- Backup of the library (app/backup.py) ---
def _backup_dialog(mode: str, filename: str = "") -> Optional[str]:
    from app import native_dialog

    return native_dialog.run(
        ["--mode", mode, "--dir", str(Path.home() / "Documents"), "--filename", filename,
         "--filter", "Резервная копия Verbaliox (*.zip)|*.zip", "--ext", ".zip",
         "--title", "Сохранить резервную копию" if mode == "save" else "Восстановить из резервной копии"],
        timeout=600)

# --- Files of the data folder that no recording refers to (app/database.orphan_files) ---
@router.get("/api/storage/orphans")
def api_storage_orphans() -> Dict[str, Any]:
    from app.database import orphan_files

    files = orphan_files()
    total = 0
    for p in files:
        try:
            total += p.stat().st_size
        except OSError:
            pass
    return {"files": len(files), "bytes": total}

@router.post("/api/storage/orphans/delete")
def api_storage_orphans_delete() -> Dict[str, Any]:
    from app import app_status
    from app.database import delete_orphan_files

    if app_status.snapshot()["state"] != "idle":  # a job or a recording may be writing a file just now
        raise HTTPException(status_code=409, detail="Дождитесь окончания текущей задачи")
    return delete_orphan_files()

@router.get("/api/backup")
def api_backup_estimate() -> Dict[str, Any]:
    from app import backup

    return backup.estimate()

class BackupPayload(BaseModel):
    with_media: bool = False

@router.post("/api/backup")
async def api_backup_make(payload: BackupPayload) -> Dict[str, Any]:
    from datetime import datetime

    from app import backup

    name = f"Verbaliox {datetime.now().strftime('%Y-%m-%d')}{' с медиа' if payload.with_media else ''}.zip"
    dest = await run_in_threadpool(_backup_dialog, "save", name)
    if not dest:
        return {"ok": False, "cancelled": True}
    try:
        return {"ok": True, **await run_in_threadpool(backup.make, Path(dest), payload.with_media)}
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"Не удалось сохранить копию: {e}")

@router.post("/api/backup/restore")
async def api_backup_restore() -> Dict[str, Any]:
    import zipfile

    from app import backup

    src = await run_in_threadpool(_backup_dialog, "open")
    if not src:
        return {"ok": False, "cancelled": True}
    try:
        return {"ok": True, **await run_in_threadpool(backup.restore, Path(src))}
    except (ValueError, OSError, zipfile.BadZipFile) as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.get("/api/about")
def api_about() -> Dict[str, Any]:
    """The About window: version, and how much the program has transcribed on this computer."""
    done = [m for m in list_meetings() if m.get("status") == "completed"]
    firsts = sorted(str(m.get("created_at") or "")[:10] for m in done if m.get("created_at"))
    return {"version": __version__, "repo": "pravken/Verbaliox", "recordings": len(done),
            "hours": round(sum(float(m.get("duration") or 0) for m in done) / 3600, 1),
            "since": firsts[0] if firsts else ""}

@router.get("/api/hotkey")
def api_hotkey() -> Dict[str, Any]:
    """Whether the recording hotkey is registered (it lives in the desktop window's tray thread)."""
    from app.hotkey import dictation_hotkey_state, hotkey_state, translate_hotkey_state

    return {**hotkey_state, "dictation": dict(dictation_hotkey_state), "translate": dict(translate_hotkey_state)}

@router.get("/api/calendar/upcoming")
def api_calendar_upcoming(refresh: bool = False, user: bool = False) -> Dict[str, Any]:
    """The next meetings of the user's calendar (Settings -> General -> Calendar), with the series they continue."""
    from app import calendar_ics, series

    if refresh or user:
        # «Проверить» in Settings sends refresh: an action of the user, as user does (calendar_ics.events)
        calendar_ics.events(force=True, user=True)
    items = calendar_ics.upcoming()
    done = sorted((r for r in list_meetings() if r.get("status") == "completed"),
                  key=lambda r: str(r.get("recorded_at") or r.get("created_at") or ""), reverse=True)
    for it in items:
        it.update(series.match_event(it["title"], it["attendees"], done))
    from app import calendar_outlook

    return {"configured": bool((get_all_settings().get("calendar_ics") or "").strip()), "events": items,
            "outlook": calendar_outlook.supported(), **calendar_ics.status()}

# --- GigaAM / Parakeet on the video card (app/onnx_gpu.py) ---
@router.get("/api/onnx-gpu")
def api_onnx_gpu() -> Dict[str, Any]:
    from app import onnx_gpu

    return onnx_gpu.status()

@router.post("/api/onnx-gpu/install")
def api_onnx_gpu_install() -> Dict[str, Any]:
    from app import onnx_gpu

    if not onnx_gpu.nvidia_present():
        raise HTTPException(status_code=400, detail="Нужна видеокарта NVIDIA")
    return onnx_gpu.install_async()

@router.post("/api/onnx-gpu/remove")
def api_onnx_gpu_remove() -> Dict[str, Any]:
    from app import onnx_gpu

    onnx_gpu.remove()
    update_settings({"onnx_gpu": "false"})
    return onnx_gpu.status()

# --- Nemotron 3 Diarization: who speaks when (app/nemotron_diar.py) ---
@router.get("/api/nemotron")
def api_nemotron() -> Dict[str, Any]:
    from app import nemotron_diar

    return nemotron_diar.status()

@router.post("/api/nemotron/install")
def api_nemotron_install() -> Dict[str, Any]:
    from app import nemotron_diar

    update_settings({"diarizer_engine": "nemotron"})  # used as soon as it is downloaded
    return nemotron_diar.install_async()

class NemotronChoice(BaseModel):
    on: bool

@router.post("/api/nemotron/choose")
def api_nemotron_choose(payload: NemotronChoice) -> Dict[str, Any]:
    from app import nemotron_diar

    update_settings({"diarizer_engine": "nemotron" if payload.on else "ecapa"})
    return nemotron_diar.status()

@router.post("/api/nemotron/remove")
def api_nemotron_remove() -> Dict[str, Any]:
    from app import nemotron_diar
    from app.transcriber import running_job_kind

    if running_job_kind() == "transcribe":  # it may be marking the speakers of that recording now
        raise HTTPException(status_code=409, detail="Модель сейчас используется — удалите её после задачи")
    nemotron_diar.remove()
    update_settings({"diarizer_engine": "ecapa"})
    return nemotron_diar.status()

# --- Model comparison on the user's recordings (app/bench.py) ---
class BenchPayload(BaseModel):
    kind: str = "asr"          # asr | llm
    meeting_id: int
    models: List[str] = []
    clip_sec: int = 180        # asr: seconds of the recording, 0: all of it

@router.get("/api/bench")
def api_bench(choices: bool = False) -> Dict[str, Any]:
    from app import bench

    out = bench.status()
    if choices:
        out["asr_models"] = bench.asr_choices()
        try:
            out["llm_models"] = bench.llm_choices()
        except Exception:
            out["llm_models"] = []
        out["busy"] = bench.busy_reason()
    return out

@router.post("/api/bench/start")
def api_bench_start(payload: BenchPayload) -> Dict[str, Any]:
    from app import bench

    if payload.kind == "asr":  # only models of the catalog, as everywhere else
        for name in payload.models:
            _check_model(name)
    try:
        return bench.start(payload.kind, payload.meeting_id, payload.models, payload.clip_sec)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.post("/api/bench/cancel")
def api_bench_cancel() -> Dict[str, Any]:
    from app import bench

    bench.cancel()
    return bench.status()

@router.delete("/api/bench/history")
def api_bench_history_clear() -> Dict[str, Any]:
    from app import bench

    bench.clear_history()
    return bench.status()

@router.get("/api/disk")
def api_disk() -> Dict[str, Any]:
    return disk_state()

_UNSAFE_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')

def _check_model(name: str) -> None:
    """A model the API was asked for by name must be one of the catalog (app/settings_schema.py)."""
    from app.settings_schema import is_speech_model

    if not is_speech_model(name):
        raise HTTPException(status_code=400, detail="Неизвестная модель распознавания")


@router.post("/api/meetings/upload")
async def api_upload_meetings(
    files: List[UploadFile] = File(...),
    language: str = Form("auto"),
    model_name: str = Form(""),
    num_speakers: int = Form(0),
    source: str = Form("import"),  # "recording": made in the studio; "import": a file added by the user
    title: str = Form(""),
    folder_id: Optional[int] = Form(None),
    last_modified: List[str] = Form([]),  # File.lastModified of each file, ms since the epoch
    processing: str = Form(""),  # JSON: the sound and text steps chosen in the import window (database.PROCESSING_KEYS)
) -> Dict[str, Any]:
    chosen_processing = _processing_from_form(processing)
    _check_model(model_name)
    settings = get_all_settings()
    chosen_model = model_name.strip() or speech_route.default_choice(settings)
    chosen_lang = language.strip() or settings.get("language", "auto")
    chosen_speakers = min(num_speakers, 20) if num_speakers > 0 else as_int(settings.get("num_speakers"), 0)
    is_recording = source == "recording"
    target_dir = _recordings_dir() if is_recording else UPLOADS_DIR

    for uf in files:  # all checked before any is stored; the extension stays in the stored file's name
        ext = Path(uf.filename or "recording.mp4").suffix.lower() or ".mp4"
        if ext not in SUPPORTED_EXTENSIONS:
            raise HTTPException(status_code=400, detail=f"Формат файла {ext} не поддерживается")
        if uf.size == 0:  # nothing to transcribe: said now, not as a failed recording after the queue
            raise HTTPException(status_code=400, detail=f"Файл «{uf.filename}» пустой")
    created = []
    for i, uf in enumerate(files):
        orig_name = uf.filename or "recording.mp4"
        ext = Path(orig_name).suffix.lower() or ".mp4"
        # stripped: a file named «  .wav» was listed with a blank title (found on a PC)
        safe_stem = _UNSAFE_NAME_RE.sub("_", Path(orig_name).stem).strip()[:120] or "recording"
        dest_path = target_dir / f"{uuid.uuid4().hex[:8]}_{safe_stem}{ext}"

        def _save(src=uf.file, dst=dest_path) -> None:
            with dst.open("wb") as out_f:
                shutil.copyfileobj(src, out_f, 1 << 20)

        # Room for the file, and the reserve that keeps recordings and the database working
        free = _free_bytes(target_dir)
        if uf.size and free >= 0 and free - uf.size < DISK_STOP_BYTES:
            raise HTTPException(status_code=507, detail=f"Недостаточно места на диске для «{orig_name}»: "
                                                        f"нужно {uf.size / 2**30:.1f} ГБ и запас")
        # A multi-GB file must not stop the server (events, other requests) while it is copied
        try:
            await run_in_threadpool(_save)
        except OSError as e:
            dest_path.unlink(missing_ok=True)  # no half file left behind
            raise HTTPException(status_code=507, detail=f"Не удалось сохранить «{orig_name}»: {e}")
        if not Path(orig_name).suffix:
            # no extension in its name: the one its first bytes say (an MP3 stored as «.mp4» misled; ffmpeg reads
            # either way, so a file not recognized keeps «.mp4»)
            from app.audio_utils import sniff_media_suffix

            real = sniff_media_suffix(dest_path)
            if real and real != ext:
                renamed = dest_path.with_suffix(real)
                try:
                    dest_path.rename(renamed)
                    dest_path = renamed
                except OSError:
                    pass

        recorded_at, recorded_from = "", ""
        if not is_recording:
            file_date = ""  # the browser's File.lastModified: the upload itself is dated now
            if i < len(last_modified):
                try:
                    ms = float(last_modified[i])
                    file_date = _local_time(ms / 1000.0) if ms > 0 else ""
                except (ValueError, OSError, OverflowError):
                    file_date = ""
            # the time the camera or the phone wrote into the file comes first (a read of its tags, ~0.1 s)
            recorded_at, recorded_from = await run_in_threadpool(media_date.recorded_time, dest_path, file_date)
        m = create_meeting(
            title=(title.strip()[:300] if title.strip() and len(files) == 1 else safe_stem),
            filename=orig_name,
            media_path=str(dest_path),
            language=chosen_lang,
            model_name=chosen_model,
            num_speakers_hint=chosen_speakers,
            source="recording" if is_recording else "import",
            folder_id=folder_id,
            owns_media=True,
            recorded_at=recorded_at,
            recorded_from=recorded_from,
            title_is_default=True,
        )
        _keep_processing(m["id"], chosen_processing)
        _queue_or_keep(m["id"], chosen_processing)
        created.append(m)

    return {"created": created}


def _processing_from_form(text: str) -> Optional[Dict[str, bool]]:
    import json

    if not text.strip():
        return None
    try:
        data = json.loads(text)
    except ValueError:
        raise HTTPException(status_code=400, detail="Неверные параметры обработки")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="Неверные параметры обработки")
    return data


def _keep_processing(meeting_id: int, processing: Optional[Dict[str, Any]]) -> None:
    """What the import window chose for this file, before its job reads it (the rest: the settings)."""
    if processing:
        from app.database import set_meeting_processing

        set_meeting_processing(meeting_id, processing)


def _queue_or_keep(meeting_id: int, processing: Optional[Dict[str, Any]]) -> None:
    """Into the recognition queue, or — «Только добавить» in the import window — in the library as it is,
    with «Распознать» on it (status «added»)."""
    if processing and str(processing.get("transcribe", True)).lower() in ("false", "0"):
        update_meeting_progress(meeting_id, status="added", progress=0, stage_text="", error_message="")
        return
    enqueue_meeting_job(meeting_id, manual=True)  # asked for: «Фоновая обработка» does not hold it

class UrlImportPayload(BaseModel):
    url: str
    language: str = "auto"
    model_name: str = ""
    num_speakers: int = 0
    processing: Optional[Dict[str, bool]] = None
    playlist: bool = False  # a playlist or a channel: every video, each a recording, in a folder of its own


class UrlProbePayload(BaseModel):
    url: str


@router.post("/api/meetings/url/probe")
def api_probe_url(payload: UrlProbePayload) -> Dict[str, Any]:
    """Whether a link is a playlist (and how long), asked before its import."""
    from app import url_import

    try:
        return url_import.probe(payload.url.strip())
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:  # yt-dlp could not be installed
        raise HTTPException(status_code=503, detail=str(e)[:300])


@router.post("/api/meetings/url")
def api_import_url(payload: UrlImportPayload) -> Dict[str, Any]:
    """A video or podcast by its link (app/url_import.py): downloaded, then transcribed."""
    from app import url_import

    _check_model(payload.model_name)
    settings = get_all_settings()
    try:
        m = url_import.start(payload.url.strip(), payload.model_name or speech_route.default_choice(settings),
                             payload.language or "auto", max(0, min(20, int(payload.num_speakers or 0))),
                             playlist=payload.playlist)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    # The download takes a while: the choice is stored long before the transcription reads it
    _keep_processing(m["id"], payload.processing)
    return {"created": [m]}

@router.post("/api/import/pick-files")
def api_import_pick_files() -> Dict[str, Any]:
    """«Файлы…» of the import: the Windows file picker, which gives the files' places (a page's
    picker gives only their content, so they were copied). [] when cancelled; unavailable: the page
    falls back to its own picker."""
    import sys

    from app import native_dialog
    from app.paths import MEDIA_EXTENSIONS

    if sys.platform != "win32":
        return {"available": False, "paths": []}
    patterns = ";".join(f"*{e}" for e in sorted(MEDIA_EXTENSIONS))
    chosen = native_dialog.run(["--mode", "open-many", "--dir", str(Path.home() / "Videos"),
                                "--filter", f"Видео и аудио|{patterns}|Все файлы|*.*", "--title", "Добавить записи"],
                               timeout=900)
    return {"available": True, "paths": [p for p in (chosen or "").splitlines() if p.strip()]}

@router.post("/api/import/pick-folder")
def api_import_pick_folder() -> Dict[str, Any]:
    """«Папка…» of the import menu: the Windows folder picker; the page adds the folder by its path
    (/api/meetings/local-path takes every audio and video file in it). "" when cancelled; unavailable:
    the page opens the import window with the path field instead."""
    import sys

    from app import native_dialog

    if sys.platform != "win32":
        return {"available": False, "path": ""}
    chosen = native_dialog.run(["--mode", "folder", "--dir", str(Path.home()), "--title", "Добавить папку с записями"],
                               timeout=900)
    return {"available": True, "path": (chosen or "").strip()}

class FolderFilesPayload(BaseModel):
    path: str

# The entries of a folder the import window looks through as it is typed (a folder of 100 000 files took the
# server's time on every key)
FOLDER_SCAN_LIMIT = 2000


@router.post("/api/import/folder-files")
def api_import_folder_files(payload: FolderFilesPayload) -> Dict[str, Any]:
    """The folder mode of the import window: the audio and video files a folder holds, listed before it is
    added (the same choice /api/meetings/local-path makes). Not a folder: is_dir false and no files. A network
    path (\\\\host\\share) is not looked into: typed letter by letter, each step asked a server on the network
    (found in the review). Up to FOLDER_SCAN_LIMIT entries are looked through (truncated then)."""
    import os
    from itertools import islice

    raw_path = payload.path.strip().strip('"').strip("'")
    from app.paths import is_network_path

    if is_network_path(raw_path):
        return {"is_dir": False, "count": 0, "files": [], "error": "Сетевые пути не открываются"}
    target = Path(raw_path) if raw_path else None
    try:
        if target is None or not target.is_dir():
            return {"is_dir": False, "count": 0, "files": []}
        with os.scandir(target) as it:
            entries = list(islice(it, FOLDER_SCAN_LIMIT + 1))
        truncated = len(entries) > FOLDER_SCAN_LIMIT
        found = []
        for e in entries[:FOLDER_SCAN_LIMIT]:
            try:
                if e.is_file() and Path(e.name).suffix.lower() in SUPPORTED_EXTENSIONS:
                    found.append(Path(e.path))
            except OSError:
                continue
        found.sort()
    except OSError:
        return {"is_dir": False, "count": 0, "files": []}
    files = []
    for p in found[:200]:
        try:
            size = p.stat().st_size
        except OSError:
            size = 0
        files.append({"name": p.name, "size": size})
    return {"is_dir": True, "count": len(found), "files": files, "truncated": truncated}

class LocalPathPayload(BaseModel):
    path: str
    language: str = "auto"
    model_name: str = ""
    num_speakers: int = 0
    processing: Optional[Dict[str, bool]] = None

@router.post("/api/meetings/local-path")
def api_add_local_path(payload: LocalPathPayload) -> Dict[str, Any]:
    """
    Allows adding a local file or an entire folder of recordings directly from disk
    without duplicating large video files.
    """
    raw_path = payload.path.strip().strip('"').strip("'")
    target = Path(raw_path)
    if not raw_path or not target.exists():  # an empty path is the program's own folder: never scanned (an audit)
        raise HTTPException(status_code=400, detail=f"Путь не найден на диске: {raw_path}")

    _check_model(payload.model_name)
    settings = get_all_settings()
    chosen_model = payload.model_name.strip() or speech_route.default_choice(settings)
    chosen_lang = payload.language.strip() or settings.get("language", "auto")
    chosen_speakers = min(payload.num_speakers, 20) if payload.num_speakers > 0 else as_int(settings.get("num_speakers"), 0)

    media_files: List[Path] = []
    if target.is_file():
        if target.suffix.lower() not in SUPPORTED_EXTENSIONS:
            raise HTTPException(
                status_code=400,
                detail=f"Формат файла {target.suffix} не поддерживается",
            )
        media_files.append(target)
    elif target.is_dir():
        for p in sorted(target.iterdir()):
            if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS:
                media_files.append(p)
        if not media_files:
            raise HTTPException(
                status_code=400,
                detail="В указанной папке не найдено поддерживаемых видео или аудио файлов",
            )

    # «Копировать файлы в папку программы» (Settings): a copy the app owns, like a page's upload;
    # otherwise the file stays where it is and the recording refers to it
    copy = (settings.get("import_copy") or "false").lower() == "true"
    # A file already in the library by its path is not added again: two recordings of one file, and
    # deleting one «with the file» broke the other
    known = {} if copy else _library_paths()
    created, existing = [], []
    for mf in media_files:
        source_path = mf.resolve()
        same = known.get(os.path.normcase(str(source_path)))
        if same:
            existing.append(same)
            continue
        if copy:
            safe_stem = _UNSAFE_NAME_RE.sub("_", mf.stem).strip()[:120] or "recording"
            dest = UPLOADS_DIR / f"{uuid.uuid4().hex[:8]}_{safe_stem}{mf.suffix.lower()}"
            free = _free_bytes(UPLOADS_DIR)
            size = mf.stat().st_size
            if free >= 0 and free - size < DISK_STOP_BYTES:
                raise HTTPException(status_code=507, detail=f"Недостаточно места на диске для «{mf.name}»: "
                                                            f"нужно {size / 2**30:.1f} ГБ и запас")
            UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
            part = dest.with_suffix(dest.suffix + ".part")
            try:
                shutil.copyfile(source_path, part)
                part.replace(dest)
            except OSError as e:
                part.unlink(missing_ok=True)
                raise HTTPException(status_code=507, detail=f"Не удалось сохранить «{mf.name}»: {e}")
            source_path = dest
        # the file's date now, its metadata's time a moment later (media_date.read_soon): no ffprobe here
        recorded_at = _file_time(mf)
        m = create_meeting(
            title=mf.stem,
            filename=mf.name,
            media_path=str(source_path),
            owns_media=copy,
            language=chosen_lang,
            model_name=chosen_model,
            num_speakers_hint=chosen_speakers,
            source="local",
            recorded_at=recorded_at,
            title_is_default=True,
        )
        _keep_processing(m["id"], payload.processing)
        _queue_or_keep(m["id"], payload.processing)
        created.append(m)

    if created:
        media_date.read_soon()
    if not created and existing:
        raise HTTPException(status_code=409, detail="Этот файл уже есть в медиатеке" if len(existing) == 1
                            else "Эти файлы уже есть в медиатеке")
    return {"created": created, "existing": existing}


def _library_paths() -> Dict[str, int]:
    """normcase(path) of every recording's file -> its id. Made without touching the disk: resolve() opened
    every recording's file, and one on a sleeping or unplugged drive held each import for seconds (the paths
    are stored resolved already)."""
    from app.database import _db_lock, get_connection

    with _db_lock:
        conn = get_connection()
        rows = conn.execute("SELECT id, media_path FROM meetings WHERE media_path != ''").fetchall()
        conn.close()
    out: Dict[str, int] = {}
    for r in rows:
        try:
            out.setdefault(os.path.normcase(os.path.abspath(r["media_path"])), int(r["id"]))
        except (OSError, ValueError):
            continue
    return out

class MeetingTitlePayload(BaseModel):
    title: str

@router.post("/api/meetings/{meeting_id}/title/generate")
def api_generate_title(meeting_id: int) -> Dict[str, Any]:
    """A title made from the transcript by the analysis model (for several recordings at once)."""
    from app.llm import LlmError
    from app.naming import rename_recording_file
    from app.obsidian import refresh_if_exported
    from app.ollama_client import generate_meeting_title

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    from app.analysis_lang import resolve as analysis_lang

    from app.api import in_queue
    from app.transcriber import _cancel_wanted

    lang = analysis_lang(m)  # the language of the recording's analysis, as the title made after a transcription

    def work(stage):  # a job of the queue (one model at a time)
        stage("Название по содержанию...")
        try:
            return generate_meeting_title(m.get("segments") or [], m.get("speakers") or {}, answer_lang=lang)
        except (LlmError, RuntimeError, ValueError) as e:
            if _cancel_wanted(meeting_id):
                raise
            raise HTTPException(status_code=400, detail=str(e)[:300])

    title = in_queue(meeting_id, work, "title")
    update_meeting_fields(meeting_id, title=title[:300], title_is_default=0, title_source="user")  # asked by the user
    rename_recording_file(meeting_id)
    refresh_if_exported(meeting_id)
    return get_meeting(meeting_id)

class CalendarTitlesPayload(BaseModel):
    ids: List[int] = []


@router.post("/api/meetings/title/calendar")
def api_titles_from_calendar(payload: CalendarTitlesPayload) -> Dict[str, Any]:
    """«Назвать по календарю» for many recordings (the titles of old ones, asked by the user): the calendar is read
    once for their span (Outlook is read a day back otherwise). named / missing: the ids given a title / not found."""
    from app import calendar_ics
    from app.naming import rename_recording_file
    from app.obsidian import refresh_if_exported
    from app.transcriber import FINISHED_STATUSES

    found = [m for m in (get_meeting(i) for i in dict.fromkeys(payload.ids[:5000])) if m]
    if not found:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    if not calendar_ics._source() and not any((m.get("calendar_json") or "") not in ("", "{}") for m in found):
        raise HTTPException(status_code=400, detail="Календарь не подключён")
    ats = [a for a in (calendar_ics.recorded_at(m, added=False) for m in found) if a is not None]
    evs = None
    if ats and calendar_ics._source():
        from datetime import timedelta

        try:
            evs = calendar_ics.events_between(min(ats) - timedelta(days=1), max(ats) + timedelta(days=1))
        except RuntimeError as e:
            raise HTTPException(status_code=400, detail=str(e)[:300])
    named: List[int] = []
    missing: List[int] = []
    reasons: Dict[str, int] = {}
    for m in found:
        why: List[str] = []
        if not calendar_ics.title_from_calendar(m["id"], evs=evs, many=True, why=why):
            missing.append(m["id"])
            reason = why[0] if why else "none"
            reasons[reason] = reasons.get(reason, 0) + 1
            print(f"[calendar] meeting {m['id']}: not named by the calendar ({reason}, "
                  f"recorded {m.get('recorded_at') or '-'})", flush=True)
            continue
        named.append(m["id"])
        if m.get("status") in FINISHED_STATUSES:  # a file being processed keeps its name until the processing ends
            rename_recording_file(m["id"])
        refresh_if_exported(m["id"])
    if evs is not None:
        print(f"[calendar] titles by the calendar: {len(named)} of {len(found)}, {len(evs)} events read", flush=True)
    return {"named": named, "missing": missing, "reasons": reasons}


@router.post("/api/meetings/{meeting_id}/title/calendar")
def api_title_from_calendar(meeting_id: int) -> Dict[str, Any]:
    """«Назвать по календарю»: the title of the calendar meeting the recording was made in."""
    from app import calendar_ics
    from app.naming import rename_recording_file
    from app.obsidian import refresh_if_exported
    from app.transcriber import FINISHED_STATUSES

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    if not calendar_ics.title_from_calendar(meeting_id):
        raise HTTPException(status_code=400, detail="Встреча в календаре не найдена")
    if m.get("status") in FINISHED_STATUSES:  # a file being processed keeps its name until the processing ends
        rename_recording_file(meeting_id)
    refresh_if_exported(meeting_id)
    return get_meeting(meeting_id)


@router.patch("/api/meetings/{meeting_id}/title")
def api_rename_meeting(meeting_id: int, payload: MeetingTitlePayload) -> Dict[str, Any]:
    from app.obsidian import refresh_if_exported

    if not get_meeting(meeting_id):  # deleted meanwhile (another window, the cleanup of a mix)
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=400, detail="Название не может быть пустым")
    # A title the user gave is never replaced by one made from the content, nor by the calendar's
    update_meeting_fields(meeting_id, title=title[:300], title_is_default=0, title_source="user")
    from app.naming import rename_recording_file

    rename_recording_file(meeting_id)
    refresh_if_exported(meeting_id)
    return get_meeting(meeting_id)

class UntranscribedPayload(BaseModel):
    ids: List[int] = []


@router.get("/api/untranscribed")
def api_untranscribed() -> Dict[str, Any]:
    """Recordings whose transcription was cancelled and never done (app/untranscribed.py): the dashboard reminds."""
    from app import untranscribed

    return {"items": untranscribed.items()}


@router.post("/api/untranscribed/transcribe")
def api_untranscribed_transcribe(payload: UntranscribedPayload) -> Dict[str, Any]:
    from app import events, untranscribed

    n = untranscribed.transcribe(payload.ids)
    events.publish({"type": "list"})
    return {"queued": n}


@router.post("/api/untranscribed/dismiss")
def api_untranscribed_dismiss(payload: UntranscribedPayload) -> Dict[str, Any]:
    from app import untranscribed

    return {"dismissed": untranscribed.dismiss(payload.ids)}


@router.post("/api/meetings/{meeting_id}/retry")
def api_retry_meeting(meeting_id: int) -> Dict[str, Any]:
    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    from app import url_import

    # the same steps for many at once: app/pending.queue_transcription («Обработать всё»)
    if not m.get("media_path") and url_import.valid_url(m.get("filename") or ""):
        # A download by link that did not finish: downloaded again
        if not url_import.restart(meeting_id, m["filename"]):
            raise HTTPException(status_code=409, detail="Скачивание по ссылке ещё идёт")
        return get_meeting(meeting_id)
    update_meeting_progress(
        meeting_id,
        status="queued",
        progress=0,
        stage_text="Повторная постановка в очередь...",
        error_message="",
    )
    enqueue_meeting_job(meeting_id, manual=True)
    return get_meeting(meeting_id)


class ProcessPendingPayload(BaseModel):
    dry_run: bool = False   # only the counts, for the confirmation
    transcribe: bool = True
    analyse: bool = True
    ids: Optional[List[int]] = None  # only these (the action of one recording's status in the table)


@router.post("/api/library/process-pending")
def api_process_pending(payload: ProcessPendingPayload) -> Dict[str, Any]:
    """«Обработать всё» in «Записи» (app/pending.py): the recordings without a text to recognition, the
    transcribed ones without an analysis to the analysis. dry_run: the counts only."""
    from app import pending

    if payload.dry_run:
        p = pending.plan(payload.ids)
        return {"transcribe": len(p["transcribe"]), "analyse": len(p["analyse"]), "analysis_ready": p["analysis_ready"]}
    return pending.run(transcribe=payload.transcribe, analyse=payload.analyse, ids=payload.ids)

class RelinkPayload(BaseModel):
    path: str = ""      # empty: the Windows file picker asks for it
    force: bool = False  # the length differs from the recording's, and the user said it is the same file


@router.post("/api/meetings/{meeting_id}/relink")
def api_relink_media(meeting_id: int, payload: RelinkPayload) -> Any:
    """«Указать файл…»: the recording's file moved (another folder, another disk); the user shows where it
    is now. Its length must be the recording's (within 2 %), so another file is not put under its text.
    A recording without a transcript goes to the queue."""
    import sys

    from app.audio_utils import get_media_duration

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    raw = payload.path.strip().strip('"')
    if not raw:
        if sys.platform != "win32":
            raise HTTPException(status_code=400, detail="Укажите путь к файлу")
        from app import native_dialog
        from app.paths import MEDIA_EXTENSIONS

        patterns = ";".join(f"*{e}" for e in sorted(MEDIA_EXTENSIONS))
        start = Path(m.get("media_path") or "").parent
        raw = (native_dialog.run(["--mode", "open", "--dir", str(start if start.is_dir() else Path.home()),
                                  "--filter", f"Видео и аудио|{patterns}|Все файлы|*.*", "--title", "Где теперь файл записи?"],
                                 timeout=900) or "").strip()
        if not raw:
            return {"cancelled": True}
    target = Path(raw)
    if not target.is_file():
        raise HTTPException(status_code=400, detail=f"Путь не найден на диске: {raw}")
    if target.suffix.lower() not in SUPPORTED_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"Формат файла {target.suffix} не поддерживается")
    known = float(m.get("duration") or 0)
    if known > 0 and not payload.force:
        try:
            got = float(get_media_duration(target) or 0)
        except Exception:
            got = 0.0
        if got > 0 and abs(got - known) > max(3.0, known * 0.02):
            from fastapi.responses import JSONResponse

            # the path chosen goes back: «use it anyway» sends it again instead of opening the picker twice
            return JSONResponse(status_code=409, content={
                "detail": f"Длина файла {int(got // 60)} мин {int(got % 60)} с, а у записи {int(known // 60)} мин "
                          f"{int(known % 60)} с. Это тот же файл?", "path": str(target)})
    from app.database import relink_media

    relink_media(meeting_id, str(target.resolve()))
    print(f"[relink] meeting {meeting_id}: linked to a file of type {target.suffix.lower() or '-'}", flush=True)  # not its name: a title
    if not m.get("segments") and m.get("status") in ("failed", "cancelled", "cleared"):
        update_meeting_progress(meeting_id, status="queued", progress=0, stage_text="В очереди на распознавание",
                                error_message="")
        enqueue_meeting_job(meeting_id, manual=True)
    elif m.get("status") == "failed":
        update_meeting_progress(meeting_id, status="completed", progress=100, stage_text="", error_message="")
    from app import events

    events.publish({"type": "list"})
    return api_get_meeting(meeting_id)


@router.get("/api/meetings/{meeting_id}/precise-models")
def api_precise_models(meeting_id: int) -> Dict[str, Any]:
    """The models «Все модели» (the precise mode) would run for this recording, the first one leading:
    shown lit in the recognition row before «Расшифровать» is pressed."""
    from app.transcriber import ensemble_models

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Запись не найдена")
    settings = get_all_settings()
    choice = (m.get("language_choice") or m.get("language") or "auto").strip() or "auto"
    heard = (m.get("language") or "").strip()  # the language found by an earlier transcription
    main = m.get("model_name") or ""
    if not main or main in ("merged", "teams"):
        main = speech_route.default_choice(settings)
    if main == speech_route.AUTO:
        main, _ = speech_route.resolve(settings, choice, lambda: heard if heard and heard != "auto" else None)
    lang = choice if choice not in ("auto", "mixed") else (heard if heard not in ("", "auto", "mixed") else None)
    extra = ensemble_models(settings, main, lang, choice == "mixed", (m.get("processing") or {}).get("ensemble_models"))
    return {"models": [main, *extra]}

class MeetingReconfigurePayload(BaseModel):
    model_name: str
    language: str = "auto"
    num_speakers_hint: int = 0
    # What is done to the sound and the text (database.PROCESSING_KEYS); None keeps the recording's
    processing: Optional[Dict[str, bool]] = None
    # «Несколькими моделями и свести»: the models of this recording's precise mode (with processing.ensemble)
    ensemble_models: Optional[List[str]] = None


def _ensemble_models_for(models: List[str], main: str) -> List[str]:
    """The models chosen for the precise mode of one recording: of the catalog, downloaded, at least two;
    the recording's model leads (its speakers are the merge's), else the first one chosen."""
    from app import asr_onnx
    from app.model_manager import WHISPER_CATALOG, format_whisper_model_name, is_whisper_model_installed

    whisper_ids = {x["id"] for x in WHISPER_CATALOG}
    picked = list(dict.fromkeys(str(x).strip() for x in models if str(x).strip()))
    if len(picked) > 8:
        raise HTTPException(status_code=400, detail="Слишком много моделей для сведения")
    for model in picked:
        if not asr_onnx.is_onnx_model(model) and model not in whisper_ids:
            raise HTTPException(status_code=400, detail="Неизвестная модель распознавания")
        installed = asr_onnx.is_installed(model) if asr_onnx.is_onnx_model(model) else is_whisper_model_installed(model)
        if not installed:
            raise HTTPException(status_code=400, detail=f"Модель {format_whisper_model_name(model)} не скачана")
    if len(picked) < 2:
        raise HTTPException(status_code=400, detail="Для сведения выберите хотя бы две модели")
    return [main] + [x for x in picked if x != main] if main in picked else picked

@router.post("/api/meetings/{meeting_id}/reconfigure")
def api_reconfigure_meeting(meeting_id: int, payload: MeetingReconfigurePayload) -> Dict[str, Any]:
    from app.database import update_meeting_fields

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    _check_model(payload.model_name)
    model_name = payload.model_name.strip() or "large-v3-turbo"
    processing: Optional[Dict[str, Any]] = dict(payload.processing) if payload.processing is not None else None
    if processing is not None and processing.get("ensemble") and payload.ensemble_models is not None:
        chosen = _ensemble_models_for(payload.ensemble_models, model_name)
        model_name = chosen[0]  # the one that leads: its speakers go to the merged text
        processing["ensemble_models"] = chosen

    update_meeting_fields(
        meeting_id,
        model_name=model_name,
        language=payload.language.strip() or "auto",
        language_choice=payload.language.strip() or "auto",
        num_speakers_hint=max(0, min(20, int(payload.num_speakers_hint))),
    )
    if payload.processing is not None:
        from app.database import set_meeting_processing

        set_meeting_processing(meeting_id, processing)
    update_meeting_progress(
        meeting_id,
        status="queued",
        progress=0,
        stage_text="Повторная обработка с новыми параметрами...",
        error_message="",
    )
    enqueue_meeting_job(meeting_id, manual=True)
    return get_meeting(meeting_id)

@router.post("/api/meetings/{meeting_id}/queued-settings")
def api_queued_settings(meeting_id: int, payload: MeetingReconfigurePayload) -> Dict[str, Any]:
    """What a recording waiting in the queue is to be transcribed with, changed before its job begins (asked by the
    user: the language, the model, the steps chosen while it waits): stored, not queued again; the job reads them when
    it begins, the steps when it comes to them (app/transcriber.set_queue_step keeps «Итоги» and its row of the queue
    together)."""
    from app.database import meeting_processing, set_meeting_processing
    from app.transcriber import edit_waiting, set_queue_step, transcription_waiting

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    if not transcription_waiting(meeting_id):
        raise HTTPException(status_code=409, detail="Обработка уже началась: параметры меняются только до её начала")
    _check_model(payload.model_name)
    model_name = payload.model_name.strip() or "large-v3-turbo"
    processing: Optional[Dict[str, Any]] = dict(payload.processing) if payload.processing is not None else None
    if processing is not None and processing.get("ensemble") and payload.ensemble_models is not None:
        chosen = _ensemble_models_for(payload.ensemble_models, model_name)
        model_name = chosen[0]
        processing["ensemble_models"] = chosen
    language = payload.language.strip() or "auto"
    # what the text is made with: changed, a part recognized before a pause is recognized again (edit_waiting)
    before = meeting_processing(meeting_id)
    sound_keys = ("denoise", "loudnorm", "leveling", "vad", "ensemble")
    restart = (model_name != (m.get("model_name") or "")
               or language != ((m.get("language_choice") or m.get("language") or "auto").strip() or "auto")
               or (processing is not None and any(bool(processing.get(k, before.get(k))) != bool(before.get(k)) for k in sound_keys)))

    def write() -> None:
        update_meeting_fields(meeting_id, model_name=model_name, language=language, language_choice=language,
                              num_speakers_hint=max(0, min(20, int(payload.num_speakers_hint))))
        if processing is not None:
            set_meeting_processing(meeting_id, processing)

    if not edit_waiting(meeting_id, write, restart):
        raise HTTPException(status_code=409, detail="Обработка уже началась: параметры меняются только до её начала")
    if processing is not None:
        set_queue_step(meeting_id, "summary", bool(processing.get("summary", True)))
    return get_meeting(meeting_id)


class TranscriptVersionPayload(BaseModel):
    model: str


@router.post("/api/meetings/{meeting_id}/transcript-version")
def api_switch_transcript_version(meeting_id: int, payload: TranscriptVersionPayload) -> Dict[str, Any]:
    """Shows the transcript another model made (the dropdown above the text); the one shown is kept."""
    from app.database import switch_transcript_version

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    if not switch_transcript_version(meeting_id, payload.model.strip()):
        raise HTTPException(status_code=404, detail="Этой моделью запись ещё не расшифрована")
    return get_meeting(meeting_id)


@router.get("/api/meetings/{meeting_id}/transcript-versions/{model}")
def api_read_transcript_version(meeting_id: int, model: str) -> Dict[str, Any]:
    """One stored version to read, nothing changed: while the recording is processed by its other
    models the versions made already can be looked at (the page shows them read-only)."""
    from app.database import read_transcript_version

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    data = read_transcript_version(meeting_id, model)
    if data is None:
        raise HTTPException(status_code=404, detail="Этой моделью запись ещё не расшифрована")
    return {"model": model, "segments": data.get("segments") or [], "speakers": data.get("speakers") or {},
            "language": data.get("language") or "", "at": data.get("at") or ""}


@router.delete("/api/meetings/{meeting_id}/transcript-versions/{model}")
def api_delete_transcript_version(meeting_id: int, model: str) -> Dict[str, Any]:
    """Deletes one model's transcript; the texts of the other models stay."""
    from app.database import delete_transcript_version

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    if not delete_transcript_version(meeting_id, model):
        raise HTTPException(status_code=404, detail="Этой моделью запись ещё не расшифрована")
    return get_meeting(meeting_id)


@router.post("/api/meetings/{meeting_id}/merge-transcripts")
def api_merge_transcripts(meeting_id: int) -> Dict[str, Any]:
    """One transcript from the transcripts of every model (app/transcript_merge.py), in the background."""
    from app.database import all_transcripts
    from app.transcript_merge import MERGED
    from app.transcriber import enqueue_merge_job

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    if len([m for m in all_transcripts(meeting_id) if m != MERGED]) < 2:
        raise HTTPException(status_code=400, detail="Для сведения нужны расшифровки хотя бы двух моделей")
    if not enqueue_merge_job(meeting_id):
        raise HTTPException(status_code=409, detail="Запись уже обрабатывается. Дождитесь окончания или отмените обработку.")
    return get_meeting(meeting_id)


@router.post("/api/meetings/{meeting_id}/cancel")
def api_cancel_meeting(meeting_id: int) -> Dict[str, Any]:
    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    from app import url_import
    from app.transcriber import cancel_waiting

    if cancel_waiting(meeting_id):  # still waiting for its turn: out of the queue at once
        return get_meeting(meeting_id)
    if not request_cancel(meeting_id) and not url_import.cancel(meeting_id):
        raise HTTPException(status_code=409, detail="Запись сейчас не обрабатывается")
    update_meeting_progress(meeting_id, stage_text="Отмена обработки...")
    return get_meeting(meeting_id)

@router.post("/api/meetings/{meeting_id}/reveal")
def api_reveal_meeting_file(meeting_id: int) -> Dict[str, Any]:
    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")

    # an empty path is the current folder: only a file that exists is shown
    found = [Path(x) for x in (m.get("media_path"), m.get("audio_path")) if x and Path(x).is_file()]
    if not found:
        raise HTTPException(status_code=404, detail="Файл не найден на диске")
    target = found[0]

    try:
        from app.paths import reveal_in_explorer

        reveal_in_explorer(target.resolve())
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    return {"ok": True}

@router.delete("/api/meetings/{meeting_id}")
def api_delete_meeting(meeting_id: int, with_source: bool = False, with_exports: bool = False,
                       with_note: bool = False) -> Dict[str, Any]:
    from app.api.recording import MIX_DELETE_LATER, delete_when_mixed
    from app.transcriber import cancel_waiting

    # A stopped recording whose tracks are being mixed: deleted now when its mix only waits for the end of a
    # meeting, as soon as the mix is over when it runs (reported by the user: «ещё сводятся» for two minutes
    # of waiting). Asked before the queue: the mix queues the recording as it ends.
    mixed = delete_when_mixed(meeting_id, {"with_source": with_source, "with_exports": with_exports, "with_note": with_note})
    if mixed == "deleted":
        return {"ok": True}
    if mixed == "later":
        return {"ok": True, "later": True, "detail": MIX_DELETE_LATER}
    if is_job_active(meeting_id) and not cancel_waiting(meeting_id):  # a waiting one goes at once
        request_cancel(meeting_id)
        raise HTTPException(status_code=409, detail="Запись обрабатывается: обработка отменяется, удалите её через несколько секунд.")
    from app import url_import

    url_import.drop(meeting_id)  # a download of it stops and its file is removed
    ok = delete_meeting(meeting_id, with_source=with_source, with_exports=with_exports, with_note=with_note)
    if not ok:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return {"ok": True}

# --- Speaker Renaming & Segment Editing ---
class SpeakerUpdatePayload(BaseModel):
    speaker_id: str
    name: str
    color: Optional[str] = None
    dismiss_suggestion: bool = False  # "not this person": the suggestion of a known voice is dropped

@router.patch("/api/meetings/{meeting_id}/speakers")
def api_update_speaker(meeting_id: int, payload: SpeakerUpdatePayload) -> Dict[str, Any]:
    _ensure_not_transcribing(meeting_id)
    if not _SPEAKER_ID_RE.match(payload.speaker_id):
        raise HTTPException(status_code=400, detail="Некорректный идентификатор участника")
    if payload.color and not _COLOR_RE.match(payload.color):
        raise HTTPException(status_code=400, detail="Цвет должен быть в формате #RRGGBB")
    m = set_speaker(meeting_id, payload.speaker_id, payload.name, payload.color, payload.dismiss_suggestion)
    if m is None:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return m


def set_speaker(meeting_id: int, speaker_id: str, new_name: str, color: Optional[str] = None,
                dismiss_suggestion: bool = False) -> Optional[Dict[str, Any]]:
    """A speaker of a recording renamed (or recoloured): its tasks and the analysis follow, the voice teaches its
    profile. The recording read anew; None when there is none. Checked by the caller (ids, a running job)."""
    name = new_name.strip()[:120]
    learned: List[Any] = []  # the voice to teach its profile, after the change (it uses the database)
    renamed: List[str] = []  # the former name, for the tasks of the recording

    def change(m: Dict[str, Any]) -> tuple:
        speakers = m.get("speakers") or {}
        if speaker_id not in speakers:
            speakers[speaker_id] = {
                "id": speaker_id,
                "name": name or speaker_id,
                "color": color or "#6366f1",
                "sample_start": 0.0,
                "sample_end": 5.0,
            }
        else:
            spk = speakers[speaker_id]
            old_name = spk.get("name") or ""
            spk["name"] = name or speaker_id
            if color:
                spk["color"] = color
            if name and name != old_name:
                renamed.append(old_name)
                learned.append(spk.get("embedding"))
                spk.pop("voice_profile", None)
            if dismiss_suggestion or (name and name != old_name):
                spk.pop("voice_suggest", None)
        m["speakers"] = speakers
        return ("speakers",)

    m = edit_meeting(meeting_id, change)
    if m is None:
        return None
    if renamed:
        from app import commitments

        commitments.rename_person(meeting_id, renamed[0], name)  # its tasks take the new name
        try:  # and the analysis names them anew (asked by the user: a fixed typo stayed in the summary)
            from app.people import rename_in_analysis

            if rename_in_analysis(meeting_id, renamed[0], name, speaker_renamed=True):
                m = get_meeting(meeting_id) or m
        except Exception:
            traceback.print_exc()
    if learned:
        # Naming a voice teaches its profile: later recordings get the name automatically
        from app.voice_profiles import learn

        try:
            learn(name, learned[0])
        except Exception:
            traceback.print_exc()
    return m
