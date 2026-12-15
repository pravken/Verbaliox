import asyncio
import hmac
import json
import os
import re
import secrets
import shutil
import sys
import threading
import traceback
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from app import __version__
from app import speech_route
from app.paths import APP_DIR as BASE_DIR, MEDIA_EXTENSIONS, SESSION_TOKEN_FILE, UPLOADS_DIR, recordings_dir
from app.settings_schema import as_int
from app.database import (
    create_meeting,
    get_all_settings,
    get_meeting,
    init_db,
    list_meetings,
    save_meeting_results,  # noqa: F401 - reached as app.main.save_meeting_results
    update_meeting_progress,
    update_settings,
)
from app.export_build import EXPORT_VARIANTS, default_export_dir
from app.transcriber import (
    enqueue_meeting_job,
    is_job_active,
)

_SPEAKER_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{1,40}$")
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _ensure_not_transcribing(meeting_id: int) -> None:
    """Edits of the transcript would be overwritten by a recognition job that is queued or running."""
    from app.transcriber import is_transcribing

    if is_transcribing(meeting_id):
        raise HTTPException(status_code=409, detail="Запись распознаётся — правки станут доступны после окончания")


def _ensure_not_processing(meeting_id: int) -> None:
    from app import app_status
    from app.transcriber import waits_for_window

    if waits_for_window(meeting_id):  # the automatic transcription queued: not begun, it waits for its time
        raise HTTPException(status_code=409, detail="Запись ждёт «Фоновой обработки» в очереди: нажмите «Начать сейчас» "
                                                    "или отмените обработку.")
    if is_job_active(meeting_id) or meeting_id in app_status.mixing:
        raise HTTPException(status_code=409, detail="Запись уже обрабатывается. Дождитесь окончания или отмените обработку.")

STATIC_DIR = BASE_DIR / "static"
STATIC_DIR.mkdir(parents=True, exist_ok=True)

SUPPORTED_EXTENSIONS = MEDIA_EXTENSIONS

# --- Local session security ---
# The server only listens on localhost, but any web page open in a browser can still send
# requests to 127.0.0.1. Every launch therefore gets a random session token: the desktop
# window gets it from the launcher (POST /api/session), a browser through a one-time /?boot=...
# address; it comes back as an HttpOnly SameSite=Strict cookie, and every
# other request without that cookie is rejected. Requests with a foreign Host header
# (DNS rebinding) are rejected as well, and so are requests other pages send (_foreign_page):
# the cookie is sent along from any port of 127.0.0.1.
SESSION_COOKIE = "vs_session"


def _cookie_name(request: Request) -> str:
    # Browsers share cookies between ports of one host, so two instances (or another local app)
    # on 127.0.0.1 would overwrite each other's session cookie without the port in its name.
    return f"{SESSION_COOKIE}_{request.url.port or 80}"
SESSION_TOKEN = os.environ.get("VERBALIOX_TOKEN") or secrets.token_urlsafe(32)
SESSION_TOKEN_FILE.write_text(SESSION_TOKEN, encoding="utf-8")
try:  # readable by this user only (on Windows the data folder in the profile already is)
    os.chmod(SESSION_TOKEN_FILE, 0o600)
except OSError:
    pass

_ALLOWED_HOSTS = {"127.0.0.1", "localhost", "[::1]"} | {
    h.strip().lower() for h in os.environ.get("VERBALIOX_ALLOWED_HOSTS", "").split(",") if h.strip()
}
_PUBLIC_PREFIXES = ("/static/",)

_LOCKED_PAGE = """<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Verbaliox</title>
<style>#msg{animation:show 0s 1.5s forwards;visibility:hidden}@keyframes show{to{visibility:visible}}</style></head>
<body style="font-family:Segoe UI,sans-serif;background:#141416;color:#f5f5f7;padding:48px">
<div id="msg"><h2>Verbaliox</h2>
<p>Откройте программу через Verbaliox.exe или start.bat — эта страница доступна только из окна приложения.</p>
<p style="color:#98989d">Open the app via Verbaliox.exe or start.bat — this page is only available from the app window.</p></div>
<script>
// In the app window: the window hands over the session token, which is sent in a request body
// (an address with the token would stay in the window's history). The message above shows only if
// that does not work within a moment. One try per window session: a server that refuses the token
// (another Windows user's) must not make the page reload forever.
let tried = false;
async function signIn() {
  if (tried) return;
  tried = true;
  try {
    if (sessionStorage.getItem('vs_relocked')) return;
    const token = await window.pywebview.api.session_token();
    if (!token) return;
    const res = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
    if (res.ok) { sessionStorage.setItem('vs_relocked', '1'); location.replace('/'); }
  } catch (e) {}
}
window.addEventListener('pywebviewready', signIn);
if (window.pywebview && window.pywebview.api) signIn();
</script>
</body></html>"""


def _host_allowed(host_header: str) -> bool:
    host = (host_header or "").strip().lower()
    if host.startswith("["):
        host = host.split("]")[0] + "]"
    else:
        host = host.split(":")[0]
    return host in _ALLOWED_HOSTS


def _foreign_page(request: Request) -> bool:
    """A request sent by another page of the browser. The cookie alone does not tell: for the browser
    every port of 127.0.0.1 is the same site, so a page of another local program (a dev server, a
    notebook) gets the session cookie sent along. Browsers say who sent a request in Sec-Fetch-Site
    (and Origin); requests without both (not from a browser page) still need the cookie."""
    site = (request.headers.get("sec-fetch-site") or "").lower()
    if site:
        return site not in ("same-origin", "none")
    origin = request.headers.get("origin")
    if origin is None:
        return False
    return origin.rstrip("/").lower() != f"{request.url.scheme}://{request.headers.get('host', '')}".lower()


def _token_valid(value: Optional[str]) -> bool:
    return bool(value) and hmac.compare_digest(value, SESSION_TOKEN)


# The browser (when the window cannot open) signs in through a one-time address /?boot=<nonce>: the
# launcher asks for a nonce with the token (POST /api/session/boot) and opens that. The long-lived
# token never stands in an address, which the browser keeps in its history; a nonce left there is
# spent at once and dies within a minute anyway.
BOOT_TTL_SEC = 60.0
_boot_nonces: Dict[str, float] = {}


def issue_boot_nonce() -> str:
    import time as _time

    now = _time.monotonic()
    for k in [k for k, until in _boot_nonces.items() if until < now]:
        _boot_nonces.pop(k, None)
    while len(_boot_nonces) >= 20:  # a burst of launches: the oldest go
        _boot_nonces.pop(next(iter(_boot_nonces)))
    nonce = secrets.token_urlsafe(24)
    _boot_nonces[nonce] = now + BOOT_TTL_SEC
    return nonce


def _boot_nonce_valid(value: Optional[str]) -> bool:
    """Spends the nonce: valid once, within BOOT_TTL_SEC."""
    import time as _time

    until = _boot_nonces.pop(value or "", None)
    return until is not None and _time.monotonic() <= until


def _is_proactor_connection_reset(context: Dict[str, Any]) -> bool:
    return isinstance(context.get("exception"), ConnectionResetError) and "_call_connection_lost" in repr(
        context.get("handle") or context.get("message") or ""
    )


def _quiet_windows_connection_resets() -> None:
    """
    On Windows, when the browser drops a keep-alive or SSE connection, asyncio's Proactor loop logs
    "Exception in callback _ProactorBasePipeTransport._call_connection_lost ... [WinError 10054]".
    The socket is already gone and nothing is lost, so only that exact case is silenced.
    """
    if sys.platform != "win32":
        return
    loop = asyncio.get_running_loop()
    previous = loop.get_exception_handler()

    def handler(loop: asyncio.AbstractEventLoop, context: Dict[str, Any]) -> None:
        if _is_proactor_connection_reset(context):
            return
        if previous:
            previous(loop, context)
        else:
            loop.default_exception_handler(context)

    loop.set_exception_handler(handler)


# Jobs a restart takes up again; "queued" had not begun, the others were broken off while they ran
RESUME_STATES = {"queued", "extracting_audio", "transcribing", "diarizing", "summarizing"}
MAX_INTERRUPTED_RUNS = 2
INTERRUPTED_KEY = "interrupted_job_runs"
INTERRUPTED_TEXT = "Обработка дважды прервалась вместе с программой — возможно, файл повреждён. Нажмите «Повторить»"
CLEAN_EXIT_KEY = "clean_exit"  # "1" when the program ended by itself (quit, Windows shutting down): no crash to count


def _interrupted_to_resume(meetings: List[Dict[str, Any]]) -> set:
    """The recordings a start queues again. A recording whose processing was broken off by the end of the
    program is counted (kept in the settings): a file that makes the program itself crash was queued at
    every start and crashed it again, for good. After MAX_INTERRUPTED_RUNS such ends in a row it is marked
    failed instead; «Повторить» starts it again (counted afresh: the count is kept only while it runs)."""
    from app.database import update_settings

    try:
        counts = json.loads(get_all_settings().get(INTERRUPTED_KEY) or "{}")
        counts = counts if isinstance(counts, dict) else {}
    except ValueError:
        counts = {}
    # an end by quitting or by Windows shutting down is no crash (found in review: two evenings of switching the
    # computer off marked a long recording «файл повреждён»): only a start after an end without that mark counts
    clean = get_all_settings().get(CLEAN_EXIT_KEY) == "1"
    resume, kept = set(), {}
    for m in meetings:
        if m.get("status") not in RESUME_STATES:
            continue
        mid = int(m["id"])
        if m.get("status") == "summarizing" and m.get("has_transcript"):
            # The analysis runs once the transcript is saved (or as a job of its own on a finished recording):
            # queued again as a transcription, it recognized the whole recording anew and replaced the corrections
            # made in it, or failed for good when its sound was deleted (found in review). The transcript stays;
            # an analysis without results is done again by app/meeting_guard.py, as one that waited for a meeting
            # an analysis asked as a job of its own keeps the status the recording had before it (a cancelled
            # transcription with part of its text stays «cancelled»: read as finished, its sound was deleted by the
            # retention setting and the transcription could never be finished — found in a review)
            back = _status_before_side_job(mid)
            update_meeting_progress(mid, status=back, progress=100, stage_text="Задача прервана перезапуском")
            if back == "completed" and not m.get("has_summary"):
                try:
                    from app import meeting_guard

                    if not meeting_guard.skipped(mid):  # not one the user cancelled in the queue
                        meeting_guard.defer(mid)
                except Exception:
                    traceback.print_exc()
            continue
        n = counts.get(str(mid))
        n = n if isinstance(n, int) else 0
        if m.get("status") != "queued" and not clean:  # it was running when the program crashed
            n += 1
        if n >= MAX_INTERRUPTED_RUNS:
            print(f"[resume] meeting {mid}: processing ended with the program {n} times, not queued again", flush=True)
            update_meeting_progress(mid, status="failed", progress=0, stage_text="", error_message=INTERRUPTED_TEXT)
            continue
        resume.add(mid)
        if n:
            kept[str(mid)] = n
    try:
        update_settings({INTERRUPTED_KEY: json.dumps(kept), CLEAN_EXIT_KEY: "0"})  # until this run ends by itself
    except Exception:
        traceback.print_exc()
    return resume


def _status_before_side_job(meeting_id: int) -> str:
    """The status a dub, translation, cut or subtitles job cut off by a crash gives back: the one the recording had
    before it (app/transcriber._status_to_return). Set «completed» unasked, a cancelled or not yet transcribed
    recording looked finished, and the retention setting deleted its sound (found in an audit)."""
    from app.database import get_meeting
    from app.transcriber import FINISHED_STATUSES

    back = str((get_meeting(meeting_id) or {}).get("return_status") or "")
    return back if back in FINISHED_STATUSES else "completed"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _quiet_windows_connection_resets()
    init_db()
    from app.database import retry_pending_deletes

    try:
        retry_pending_deletes()  # files that were open when their recording was deleted
    except Exception:
        traceback.print_exc()
    from app import idle_unload

    try:
        recover_orphan_recordings()
    except Exception:
        traceback.print_exc()
    threading.Thread(target=_retention_loop, daemon=True, name="retention").start()
    from app.api.recording import watchdog_loop

    threading.Thread(target=watchdog_loop, daemon=True, name="record_watchdog").start()
    from app import brief_notice, updater

    brief_notice.start()
    from app import worktime

    worktime.start()
    threading.Thread(target=updater.notice_loop, daemon=True, name="update_notice").start()
    try:
        from app.model_manager import remove_retired_models

        remove_retired_models()
    except Exception:
        traceback.print_exc()

    try:
        from app import ffmpeg_manager

        ffmpeg_manager.ensure_on_start()  # none yet (first start): fetched without a visit to the settings
    except Exception:
        traceback.print_exc()
    idle_unload.start()
    try:
        from app import mem_reserve

        mem_reserve.start()  # the memory left to the system (Settings → General)
    except Exception:
        traceback.print_exc()
    from app import onnx_gpu

    onnx_gpu.maybe_install_on_start()
    from app import semantic

    semantic.start_indexer()
    from app import call_watch

    call_watch.start()
    from app import meeting_guard

    meeting_guard.start()  # the analysis waits for the end of a meeting
    from app import work_modes

    work_modes.start()  # the work mode in force: by hand, by schedule, by meeting
    from app import watch_folder

    watch_folder.start()
    from app import media_date

    media_date.start()  # older imports: the date in their metadata, once, in the background
    # Resume recordings that were interrupted mid-processing
    meetings = list_meetings()
    resume_ids = _interrupted_to_resume(meetings)
    for m in meetings:
        if m.get("status") in RESUME_STATES:
            if int(m["id"]) in resume_ids:
                enqueue_meeting_job(int(m["id"]))
        elif m.get("status") == "dubbing":
            # A dub interrupted by a restart is simply dropped; the transcript itself is complete
            update_meeting_progress(int(m["id"]), status=_status_before_side_job(int(m["id"])), progress=100,
                                    stage_text="Дубляж прерван перезапуском")
        elif m.get("status") == "downloading":
            update_meeting_progress(int(m["id"]), status="failed", progress=0, stage_text="",
                                    error_message="Скачивание по ссылке прервано перезапуском — нажмите «Повторить»")
        elif m.get("status") == "mixing" and int(m["id"]) not in _mixing_now():
            # (one in app_status.mixing was made just now from a recovered recording: its mix is running)
            from pathlib import Path as _P

            if m.get("media_path") and _P(m["media_path"]).is_file():
                # the mix had ended and its file was registered: it only was not queued yet
                update_meeting_progress(int(m["id"]), status="queued", progress=0, stage_text="В очереди на распознавание")
                enqueue_meeting_job(int(m["id"]))
            else:
                # A recording being mixed when the app closed: its parts were recovered above, each as a
                # recording; this placeholder without a file goes
                from app.database import delete_meeting

                delete_meeting(int(m["id"]))
        elif m.get("status") in ("translating", "rendering", "merging", "splitting"):
            # Partial translations are kept and can be completed with "Update translation"
            update_meeting_progress(int(m["id"]), status=_status_before_side_job(int(m["id"])), progress=100,
                                    stage_text="Задача прервана перезапуском")
    yield
    # the server stops by itself (the window's process ends with os._exit after run.py _stop_work, which marks
    # the clean end; this covers a server started on its own): the next start counts no crash
    try:
        from app.database import update_settings

        update_settings({CLEAN_EXIT_KEY: "1"})
    except Exception:
        traceback.print_exc()


from fastapi.exceptions import RequestValidationError  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402


class PageJSONResponse(JSONResponse):
    """Every answer of the API, without the participants' voice prints (192 numbers each): the page never
    uses them, and a recording's every reading and edit sent them along. The server reads them itself."""

    def render(self, content: Any) -> bytes:
        if isinstance(content, dict) and isinstance(content.get("speakers"), dict):
            content = {**content, "speakers": {k: ({f: x for f, x in v.items() if f != "embedding"} if isinstance(v, dict) else v)
                                               for k, v in content["speakers"].items()}}
        return super().render(content)


app = FastAPI(
    default_response_class=PageJSONResponse,
    title="Verbaliox",
    version=__version__,
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


@app.exception_handler(RequestValidationError)
async def _invalid_request(request: Request, exc: RequestValidationError):
    """FastAPI's 422 without the values sent: Infinity or NaN in them made the answer itself fail (500)."""
    from fastapi.responses import JSONResponse

    return JSONResponse(status_code=422, content={"detail": [
        {"loc": list(e.get("loc", ())), "msg": str(e.get("msg", "")), "type": str(e.get("type", ""))} for e in exc.errors()]})


@app.exception_handler(OverflowError)
async def _number_out_of_range(request: Request, exc: OverflowError):
    """A number too large for the database (an id of 20 digits, Infinity in JSON): the request is wrong,
    not the server."""
    from fastapi.responses import JSONResponse

    return JSONResponse(status_code=400, content={"detail": "Число вне допустимого диапазона"})


@app.middleware("http")
async def local_session_guard(request: Request, call_next):
    if not _host_allowed(request.headers.get("host", "")):
        return Response("Forbidden host", status_code=403)

    path = request.url.path
    if not path.startswith(_PUBLIC_PREFIXES) and _foreign_page(request):
        return Response('{"detail":"Forbidden origin"}', status_code=403, media_type="application/json")
    if path == "/api/session/probe" and request.method == "GET":
        # The launcher asks whether this server is its own (run.py probe_server) without sending the token
        from app.paths import session_proof

        nonce = request.query_params.get("n") or ""
        if not 16 <= len(nonce) <= 128:
            return Response('{"detail":"Bad request"}', status_code=400, media_type="application/json")
        port = (request.scope.get("server") or ("", 0))[1] or 0
        import json as _json

        return Response(_json.dumps({"proof": session_proof(SESSION_TOKEN, nonce, port)}), media_type="application/json",
                        headers={"Cache-Control": "no-store"})
    if path in ("/api/session", "/api/session/boot") and request.method == "POST":
        # The app window signs in without the token in an address (see _LOCKED_PAGE); the launcher
        # trades it for a one-time browser address (issue_boot_nonce)
        try:
            token = (await request.json()).get("token")
        except Exception:
            token = None
        if not isinstance(token, str) or not _token_valid(token):
            return Response('{"detail":"Unauthorized"}', status_code=401, media_type="application/json")
        if path == "/api/session/boot":
            import json as _json

            return Response(_json.dumps({"boot": issue_boot_nonce()}), media_type="application/json",
                            headers={"Cache-Control": "no-store"})
        resp = Response(status_code=204)
        resp.set_cookie(_cookie_name(request), SESSION_TOKEN, httponly=True, samesite="strict", path="/")
        return resp
    if path == "/":
        # ?token= stays for the launcher's check that the server is ours (probe_server, no browser) and
        # for tests; the app opens a browser only with ?boot=
        query_token = request.query_params.get("token")
        boot = request.query_params.get("boot")
        if _token_valid(query_token) or (boot is not None and _boot_nonce_valid(boot)):
            resp = RedirectResponse("/", status_code=303)
            resp.set_cookie(_cookie_name(request), SESSION_TOKEN, httponly=True, samesite="strict", path="/")
            return resp
        if boot is not None:  # spent or expired: the address is cleaned all the same
            return RedirectResponse("/", status_code=303)
        if not _token_valid(request.cookies.get(_cookie_name(request))):
            return HTMLResponse(_LOCKED_PAGE, status_code=401)
        return await call_next(request)

    if path.startswith(_PUBLIC_PREFIXES):
        resp = await call_next(request)
        # Revalidate (ETag) so an updated page script/styles.css is never served from a stale cache
        resp.headers.setdefault("Cache-Control", "no-cache")
        return resp

    if not _token_valid(request.cookies.get(_cookie_name(request))):
        return Response('{"detail":"Unauthorized"}', status_code=401, media_type="application/json")
    return await call_next(request)


SLOW_REQUEST_SEC = 3.0


@app.middleware("http")
async def slow_request_log(request: Request, call_next):
    """A request answered after SLOW_REQUEST_SEC goes to the log (the window seemed to hang): what it
    was and how long it took, so a report of a freeze can be traced."""
    import time as _time

    t0 = _time.perf_counter()
    response = await call_next(request)
    took = _time.perf_counter() - t0
    if took >= SLOW_REQUEST_SEC and request.url.path.startswith("/api/"):
        print(f"[slow] {request.method} {request.url.path} {took:.1f} s", flush=True)
    return response


@app.middleware("http")
async def security_headers(request: Request, call_next):
    """Registered last, so it wraps the others: every answer (the sign-in page, a refusal, the API, a
    file) is never read as another type than it says, nor shown inside a frame of another page."""
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/", response_class=HTMLResponse)
def index() -> HTMLResponse:
    index_file = STATIC_DIR / "index.html"
    if not index_file.exists():
        return HTMLResponse("<h1>UI loading...</h1>")
    from app.page import render

    return HTMLResponse(
        render(STATIC_DIR),  # index.html with static/parts/*.html in place
        headers={
            "Cache-Control": "no-store, no-cache, must-revalidate",
            # Everything is served locally; the page may only talk to this server.
            "Content-Security-Policy": (
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                "img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; "
                "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
            ),
        },
    )


def api_get_meeting(meeting_id: int) -> Dict[str, Any]:
    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    path = m.get("media_path") or ""
    # The file was moved or its disk is not there: the page offers «Указать файл…»
    missing = bool(path) and not m.get("media_removed") and m.get("status") != "mixing" and not Path(path).is_file()
    from app.analysis_lang import resolve as analysis_lang
    from app.transcriber import is_transcribing

    # a recognition queued or running: the page offers «Кто был на встрече» instead of renaming (it is refused);
    # the language the next analysis is made in: the «Язык» chip of «Анализ» shows it until an overview is made
    return {**m, "media_missing": missing, "transcribing": is_transcribing(meeting_id), "analysis_lang_next": analysis_lang(m)}


def _recordings_dir() -> Path:
    return recordings_dir(get_all_settings().get("recordings_dir") or "")


def _recording_folder() -> Path:
    """Where a new studio recording goes: the recordings folder, or today's folder in it."""
    from datetime import datetime

    from app.naming import in_date_folder

    return in_date_folder(_recordings_dir(), datetime.now())


# Recording stops by itself below this much free space, so the file and the database stay intact
DISK_STOP_BYTES = 300 * 1024 * 1024
DISK_WARN_BYTES = 2 * 1024 * 1024 * 1024


def _free_bytes(path: Path) -> int:
    try:
        return shutil.disk_usage(str(path)).free
    except OSError:
        return -1


def disk_state() -> Dict[str, Any]:
    """Free space where recordings are written (the recordings folder and the data folder, which
    holds the system-audio capture)."""
    rec, data = _recordings_dir(), UPLOADS_DIR
    free = [b for b in (_free_bytes(rec), _free_bytes(data)) if b >= 0]
    low = min(free) if free else -1
    return {"free_bytes": low, "recordings_dir": str(rec), "warn_bytes": DISK_WARN_BYTES,
            "stop_bytes": DISK_STOP_BYTES, "low": 0 <= low < DISK_WARN_BYTES, "critical": 0 <= low < DISK_STOP_BYTES}


def _local_time(ts: float) -> str:
    from datetime import datetime

    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")


def _file_time(path: Path) -> str:
    """When a media file was made: the modification time survives copying, the creation time does not."""
    try:
        return _local_time(path.stat().st_mtime)
    except OSError:
        return ""


def _skip_args(seconds: float) -> List[str]:
    """Input seeking: the first `seconds` of a source are left out (the system audio began before the
    page's recording; mixed as they were, voices heard in both came twice, one late)."""
    return ["-ss", f"{seconds:.3f}"] if seconds >= 0.02 else []


def screen_mix_command(ffmpeg: str, screen: Path, audio: List[Path], dest: Path,
                       system_skip: float = 0.0) -> List[str]:
    """The picture recorded by the app with the sound of the page (microphone) and/or the system:
    the video is copied as recorded, the sound sources are mixed into one AAC track. system_skip:
    how much earlier the system audio (the last of `audio` when there are two) began than the page."""
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(screen)]
    for i, a in enumerate(audio):
        cmd += [*(_skip_args(system_skip) if len(audio) == 2 and i == 1 else []), "-i", str(a)]
    if not audio:
        maps = ["-map", "0:v"]
    elif len(audio) == 1:
        maps = ["-map", "0:v", "-map", "1:a"]
    else:
        maps = ["-filter_complex", "[1:a][2:a]amix=inputs=2:duration=longest:normalize=0[a]", "-map", "0:v", "-map", "[a]"]
    return cmd + maps + ["-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(dest)]


def _part_target(part: Path, title: str) -> Path:
    """Where a recording part is kept as a file of its own (".page_x.webm.part" -> ".webm")."""
    name = part.name[:-5] if part.name.endswith(".part") else part.name
    ext = Path(name).suffix or ".bin"
    safe = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", title)[:100]
    return _recording_folder() / f"{uuid.uuid4().hex[:8]}_{safe}{ext}"


def _queue_file(title: str, dest: Path, has_video: Optional[bool]) -> Dict[str, Any]:
    settings = get_all_settings()
    m = create_meeting(
        title=title[:300], filename=dest.name, media_path=str(dest),
        language=settings.get("language", "auto"),
        model_name=speech_route.default_choice(settings),
        num_speakers_hint=as_int(settings.get("num_speakers"), 0),
        source="recording", owns_media=True, title_is_default=True, has_video=has_video,
    )
    from app.naming import rename_recording_file

    rename_recording_file(m["id"])
    enqueue_meeting_job(m["id"])
    return get_meeting(m["id"]) or m


def _mixing_now() -> set:
    from app import app_status

    return app_status.mixing


def _salvage_parts(title: str, parts: List[Tuple[Path, Optional[bool]]], notes: str = "") -> Dict[str, Any]:
    """The parts of a recording could not be joined: each one is kept as a recording of its own,
    so nothing that was recorded is lost."""
    created = []
    for part, has_video in parts:
        if not part.is_file() or part.stat().st_size == 0:
            continue
        dest = _part_target(part, title)
        shutil.move(str(part), str(dest))
        created.append(_queue_file(title, dest, has_video))
        if notes.strip():
            from app.database import update_meeting_fields

            update_meeting_fields(created[-1]["id"], user_notes=notes[:50000])
    if not created:
        raise HTTPException(status_code=500, detail="Не удалось свести запись, и её части пусты")
    return {"created": created, "salvaged": True}


def _retention_loop() -> None:
    """Privacy setting "keep the sound N days": checked at start and every six hours."""
    import time as _time

    from app.database import expired_media_ids, remove_media

    while True:
        try:
            days = int(get_all_settings().get("media_retention_days") or 0)
            for mid in expired_media_ids(days):
                if not is_job_active(mid):
                    remove_media(mid)
        except Exception:
            traceback.print_exc()
        try:  # 16 kHz WAVs of recordings processed by older versions (see transcriber._drop_work_audio)
            from app.transcriber import drop_old_work_audio

            drop_old_work_audio()
        except Exception:
            traceback.print_exc()
        _time.sleep(6 * 3600)


def recover_orphan_recordings() -> int:
    """At start: parts of recordings that were never finished (the app closed or crashed while
    recording) become recordings, instead of staying hidden in the folders."""
    found: List[Tuple[Path, Optional[bool]]] = []
    # Recordings the watchdog kept a file for (app/api/recording.py): their parts paired, one recording
    # with its notes; only the parts left over are recovered one by one below
    try:
        from app.api.recording import recover_sessions

        used = {str(p) for p in recover_sessions()}
    except Exception:
        traceback.print_exc()
        used = set()
    try:
        rec = _recordings_dir()
        # what finishing a recording made for its mix (the cleaned microphone, the lined-up system sound):
        # left by a crash during the mix, the recorded parts themselves are recovered below
        for left in [*rec.glob(".page_*.part.mic.wav"), *rec.glob(".page_*.part.sys.wav"), *rec.glob(".page_*.part.voice.wav")]:
            left.unlink(missing_ok=True)
        found += [(p, None) for p in rec.glob(".page_*.webm.part")]
        found += [(p, True) for p in rec.glob(".screen_*.mkv.part")]
        from app.system_audio import repair_rf64

        for p in UPLOADS_DIR.glob("system_*.wav"):
            if p.stat().st_size > 4096:
                repair_rf64(p)  # left open by the crash: its header still says it is empty
                found.append((p, False))
    except OSError:
        return 0
    found = [(p, v) for p, v in found if str(p) not in used and p.is_file()]
    n = 0
    for part, has_video in found:
        if part.stat().st_size < 4096:
            part.unlink(missing_ok=True)
            continue
        if has_video is None:
            # The page records the microphone alone or with the screen: the file says which, so a
            # recovered screen recording is not taken for audio (a recording's source says audio)
            try:
                from app.video_subtitles import probe_media

                has_video = probe_media(part)["has_video"]
            except Exception:
                has_video = None
        try:
            _salvage_parts("Восстановленная запись", [(part, has_video)])
            n += 1
        except Exception:
            traceback.print_exc()
    if n:
        print(f"[record] recovered {n} unfinished recording part(s)", flush=True)
    return n


def record_mix_command(ffmpeg: str, page: Optional[Path], system: Optional[Path], has_video: bool,
                       has_mic: bool, dest: Path, system_skip: float = 0.0,
                       mic: Optional[Path] = None) -> Optional[List[str]]:
    """The FFmpeg command that turns the parts of a recording into one file, or None when the page
    recording can be used as it is. system_skip: how much earlier the system audio began than the
    page's recording (its start is left out, so both tracks line up). mic: the page's microphone
    without the speakers' echo (app/echo_cancel.py), used instead of the page's sound."""
    base = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error"]
    if mic and system and page:
        sys_in = [*_skip_args(system_skip), "-i", str(system)]
        if has_video:  # the picture of the page, the sound of the cleaned microphone and the system
            return base + ["-i", str(page), *sys_in, "-i", str(mic), "-filter_complex",
                           "[2:a][1:a]amix=inputs=2:duration=longest:normalize=0[a]", "-map", "0:v", "-map", "[a]",
                           "-c:v", "copy", "-c:a", "libopus", "-b:a", "128k", str(dest)]
        return base + ["-i", str(mic), *sys_in, "-filter_complex",
                       "[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[a]", "-map", "[a]",
                       "-c:a", "aac", "-b:a", "160k", str(dest)]
    if mic and page and not system:  # a microphone alone, cleaned (app/voice_filter.py)
        if has_video:
            return base + ["-i", str(page), "-i", str(mic), "-map", "0:v", "-map", "1:a",
                           "-c:v", "copy", "-c:a", "libopus", "-b:a", "128k", str(dest)]
        return base + ["-i", str(mic), "-c:a", "aac", "-b:a", "160k", str(dest)]
    if page and not system:
        # MediaRecorder writes no index and no duration, sound alone too: a copy into a new file makes
        # it seekable with a known length (a second for an hour; a failed copy keeps the page's file)
        return base + ["-i", str(page), "-c", "copy", str(dest)]
    if system and not page:
        return base + ["-i", str(system), "-c:a", "aac", "-b:a", "160k", str(dest)]
    if has_video:
        # The picture is copied as recorded; the sound is the system audio, mixed with the microphone
        audio = (["-filter_complex", "[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[a]", "-map", "0:v", "-map", "[a]"]
                 if has_mic else ["-map", "0:v", "-map", "1:a"])
        return base + ["-i", str(page), *_skip_args(system_skip), "-i", str(system), *audio,
                       "-c:v", "copy", "-c:a", "libopus", "-b:a", "128k", str(dest)]
    # normalize=0: each source keeps its level instead of both being halved
    return base + ["-i", str(page), *_skip_args(system_skip), "-i", str(system), "-filter_complex",
                   "[0:a][1:a]amix=inputs=2:duration=longest:normalize=0[a]", "-map", "[a]",
                   "-c:a", "aac", "-b:a", "160k", str(dest)]


def _live_target(translate_to: Optional[str], pair: Optional[List[str]]) -> tuple:
    """Validated (target, pair) of live captions; "auto" translates each line into the other
    language of the pair."""
    from app.translation import TEXT_LANGUAGES

    target = (translate_to or "").strip().lower() or None
    if target and target != "auto" and target not in TEXT_LANGUAGES:
        raise HTTPException(status_code=400, detail="Неподдерживаемый язык перевода")
    clean = [str(p).strip().lower() for p in (pair or []) if str(p).strip()][:2]
    if clean and (len(clean) != 2 or clean[0] == clean[1] or any(p not in TEXT_LANGUAGES for p in clean)):
        raise HTTPException(status_code=400, detail="Для автоперевода нужны два разных языка")
    return target, clean or None


_EXPORT_VARIANTS = EXPORT_VARIANTS


_EXPORT_FILE_TYPES = {
    "md": ("Markdown (*.md)", "*.md", ".md"),
    "txt": ("Текстовый файл (*.txt)", "*.txt", ".txt"),
    "srt": ("Субтитры (*.srt)", "*.srt", ".srt"),
    "vtt": ("Субтитры WebVTT (*.vtt)", "*.vtt", ".vtt"),
    "json": ("JSON (*.json)", "*.json", ".json"),
    "docx": ("Документ Word (*.docx)", "*.docx", ".docx"),
    "mp4": ("Видео MP4 (*.mp4)", "*.mp4", ".mp4"),
    "mkv": ("Видео MKV (*.mkv)", "*.mkv", ".mkv"),
    "m4a": ("Аудио M4A (*.m4a)", "*.m4a", ".m4a"),
    "mp3": ("Аудио MP3 (*.mp3)", "*.mp3", ".mp3"),
    "wav": ("Аудио WAV (*.wav)", "*.wav", ".wav"),
}


def _default_export_dir() -> Path:
    return default_export_dir()


def _remember_export(meeting_id: int, path: Path) -> None:
    """The folder is offered next time; the file is listed with the recording (deleted with it on request)."""
    from app.database import add_export_path

    _remember_export_dir(path)
    add_export_path(meeting_id, str(path))


def _remember_export_dir(path: Path) -> None:
    """The folder of a file a queued job writes: offered next time. The file itself is listed with the recording
    by the job once written (listed before, a job refused or failed left the path of a file the user already had
    there, which «delete with its copies» then deleted: found in an audit)."""
    update_settings({"export_dir": str(_export_base(path.parent))})


def _export_base(folder: Path) -> Path:
    from app.naming import without_date_folders

    return without_date_folders(folder)


def _pick_export_path(m: Optional[Dict[str, Any]], filename: str, fmt: str) -> Optional[str]:
    """The Save dialog for an export, opened in the recording's date folder when that is on (a
    date folder made just for this and left empty after a cancel is removed)."""
    from app.naming import in_date_folder
    from app.obsidian import meeting_datetime

    base = _default_export_dir()
    folder = in_date_folder(base, meeting_datetime(m)) if m else base
    existed = folder == base or any(folder.iterdir())
    chosen = _pick_path_native("save", folder, filename, fmt)
    if not chosen and not existed:
        try:
            folder.rmdir()
        except OSError:
            pass
    return chosen


def _pick_path_native(mode: str, directory: Path, filename: str = "", fmt: str = "") -> Optional[str]:
    """
    Spawns an isolated native file/folder dialog via app.native_dialog in a subprocess.
    This avoids thread-affinity problems and deadlocks with pywebview or uvicorn.
    """
    from app import native_dialog

    desc, pat, ext = _EXPORT_FILE_TYPES.get(fmt.lower(), ("All files (*.*)", "*.*", ""))
    filter_arg = f"{desc}|{pat}|Все файлы (*.*)|*.*" if ext else "Все файлы (*.*)|*.*"
    return native_dialog.run([
        "--mode", mode, "--dir", str(directory), "--filename", filename, "--filter", filter_arg, "--ext", ext,
        "--title", "Сохранить как" if mode == "save" else "Выбор папки для экспорта",
    ])


# --- The endpoints, one router per part of the program, in the order they were written (the order of
# routes matters: "/api/meetings/search" before "/api/meetings/{meeting_id}") ---
from app.api import analysis, assistant, export, home, library, media, modes, recording, system, tasks  # noqa: E402

for _part in (system, library, recording, analysis, media, export, tasks, home, assistant, modes):
    app.include_router(_part.router)
