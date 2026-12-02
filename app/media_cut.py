"""
Cutting a recording into a shorter file (FFmpeg trim + concat):

- "clean": only the speech, from the word timings of the current transcript, without the fillers
  that «Без запинок» hides (text_utils.filler_view: the text itself keeps them); a pause longer
  than MAX_GAP_SEC is shortened to a short breath.
- "highlights": the key moments of the recording (decisions, tasks, conclusions) picked by the
  analysis model from the transcript, each a few tens of seconds, joined into a short reel.

The original file is never changed; video is re-encoded (cuts must land on any frame).
"""

import re
import subprocess
import threading
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

Interval = Tuple[float, float]

MAX_GAP_SEC = 0.6     # a longer silence between words is cut (down to 2 * PAD_SEC)
PAD_SEC = 0.12        # kept around speech so words do not start or end abruptly
HIGHLIGHT_MIN_SEC, HIGHLIGHT_MAX_SEC = 8.0, 75.0
# "Clean sound": hum and rumble cut, steady noise removed (FFmpeg's own FFT denoiser, no model),
# speech levelled. Mild settings: voices must not sound processed.
# The levelling's boundary mode (b=1) keeps the first and the last seconds at the level of the rest (reported: speech
# from 0:00 and up to the end was faded out in «Чистый звук»)
DENOISE_FILTER = "highpass=f=70,lowpass=f=12000,afftdn=nr=12:nf=-30:tn=1,dynaudnorm=f=250:g=15:p=0.9:b=1"
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def merge(intervals: List[Interval], join_gap: float = 0.0) -> List[Interval]:
    out: List[Interval] = []
    for a, b in sorted(intervals):
        if b <= a:
            continue
        if out and a <= out[-1][1] + join_gap:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def _spoken(segments: List[Dict[str, Any]]) -> List[Interval]:
    """The words of the transcript (whole segments without word timings), fillers left out."""
    from app.text_utils import clean_filler_words_in_segments

    cleaned, _ = clean_filler_words_in_segments(segments)
    raw: List[Interval] = []
    for s in cleaned:
        words = [w for w in s.get("words") or [] if str(w.get("word") or "").strip()]
        if words:
            raw.extend((float(w.get("start") or 0), float(w.get("end") or 0)) for w in words)
        elif (s.get("text") or "").strip():
            raw.append((float(s.get("start") or 0), float(s.get("end") or 0)))
    return raw


PAUSE_MIN_SEC = 1.5   # a shorter silence is part of speech; the player skips the longer ones
PAUSE_PAD_SEC = 0.25  # kept before and after the speech around a skipped pause


def speech_pauses(segments: List[Dict[str, Any]], duration: float, min_gap: float = PAUSE_MIN_SEC) -> List[Interval]:
    """The pauses without speech (fillers count as silence) that «Пропускать тишину» jumps over
    while playing: from the end of the speech before (padded) to the start of the next one."""
    spans = merge(_spoken(segments))
    if not spans:  # no words but fillers (or no text): not one long pause over the whole recording
        return []
    out: List[Interval] = []
    prev = 0.0
    for a, b in spans + [(duration or (spans[-1][1] if spans else 0.0), duration or 0.0)]:
        start, end = (prev + PAUSE_PAD_SEC if out or prev > 0 else 0.0), a - PAUSE_PAD_SEC
        if end - start >= min_gap:
            out.append((round(start, 2), round(end, 2)))
        prev = max(prev, b)
    return out


def speech_intervals(segments: List[Dict[str, Any]], duration: float) -> List[Interval]:
    """What to keep for the "clean" cut: words (or whole segments without word timings) without
    the fillers, padded, with the gaps between them shorter than MAX_GAP_SEC kept as they are."""
    spans = merge(_spoken(segments), join_gap=MAX_GAP_SEC)
    return merge([(max(0.0, a - PAD_SEC), min(duration or b + PAD_SEC, b + PAD_SEC)) for a, b in spans])


def kept_seconds(intervals: List[Interval]) -> float:
    return sum(b - a for a, b in intervals)


_MOMENT_RE = re.compile(r"(\d{1,2}:)?(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}:)?(\d{1,2}):(\d{2})\s*[|:\-–—]?\s*(.*)")


def _sec(h: Optional[str], m: str, s: str) -> float:
    return (int(h[:-1]) * 3600 if h else 0) + int(m) * 60 + int(s)


def parse_moments(answer: str, duration: float) -> List[Dict[str, Any]]:
    """Lines "MM:SS-MM:SS | title" (or with hours) of the model's answer."""
    out = []
    for line in (answer or "").splitlines():
        m = _MOMENT_RE.search(line)
        if not m:
            continue
        a, b = _sec(m.group(1), m.group(2), m.group(3)), _sec(m.group(4), m.group(5), m.group(6))
        if b < a:
            a, b = b, a
        if b - a < HIGHLIGHT_MIN_SEC:
            b = a + HIGHLIGHT_MIN_SEC
        b = min(b, a + HIGHLIGHT_MAX_SEC, duration or b)
        if a < (duration or a + 1):
            out.append({"start": float(a), "end": float(b), "title": m.group(7).strip(" *-–—|")[:120]})
    return out


DIGEST_SEC = 300.0  # «Выжимка»: about five minutes
_TIME_RE = re.compile(r"\[?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]?")


def analysis_moments(m: Dict[str, Any], budget: float = DIGEST_SEC) -> List[Dict[str, Any]]:
    """«Выжимка» of a meeting from what its analysis already found (asked by the user: for whoever missed it),
    no new request to a model: the moments of its decisions (the times the overview's «Решения» link to),
    of its tasks (the moment each was said), the starts of its chapters; about `budget` seconds, the
    decisions first, then the tasks, then the chapters; in the order of the recording."""
    from app.features import decisions_of

    duration = float(m.get("duration") or 0) or max((float(s.get("end") or 0) for s in m.get("segments") or []), default=0.0)
    summaries = m.get("summaries") or {}
    found: List[tuple] = []  # (priority, start, end, title)

    def at(text: str) -> Optional[float]:
        t = _TIME_RE.search(text or "")
        return None if not t else _sec(t.group(1), t.group(2), t.group(3))

    for d in decisions_of(summaries.get("protocol") or ""):
        s = at(d)
        if s is not None:
            found.append((0, s - 8, s + 25, re.sub(r"\s*\[[^\]]*\]\s*", " ", d).strip()))
    try:
        from app import commitments

        for t in commitments.for_meetings([int(m["id"])]) if m.get("id") else []:
            if t.get("at") is not None:
                found.append((1, float(t["at"]) - 8, float(t["at"]) + 20, f"{t.get('who') or ''}: {t.get('what') or ''}".strip(": ")))
    except Exception:
        pass
    for line in (summaries.get("chapters") or "").splitlines():
        s = at(line)
        if s is not None:
            found.append((2, s, s + 15, _TIME_RE.sub("", line).strip(" -*•—–|")))
    chosen: List[Dict[str, Any]] = []
    used = 0.0
    for prio, a, b, title in sorted(found, key=lambda x: (x[0], x[1])):
        a, b = max(0.0, a), min(b, duration or b)
        if b - a < 3 or any(a < c["end"] and c["start"] < b for c in chosen):
            continue  # too short, or the same place said again
        if used + (b - a) > budget:
            continue
        chosen.append({"start": a, "end": b, "title": title[:120], "kind": ("decision", "task", "chapter")[prio]})
        used += b - a
    return sorted(chosen, key=lambda x: x["start"])


def pick_highlights(m: Dict[str, Any], model_name: Optional[str] = None, answer_lang: str = "ru") -> List[Dict[str, Any]]:
    from app.llm import target
    from app.ollama_client import _lang_phrase, build_transcript_lines

    lines = build_transcript_lines(m.get("segments") or [], m.get("speakers") or {})
    if not lines:
        raise ValueError("Нет текста записи")
    from app.commitments import transcript_parts

    llm = target(model_name)
    # A long recording is read part by part: cut to the model's size, it lost everything after
    # the first twenty minutes
    parts = transcript_parts(lines, max(8000, llm.max_chars - 3000))
    per = "от 3 до 8" if len(parts) == 1 else f"от 1 до {max(2, 8 // len(parts) + 1)}"
    system = (
        "Ты выбираешь ключевые моменты записи встречи для короткой нарезки: решения, договорённости, задачи, "
        f"важные выводы и ответы. Выбери {per} моментов, каждый 15–60 секунд, в хронологическом порядке. "
        "Ответ — только строки вида «MM:SS-MM:SS | короткое название момента» без пояснений "
        "(для записей длиннее часа — «Ч:ММ:СС-Ч:ММ:СС | ...»). "
        f"Названия пиши {_lang_phrase(answer_lang)}."
    )
    duration = float(m.get("duration") or 0)
    moments = []
    for part in parts:
        moments += parse_moments(llm.chat(system, "Расшифровка с отметками времени:\n" + part), duration)
    moments.sort(key=lambda x: x["start"])
    # The overlap of the parts may give one moment twice
    moments = [x for i, x in enumerate(moments) if not i or x["start"] >= moments[i - 1]["end"] - 1]
    if not moments:
        raise RuntimeError("Модель не нашла ключевых моментов")
    return moments


_SCRIPT_OPTION: Dict[str, str] = {}


def script_option(ffmpeg: str) -> str:
    """How this FFmpeg reads a filter graph from a file: "-filter_complex_script" until 7.x, removed
    since 8 in favor of "-/filter_complex" (which 7.1 and newer understand)."""
    if ffmpeg not in _SCRIPT_OPTION:
        try:
            res = subprocess.run([ffmpeg, "-hide_banner", "-h", "full"], capture_output=True, text=True,
                                 encoding="utf-8", errors="replace", timeout=20, creationflags=_NO_WINDOW)
            old = "filter_complex_script" in (res.stdout or "") + (res.stderr or "")
        except (OSError, subprocess.SubprocessError):
            old = False
        _SCRIPT_OPTION[ffmpeg] = "-filter_complex_script" if old else "-/filter_complex"
    return _SCRIPT_OPTION[ffmpeg]


def cut_command(ffmpeg: str, media: Path, intervals: List[Interval], has_video: bool, out: Path,
                script: Path, afilter: str = "") -> List[str]:
    """FFmpeg command that joins `intervals` of `media`; the filter goes to a script file (a long
    recording has hundreds of pieces, too many for a command line)."""
    parts, labels = [], []
    for i, (a, b) in enumerate(intervals):
        parts.append(f"[0:a]atrim=start={a:.3f}:end={b:.3f},asetpts=PTS-STARTPTS{',' + afilter if afilter else ''}[a{i}]")
        if has_video:
            parts.append(f"[0:v]trim=start={a:.3f}:end={b:.3f},setpts=PTS-STARTPTS[v{i}]")
            labels.append(f"[v{i}][a{i}]")
        else:
            labels.append(f"[a{i}]")
    n = len(intervals)
    parts.append("".join(labels) + (f"concat=n={n}:v=1:a=1[v][a]" if has_video else f"concat=n={n}:v=0:a=1[a]"))
    script.write_text(";\n".join(parts), encoding="utf-8")
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           "-i", str(media), script_option(ffmpeg), str(script)]
    if has_video:
        cmd += ["-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p"]
    else:
        cmd += ["-map", "[a]"]
    cmd += ["-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(out)]
    return cmd


def run_cut(ffmpeg: str, media: Path, intervals: List[Interval], has_video: bool, out: Path,
            on_progress: Callable[[float], None], check_cancel: Callable[[], None], afilter: str = "") -> Path:
    if not intervals:
        raise ValueError("Нарезка невозможна: в записи не найдено речи")
    total = max(0.1, kept_seconds(intervals))
    # written beside it and put in place when done: a file of that name the user agreed to replace is
    # not lost when FFmpeg fails or the cut is cancelled half way
    part = out.with_name(out.stem + ".part" + out.suffix)
    with tempfile.TemporaryDirectory() as tmp:
        cmd = cut_command(ffmpeg, media, intervals, has_video, part, Path(tmp) / "cut.txt", afilter)
        from app.shutdown import track

        with track(subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                    encoding="utf-8", errors="replace", creationflags=_NO_WINDOW)) as proc:
            _follow(proc, total, part, on_progress, check_cancel)
    part.replace(out)
    return out


def _remove_after(proc: subprocess.Popen, out: Path) -> None:
    """The unfinished file removed once FFmpeg has let it go: on Windows a process just killed still holds it, and
    the error of the delete took the place of the cancel (found in an audit)."""
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    try:
        out.unlink(missing_ok=True)
    except OSError as e:
        print(f"[cut] {out.name} not removed: {e}", flush=True)


def _follow(proc: subprocess.Popen, total: float, out: Path, on_progress: Callable[[float], None],
            check_cancel: Callable[[], None]) -> None:
    """Reports FFmpeg's progress (-progress pipe:1) and stops it on a cancel. Its messages are read
    all the time: a full stderr pipe (a source with many decoding errors) would stop FFmpeg."""
    err_tail: List[str] = []

    def _drain() -> None:
        for err in proc.stderr:
            err_tail.append(err.rstrip())
            del err_tail[:-20]

    drain = threading.Thread(target=_drain, daemon=True, name="cut_stderr")
    drain.start()
    try:
        for line in proc.stdout:
            check_cancel()
            if line.startswith("out_time_us=") or line.startswith("out_time_ms="):
                try:
                    on_progress(min(1.0, int(line.split("=", 1)[1]) / 1e6 / total))
                except ValueError:
                    pass
        proc.wait()
    except BaseException:
        proc.kill()
        _remove_after(proc, out)
        raise
    if proc.returncode != 0:
        _remove_after(proc, out)
        drain.join(timeout=2)
        raise RuntimeError("FFmpeg: " + "\n".join(err_tail)[-300:])
