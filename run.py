import argparse
import ctypes
import json
import os
import socket
import shutil
import sys
import threading
import time
import webbrowser
from pathlib import Path
from typing import Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent
ICO_PATH = BASE_DIR / "assets" / "icon.ico"
WINDOW_TITLE = "Verbaliox"  # the launcher (build_exe.py) closes its splash when a window with this title appears
# uvicorn and the app are imported where they are used, inside the error handling of __main__: an
# incomplete .venv (setup interrupted, a blocked .pyd) then shows a message instead of nothing at all


_WIN_API = {}


def _user32():
    """user32 with the argument and result types of the functions used here, set once. Without them
    ctypes passes a Python int as a 32-bit C int: a window or icon handle with bit 31 set (handles are
    sign-extended on 64-bit Windows) raised OverflowError. An own instance, so the types set here do
    not change ctypes.windll.user32 for other modules."""
    if "user32" not in _WIN_API:
        from ctypes import wintypes

        u = ctypes.WinDLL("user32")
        for name, args, res in [
            ("ShowWindow", [wintypes.HWND, ctypes.c_int], wintypes.BOOL),
            ("IsIconic", [wintypes.HWND], wintypes.BOOL),
            ("IsWindowVisible", [wintypes.HWND], wintypes.BOOL),
            ("SetForegroundWindow", [wintypes.HWND], wintypes.BOOL),
            ("GetForegroundWindow", [], wintypes.HWND),
            ("SendMessageW", [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM], wintypes.LPARAM),
            ("LoadImageW", [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int,
                            wintypes.UINT], wintypes.HANDLE),
            ("MessageBoxW", [wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT], ctypes.c_int),
            ("FindWindowExW", [wintypes.HWND, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR], wintypes.HWND),
            ("GetClassNameW", [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int], ctypes.c_int),
            ("GetWindowThreadProcessId", [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], wintypes.DWORD),
            ("GetSystemMetrics", [ctypes.c_int], ctypes.c_int),
        ]:
            fn = getattr(u, name)
            fn.argtypes, fn.restype = args, res
        _WIN_API["user32"] = u
    return _WIN_API["user32"]


def _console_is_ours_alone() -> bool:
    """The console belongs to this process only (started by a double click or a shortcut). Started
    from an open command prompt, the console is the prompt's: hiding it would hide the user's window."""
    from ctypes import wintypes

    k = ctypes.WinDLL("kernel32")
    k.GetConsoleProcessList.argtypes = [ctypes.POINTER(wintypes.DWORD), wintypes.DWORD]
    k.GetConsoleProcessList.restype = wintypes.DWORD
    pids = (wintypes.DWORD * 4)()
    return k.GetConsoleProcessList(pids, len(pids)) == 1


def set_app_user_model_id() -> None:
    """
    Sets an explicit Windows AppUserModelID so the taskbar groups the window
    under Verbaliox with our custom Willow icon rather than python.exe.
    """
    if sys.platform == "win32":
        try:
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(
                "Verbaliox.Desktop.Studio.1"
            )
        except Exception:
            pass


def apply_native_window_icon_and_hide_console() -> None:
    """
    Hides the console window (only one this process has alone) and applies assets/icon.ico directly to the native
    Win32 window handle (both ICON_SMALL and ICON_BIG) so the taskbar and titlebar
    display the Willow icon instead of the default Python icon.
    """
    if sys.platform == "win32":
        try:
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL("kernel32")
            kernel32.GetConsoleWindow.restype = wintypes.HWND
            hwnd_console = kernel32.GetConsoleWindow()
            if hwnd_console and _console_is_ours_alone():
                _user32().ShowWindow(hwnd_console, 0)  # SW_HIDE = 0
        except Exception:
            pass

        if ICO_PATH.exists():
            try:
                user32 = _user32()
                LR_LOADFROMFILE = 0x00000010
                IMAGE_ICON = 1
                WM_SETICON = 0x0080
                ICON_SMALL = 0
                ICON_BIG = 1

                hicon_big = user32.LoadImageW(
                    None, str(ICO_PATH), IMAGE_ICON, 256, 256, LR_LOADFROMFILE
                )
                hicon_small = user32.LoadImageW(
                    None, str(ICO_PATH), IMAGE_ICON, 32, 32, LR_LOADFROMFILE
                )

                for _ in range(25):
                    hwnd = find_app_window(os.getpid())
                    if hwnd:
                        if hicon_big:
                            user32.SendMessageW(hwnd, WM_SETICON, ICON_BIG, hicon_big)
                        if hicon_small:
                            user32.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hicon_small)
                        break
                    time.sleep(0.1)
            except Exception:
                pass


# Windows of other programs that can carry the title too: Explorer showing the program's folder
# (named Verbaliox) is the usual one
_FOREIGN_WINDOW_CLASSES = {"CabinetWClass", "ExploreWClass"}


def find_app_window(pid: Optional[int] = None) -> int:
    """The window titled Verbaliox (of process `pid` when given), never an Explorer window of a
    folder with that name; 0 when there is none."""
    if sys.platform != "win32":
        return 0
    from ctypes import wintypes

    user32 = _user32()
    hwnd = None
    name = ctypes.create_unicode_buffer(256)
    owner = wintypes.DWORD()
    while True:
        hwnd = user32.FindWindowExW(None, hwnd, None, WINDOW_TITLE)
        if not hwnd:
            return 0
        user32.GetClassNameW(hwnd, name, 256)
        if name.value in _FOREIGN_WINDOW_CLASSES:
            continue
        if pid is not None:
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value != pid:
                continue
        return int(hwnd)


def is_port_in_use(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex((host, port)) == 0


def probe_server(host: str, port: int) -> bool:
    """True when the program on the port is this user's Verbaliox: it knows the session token
    from our data folder. Another program on the port (a dev server, another app) or Verbaliox
    of another Windows user does not, and the window must not open their page.
    The token is never sent: whatever listens there answers a nonce with the proof only our server can
    make (app.paths.session_proof)."""
    import hmac
    import http.client
    import secrets

    from app.paths import session_proof

    token = read_session_token(timeout=0)
    if not token:
        return False
    nonce = secrets.token_urlsafe(24)
    try:
        conn = http.client.HTTPConnection(host, port, timeout=3)
        try:
            conn.request("GET", f"/api/session/probe?n={nonce}")
            resp = conn.getresponse()
            if resp.status != 200:
                return False
            proof = json.loads(resp.read(4096).decode("utf-8", "replace")).get("proof")
            return isinstance(proof, str) and hmac.compare_digest(proof, session_proof(token, nonce, port))
        finally:
            conn.close()
    except (OSError, http.client.HTTPException, ValueError, AttributeError):
        return False


def choose_port(host: str, port: int, tries: int = 20) -> Tuple[int, bool]:
    """The port to use and whether our server already runs there. A port taken by another program
    is skipped for the next free one."""
    for p in range(port, port + tries):
        if not is_port_in_use(host, p):
            return p, False
        if probe_server(host, p):
            return p, True
        print(f"Port {p} is taken by another program")
    return port, False


def wait_for_server(host: str, port: int, timeout: float = 120.0) -> bool:
    # The first start after boot imports torch & co. from a cold disk: that can take a minute
    deadline = time.time() + timeout
    while time.time() < deadline:
        if is_port_in_use(host, port):
            return True
        time.sleep(0.1)
    return False


def read_session_token(timeout: float = 5.0) -> str:
    """The per-launch session token: ours when this process started the server, else the one the
    running server wrote (app.main)."""
    from app.paths import SESSION_TOKEN_FILE as token_file

    if os.environ.get("VERBALIOX_TOKEN"):
        return os.environ["VERBALIOX_TOKEN"]

    deadline = time.time() + timeout
    while True:
        try:
            token = token_file.read_text(encoding="utf-8").strip()
            if token:
                return token
        except OSError:
            pass
        if time.time() >= deadline:
            return ""
        time.sleep(0.1)


def window_url(host: str, port: int) -> str:
    """The window's address: no token in it (it would stay in WebView2's history); the page signs
    in through WindowApi.session_token."""
    return f"http://{host}:{port}/"


def app_url(host: str, port: int) -> str:
    """The address a browser opens: a one-time /?boot=... the server trades for the session cookie.
    The session token itself never goes into an address (the browser keeps those in its history)."""
    import http.client
    import json

    base = f"http://{host}:{port}/"
    token = read_session_token()
    # Sent only to our own server: another program on the port (or another user's Verbaliox) would get it
    if not token or not probe_server(host, port):
        return base
    try:
        conn = http.client.HTTPConnection(host, port, timeout=5)
        try:
            conn.request("POST", "/api/session/boot", body=json.dumps({"token": token}),
                         headers={"Content-Type": "application/json"})
            resp = conn.getresponse()
            boot = json.loads(resp.read() or b"{}").get("boot") if resp.status == 200 else ""
        finally:
            conn.close()
    except (OSError, ValueError, http.client.HTTPException):
        boot = ""
    return f"{base}?boot={boot}" if boot else base


# Why the server thread ended, if it did (shown in the window instead of "connection refused")
SERVER_STATE = {"error": ""}


SERVER_AFTER_WINDOW_SEC = 8.0  # the longest the server waits for the window's WebView2 to be ready


def start_server_in_thread(host: str, port: int) -> threading.Thread:
    import uvicorn

    from app.hardware import register_cuda_dlls

    # The token is chosen here and handed to the server, so the window never opens with a stale
    # token file left by the previous run (the server may still be starting)
    import secrets

    os.environ["VERBALIOX_TOKEN"] = secrets.token_urlsafe(32)
    register_cuda_dlls()
    config = uvicorn.Config("app.main:app", host=host, port=port, log_level="warning", access_log=False,
                            timeout_graceful_shutdown=3)
    server = uvicorn.Server(config)

    def _run() -> None:
        import traceback

        try:
            server.run()
            if not server.started:
                SERVER_STATE["error"] = "Сервер остановился при запуске (подробности в журнале)"
        except BaseException as e:  # an import error, a blocked library file, a port in use (SystemExit)
            traceback.print_exc()
            SERVER_STATE["error"] = f"{type(e).__name__}: {e}"

    t = threading.Thread(target=_run, daemon=True, name="uvicorn_server")
    t.start()
    return t


# Shown at once while the server starts (the first start after installing can take minutes:
# antivirus checks every library file); replaced by the app as soon as the server answers
LOADING_HTML = """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#141416;color:#F5F5F7;
font:14px "Segoe UI",system-ui,sans-serif}.box{max-width:640px;padding:32px;text-align:center}
.dot{width:10px;height:10px;border-radius:50%;background:#0A84FF;display:inline-block;margin:0 3px;animation:p 1.2s infinite ease-in-out}
.dot:nth-child(2){animation-delay:.2s}.dot:nth-child(3){animation-delay:.4s}@keyframes p{0%,100%{opacity:.25}50%{opacity:1}}
h1{font-size:18px;font-weight:600;margin:18px 0 8px}p{color:#98989D;line-height:1.5;margin:6px 0}
pre{text-align:left;white-space:pre-wrap;background:#242426;border:1px solid #3a3a3c;border-radius:10px;padding:12px;color:#FF9F0A;font-size:12px}
code{color:#F5F5F7}</style></head><body><div class="box" id="box">
<div><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
<h1>Запуск Verbaliox…</h1><p id="hint">Первый запуск после установки может занять несколько минут:
Windows проверяет файлы библиотек.</p></div>
<script>
let t0 = Date.now();
setInterval(() => { const s = Math.round((Date.now() - t0) / 1000); if (s > 20) document.getElementById('hint').textContent =
  'Идёт запуск (' + s + ' с). Первый запуск после установки может занять несколько минут: Windows проверяет файлы библиотек.'; }, 1000);
function showError(text, log, sac) {
  document.getElementById('box').innerHTML = '<h1>Сервер Verbaliox не запустился</h1><pre></pre>'
    + (sac ? '<p>Возможно, файл заблокировала функция Windows «Интеллектуальное управление приложениями». Выключите её: Безопасность Windows → Управление приложениями/браузером → Параметры интеллектуального управления приложениями → Выкл., затем запустите Verbaliox снова.</p>' : '')
    + '<p>Журнал: <code></code></p>';
  document.querySelector('pre').textContent = text;
  document.querySelector('code').textContent = log;
}
</script></body></html>"""


def open_app_when_ready(window, host: str, port: int, log_path: str) -> None:
    """Replaces the loading screen with the app once the server answers, or shows why it did not
    start. No time limit: a slow first start is still a start."""
    import json

    while not SERVER_STATE["error"]:
        if is_port_in_use(host, port):
            window.load_url(window_url(host, port))
            return
        time.sleep(0.3)
    err = SERVER_STATE["error"]
    try:  # uvicorn reports an import error in the log and only then exits: show the end of the log
        tail = Path(log_path).read_text(encoding="utf-8", errors="replace").splitlines()[-25:]
        err = err + "\n\n" + "\n".join(tail)
    except OSError:
        pass
    # WinError 4551 / "Application Control policy": Smart App Control or WDAC blocked a file
    sac = "4551" in err or "Application Control" in err or "управления приложениями" in err
    window.evaluate_js(f"showError({json.dumps(err)}, {json.dumps(log_path)}, {json.dumps(sac)})")


# «Выйти» on the page (WindowApi.quit_app): the window closes for good, not into the tray
QUIT_REQUESTED = threading.Event()
TRAY_READY = threading.Event()  # the tray icon is there: the window may hide into it


class WindowApi:
    """Exposed to the page as window.pywebview.api: things the embedded browser cannot do itself."""

    def __init__(self, host: str = "127.0.0.1", port: int = 8765) -> None:
        self._fullscreen = False
        self._host, self._port = host, port

    def session_token(self) -> str:
        """The session token for the "locked" page, which signs in with it (POST /api/session). The
        bridge answers whatever document the window shows, so only the app's own address gets it, not
        a page the window was led to by a link."""
        import webview

        try:
            url = webview.windows[0].get_current_url() if webview.windows else None
        except Exception:
            url = None
        return read_session_token() if self._is_own(url) else ""

    def _is_own(self, url: Optional[str]) -> bool:
        from urllib.parse import urlsplit

        try:
            u = urlsplit(url or "")
            return (u.scheme == "http" and (u.hostname or "") == self._host.strip("[]").lower()
                    and u.port == self._port)
        except ValueError:  # a port out of range
            return False

    def toggle_fullscreen(self) -> bool:
        """WebView2 inside pywebview ignores the Fullscreen API, so the native window is toggled."""
        import webview

        if webview.windows:
            webview.windows[0].toggle_fullscreen()
            self._fullscreen = not self._fullscreen
        return self._fullscreen

    def app_state(self) -> str:
        """«idle», «busy» or «recording»: the page asks before quitting while something runs."""
        from app.app_status import snapshot

        try:
            return str(snapshot().get("state") or "idle")
        except Exception:
            return "idle"

    def hide_to_tray(self) -> bool:
        """«Свернуть в трей» of the page's «Выйти» menu: the window hides, the program goes on in the tray (without a
        tray icon the window is minimized instead, so it is never lost). Only the app's own page."""
        import webview

        try:
            url = webview.windows[0].get_current_url() if webview.windows else None
        except Exception:
            url = None
        if not self._is_own(url) or not webview.windows:
            return False
        win = webview.windows[0]
        if TRAY_READY.is_set():
            threading.Timer(0.05, win.hide).start()
        else:
            threading.Timer(0.05, win.minimize).start()
        return True

    def quit_app(self) -> bool:
        """«Выйти» (asked by the user: the whole program closes from its own window, not only from the tray icon):
        the window closes past the tray, then the process ends as after «Выход» in the tray menu (the window's
        closed event: the recordings are finished, an update waiting is installed). Only the app's own page."""
        import webview

        try:
            url = webview.windows[0].get_current_url() if webview.windows else None
        except Exception:
            url = None
        if not self._is_own(url):
            return False
        QUIT_REQUESTED.set()
        threading.Timer(0.05, lambda: webview.windows and webview.windows[0].destroy()).start()
        return True

    def show_window(self) -> None:
        """Brings the window back from the tray or the taskbar, for a question the page must ask (the home
        page's «record this in-person meeting?»)."""
        import webview

        if webview.windows:
            try:
                webview.windows[0].show()
                webview.windows[0].restore()
            except Exception:
                pass
        activate_existing_window(timeout=2)


_instance_mutex = None


def drop_former_launcher(app_dir: Path) -> None:
    """The launcher of the program's former name (VerbaScribe.exe) is removed once Verbaliox.exe is
    next to it: it waits for a window of the old title, so its splash would never close. While it is
    the one that started this run Windows keeps it; the next start removes it."""
    old = app_dir / "VerbaScribe.exe"
    if sys.platform == "win32" and old.is_file() and (app_dir / "Verbaliox.exe").is_file():
        try:
            old.unlink()
        except OSError:
            pass


def acquire_single_instance() -> bool:
    """
    True if this is the only desktop window of Verbaliox for this user. A named mutex is
    atomic, unlike checking the port: two quick double-clicks cannot both start a window.
    """
    global _instance_mutex
    if sys.platform != "win32":
        return True
    ERROR_ALREADY_EXISTS = 183
    # use_last_error: ctypes keeps the error of this very call (another call in between, even
    # inside ctypes, may reset GetLastError)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = ctypes.c_void_p
    _instance_mutex = kernel32.CreateMutexW(None, False, "Local\\Verbaliox.Desktop.Window")
    if _instance_mutex and ctypes.get_last_error() != ERROR_ALREADY_EXISTS:
        return True
    # Our handle would keep the other instance's lock alive even after it ends
    if _instance_mutex:
        kernel32.CloseHandle(ctypes.c_void_p(_instance_mutex))
    _instance_mutex = None
    return False


def _pid_file() -> Path:
    from app.paths import DATA_DIR

    return DATA_DIR / "app.pid"


def write_pid_file() -> None:
    """The window's process and its program file: a stuck instance is only ended when the PID
    still belongs to that program (Windows reuses PIDs of ended processes)."""
    try:
        # The image of this process itself: the python.exe of a venv only starts the base interpreter
        image = _process_image(os.getpid()) or sys.executable
        _pid_file().write_text(f"{os.getpid()}\n{image}", encoding="utf-8")
    except OSError:
        pass


def remove_pid_file() -> None:
    try:
        lines = _pid_file().read_text(encoding="utf-8").split("\n")
        if lines[0].strip() == str(os.getpid()):
            _pid_file().unlink()
    except (OSError, IndexError):
        pass


def _process_image(pid: int) -> str:
    """The program file of a running process, '' if there is none or it cannot be read."""
    if sys.platform != "win32":
        return ""
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = ctypes.c_void_p
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = ctypes.c_ulong(len(buf))
        ok = kernel32.QueryFullProcessImageNameW(ctypes.c_void_p(h), 0, buf, ctypes.byref(size))
        return buf.value if ok else ""
    finally:
        kernel32.CloseHandle(ctypes.c_void_p(h))


def stuck_instance_pid() -> int:
    """The PID from app.pid when that process is still the Verbaliox that wrote it, else 0."""
    try:
        lines = _pid_file().read_text(encoding="utf-8").split("\n")
        pid, exe = int(lines[0].strip()), (lines[1].strip() if len(lines) > 1 else "")
    except (OSError, ValueError):
        return 0
    if not exe or pid == os.getpid():
        return 0  # written by an older version without the program file: not safe to end
    image = _process_image(pid)
    return pid if image and os.path.normcase(os.path.abspath(image)) == os.path.normcase(os.path.abspath(exe)) else 0


# MB_TOPMOST | MB_SETFOREGROUND: the launcher's splash stays on top, a question must not hide under it
MB_ON_TOP = 0x40000 | 0x10000


def wait_for_other_instance(timeout: float = 15.0) -> str:
    """
    Another Verbaliox holds the single-instance lock. Returns "activated" when its window was
    brought to the front, "acquired" when it ended meanwhile (e.g. it was just closed and is still
    shutting down) and this launch now owns the lock, or "timeout" when it neither shows a window
    nor ends.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        if activate_existing_window(timeout=0.3):
            return "activated"
        if acquire_single_instance():
            return "acquired"
        time.sleep(0.2)
    return "timeout"


def recover_stuck_instance() -> bool:
    """
    The other instance holds the single-instance lock but shows no window (its window crashed and
    the process hangs). Offers to end it; True if it was ended and this launch may continue.
    """
    from app.ui_lang import tr

    pid = stuck_instance_pid()
    MB_YESNO, MB_ICONWARNING, IDYES = 0x4, 0x30, 6
    stuck = tr("Verbaliox уже запущен, но его окно не отвечает.\n\n",
               "Verbaliox is already running, but its window is not responding.\n\n")
    if not pid:  # which process it is is not known for sure: ending a guess could hit another program
        _user32().MessageBoxW(
            None,
            stuck + tr("Завершите процесс python.exe программы Verbaliox в Диспетчере задач или перезагрузите компьютер.",
                       "End the python.exe process of Verbaliox in Task Manager or restart the computer."),
            "Verbaliox", MB_ICONWARNING | MB_ON_TOP)
        return False
    answer = _user32().MessageBoxW(
        None,
        stuck + tr("Завершить зависший процесс и открыть программу заново? Незавершённая обработка будет прервана.",
                   "End the stuck process and open the app again? Unfinished processing will be interrupted."),
        "Verbaliox", MB_YESNO | MB_ICONWARNING | MB_ON_TOP)
    if answer != IDYES:
        return False
    import subprocess

    print(f"Ending the stuck Verbaliox process {pid}")
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True,
                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    for _ in range(20):
        time.sleep(0.25)
        if acquire_single_instance():
            return True
    return False


def activate_existing_window(timeout: float = 30.0) -> bool:
    """Brings the already open Verbaliox window to the front (it may still be starting)."""
    if sys.platform != "win32":
        return False
    user32 = _user32()
    SW_RESTORE = 9
    deadline = time.time() + timeout
    while time.time() < deadline:
        hwnd = find_app_window()
        if hwnd:
            if user32.IsIconic(hwnd) or not user32.IsWindowVisible(hwnd):  # minimized or in the tray
                user32.ShowWindow(hwnd, SW_RESTORE)
            user32.SetForegroundWindow(hwnd)
            return True
        time.sleep(0.25)
    return False


def hotkey_error_text(error: str) -> str:
    """The reason a hotkey failed (app/tray.py; Russian, as the settings page gets it and translates it in
    static/server_text.js) in the UI language, for the tray's notice."""
    from app.ui_lang import is_en

    if not is_en():
        return error
    fixed = {"Неверное сочетание клавиш": "Not a valid key combination",
             "Сочетание уже занято другой программой": "Another program already uses this combination"}
    if error in fixed:
        return fixed[error]
    import re

    m = re.fullmatch(r"На раскладке клавиатуры это сочетание \(AltGr\) печатает «(.*)» — выберите другое", error)
    if m:
        return f"On a keyboard layout this combination (AltGr) types “{m.group(1)}”: choose another one"
    return error


class TrayController:
    """
    The tray icon of the desktop window (app/tray.py): status from app/app_status.py, a
    notification when a job finishes while the window is not in front, menu commands passed to the
    page (trayCommand in app.js), and closing the window while something runs keeps the app in the
    tray instead of stopping the work.
    """

    def __init__(self, window) -> None:
        from app.tray import MF_DEFAULT, MF_GRAYED, Tray

        self.window = window
        self.quitting = False
        self._told_tray = False  # "the app stays in the tray" is said once per run
        self._status = {"state": "idle", "text": "", "recording": False, "queue": []}
        self._running: dict = {}
        self._mf_default, self._mf_grayed = MF_DEFAULT, MF_GRAYED
        self.tray = Tray(ICO_PATH, self.menu_items, self.on_command, self.show_window, on_notice=self.open_target,
                         on_session_end=self.on_session_end)
        window.events.closing += self.on_closing

    def start(self) -> bool:
        """Whether the tray icon really shows (an icon file, its window, Shell_NotifyIcon took it): only then may
        the window hide into the tray (TRAY_READY); hidden without an icon, nothing would bring it back."""
        self._apply_hotkey()
        self.tray.on_shown = TRAY_READY.set  # Explorer came up after the app (a start at sign-in): the icon is added then
        started = ICO_PATH.exists() and bool(self.tray.start())
        print(f"[tray] icon {'shown' if started else 'not shown'}")
        if started or (ICO_PATH.exists() and self.tray.hwnd):
            threading.Thread(target=self._poll, daemon=True, name="tray_status").start()
        return started

    # ---- quiet mode: no notifications from the tray but an automatic recording's start and end
    # (switched in its menu or in Settings)
    def _quiet(self) -> bool:
        from app.database import get_all_settings

        return (get_all_settings().get("quiet_mode") or "false").lower() == "true"

    def _notify(self, title: str, text: str, warning: bool = False, target: str = "") -> None:
        if not self._quiet():
            self.tray.notify(title, text, warning=warning, target=target)

    def _show_notices(self, notices: list) -> None:
        """The notifications of the server (app/app_status.add_notice: the meeting reminders, the workday, the
        recordings not transcribed, the updates). The quiet mode silences them all but a recording the app
        started or stopped by itself («always»): a recording is never silent."""
        quiet = None
        for n in notices:
            if not n.get("always"):
                if quiet is None:
                    quiet = self._quiet()
                if quiet:
                    continue
            if n.get("target", "").startswith("join:"):  # a meeting starting: a toast with «Подключиться»
                threading.Thread(target=self._join_toast, args=(n,), daemon=True).start()
                continue
            self.tray.notify(n["title"], n["text"], target=n.get("target", ""))

    def _join_toast(self, n: dict) -> None:
        """The start of a calendar meeting: a Windows toast whose «Подключиться» opens the call
        (app/toast.py); where a toast cannot be shown, the tray's notification, whose click joins."""
        from app import meeting_join, toast

        from app.ui_lang import tr

        link = meeting_join.launch_target(n["target"][5:])
        if link and toast.show(n["title"], n["text"], [(tr("Подключиться", "Join"), link)], launch=link, stay=True,
                               icon=ICO_PATH):
            return
        self.tray.notify(n["title"], n["text"], target=n["target"])

    def open_target(self, target: str) -> None:
        """A click on a notification: the window comes up at the place it was about (static/js/home.js
        openFromNotice); without a place, as it was."""
        if target.startswith("join:"):  # the call of a calendar meeting (app/brief_notice.py): no window
            from app import meeting_join

            if meeting_join.open_link(target[5:]):
                return
        self.show_window()
        if target:
            import json

            self.window.evaluate_js(f"window.openFromNotice && window.openFromNotice({json.dumps(target)})")

    # ---- «Пауза обработки» (formerly «Только запись»): no model works, until turned off or for a time
    # (app/economy.py; also in Settings → Общие). «Тихо во время встречи» is a field of the work mode now
    # (app/work_modes.py, the «Режим» submenu)
    def _economy(self) -> bool:
        from app import economy

        return economy.on()

    def _economy_items(self):
        from app import economy
        from app.ui_lang import tr

        name = tr("Пауза обработки", "Processing pause")
        if economy.on():
            end = economy.until()
            hm = time.strftime('%H:%M', time.localtime(end)) if end else ""
            when = tr(f" — до {hm}", f" until {hm}") if end else ""
            return [(name + when, "economy:off", 0x8)]  # MF_CHECKED: a click turns it off
        return [(name, [
            (tr("До выключения", "Until turned off"), "economy:0", 0),
            (tr("На 30 минут", "For 30 minutes"), "economy:30", 0),
            (tr("На 1 час", "For 1 hour"), "economy:60", 0),
            (tr("На 2 часа", "For 2 hours"), "economy:120", 0),
            (tr("На 4 часа", "For 4 hours"), "economy:240", 0),
            (tr("До конца дня", "For the rest of the day"), "economy:day", 0),
        ], 0)]

    def _set_economy(self, choice: str) -> None:
        from app import economy

        from app.ui_lang import tr

        now = economy.set_mode(choice != "off", choice if choice != "off" else "0")
        end = economy.until() if now else 0
        hm = time.strftime('%H:%M', time.localtime(end)) if end else ""
        if now:
            title = tr("Пауза обработки", "Processing pause")
            text = (tr("Расшифровка, анализ и субтитры отложены", "Transcription, analysis and subtitles are on hold")
                    + (tr(f" до {hm}", f" until {hm}") if end else tr(" до её выключения", " until it is turned off")))
        else:
            title = tr("Пауза обработки выключена", "Processing pause is off")
            text = tr("Расшифровка и анализ продолжаются", "Transcription and analysis resume")
        self._notify(title, text)  # silent in the quiet mode, as every tray notification but a recording's

    # ---- the work modes (app/work_modes.py): the mode in force checked, why it is on (a schedule, a meeting) above
    # them; a pick goes the way of the page's switch
    def _mode_items(self):
        from app import work_modes

        try:
            return [(work_modes.tray_label(), work_modes.tray_items(), 0)]
        except Exception as e:
            print(f"[tray] modes: {e}", file=sys.stderr)
            return []

    def _pick_mode(self, mode_id: str) -> None:
        from app import work_modes

        try:
            work_modes.pick(mode_id)
        except ValueError:
            pass

    def _toggle_quiet(self) -> None:
        from app.database import update_settings

        update_settings({"quiet_mode": "false" if self._quiet() else "true"})

    # ---- global hotkey: starts or stops a recording with the default preset, window or not
    def _apply_hotkey(self) -> None:
        from app.database import get_all_settings

        settings = get_all_settings()
        spec = (settings.get("record_hotkey") or "").strip()
        if spec != getattr(self, "_hotkey_spec", None):
            self._hotkey_spec = spec
            self.tray.set_hotkey(spec, "hotkey_record")
        dspec = (settings.get("dictation_hotkey") or "").strip()
        if dspec != getattr(self, "_dictation_spec", None):
            from app.tray import DICTATION_HOTKEY_ID

            self._dictation_spec = dspec
            self.tray.set_hotkey(dspec, "hotkey_dictation", slot=DICTATION_HOTKEY_ID)
        tspec = (settings.get("dictation_translate_hotkey") or "").strip()
        if tspec != getattr(self, "_translate_spec", None):
            from app.tray import TRANSLATE_HOTKEY_ID

            self._translate_spec = tspec
            self.tray.set_hotkey(tspec, "hotkey_dictation_translate", slot=TRANSLATE_HOTKEY_ID)

    def _hotkey_record(self) -> None:
        # The notice waits for the page to report the new state (_check_hotkey_result): starting can
        # fail (no microphone, the page still loading)
        self._hotkey_wait = (bool(self._status.get("recording")), time.time())
        self.window.evaluate_js("window.trayCommand && window.trayCommand('record', null)")

    def _check_hotkey_result(self, st: dict) -> None:
        wait = getattr(self, "_hotkey_wait", None)
        if not wait:
            return
        was, since = wait
        from app.ui_lang import tr

        now = bool(st.get("recording"))
        key = self._hotkey_spec
        if now != was:
            self._hotkey_wait = None
            if now:
                self._notify(tr("Запись начата", "Recording started"),
                             tr(f"Чтобы остановить, нажмите {key}", f"Press {key} to stop") if key else "", target="studio")
            else:
                self._notify(tr("Запись остановлена", "Recording stopped"),
                             tr("Запись сохранена и отправлена на расшифровку", "The recording is saved and sent for transcription"),
                             target="last")
        elif time.time() - since > 10:
            self._hotkey_wait = None
            self._notify(tr("Запись не остановилась", "Recording did not stop") if was
                         else tr("Запись не началась", "Recording did not start"),
                         tr("Откройте окно Verbaliox, чтобы увидеть причину", "Open the Verbaliox window to see the reason"),
                         warning=True, target="studio")

    def _warn_hotkey_failures(self) -> None:
        """A hotkey that could not be registered is said once, not only on the settings page."""
        from app.hotkey import dictation_hotkey_state, hotkey_state, translate_hotkey_state
        from app.ui_lang import tr

        warned = getattr(self, "_hotkey_warned", set())
        self._hotkey_warned = warned
        for slot, ru, en, state in (("record", "записи", "recording", hotkey_state),
                                    ("dictation", "диктовки", "dictation", dictation_hotkey_state),
                                    ("translate", "диктовки с переводом", "translated dictation", translate_hotkey_state)):
            if state.get("ok") is False:
                key = (slot, state.get("spec"), state.get("error"))
                if key not in warned:
                    warned.add(key)
                    spec, error = state.get("spec"), hotkey_error_text(state.get("error") or "")
                    self._notify(tr(f"Горячая клавиша {ru} не работает", f"The {en} hotkey does not work"),
                                 tr(f"{spec}: {error}. Её можно сменить в Настройках → Запись",
                                    f"{spec}: {error}. It can be changed in Settings → Recording"),
                                 warning=True, target="settings:hotkeys")

    # ---- status
    def _poll(self) -> None:
        from app.app_status import snapshot
        from app.database import get_meeting

        tick = 0
        while not self.quitting:
            tick += 1
            if tick % 300 == 0:  # every five minutes
                try:
                    self._update_in_background()
                except Exception as e:
                    print(f"[update] background install: {e}", file=sys.stderr)
            if tick % 5 == 0:
                try:
                    self._apply_hotkey()  # changed in Settings → Recording
                    self._warn_hotkey_failures()
                except Exception as e:
                    print(f"[tray] hotkey error: {e}", file=sys.stderr)
            try:
                st = snapshot()
                self._status = st
                from app.app_status import take_notices

                self._show_notices(take_notices())
                self._check_hotkey_result(st)
                self.tray.set_status(st["state"], st["text"])
                running = {(q["id"], q["kind"]): q for q in st["queue"] if q.get("state") == "running"}
                for key, q in self._running.items():
                    if key not in {(x["id"], x["kind"]) for x in st["queue"]}:
                        self._job_finished(q, get_meeting(q["id"]))
                self._running = running
            except Exception as e:
                print(f"[tray] status error: {e}", file=sys.stderr)
            time.sleep(1.0)

    def _job_finished(self, q: dict, m) -> None:
        if not m or self._window_in_front():
            return
        from app.app_status import kind_label
        from app.ui_lang import tr

        label = kind_label(q.get("kind"))
        title = m.get("title") or ""
        status = m.get("status")
        where = f"meeting:{m.get('id')}:{q.get('kind') or ''}"  # a click opens the recording
        if status == "failed":
            self._notify(tr(f"{label}: ошибка", f"{label}: failed"), title, warning=True, target=where)
        elif status == "cancelled":
            return
        else:
            self._notify(tr(f"{label} завершено", f"{label} complete"), title, target=where)

    def _window_in_front(self) -> bool:
        user32 = _user32()
        hwnd = find_app_window(os.getpid())
        return bool(hwnd) and user32.GetForegroundWindow() == hwnd and bool(user32.IsWindowVisible(hwnd))

    # ---- menu
    def menu_items(self):
        """Only what is used from the tray (asked by the user: the menu had too much): the window, recording,
        dictation, the work mode, the processing pause, exit. Importing, the last recording, settings and the rest are in the window;
        the quiet mode in Settings → Общие. Built at each opening, in the UI language of that moment."""
        from app.ui_lang import tr

        st = self._status
        status = [(st["text"], None, self._mf_grayed)] if st.get("text") and st.get("state") != "idle" else []
        # while recording, its studio with the captions and the text (asked by the user: the way there was not obvious)
        studio = [(tr("Студия: субтитры и текст", "Studio: captions and text"), "studio", 0)] if st.get("recording") else []
        return [
            (tr("Открыть Verbaliox", "Open Verbaliox"), "open", self._mf_default),
            *status,
            *studio,
            (None, None, 0),
            *self._quick_record_item(st),
            *self._record_items(st),
            *self._dictation_item(st),
            (None, None, 0),
            *self._mode_items(),
            *self._economy_items(),
            (None, None, 0),
            (tr("Выход", "Exit"), "quit", 0),
        ]

    def _quick_record_item(self, st):
        """One click: records with the default preset without bringing the window up."""
        if st.get("recording"):
            return []
        from app.ui_lang import tr

        key = getattr(self, "_hotkey_spec", "")
        return [(tr("● Начать запись", "● Start recording") + (f"\t{key}" if key else ""), "hotkey_record", 0)]

    def _dictation_item(self, st):
        """Dictation into the program with the focus, as by its hotkey (app/dictation.py)."""
        from app import dictation
        from app.ui_lang import tr

        key = getattr(self, "_dictation_spec", "")
        if dictation.status().get("active"):
            return [(tr("■ Закончить диктовку", "■ Finish dictation") + (f"\t{key}" if key else ""), "hotkey_dictation", 0)]
        return [(tr("Диктовка", "Dictation") + (f"\t{key}" if key else ""), "hotkey_dictation", 0)]

    def _record_items(self, st):
        """The recording presets (app.js BUILTIN_PRESETS + the user's own) in one submenu."""
        from app.ui_lang import tr

        if st.get("recording"):
            key = getattr(self, "_hotkey_spec", "")
            return [(tr("■ Остановить запись", "■ Stop recording") + (f"\t{key}" if key else ""), "record", 0)]
        import json

        from app.database import get_all_settings
        from app.work_modes import menu_text

        settings = get_all_settings()
        presets = [("call", tr("Созвон", "Call")), ("note", tr("Голосовая заметка", "Voice note")),
                   ("system", tr("Звук компьютера", "Computer audio"))]
        try:
            presets += [(p["id"], p["name"]) for p in json.loads(settings.get("record_presets") or "[]")
                        if isinstance(p, dict) and p.get("id") and p.get("name")]
        except ValueError:
            pass
        default = settings.get("record_default_preset") or "call"
        return [(tr("Запись с набором", "Record with preset"), [(menu_text(name) + ("  ★" if pid == default else ""), f"record:{pid}", 0)
                                          for pid, name in presets[:12]], 0)]

    def on_command(self, cmd: str) -> None:
        if cmd == "quiet":
            self._toggle_quiet()
            return
        if cmd.startswith("economy:"):
            self._set_economy(cmd.split(":", 1)[1])
            return
        if cmd.startswith("mode:"):
            self._pick_mode(cmd.split(":", 1)[1])
            return
        if cmd == "hotkey_record":
            self._hotkey_record()
            return
        if cmd == "hotkey_dictation":
            from app import dictation

            # The text is typed where the cursor is; the notice is shown only when it starts
            from app.ui_lang import tr

            if dictation.toggle(notify=self._notify) == "started":
                key = self._dictation_spec
                self._notify(tr("Диктовка", "Dictation"),
                             tr(f"Говорите. Чтобы вставить текст, нажмите {key} ещё раз",
                                f"Speak now. Press {key} again to insert the text"))
            return
        if cmd == "hotkey_dictation_translate":
            from app import dictation
            from app.translation import TEXT_LANGUAGES

            from app.ui_lang import tr

            if dictation.toggle(notify=self._notify, translate=True) == "started":
                lang = dictation.translate_target()
                name, key = TEXT_LANGUAGES.get(lang, lang), self._translate_spec
                self._notify(tr("Диктовка с переводом", "Dictation with translation"),
                             tr(f"Говорите. Текст будет переведён ({name}). Чтобы вставить его, нажмите {key} ещё раз",
                                f"Speak now. The text will be translated into {name}. Press {key} again to insert it"))
            return
        if cmd.startswith("record:"):
            self.show_window()
            import json

            preset = json.dumps(cmd.split(":", 1)[1])
            self.window.evaluate_js(f"window.trayCommand && window.trayCommand('record', {preset})")
            return
        if cmd == "open":
            self.show_window()
        elif cmd == "studio":  # the window on the studio's text (static/js/home.js openFromNotice)
            self.open_target("studio")
        elif cmd == "last":
            self.show_window()
            self.window.evaluate_js("window.openLastRecording && window.openLastRecording()")
        elif cmd in ("record", "import", "ask", "settings"):
            self.show_window()
            self.window.evaluate_js(f"window.trayCommand && window.trayCommand('{cmd}')")
        elif cmd == "data":
            from app.paths import DATA_DIR

            os.startfile(str(DATA_DIR))
        elif cmd == "quit":
            self.quit()

    def show_window(self) -> None:
        try:
            self.window.show()
            self.window.restore()
        except Exception:
            pass
        activate_existing_window(timeout=2)

    def quit(self) -> None:
        st = self._status
        if st.get("state") != "idle":
            from app.ui_lang import tr

            MB_YESNO, MB_ICONWARNING, IDYES = 0x4, 0x30, 6
            what = (tr("Идёт запись", "Recording is in progress") if st.get("recording")
                    else tr("Идёт обработка", "Processing is in progress"))
            answer = _user32().MessageBoxW(
                None, what + tr(". Выйти из Verbaliox? Незавершённая работа будет прервана.",
                                ". Exit Verbaliox? Unfinished work will be interrupted."), "Verbaliox",
                MB_YESNO | MB_ICONWARNING | MB_ON_TOP)
            if answer != IDYES:
                return
        self.quitting = True
        self.window.destroy()

    def on_session_end(self) -> None:
        """Windows shuts down or the user signs out: the recordings are finished (FFmpeg and the system
        sound close their files), the window may close. No update is installed now."""
        self.quitting = True
        print("[exit] Windows is shutting down: finishing the work")
        _stop_work()

    def on_closing(self) -> bool:
        from app.database import get_all_settings

        if self.quitting or QUIT_REQUESTED.is_set() or session_ending():  # «Выйти», or Windows shuts down: never vetoed
            self.quitting = True
            return True
        to_tray = (get_all_settings().get("close_to_tray") or "false").lower() == "true"
        if self._status.get("state") == "idle" and not to_tray:
            self.quitting = True
            return True
        if not TRAY_READY.is_set():
            # No tray icon to bring a hidden window back: the work goes on in a minimized window, an idle app closes
            if self._status.get("state") == "idle":
                self.quitting = True
                return True
            threading.Timer(0.05, self.window.minimize).start()
            return False
        # Something runs, or the app stays in the tray by choice (Settings → General): the window hides
        threading.Timer(0.05, self.window.hide).start()
        if self._status.get("recording") or self._status.get("state") == "recording":
            # told at every close while a recording runs: the user may think closing the window stopped it
            self._notify("Verbaliox работает в фоне",
                         "Запись продолжается. Значок в трее — открыть окно или остановить запись.")
            return False
        # told once, for good (asked by the user: the note came at every close); kept in the settings
        if get_all_settings().get("tray_told") != "1" and not self._told_tray:
            self._told_tray = True
            try:
                from app.database import update_settings

                update_settings({"tray_told": "1"})
            except Exception:
                pass
            from app.ui_lang import tr

            if self._status.get("state") != "idle":
                self._notify(tr("Verbaliox работает в фоне", "Verbaliox is running in the background"),
                             tr("Запись или обработка продолжается. Значок в трее — открыть окно или выйти.",
                                "Recording or processing continues. The tray icon opens the window or exits the app."))
            else:
                self._notify(tr("Verbaliox в трее", "Verbaliox is in the tray"),
                             tr("Программа продолжает работать. Значок в трее — открыть окно или выйти.",
                                "The app keeps running. The tray icon opens the window or exits the app."))
        return False

    def _update_in_background(self) -> None:
        """The app now rarely closes (it stays in the tray): an update it downloaded installs while the
        window is hidden and nothing runs, and the app comes back in the tray."""
        from app import updater

        if self.quitting or self._status.get("state") != "idle" or not updater.ready_to_install():
            return
        hwnd = find_app_window(os.getpid())
        if hwnd and _user32().IsWindowVisible(hwnd):
            return  # someone works in the window: on its closing, as before
        global _update_launched
        with _update_lock:  # the installer is started once: a quit meanwhile must not start a second one
            if _update_launched:
                return
            _update_launched = True
        print("[update] installing the downloaded update in the background")
        try:
            updater.launch_installer(restart=True, minimized=True)
        except Exception as e:
            print(f"[update] not started: {e}", file=sys.stderr)
            _update_launched = False
            return
        self.quitting = True
        self.window.destroy()

    def stop(self) -> None:
        self.quitting = True
        self.tray.stop()
        time.sleep(0.3)  # lets the tray thread remove the icon before the process ends


PAGE_PERMISSIONS = ("Microphone", "Camera", "ClipboardRead")


def _page_permission(kind: str) -> bool:
    """A permission the page is given without a question. Screen capture has no kind of its own in older
    WebView2 versions (UnknownPermission there)."""
    kind = kind.rsplit(".", 1)[-1]
    return kind in PAGE_PERMISSIONS or kind == "UnknownPermission" or "Screen" in kind or "Display" in kind


def grant_media_to_app(window, host: str, port: int) -> None:
    """
    The app's own page may use the microphone (and screen capture as a fallback) without asking
    every time: WebView2's prompt shows a bare "http://127.0.0.1:8765 wants to use your
    microphones". Only this origin is granted; anything else still gets the normal prompt.
    """
    origin = f"http://{host}:{port}/"
    done = {"ok": False}

    def _attach() -> None:
        from Microsoft.Web.WebView2.Core import CoreWebView2PermissionState

        def _on_permission(sender, args) -> None:
            try:
                # What the page uses (the microphone, the screen for a video, reading a copied text); any
                # other permission (location, files, sensors…) gets WebView2's own question
                if str(args.Uri).startswith(origin) and _page_permission(str(args.PermissionKind)):
                    args.State = CoreWebView2PermissionState.Allow
            except Exception as e:
                print(f"[permissions] {e}", file=sys.stderr)

        core = window.native.browser.webview.CoreWebView2
        core.PermissionRequested += _on_permission
        done["handler"] = _on_permission  # keeps the delegate alive
        done["ok"] = True

    def _on_loaded() -> None:
        if done["ok"]:
            return
        try:
            from System import Action

            window.native.Invoke(Action(_attach))  # WebView2 is used on its UI thread only
        except Exception as e:
            print(f"[permissions] not set: {e}", file=sys.stderr)

    window.events.loaded += _on_loaded


def _attach_native_drop(window) -> None:
    """Files dropped on the window: WebView2 knows their places on disk and pywebview hands them to a
    Python handler of the drop (the page gets only their content). They go to the page, which adds the
    files where they are instead of copying them (static/js/importdlg.js nativeDropPaths)."""

    def _on_drop(event) -> None:
        try:
            files = ((event or {}).get("dataTransfer") or {}).get("files") or []
            paths = [f.get("pywebviewFullPath") for f in files if isinstance(f, dict) and f.get("pywebviewFullPath")]
            if paths:
                window.evaluate_js(f"window.onNativeDrop && onNativeDrop({json.dumps(paths)})")
        except Exception as e:
            print(f"[drop] {e}", file=sys.stderr)

    def _on_loaded() -> None:  # the page's document is new after each load: the handler goes on it again
        try:
            from webview.dom import DOMEventHandler

            window.dom.document.events.drop += DOMEventHandler(_on_drop)
        except Exception as e:
            print(f"[drop] places of dropped files not available: {e}", file=sys.stderr)

    window.events.loaded += _on_loaded


_update_launched = False
# Two installers at once would replace the program's files together: the window's closing (main thread), the
# thread that ends a hanging window and the update in the background each may start one (found in review)
_update_lock = threading.Lock()


WEBVIEW2_ARGS_ENV = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"
WEBVIEW2_RU = "--lang=ru"


def set_webview_language(env=os.environ) -> None:
    """WebView2 in the language of the interface. It takes the language of Windows, and with an English one the
    time fields of the Russian interface were 12-hour: «0930» came out as 21:30 (found on a PC). The English
    interface keeps the language of Windows with its time format. Read when the window is made: a switch of the
    language applies at the next start."""
    from app.ui_lang import is_en

    # ours is taken out first: a program started again by this one inherits the variable
    args = [a for a in env.get(WEBVIEW2_ARGS_ENV, "").split() if a != WEBVIEW2_RU]
    if not is_en():
        args.append(WEBVIEW2_RU)
    if args:
        env[WEBVIEW2_ARGS_ENV] = " ".join(args)
    else:
        env.pop(WEBVIEW2_ARGS_ENV, None)


WEBVIEW2_CLIENT = r"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"


def webview2_installed() -> bool:
    """The Microsoft Edge WebView2 Runtime the window needs (its version in the registry, as Microsoft
    documents). Unsure (no registry here, an error): taken as installed, the window is tried."""
    if sys.platform != "win32":
        return True
    try:
        import winreg
    except ImportError:
        return True
    places = [(winreg.HKEY_LOCAL_MACHINE, "SOFTWARE\\WOW6432Node\\" + WEBVIEW2_CLIENT),
              (winreg.HKEY_LOCAL_MACHINE, "SOFTWARE\\" + WEBVIEW2_CLIENT),
              (winreg.HKEY_CURRENT_USER, "Software\\" + WEBVIEW2_CLIENT)]
    try:
        for root, path in places:
            try:
                with winreg.OpenKey(root, path) as k:
                    pv = str(winreg.QueryValueEx(k, "pv")[0] or "")
                    if pv and pv != "0.0.0.0":
                        return True
            except OSError:
                continue
        return False
    except Exception:
        return True


def _tell_no_webview2() -> None:
    """Said once, without stopping the start: the browser opens meanwhile."""
    def show() -> None:
        try:
            from app.ui_lang import tr

            _user32().MessageBoxW(
                None, tr("Для окна Verbaliox нужен компонент Microsoft Edge WebView2 Runtime, его нет на этом компьютере.\n\n"
                         "Программа откроется в браузере. Чтобы работать в своём окне, установите WebView2 Runtime "
                         "с сайта Microsoft (поиск: «WebView2 Runtime») и запустите Verbaliox снова.",
                         "The Verbaliox window needs Microsoft Edge WebView2 Runtime, which is not installed on this computer.\n\n"
                         "The app opens in the browser instead. To use the app window, install WebView2 Runtime "
                         "from the Microsoft website (search for “WebView2 Runtime”) and start Verbaliox again."),
                "Verbaliox", 0x40 | 0x40000)  # information, on top
        except Exception:
            pass

    threading.Thread(target=show, daemon=True).start()


def session_ending() -> bool:
    """Windows is shutting down or signing the user out (SM_SHUTTINGDOWN)."""
    try:
        return sys.platform == "win32" and bool(_user32().GetSystemMetrics(0x2000))
    except Exception:
        return False


_stop_lock = threading.Lock()


def _stop_work() -> None:
    """Before the process ends: recordings finished, work processes ended (app/shutdown.py). One call at a
    time: the window closed, the main thread finishes the recordings while the thread that ends a hanging
    window (_exit_soon) calls this too two seconds later; it waits here for the first to be done instead of
    ending the process with os._exit while FFmpeg still writes the end of a screen recording (found in review)."""
    with _stop_lock:
        _stop_work_now()


def _stop_work_now() -> None:
    remove_pid_file()
    try:
        from app import shutdown

        shutdown.stop_all()
    except Exception as e:
        print(f"[exit] {e}", file=sys.stderr)
    try:  # an end by quitting or by Windows shutting down: the next start counts no crash (app/main.py)
        from app.database import update_settings
        from app.main import CLEAN_EXIT_KEY

        update_settings({CLEAN_EXIT_KEY: "1"})
    except Exception as e:
        print(f"[exit] {e}", file=sys.stderr)


def _install_update_on_exit() -> None:
    """A downloaded update (automatic updates on) is installed when the app closes; not while Windows
    shuts down (it would be cut off half-way)."""
    global _update_launched
    with _update_lock:
        if _update_launched or session_ending():
            return
        _update_launched = True
    try:
        from app import updater

        if updater.install_on_exit():
            print("[update] installing the downloaded update on exit")
    except Exception as e:
        print(f"[update] not installed on exit: {e}", file=sys.stderr)


def show_info_box(text: str) -> None:
    if sys.platform == "win32" and "--headless" not in sys.argv:
        try:
            MB_ICONINFORMATION = 0x40
            _user32().MessageBoxW(None, text, "Verbaliox", MB_ICONINFORMATION | MB_ON_TOP)
            return
        except Exception:
            pass
    print(text)


def show_error_box(text: str) -> None:
    # --headless runs without a window, maybe with nobody at the screen: a message box would wait forever
    if sys.platform == "win32" and "--headless" not in sys.argv:
        try:
            MB_ICONERROR = 0x10
            _user32().MessageBoxW(None, text, "Verbaliox", MB_ICONERROR | MB_ON_TOP)
            return
        except Exception:
            pass
    print(text, file=sys.stderr)


def main() -> None:
    import atexit

    import uvicorn

    atexit.register(_stop_work)  # the browser and headless modes end through Python's own exit

    from app.hardware import register_cuda_dlls

    set_app_user_model_id()

    parser = argparse.ArgumentParser(description="Verbaliox Desktop Studio")
    parser.add_argument("--host", default="127.0.0.1", help="Server host")
    parser.add_argument("--port", type=int, default=8765, help="Server port")
    parser.add_argument("--browser", action="store_true", help="Open in external web browser")
    parser.add_argument("--headless", action="store_true", help="Run server without GUI window")
    # Started with Windows (app/autostart.py): in the tray, the window shown from the tray icon
    parser.add_argument("--minimized", action="store_true", help="Start in the tray without showing the window")
    args = parser.parse_args()

    if args.host not in ("127.0.0.1", "localhost", "::1"):
        # Allow the explicitly chosen host in the server's Host header check
        os.environ["VERBALIOX_ALLOWED_HOSTS"] = args.host
    args.port, already_running = choose_port(args.host, args.port)

    if args.headless:
        if not already_running:
            register_cuda_dlls()
            threading.Thread(
                target=lambda: wait_for_server(args.host, args.port)
                # printed for whoever runs it by hand, who may open it much later than a one-time
                # address lives: this mode keeps the token address
                and print(f"Verbaliox: http://{args.host}:{args.port}/?token={read_session_token()}", flush=True),
                daemon=True,
            ).start()
            uvicorn.run("app.main:app", host=args.host, port=args.port, log_level="info", access_log=False,  # the address holds the session token
                timeout_graceful_shutdown=3)
        return

    if not args.browser:
        if not acquire_single_instance():
            # A second double-click shows the window that is already open instead of a second copy;
            # an instance that is just closing is waited for
            outcome = wait_for_other_instance()
            print(f"Another Verbaliox instance: {outcome}")
            if outcome == "activated" or (outcome == "timeout" and not recover_stuck_instance()):
                return
        # An update cut off half-way (the computer switched off): the previous version back first
        try:
            from app import updater as _upd
            from app.paths import APP_DIR as _APP, DATA_DIR as _DATA

            if _upd.installer_running(_DATA):
                # files are being replaced now: this start waits for the installer instead of rolling them back
                from app.ui_lang import tr

                show_info_box(tr("Идёт установка обновления Verbaliox.\n\n"
                                 "Когда она закончится, программа откроется сама или её можно будет открыть снова.",
                                 "A Verbaliox update is being installed.\n\n"
                                 "When it finishes, the app opens by itself, or it can be opened again."))
                return
            if _upd.recover_interrupted(_APP, _DATA):
                print("[update] an update cut off half-way: the previous version was put back")
        except Exception as e:
            print(f"[update] recovery: {e}", file=sys.stderr)
        # An installation made on Python 3.10 moves its environment to 3.11 once (app/envmove.py):
        # that runs outside this environment, so the app quits and is started again by it
        from app import envmove
        from app.paths import APP_DIR, DATA_DIR

        if envmove.needed(APP_DIR, DATA_DIR) and envmove.launch(APP_DIR, DATA_DIR):
            return
        envmove.cleanup(APP_DIR, DATA_DIR)
        from app.paths import UV_CACHE_DIR

        shutil.rmtree(UV_CACHE_DIR, ignore_errors=True)  # packages uv downloaded for an install that is over
        drop_former_launcher(APP_DIR)
        from app.pyenv import mark_requirements

        mark_requirements(APP_DIR, only_if_missing=True)  # an environment from before the mark
        write_pid_file()
        # A previous instance may still be releasing the port for a moment
        for _ in range(50):
            if not is_port_in_use(args.host, args.port) or not probe_server(args.host, args.port):
                break
            time.sleep(0.2)
        args.port, already_running = choose_port(args.host, args.port)
        server_thread = None
        try:
            import webview

            if not webview2_installed():
                # Found in the audit: without the WebView2 Runtime pywebview falls back to the old IE engine
                # in silence, and the window stays on «Запуск…». The app opens in the browser, and says why
                _tell_no_webview2()
                raise RuntimeError("Microsoft Edge WebView2 Runtime is not installed")
            if not already_running:
                # The database before the tray and «Start with Windows», which read the settings: the server
                # made it a moment later, and the first start said «no such table: settings» (no tray icon)
                try:
                    from app.database import init_db

                    init_db()
                    from app import work_modes

                    # the work modes made from the user's settings before the tray offers them (a pick made
                    # before that wrote the mode over the settings of a version without modes)
                    work_modes.ensure()
                except Exception as e:
                    print(f"[db] {e}", file=sys.stderr)
            server_lock = threading.Lock()

            def _start_server() -> None:
                # Once the window's WebView2 is up (see _on_gui_ready): the server loads torch, CUDA and
                # ONNX Runtime libraries and changes where DLLs are found; done while WebView2 made its first
                # profile, the first start ended in an access violation inside WebView2 (a user's log)
                nonlocal server_thread
                with server_lock:
                    if server_thread is None and not already_running:
                        print("Starting Verbaliox local AI server...")
                        server_thread = start_server_in_thread(args.host, args.port)

            webview.settings["ALLOW_DOWNLOADS"] = True
            set_webview_language()
            # The app's page once the server answers; until then a loading screen (see open_app_when_ready)
            window = webview.create_window(
                title=WINDOW_TITLE,
                url=window_url(args.host, args.port) if already_running else None,
                html=None if already_running else LOADING_HTML,
                width=1460,
                height=900,
                min_size=(1100, 700),
                background_color="#141416",
                text_select=True,
                js_api=WindowApi(args.host, args.port),
                hidden=args.minimized,
            )
            try:
                from app import autostart

                autostart.sync()  # the Run key follows the setting and this program folder
                autostart.sync_installed_version()  # "Installed apps" shows the version updated in place
            except Exception as e:
                print(f"[autostart] {e}", file=sys.stderr)
            tray = None
            try:
                tray = TrayController(window)
                if tray.start():
                    TRAY_READY.set()
                from app import updater

                updater.exit_hooks.append(tray.stop)
                updater.exit_hooks.append(_stop_work)
            except Exception as e:  # the app works without the tray icon
                print(f"[tray] not available: {e}", file=sys.stderr)

            def _exit_soon() -> None:
                # Closing the window while WebView2 is still loading can leave webview.start()
                # hanging: the process would keep the single-instance lock without a window
                def _hard_exit() -> None:
                    time.sleep(2.0)
                    print("Window closed: ending the process")
                    if tray is not None:
                        tray.stop()
                    _stop_work()
                    _install_update_on_exit()
                    os._exit(0)

                threading.Thread(target=_hard_exit, daemon=True).start()

            window.events.closed += _exit_soon
            grant_media_to_app(window, args.host, args.port)
            _attach_native_drop(window)
            icon_arg = str(ICO_PATH) if ICO_PATH.exists() else None
            # A persistent profile in the data folder: the page's own saved preferences (volume,
            # last tabs, ...) survive a restart; private mode (pywebview's default) forgets them
            from app.paths import DATA_DIR

            from app.applog import LOG_FILE

            def _on_gui_ready() -> None:
                apply_native_window_icon_and_hide_console()
                if not already_running:
                    # the loading screen shown means WebView2 is ready; a hidden window (started with
                    # Windows) may not load it: the server starts after a few seconds anyway
                    try:
                        window.events.loaded.wait(SERVER_AFTER_WINDOW_SEC)
                    except Exception:
                        time.sleep(1.0)
                    _start_server()
                    threading.Thread(target=open_app_when_ready, args=(window, args.host, args.port, str(LOG_FILE)),
                                     daemon=True, name="open_app").start()

            webview.start(func=_on_gui_ready, icon=icon_arg,
                          private_mode=False, storage_path=str(DATA_DIR / "webview"))
            if tray is not None:
                tray.stop()
            _stop_work()
            _install_update_on_exit()
            os._exit(0)
        except Exception as e:
            print(f"[!] Native window fallback to browser ({e})...")
        if server_thread is not None:
            # The server already runs in this process: a second one would only fail on the busy port
            wait_for_server(args.host, args.port)
            webbrowser.open(app_url(args.host, args.port))
            server_thread.join()
            return

    # Fallback: regular browser mode
    if already_running:
        webbrowser.open(app_url(args.host, args.port))
        return

    def _open_browser():
        wait_for_server(args.host, args.port)
        webbrowser.open(app_url(args.host, args.port))

    threading.Thread(target=_open_browser, daemon=True).start()
    register_cuda_dlls()
    uvicorn.run("app.main:app", host=args.host, port=args.port, log_level="info", access_log=False,  # the address holds the session token
                timeout_graceful_shutdown=3)


def _startup_failed(log_file) -> None:
    """Shows why the app did not start; without the log (the data folder unusable) it goes to %TEMP%."""
    import tempfile
    import traceback

    text = traceback.format_exc()
    if log_file is None:
        log_file = Path(tempfile.gettempdir()) / "verbaliox-start-error.log"
        try:
            log_file.write_text(text, encoding="utf-8")
        except OSError:
            pass
    else:
        print(text, file=sys.stderr)
    hint = ("\n\nЕсли установка прерывалась, запустите setup.bat ещё раз." if isinstance(sys.exc_info()[1], ImportError)
            else "")
    show_error_box(
        "Не удалось запустить Verbaliox.\n\n"
        f"Подробности записаны в журнал:\n{log_file}{hint}\n\n"
        "Verbaliox could not start. Details are in the log file above."
    )


if __name__ == "__main__":
    LOG_FILE = None
    try:
        from app.applog import LOG_FILE, start_file_log

        if "--headless" not in sys.argv:
            start_file_log()
        main()
    except SystemExit:
        raise
    except BaseException:
        _startup_failed(LOG_FILE)
        sys.exit(1)  # the launcher (build_exe.py) shows nothing more for exit code 1
