"""
When an imported recording was made: the time its container metadata says (the camera, the phone, the
dictaphone wrote it), else the date the file was last changed. Kept in meetings.recorded_at, apart from
meetings.created_at (when it was added to the program); meetings.recorded_from says where the date came from:

  'meta'      — the file's own metadata (creation_time, com.apple.quicktime.creationdate, date)
  'file'      — the file's modification date (no metadata date in it)
  'recording' — the start of a recording made in the program (the studio, a dictation)
  'link'      — the publication date given by the site of a link import
  'added'     — none of these: the date it was added
  ''          — not worked out yet (recordings stored before this column: see backfill_loop)

The library's older imports are gone through once in the background (backfill_loop): their media is read
and recorded_from filled, so the next start finds nothing to do.
"""

import json
import subprocess
import threading
import time
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

PROBE_TIMEOUT = 5.0
# The tags read, most precise first: the QuickTime one carries the camera's own time zone
_TIME_TAGS = ("com.apple.quicktime.creationdate", "creation_time", "date", "date_recorded", "creation_date")
_UTC_TAGS = {"creation_time"}  # written in UTC by the formats that have it (MP4/MOV, Matroska); others: local
EARLIEST_YEAR = 1980  # 1904 (QuickTime's zero) and 1970 (the Unix one) are files without a real date
LATEST_YEAR = 2999  # 9999-12-31 and the like: placeholders too (Windows has no local time after 3000)

BACKFILL_DELAY_SEC = 90.0  # after the start: the page, the models and the queue first
BACKFILL_PAUSE_SEC = 1.0  # between two files: a library of thousands takes minutes, nothing waits for it

_started = False
_lock = threading.Lock()


def _local(dt: datetime) -> Optional[datetime]:
    """A naive local time made aware, or None for one the system cannot put in local time: Windows' C library
    raises OSError [Errno 22] before 1970 and after 3000 (a placeholder date of a file is not an import error)."""
    if not EARLIEST_YEAR <= dt.year <= LATEST_YEAR:
        return None
    try:
        return dt.astimezone()
    except (OSError, OverflowError, ValueError):
        return None


def _parse(value: str, utc: bool) -> Optional[datetime]:
    """An aware datetime from a tag's text, or None. Day-only values are taken at noon (local)."""
    s = str(value or "").strip()
    if not s:
        return None
    if len(s) == 8 and s.isdigit():  # 20240315 (yt-dlp, some recorders)
        s = f"{s[:4]}-{s[4:6]}-{s[6:]}"
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        try:
            day = datetime.strptime(s, "%Y-%m-%d")
        except ValueError:
            return None
        return _local(day.replace(hour=12))
    t = s.replace(" ", "T", 1)
    if t.endswith(("Z", "z")):
        t = t[:-1] + "+00:00"
    # +0300 (QuickTime) -> +03:00, as fromisoformat of older Pythons wants it
    if len(t) > 5 and t[-5] in "+-" and t[-4:].isdigit() and "T" in t:
        t = t[:-5] + t[-5:-2] + ":" + t[-2:]
    # fractions of a second of any length (ffprobe writes six digits; some files nine)
    head, dot, rest = t.partition(".")
    if dot:
        digits = ""
        while rest and rest[0].isdigit():
            digits, rest = digits + rest[0], rest[1:]
        t = head + (("." + (digits + "000000")[:6]) if digits else "") + rest
    try:
        dt = datetime.fromisoformat(t)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc) if utc else _local(dt)
    return dt


def _valid(dt: Optional[datetime]) -> bool:
    if dt is None:
        return False
    return dt.year >= EARLIEST_YEAR and dt <= datetime.now(timezone.utc) + timedelta(days=1)


def creation_time(info: Dict[str, Any]) -> str:
    """The local time («YYYY-MM-DD HH:MM:SS») a file's metadata says it was made (ffprobe's JSON with its
    format and stream tags), or '' when it has none worth taking: the format's tags first, the streams' after."""
    places = [(info.get("format") or {}).get("tags") or {}]
    places += [(st or {}).get("tags") or {} for st in info.get("streams") or []]
    for tags in places:
        low = {str(k).lower(): v for k, v in tags.items()}
        for key in _TIME_TAGS:
            dt = _parse(low.get(key, ""), key in _UTC_TAGS)
            if _valid(dt):
                try:
                    return datetime.fromtimestamp(dt.timestamp()).strftime("%Y-%m-%d %H:%M:%S")
                except (OSError, OverflowError, ValueError):
                    continue
    return ""


def probe(path: Path, timeout: float = PROBE_TIMEOUT) -> Optional[str]:
    """creation_time() of a file read with ffprobe (the tags only: a fraction of a second). None: it could not
    be read (no ffprobe, a timeout), as opposed to '' — read, with no date in it."""
    from app.ffmpeg_manager import find_tool

    tool = find_tool("ffprobe")
    if not tool:
        return None
    try:
        proc = subprocess.run(
            [tool, "-v", "error", "-show_entries", "format_tags:stream_tags", "-of", "json", "-i", str(path)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        info = json.loads(proc.stdout or "{}")
        return creation_time(info if isinstance(info, dict) else {})
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def recorded_time(path: Path, fallback: str = "") -> Tuple[str, str]:
    """(recorded_at, recorded_from) of an imported file: its metadata's time, else `fallback` (the file's date
    as the browser or the disk gave it), else nothing (the date it is added is taken)."""
    meta = probe(path)
    if meta:
        return meta, "meta"
    if fallback:
        return fallback, "file"
    return "", "added"


# --- The recordings stored before recorded_from ---
def _todo() -> list:
    from app.database import _db_lock, get_connection

    with _db_lock:
        conn = get_connection()
        # made in the program: the start of the recording, nothing to read
        conn.execute("UPDATE meetings SET recorded_from = 'recording' WHERE COALESCE(recorded_from, '') = '' "
                     "AND source IN ('recording', 'dictation')")
        conn.commit()
        rows = conn.execute(
            "SELECT id, media_path, recorded_at, created_at FROM meetings WHERE COALESCE(recorded_from, '') = '' "
            "AND source NOT IN ('recording', 'dictation') AND media_path != '' AND COALESCE(media_removed, 0) = 0 "
            "ORDER BY id DESC").fetchall()
        conn.close()
    return [dict(r) for r in rows]


def backfill_once(pause: float = BACKFILL_PAUSE_SEC) -> int:
    """Goes through the imports without recorded_from whose file is there: the metadata's time replaces the file
    date taken when it was added. Returns how many changed. A recording whose file is missing is left as it is
    (read again at a later start, when the drive may be back); with no ffprobe nothing is marked."""
    from app.database import _db_lock, get_connection
    from app import events

    changed = 0
    for r in _todo():
        path = Path(r["media_path"])
        try:
            if not path.is_file():
                continue
        except OSError:
            continue
        try:
            meta = probe(path)
        except Exception:  # one file must not stop the others (nor every later start at the same file)
            traceback.print_exc()
            continue
        if meta is None:
            from app.ffmpeg_manager import find_tool

            if not find_tool("ffprobe"):
                break  # read at a later start, once FFmpeg is installed
            meta = ""  # the file could not be read: its date stays
        old = str(r["recorded_at"] or "")
        if meta:
            at, source = meta, "meta"
        else:
            at, source = old, ("added" if not old or old == r["created_at"] else "file")
        with _db_lock:
            conn = get_connection()
            conn.execute("UPDATE meetings SET recorded_at = ?, recorded_from = ? WHERE id = ? AND COALESCE(recorded_from, '') = ''",
                         (at or r["created_at"], source, r["id"]))
            conn.commit()
            conn.close()
        if at != old:
            changed += 1
        if pause:
            time.sleep(pause)
    if changed:
        events.publish({"type": "list"})
    return changed


def _run() -> None:
    time.sleep(BACKFILL_DELAY_SEC)
    try:
        n = backfill_once()
        if n:
            print(f"[media_date] recording dates from file metadata: {n}", flush=True)
    except Exception:
        traceback.print_exc()


# --- Files just added by their path ---
# The date of a file added by its path is read after the import answers: an ffprobe per file (a second or
# more each on a cold or sleeping disk, Defender scanning ffprobe.exe) held the page with nothing shown.
# The recording is listed at once with the file's date; this worker puts the metadata's time in its place.
_soon = threading.Event()
_soon_started = False


def read_soon() -> None:
    """Reads the dates of the imports still without recorded_from, in the background, as soon as possible."""
    global _soon_started
    with _lock:
        if not _soon_started:
            _soon_started = True
            threading.Thread(target=_soon_loop, daemon=True, name="media_date_new").start()
    _soon.set()


def _soon_loop() -> None:
    while True:
        _soon.wait()
        _soon.clear()
        try:
            backfill_once(pause=0)
        except Exception:
            traceback.print_exc()


def start() -> None:
    global _started
    with _lock:
        if not _started:
            _started = True
            threading.Thread(target=_run, daemon=True, name="media_date").start()
