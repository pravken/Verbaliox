"""
The calendar of the classic Outlook installed on this computer (Microsoft 365 / Exchange / Outlook.com:
the same calendar Teams shows its meetings in). Read through Outlook's own automation interface with
the PowerShell that comes with Windows: no link to publish, no sign-in, nothing leaves the computer.

The new Outlook ("Outlook (new)") and Outlook on the web have no such interface: for them the calendar
is added by its published .ics link (app/calendar_ics.py).

Selected in Settings -> Integrations -> Calendar as the source "outlook". Recurring meetings come
already expanded by Outlook; cancelled ones and all-day events are left out.
"""

import json
import subprocess
import sys
from datetime import datetime
from typing import Any, Dict, List, Optional, Set

SOURCE = "outlook"
NO_PROFILE = ("Классический Outlook не настроен: в нём нет почтового профиля. Для нового Outlook и Outlook в браузере "
              "добавьте опубликованную ссылку .ics")
DAYS_BACK = 1
DAYS_AHEAD = 14
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _response(v: object) -> str:
    """Outlook's ResponseStatus as a word: 1 organizer and 3 accepted → "accepted", 2 → "tentative", 4 → "declined",
    0 / 5 (an invitation not answered, or an appointment of one's own) → ""."""
    try:
        n = int(v)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return ""
    return {1: "accepted", 3: "accepted", 2: "tentative", 4: "declined"}.get(n, "")


# Outlook's Restrict reads the dates in the format of the Windows region settings, which PowerShell's ToString('g')
# may not give (found in a user's log: day/month read as month/day, the calendar found meetings only on the days that
# read the same both ways). The formats are tried in turn, the region's own first, until what Outlook gives lies in the
# span asked for; whatever it gives is kept to the span.
# MeetingStatus 5 / 7: the meeting was cancelled (by the organizer / received cancelled).
# Sorted by start before IncludeRecurrences, as Outlook's documentation asks: the other way round the occurrences
# of a recurring meeting are not expanded reliably (found in an audit). One appointment Outlook cannot read (a
# property refused by its security prompt) is left out, not the whole calendar.
_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ol = New-Object -ComObject Outlook.Application
$ns = $ol.GetNamespace('MAPI')
$me = ''
try { $me = $ns.CurrentUser.Name } catch {}
$items = $ns.GetDefaultFolder(9).Items
$items.Sort('[Start]')
$items.IncludeRecurrences = $true
$fromD = (Get-Date).Date.AddDays(-__BACK__)
$toD = (Get-Date).Date.AddDays(__AHEAD__)
$inv = [Globalization.CultureInfo]::InvariantCulture
$cur = [Globalization.CultureInfo]::CurrentCulture
$fmts = @()
try {
  $intl = Get-ItemProperty 'HKCU:\Control Panel\International'
  if ($intl.sShortDate -and $intl.sShortTime) { $fmts += ,@(($intl.sShortDate + ' ' + $intl.sShortTime), $cur) }
} catch {}
$fmts += ,@('g', $cur)
$fmts += ,@('dd.MM.yyyy HH:mm', $inv)
$fmts += ,@('MM/dd/yyyy hh:mm tt', $inv)
$fmts += ,@('yyyy-MM-dd HH:mm', $inv)
$best = @()
$used = ''
$tried = @{}
foreach ($f in $fmts) {
  $filter = "[Start] >= '" + $fromD.ToString($f[0], $f[1]) + "' AND [Start] <= '" + $toD.ToString($f[0], $f[1]) + "'"
  if ($tried.ContainsKey($filter)) { continue }
  $tried[$filter] = 1
  try {
    $found = $items.Restrict($filter)
  } catch { continue }
  $out = @()
  $seen = 0
  $inRange = 0
foreach ($a in $found) {
  try {
  $seen++
  if ($seen -gt 4 * __MAX__ -or ($seen -gt 50 -and $inRange -eq 0)) { break }  # another span: the next format
  $s = $a.Start
  if ($s -lt $fromD -or $s -gt $toD) { continue }
  $inRange++
  if ($a.AllDayEvent) { continue }
  if ($a.MeetingStatus -eq 5 -or $a.MeetingStatus -eq 7) { continue }
  $people = @()
  foreach ($r in @($a.RequiredAttendees, $a.OptionalAttendees)) {
    if ($r) { $people += ($r -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ne $me }) }
  }
  $out += [pscustomobject]@{
    uid = [string]$a.GlobalAppointmentID
    title = [string]$a.Subject
    start = $s.ToString('yyyy-MM-ddTHH:mm:ss', $inv)
    end = $a.End.ToString('yyyy-MM-ddTHH:mm:ss', $inv)
    location = [string]$a.Location
    join = ([regex]::Match(([string]$a.Location + ' ' + [string]$a.Body), 'https://(teams\.microsoft\.com/l/meetup-join|teams\.microsoft\.com/meet|teams\.live\.com/meet|([\w-]+\.)?zoom\.us/[jw]/|meet\.google\.com/|[\w-]+\.webex\.com/)[^\s<>]*')).Value  # no double quote here: the script is a command-line argument
    attendees = @($people)
    response = [int]$a.ResponseStatus
  }
  } catch { continue }
  if ($out.Count -ge __MAX__) { break }
}
  if ($out.Count -gt $best.Count) { $best = $out; $used = $f[0] }
  # the dates read as meant: what Outlook gave lies in the span (read the other way round, day and month swapped,
  # it gave other months). On a long span a bound misread inside it gives only a part, all in the span: the formats
  # are all tried there, the fullest kept (found in a review)
  if (__LONG__ -eq 0 -and $inRange -gt 0 -and $inRange * 5 -ge $seen * 4) { break }
}
ConvertTo-Json -InputObject ([pscustomobject]@{ me = [string]$me; fmt = [string]$used; items = @($best) }) -Depth 5 -Compress
"""


# Where classic Outlook keeps its mail profiles: 2013 and later per Office version, before it the
# Windows Messaging Subsystem. With none, starting Outlook opens its first-run wizard («Welcome to
# Outlook») instead of the calendar, and every new read opened it again (found by the user: the
# wizard kept coming back after the calendar source was set to Outlook).
_PROFILE_KEYS = (r"Software\Microsoft\Office\16.0\Outlook\Profiles", r"Software\Microsoft\Office\15.0\Outlook\Profiles",
                 r"Software\Microsoft\Windows NT\CurrentVersion\Windows Messaging Subsystem\Profiles")


def supported() -> bool:
    """Classic Outlook is registered for automation on this computer."""
    if sys.platform != "win32":
        return False
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, r"Outlook.Application\CLSID"):
            return True
    except OSError:
        return False


def has_profile() -> bool:
    """Classic Outlook has a mail profile set up: it opens without its first-run wizard."""
    if sys.platform != "win32":
        return False
    import winreg

    for key in _PROFILE_KEYS:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as k:
                if winreg.QueryInfoKey(k)[0] > 0:  # at least one profile
                    return True
        except OSError:
            continue
    return False


def _outlook_pids() -> Optional[Set[int]]:
    """The process ids of the Outlook running now; None when not known."""
    try:
        res = subprocess.run(["tasklist", "/FI", "IMAGENAME eq OUTLOOK.EXE", "/FO", "CSV", "/NH"], capture_output=True,
                             text=True, errors="replace", timeout=15, creationflags=_NO_WINDOW)
    except (OSError, subprocess.SubprocessError):
        return None
    pids = set()
    for line in (res.stdout or "").splitlines():
        cells = [c.strip().strip('"') for c in line.split('","')]
        if len(cells) >= 2 and cells[0].strip('"').lower() == "outlook.exe" and cells[1].isdigit():
            pids.add(int(cells[1]))
    return pids


def _has_visible_window(pid: int) -> bool:
    """The process shows a window (the main window, a password or profile prompt): someone may be using it.
    Not known counts as shown."""
    if sys.platform != "win32":
        return True
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        found = []
        proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def look(hwnd, _):
            owner = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
            if owner.value == pid and user32.IsWindowVisible(hwnd):
                found.append(hwnd)
                return False
            return True

        user32.EnumWindows(proc(look), 0)
        return bool(found)
    except Exception:  # noqa: BLE001 - not known: treated as in use
        return True


def _close_started_outlook(before: Optional[Set[int]]) -> None:
    """The Outlook this read started, left hanging with no window, is asked to close. Outlook runs as one
    instance, so the one the user opened (or opened meanwhile, or is typing a password in) must stay: only
    a process that was not there before the read and shows no window, and never forced (no /F)."""
    if before is None:
        return
    now = _outlook_pids()
    if not now:
        return
    for pid in sorted(now - before):
        if _has_visible_window(pid):
            continue
        try:
            subprocess.run(["taskkill", "/PID", str(pid)], capture_output=True, timeout=15, creationflags=_NO_WINDOW)
        except (OSError, subprocess.SubprocessError):
            pass


def fetch(days_back: int = DAYS_BACK, days_ahead: int = DAYS_AHEAD, limit: int = 300,
          timeout: int = 90) -> List[Dict[str, Any]]:
    """Meetings from yesterday to two weeks ahead, as app/calendar_ics.py events. A longer span (days_back,
    days_ahead, more meetings and time: limit, timeout) for the titles of old recordings (calendar_ics.events_between)."""
    if not supported():
        raise RuntimeError("Классический Outlook на этом компьютере не найден. Для нового Outlook и Outlook в браузере "
                           "добавьте опубликованную ссылку .ics")
    if not has_profile():
        raise RuntimeError(NO_PROFILE)
    before = _outlook_pids()
    script = (_SCRIPT.replace("__BACK__", str(int(days_back))).replace("__AHEAD__", str(int(days_ahead)))
              .replace("__MAX__", str(int(limit))).replace("__LONG__", "1" if days_back + days_ahead > 31 else "0"))
    from app.paths import powershell_exe

    try:
        res = subprocess.run([powershell_exe(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
                             capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
                             creationflags=_NO_WINDOW)
    except subprocess.TimeoutExpired:
        _close_started_outlook(before)
        raise RuntimeError("Outlook не ответил за 90 секунд (возможно, ждёт выбора профиля или пароля)" if timeout <= 90
                           else "Outlook не ответил за 5 минут (возможно, ждёт выбора профиля или пароля)")
    if res.returncode != 0:
        raise RuntimeError("Outlook: " + ((res.stderr or res.stdout or "").strip().splitlines() or ["ошибка"])[-1][:200])
    _remember_me(owner(res.stdout))
    _note_format(res.stdout)
    return parse(res.stdout)


_last_format = None


def _note_format(text: str) -> None:
    """The date format Outlook understood, in the log when it changes (one read every few minutes)."""
    global _last_format
    try:
        data = _read(text)
    except ValueError:
        return
    fmt = str(data.get("fmt") or "") if isinstance(data, dict) else ""
    if fmt != _last_format:
        _last_format = fmt
        print(f"[calendar] Outlook read with the date format «{fmt or '-'}»", flush=True)


def _read(text: str) -> Any:
    return json.loads((text or "").strip() or "[]")


def owner(text: str) -> str:
    """The name of the calendar's owner (Outlook's current user): the script leaves it out of the invitees."""
    try:
        data = _read(text)
    except ValueError:
        return ""
    return str(data.get("me") or "").strip()[:200] if isinstance(data, dict) and "items" in data else ""


def _remember_me(name: str) -> None:
    """The owner's name kept (setting calendar_me): the user's own voice is no stranger to the meeting
    (app/calendar_match.py), whether or not «Это я» (my_name) is filled in."""
    if not name:
        return
    try:
        from app.database import get_all_settings, update_settings

        if (get_all_settings().get("calendar_me") or "") != name:
            update_settings({"calendar_me": name})
    except Exception as e:  # the calendar is read all the same
        print(f"[calendar] the owner's name not kept: {e}", flush=True)


def parse(text: str) -> List[Dict[str, Any]]:
    data = _read(text)
    if isinstance(data, dict) and "items" in data:  # {me, items}; before 0.9.11 the list alone
        data = data.get("items") or []
    if isinstance(data, dict):  # PowerShell 5 gives one object instead of a list of one
        data = [data]
    from app.calendar_ics import cancelled_title

    out = []
    for it in data or []:
        if cancelled_title(str(it.get("title") or "")):  # cancelled, still in the calendar as an ordinary meeting
            continue
        try:
            start = datetime.fromisoformat(str(it["start"]))
            end = datetime.fromisoformat(str(it["end"]))
        except (KeyError, ValueError):
            continue
        from app.meeting_join import find

        join = find(str(it.get("join") or ""))  # checked again: only a link of a call service
        attendees = it.get("attendees") or []
        if isinstance(attendees, str):
            attendees = [attendees]
        out.append({"uid": str(it.get("uid") or ""), "title": str(it.get("title") or "").strip(), "start": start,
                    "end": end if end > start else start, "attendees": [str(a) for a in attendees if str(a).strip()],
                    "rrule": "", "exdates": [], "all_day": False, "status": "", "response": _response(it.get("response")),
                    "location": str(it.get("location") or "")[:200], "join": join,
                    "online": bool(join) or "://" in str(it.get("location") or "")})
    return out
