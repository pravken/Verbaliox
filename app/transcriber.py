from __future__ import annotations  # type hints name WhisperModel, which is imported only when used

import json
import re
import sqlite3
import threading
import time
import traceback
import functools
import heapq
import itertools
from concurrent.futures import Future
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from app.hardware import clear_vram, get_hardware_info, register_cuda_dlls

register_cuda_dlls()

# faster-whisper (CTranslate2) and the speaker model (PyTorch) are imported when a job needs them,
# not when the app starts: the window opens in seconds even from a cold disk

from app import vocab
from app.audio_utils import extract_audio_16k_mono, format_timestamp, get_media_duration
from app.database import (
    AUDIO_DIR,
    MODELS_DIR,
    add_export_path,
    edit_meeting,
    get_all_settings,
    get_meeting,
    meeting_status,
    save_meeting_dub,
    save_meeting_results,
    merge_summaries,
    save_segments_backup,
    stash_transcript_for,
    update_meeting_progress,
)
from app.net_errors import download_failure
from app.ollama_client import generate_meeting_summary
from app.text_utils import (
    clean_filler_words_in_segments,
    is_hallucination,
    is_low_quality_segment,
)

# The order of kinds of jobs in the queue: a meeting just recorded is transcribed first, a dub or a
# translation started before it (tens of minutes) waits. Within a kind, the order they were given
KIND_PRIORITY = {"transcribe": 0, "resplit": 1, "merge": 1, "cut": 2, "translate": 2, "burn": 2, "analysis": 2, "complete": 2, "dub": 3}


class _PriorityExecutor:
    """One worker, as before (jobs never share the video card), taking the job of the highest priority
    first. A job that runs is never interrupted: a new recording waits for it to end, not for the whole
    queue."""

    def __init__(self) -> None:
        self._heap: List[tuple] = []
        self._cv = threading.Condition()
        self._seq = itertools.count()
        self._thread: Optional[threading.Thread] = None

    def submit(self, fn: Callable, *args: Any, priority: Optional[int] = None) -> Future:
        fut: Future = Future()
        if priority is None:
            priority = _job_priority(fn, args)
        with self._cv:
            heapq.heappush(self._heap, (priority, next(self._seq), fut, fn, args))
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._work, daemon=True, name="whisper_worker_0")
                self._thread.start()
            self._cv.notify()
        return fut

    def wake(self) -> None:
        with self._cv:
            self._cv.notify_all()

    def _work(self) -> None:
        from app import economy

        while True:
            with self._cv:
                # the queue paused by the user, or the economy mode (recording only): the next job waits
                # until it ends (wake() or 5 s); the job running goes on. During a meeting the
                # transcriptions wait (app/meeting_guard.holds_queue), the user's other jobs go first; so does a
                # transcription that would load a second copy of the model live captions use (_waits_for_captions)
                while True:
                    item = None
                    if self._heap and not _paused[0] and not economy.on():
                        hold = _meeting_holds()
                        # «Фоновая обработка» (app/queue_window.py): the automatic jobs wait for the computer to
                        # be free or for the schedule; what the user started by hand does not
                        window = _window_holds()
                        ready = [e for e in self._heap if not (hold and _waits_for_meeting(e[3], e[4]))
                                 and not (window and _waits_for_window(e[3], e[4]))]
                        captions = {_job_meeting(e[3], e[4]) for e in ready if _waits_for_captions(e[3], e[4])}
                        _captions_said(captions)
                        ready = [e for e in ready if not (captions and _job_meeting(e[3], e[4]) in captions)]
                        if ready:
                            item = min(ready)  # (priority, order, …): the order is unique, nothing else is compared
                            self._heap.remove(item)
                            heapq.heapify(self._heap)
                    if item is not None:
                        break
                    self._cv.wait(timeout=5.0 if self._heap else None)
                _prio, _n, fut, fn, args = item
            if not fut.set_running_or_notify_cancel():
                continue
            try:
                fut.set_result(fn(*args))
            except BaseException as e:  # noqa: BLE001 - kept in the future, as the pool did
                fut.set_exception(e)


# Recordings the user let go during a meeting («Расшифровать» and «Да», asked by the user): their transcription
# does not wait. Dropped when the job ends
_forced: Set[int] = set()


def _waits_for_meeting(fn: Callable, args: tuple = ()) -> bool:
    """A transcription (or the load of its model) waits for the end of a meeting, unless the user let it go
    now; what the user asked for by hand otherwise (a translation, a dub, a new split) does not."""
    fn = getattr(fn, "func", fn)  # the queue holds its jobs as functools.partial(fn, token=…) (_queue_start)
    if fn is _run_job and args and args[0] in _forced:
        return False
    return fn is _run_job or getattr(fn, "__name__", "") == "_preload_whisper"


# Transcriptions the user asked for by hand (the import window, «Повторить», «Расшифровать», a link): «Фоновая
# обработка» does not hold them (a meeting still does, as before). Dropped when the job ends
_manual: Set[int] = set()


def _waits_for_window(fn: Callable, args: tuple = ()) -> bool:
    """The automatic work waits for the computer to be free or for the schedule (app/queue_window.py): a
    transcription queued by itself (after a recording, from the watched folder, resumed at start), the load of its
    model, and the analysis that waited for a meeting. Not after «Начать сейчас», nor what the user asked for."""
    fn = getattr(fn, "func", fn)
    if fn is _run_job:
        return bool(args) and args[0] not in _forced and args[0] not in _manual
    if getattr(fn, "__name__", "") == "_preload_whisper":
        return True
    if fn is _run_side_job and len(args) > 2 and args[2] is _analysis_runner:
        asked = bool(args[3]) if len(args) > 3 else False
        return not asked and args[0] not in _forced
    return False


def run_now(meeting_id: int) -> bool:
    """«Начать сейчас»: the transcription of this recording no longer waits for what the queue's window says it
    waits for — the end of the meeting, or, once the meeting has let it go (or none goes on), the end of the live
    captions (_waits_for_captions). False when it is neither queued nor running."""
    with _jobs_lock:
        if meeting_id not in _active_jobs:
            return False
        # held by a meeting, or by «Фоновая обработка»: it goes now; else it was the captions it waited for
        # (one asked by hand is not held by «Фоновая обработка», _waits_for_window)
        window = bool(_window_said[0]) and int(meeting_id) not in _manual
        meeting_first = (_held_said[0] or window) and int(meeting_id) not in _forced
        _forced.add(int(meeting_id))
        if not meeting_first:
            _forced_captions.add(int(meeting_id))
    print(f"[queue] meeting {meeting_id}: transcribed now "
          f"{'during the meeting' if meeting_first else 'while live captions run'}, as the user confirmed", flush=True)
    _executor.wake()
    _publish_queue_changed()
    return True


# Two copies of Parakeet fp32 at once — live captions and a transcription on the processor — took 6 GB of memory
# (bench-report/asr-2026-11-check.md, «Что обсудить», item 2). While live captions recognize with a model, a
# transcription that would load the same files on the processor (asr_onnx.shares_live_copy) waits for the
# captions to end; with a video card free for it, it runs there at once. «Начать сейчас» lets it go (run_now):
# it then runs on the processor with the threads left by the captions (asr_onnx.queue_threads).
_forced_captions: Set[int] = set()
# Recordings whose transcription failed on the video card and goes on the processor: while the captions recognize with
# the same model it waits for them as a job without a video card does (a second copy of Parakeet fp32 beside theirs)
_gpu_failed: Set[int] = set()


class _WaitsForCaptions(Exception):
    """The job stops before loading a second copy of the captions' model on the processor and goes back to the queue,
    where it waits for the end of the captions (_run_job queues it again)."""


def _job_meeting(fn: Callable, args: tuple) -> Optional[int]:
    """The recording of a transcription as the queue holds it (functools.partial with its token), else None."""
    fn = getattr(fn, "func", fn)
    return args[0] if fn is _run_job and args else None


def _job_model(meeting_id: int) -> str:
    """The speech model the transcription of this recording will take, as far as it is known before it starts.
    For «auto» speech with a model of its own for Russian the language is heard in the job by the main model
    (speech_route.resolve): that one is named, it is loaded first."""
    from app import asr_onnx, speech_route
    from app.database import meeting_speech_choice
    from app.model_manager import WHISPER_REPLACED

    settings = get_all_settings()
    m = meeting_speech_choice(meeting_id)
    model = m.get("model_name") or settings.get("whisper_model") or "large-v3-turbo"
    if model in ("merged", "teams"):
        model = speech_route.default_choice(settings)
    if model == speech_route.AUTO:
        lang = m.get("language_choice") or m.get("language") or settings.get("language") or "auto"
        model, _ = speech_route.resolve(settings, lang, lambda: None)
        if speech_route.routing_on(settings) and lang in ("auto", "", None):
            model = speech_route.main_model(settings)
    return {**WHISPER_REPLACED, **asr_onnx.REPLACED}.get(model, model)


def waits_for_captions(meeting_id: int) -> bool:
    """The transcription of this recording waits for the end of the live captions: they recognize with the model
    it takes, it would load the same files on the processor (asr_onnx.shares_live_copy), and the video card cannot
    take it now (onnx_gpu.gpu_for_job). Not after «Начать сейчас»."""
    if int(meeting_id) in _forced_captions:
        return False
    try:
        from app import asr_onnx, live

        if not live.has_sessions():
            return False
        models = live.onnx_models_in_use()
        if not models:
            return False
        model = _job_model(meeting_id)
        if model not in models or not asr_onnx.shares_live_copy(model):
            return False
        from app import onnx_gpu

        return int(meeting_id) in _gpu_failed or not onnx_gpu.gpu_for_job(model)
    except Exception:
        traceback.print_exc()
        return False


def _waits_for_captions(fn: Callable, args: tuple = ()) -> bool:
    meeting_id = _job_meeting(fn, args)
    return meeting_id is not None and waits_for_captions(meeting_id)


_captions_held: Set[int] = set()  # the transcriptions the queue last held for the captions (said once each)


def _captions_said(held: Set[int]) -> None:
    if held == _captions_held:
        return
    for mid in sorted(held - _captions_held):
        print(f"[queue] meeting {mid}: waits for the end of the live captions (their model would be loaded twice)", flush=True)
    for mid in sorted(_captions_held - held):
        print(f"[queue] meeting {mid}: no longer waits for the live captions", flush=True)
    _captions_held.clear()
    _captions_held.update(held)
    _publish_queue_changed()


_held_said = [False]


def _meeting_holds() -> bool:
    try:
        from app import meeting_guard

        held = meeting_guard.holds_queue()
    except Exception:
        held = False
    if held != _held_said[0]:
        _held_said[0] = held
        print(f"[queue] {'transcriptions wait for the end of the meeting' if held else 'the meeting is over: transcriptions go on'}", flush=True)
        _publish_queue_changed()
    return held


def meeting_holds() -> bool:
    """For the page: the transcriptions are waiting for the end of a meeting."""
    return _held_said[0]


_window_said: List[str] = [""]  # what «Фоновая обработка» holds the automatic jobs for: "idle", "schedule" or ""
# an automatic analysis was queued since the last parking: the queue looks at the window only between jobs, so one
# queued while the window was open for a moment (a job of the user's running) finds it held again under the same
# kind, with no change of _window_said to park it — it would stay queued as processing for hours
_park_due: List[bool] = [False]


def _window_holds() -> bool:
    try:
        from app import meeting_guard

        kind = str(meeting_guard.window_hold().get("kind") or "")
    except Exception:
        kind = ""
    was = _window_said[0]
    if kind != was:
        _window_said[0] = kind
        print(f"[queue] {'the automatic jobs wait: ' + kind if kind else 'the automatic jobs may start'}", flush=True)
        _publish_queue_changed()
    if kind and (not was or _park_due[0]):
        _park_due[0] = False
        # called under the queue's lock: the analyses waiting are parked on a thread of their own
        threading.Thread(target=park_window_analyses, daemon=True, name="queue_park").start()
    return bool(kind)


WINDOW_ANALYSIS_TEXT = "Анализ ждёт «Фоновой обработки»"


def park_window_analyses() -> List[int]:
    """The automatic analyses waiting in the queue while «Фоновая обработка» holds it go back to the marks of the
    analyses to do later (app/meeting_guard.deferred_analysis), as an analysis a meeting deferred: one held in the
    queue for hours counted as processing, and «Повторить», a new split, a cut… answered «Запись уже
    обрабатывается» until the schedule. meeting_guard.check queues them again once nothing holds them."""
    from app import meeting_guard

    parked = []
    with _jobs_lock:
        for q in list(_queue):
            mid = q["id"]
            if (q["kind"] != "analysis" or not q.get("auto") or q.get("started_at") or _running_id == mid
                    or mid in _forced or mid in _cancel_requested):
                continue
            _queue.remove(q)
            _active_jobs.discard(mid)
            _dropped.add(q["n"])  # its run in the executor is skipped when its turn comes
            parked.append((mid, q.get("back") or "completed"))
    for mid, back in parked:
        meeting_guard.defer(mid)
        meeting_guard.sent_again(mid)
        update_meeting_progress(mid, status=back, progress=100, stage_text=WINDOW_ANALYSIS_TEXT, error_message="")
        print(f"[queue] meeting {mid}: the automatic analysis waits for «Фоновая обработка» out of the queue", flush=True)
    if parked:
        _publish_queue_changed()
    return [mid for mid, _back in parked]


def waits_for_window(meeting_id: int) -> bool:
    """The automatic transcription of this recording waits in the queue for «Фоновая обработка» (not begun)."""
    with _jobs_lock:
        if not _window_said[0] or _running_id == meeting_id or meeting_id in _forced or meeting_id in _manual:
            return False
        return any(q["id"] == meeting_id and q["kind"] == "transcribe" and not q.get("started_at") for q in _queue)


def window_holds() -> str:
    """For the page: what the automatic jobs wait for ("idle", "schedule"), "" when nothing."""
    return _window_said[0]


def _job_priority(fn: Callable, args: tuple) -> int:
    if fn is _run_job and args and args[0] in _resume:
        return -1  # sent back by «Пауза»: first when the queue goes on
    if fn is _run_job or getattr(fn, "__name__", "") == "_preload_whisper":
        return KIND_PRIORITY["transcribe"]
    if fn is _run_dub_job:
        return KIND_PRIORITY["dub"]
    if fn is _run_side_job and len(args) > 2:
        if args[2] is _section_runner:
            return -1  # made by hand on the page, its request waits: next after the job running
        return 1 if args[2] in (_resplit_runner, _merge_runner) else 2
    return 2


# Single worker queue ensures batch jobs run one after another without VRAM collisions
_executor = _PriorityExecutor()


def wake_queue() -> None:
    """The economy mode ended (app/economy.py): the waiting jobs start now, not at the next look."""
    _executor.wake()


# «Пауза» of the whole queue (asked by the user: many files waiting, one button for all): the next ones wait
# until «Продолжить», and the job running stops at its next checkpoint: it used to finish first, and a user who
# wanted the computer back cancelled it instead and was left with half a transcript that looked done.
# A transcription (its preparation, the recognition, the split by voices) leaves the worker and its models are
# let go, the memory too (asked by the user); it comes back first in the queue and goes on from where it was:
# the text recognized so far is kept (_resume) and only the rest of the sound is recognized (_PausedAway).
# The automatic analysis is broken off and done after the pause; other jobs (a dub, a translation, the
# precise mode's other models) wait where they are (_hold_if_paused). Not kept over a restart.
_paused = [False]
_resumed = threading.Event()
_resumed.set()
PAUSED_STAGE = "Пауза: продолжится с того же места"
# the transcriptions a pause sends back to the queue: "away" while the job running may go (_process_meeting_job)
_pause_away: Set[int] = set()
# what a transcription sent back had done: {"model", "segments", "until": seconds recognized, "complete", "lang"}
_resume: Dict[int, Dict[str, Any]] = {}
# the phrases recognized so far by the transcription running (the list the recognition appends to)
_asr_partial: Dict[int, List[Dict[str, Any]]] = {}


def pause_queue(paused: bool) -> bool:
    _paused[0] = bool(paused)
    if paused:
        _resumed.clear()
        _pause_analysis()
    else:
        _resumed.set()
    print(f"[queue] {'paused' if paused else 'resumed'}", flush=True)
    _executor.wake()
    _publish_queue_changed()
    return _paused[0]


def queue_paused() -> bool:
    return _paused[0]


def _pause_analysis() -> None:
    """«Пауза» during the automatic analysis of a transcription: broken off as a meeting breaks it off
    (app/meeting_guard), marked to be done later, and the analysis models leave the memory."""
    from app import meeting_guard

    with meeting_guard._lock:
        if not meeting_guard._running:
            return
    broken = meeting_guard._break_off()
    print(f"[queue] the analysis of {broken} broken off by the pause; done after it", flush=True)

    def unload() -> None:
        time.sleep(1.0)  # the request broken off ends first
        meeting_guard._unload_models()

    threading.Thread(target=unload, daemon=True, name="pause_unload").start()


def _let_models_go() -> None:
    """The job sent back by a pause: its speech models leave the memory (live captions keep theirs)."""
    try:
        from app import idle_unload

        gone = idle_unload.release_speech_models()
        clear_vram()
        print(f"[queue] paused: released {gone}", flush=True)
    except Exception:
        traceback.print_exc()


def cancel_all() -> Dict[str, int]:
    """«Отменить все»: the jobs waiting leave the queue at once, the one running is broken off."""
    with _jobs_lock:
        ids = [q["id"] for q in _queue]
        running = _running_id
    dropped = sum(1 for mid in ids if mid != running and cancel_waiting(mid))
    stopped = 1 if running is not None and running in ids and request_cancel(running) else 0
    print(f"[queue] all cancelled: {dropped} waiting, {stopped} running", flush=True)
    _publish_queue_changed()
    return {"dropped": dropped, "stopped": stopped}

# Jobs that are queued or running, and jobs the user asked to cancel
_jobs_lock = threading.Lock()
_active_jobs: Set[int] = set()
_cancel_requested: Set[int] = set()
# Mirror of the executor's FIFO for the UI: which recording is running and which are waiting
_queue: List[Dict[str, Any]] = []
_running_id: Optional[int] = None
_queue_seq = itertools.count()
# Transcriptions whose automatic analysis the user cancelled in the queue (cancel_analysis): the job goes on without it
_analysis_cancelled: Set[int] = set()


class JobCancelled(Exception):
    pass


class _PausedAway(JobCancelled):
    """«Пауза» during a transcription: the job leaves the worker and comes back first in the queue. A kind of
    cancel for the code inside the job (it stops the same way); caught first where it ends (_process_meeting_job)."""


def is_job_active(meeting_id: int) -> bool:
    with _jobs_lock:
        return meeting_id in _active_jobs


def is_transcribing(meeting_id: int) -> bool:
    """A recognition job, a merge of versions or a new split by voices of this recording is queued or
    running: each replaces the transcript shown, and edits made meanwhile were lost under its result."""
    with _jobs_lock:
        return any(q["id"] == meeting_id and q["kind"] in ("transcribe", "merge", "resplit") for q in _queue)


_running_thread: Optional[int] = None


def request_cancel(meeting_id: int) -> bool:
    """Marks a queued/running job for cancellation. It stops at the next checkpoint; a request to the
    analysis model or FFmpeg it waits on is broken off at once."""
    from app import cancel_scope

    with _jobs_lock:
        if meeting_id not in _active_jobs:
            return False
        _cancel_requested.add(meeting_id)
        # under the lock: let go of it first, the job could end and the next one start on the same
        # worker thread, whose requests the abort then broke off («Обработка отменена» on another recording)
        if _running_id == meeting_id and _running_thread is not None:
            cancel_scope.abort(_running_thread)
    return True


# Queue entries (their token, the entry's "n") taken out of the queue before they began: the worker
# skips them when their turn comes. A token per entry, not a count per recording: the executor takes
# jobs by priority, so a translation queued after a cancelled dub of the same recording runs before
# the dub's stale run, and a count let the translation be skipped and the cancelled dub run
_dropped: Set[int] = set()


def cancel_waiting(meeting_id: int) -> bool:
    """A recognition still waiting for its turn is taken out of the queue at once: «Отменить» took effect
    only when the job running before it ended (tens of minutes), and the recording could not be deleted
    or started again meanwhile. False when it is not waiting (running, or another kind of job)."""
    with _jobs_lock:
        # the job's own entry, not the analysis that follows a transcription (cancel_analysis): both go with it
        entry = next((q for q in _queue if q["id"] == meeting_id and not q.get("follows")), None)
        if not entry or _running_id == meeting_id or entry.get("started_at"):
            return False
        _queue[:] = [q for q in _queue if q["id"] != meeting_id]
        _active_jobs.discard(meeting_id)
        _cancel_requested.discard(meeting_id)
        _analysis_cancelled.discard(meeting_id)
        # «Начать сейчас» given while it waited goes with it: queued again, it waits for the meeting and the captions
        _forced.discard(meeting_id)
        _forced_captions.discard(meeting_id)
        _gpu_failed.discard(meeting_id)
        _manual.discard(meeting_id)
        _dropped.add(entry["n"])
    from app.database import update_meeting_progress

    if entry["kind"] == "transcribe":
        # sent back by a pause: what it recognized before stays on screen, as after a cancel of a job running
        resumed = _resume.pop(meeting_id, None) is not None
        partial = resumed and _index_partial(meeting_id)
        update_meeting_progress(meeting_id, status="cancelled", progress=0, error_message="",
                                stage_text="Обработка отменена" + (": показана часть, распознанная до отмены" if partial else ""))
    else:
        # a job on a finished transcript (an analysis, a translation, a dub) waiting, e.g. in the economy mode:
        # the recording goes back as it was — a failed or cancelled one does not become «completed», whose
        # sound the retention setting deletes (found in review)
        if entry["kind"] == "analysis" and not entry.get("hand"):
            from app import meeting_guard

            meeting_guard.done(meeting_id)  # cancelled by the user: not started again by itself
        update_meeting_progress(meeting_id, status=entry.get("back") or "completed", progress=100,
                                stage_text="Обработка отменена", error_message="")
    _publish_queue_changed()
    # exports that waited for its end are settled now, as at the end of a job
    threading.Thread(target=_run_pending_exports, args=(meeting_id,), daemon=True).start()
    return True


def _skip_dropped(meeting_id: int, token: Optional[int] = None) -> bool:
    """True: this run (its queue entry `token`) was cancelled while it waited. Otherwise the job is marked
    begun in the same step (started_at), so a cancel coming now is an ordinary one, of a running job: one
    that came between the check and the start ran the job anyway."""
    with _jobs_lock:
        if token is not None and token in _dropped:
            _dropped.discard(token)
            return True
        for q in _queue:
            if q["id"] == meeting_id and not q.get("follows") and (token is None or q.get("n") == token):
                q["started_at"] = q.get("started_at") or time.time()
        return False


def _publish_queue_changed() -> None:
    from app import events

    events.publish({"type": "queue"})


def _queue_add(meeting_id: int, kind: str, lang: Optional[str] = None, back: str = "completed") -> int:
    """Call with _jobs_lock held. Returns the entry's token, which its run carries (see _skip_dropped).
    back: the status a job on a finished transcript gives the recording back (see FINISHED_STATUSES)."""
    n = next(_queue_seq)
    _queue.append({"id": meeting_id, "kind": kind, "lang": lang, "queued_at": time.time(), "started_at": None,
                   # sent back by «Пауза»: shown and run first (_job_priority)
                   "prio": -1 if kind == "transcribe" and meeting_id in _resume else KIND_PRIORITY.get(kind, 2),
                   "n": n, "back": back})
    return n


def _submit_job(token: int, fn: Callable, *args: Any) -> None:
    """Gives the job to the executor with its queue entry's token (a keyword, so the job's own arguments
    and its priority stay as they were)."""
    _executor.submit(functools.partial(fn, token=token), *args, priority=_job_priority(fn, args))


def _queue_start(meeting_id: int) -> None:
    global _running_id, _running_thread
    from app import cancel_scope, idle_unload

    idle_unload.touch()
    cancel_scope.reset(threading.get_ident())
    with _queued_edit_lock, _jobs_lock:  # not while the settings of a waiting job are written (edit_waiting)
        _running_id = meeting_id
        _running_thread = threading.get_ident()
        for q in _queue:
            if q["id"] == meeting_id and not q.get("follows"):  # the analysis after it begins later (_begin_analysis)
                q["started_at"] = time.time()
    _publish_queue_changed()


def _queue_finish(meeting_id: int) -> None:
    global _running_id
    from app import idle_unload

    idle_unload.touch()
    from app import app_status

    app_status.set_asr_model(meeting_id)
    with _jobs_lock:
        _queue[:] = [q for q in _queue if q["id"] != meeting_id]
        if _running_id == meeting_id:
            _running_id = None
    _publish_queue_changed()
    # the queue empty: the models go a minute later unless used meanwhile. The automatic analysis runs in the
    # transcription's own job, so the models are never let go between the two
    _work_done_if_idle()


def queue_snapshot() -> List[Dict[str, Any]]:
    """Running job first, then waiting jobs in the order they will run."""
    from app.database import meeting_briefs

    with _jobs_lock:
        items = [dict(q) for q in _queue]
        running = _running_id
        cancelling = set(_cancel_requested)
    if not items:
        return []
    meetings = meeting_briefs(list({q["id"] for q in items}))
    # the order they will run in: the running one, then by priority, then as given
    # (the analysis after a transcription right under it: its transcription's place, then 1)
    items.sort(key=lambda q: (0 if q["id"] == running else 1, q.get("prio", 2), q.get("after", q.get("n", 0)),
                              1 if q.get("follows") else 0))
    out = []
    waiting_pos = 0
    with _jobs_lock:
        forced = set(_forced)
        manual = set(_manual)
    try:
        from app import meeting_guard

        window = bool(meeting_guard.window_hold())
    except Exception:
        window = False
    for q in items:
        m = meetings.get(q["id"])
        if not m:
            continue
        follows = bool(q.get("follows"))
        # the analysis after a transcription runs once it began (_begin_analysis); waiting, it has no place of its
        # own: it goes right after its transcription
        is_running = q["id"] == running and (not follows or bool(q.get("started_at")))
        if not is_running and not follows:
            waiting_pos += 1
        # what holds a waiting transcription besides a meeting: "captions" (waits_for_captions); forced: the user
        # let it go during the meeting («Начать сейчас»)
        captions = not is_running and q["kind"] == "transcribe" and waits_for_captions(q["id"])
        # held by «Фоновая обработка» (app/queue_window.py): an automatic transcription or analysis
        auto = (q["kind"] == "transcribe" and q["id"] not in manual) or (q["kind"] == "analysis" and q.get("auto"))
        held = window and not is_running and bool(auto) and q["id"] not in forced
        out.append(
            {
                **q,
                # the entry among the recording's: its transcription and the analysis after it are two rows
                "key": f"{q['id']}:{q['kind']}",
                "follows": follows,
                "hold": "captions" if captions else "",
                "window": held,
                "forced": q["id"] in forced,
                "title": m.get("title") or "",
                "state": "running" if is_running else "waiting",
                "position": 0 if is_running else waiting_pos,
                "cancelling": q["id"] in cancelling,
                "progress": m.get("progress", 0),
                "stage_text": m.get("stage_text", ""),
                # the split by voices to come (a step of the card «Сейчас», set_queue_step)
                **({"voices": bool(_voices_of(q["id"]))} if q["kind"] == "transcribe" and not follows else {}),
            }
        )
    return out


def _voices_of(meeting_id: int) -> bool:
    from app.database import meeting_processing

    try:
        return bool(meeting_processing(meeting_id).get("diarization", True))
    except Exception:
        return True


def _drop_work_audio(meeting_id: int, wav_path: Path) -> None:
    """The 16 kHz WAV is for recognition only (345 MB for three hours). The player's waveform is kept
    as a small envelope and the WAV deleted when the app holds its own copy of the sound; a file used
    in place (added by its path) may be moved by its owner, so its WAV stays as the sound to play."""
    import json

    from app.audio_utils import loudness_peaks, peaks_file
    from app.database import delete_file, update_meeting_fields

    m = get_meeting(meeting_id) or {}
    if not m.get("owns_media") or not Path(m.get("media_path") or "").is_file() or not wav_path.is_file():
        return
    try:
        peaks_file(meeting_id).write_text(json.dumps(loudness_peaks(wav_path)), encoding="utf-8")
    except Exception:
        traceback.print_exc()
        return
    update_meeting_fields(meeting_id, audio_path="")
    delete_file(str(wav_path))


def drop_old_work_audio() -> int:
    """_drop_work_audio for recordings no job works on that still have their WAV; returns how many.
    Cancelled and failed ones too: their WAV stayed for good (a retry extracts the sound again)."""
    from app.database import _db_lock, get_connection

    with _db_lock:
        conn = get_connection()
        rows = conn.execute("SELECT id, audio_path FROM meetings WHERE status IN ('completed', 'cancelled', 'failed') "
                            "AND owns_media = 1 AND COALESCE(audio_path, '') != ''").fetchall()
        conn.close()
    n = 0
    for r in rows:
        if not is_job_active(int(r["id"])) and Path(r["audio_path"]).is_file():
            _drop_work_audio(int(r["id"]), Path(r["audio_path"]))
            n += 1
    return n


def _cancel_wanted(meeting_id: int) -> bool:
    with _jobs_lock:
        return meeting_id in _cancel_requested


def _analysis_stop(meeting_id: int) -> bool:
    """The analysis running stops: the whole job is cancelled, or only the analysis after the transcription."""
    with _jobs_lock:
        return meeting_id in _cancel_requested or meeting_id in _analysis_cancelled


def _check_cancel(meeting_id: int) -> None:
    with _jobs_lock:
        if meeting_id in _cancel_requested:
            raise JobCancelled()
        running = _running_id == meeting_id
    if running and _paused[0]:
        if meeting_id in _pause_away:
            raise _PausedAway()
        _hold_if_paused(meeting_id)


def _hold_if_paused(meeting_id: int) -> None:
    """«Пауза» with this job running: it waits here (the processor and the disk are free, its models stay
    loaded) until «Продолжить», and goes on from where it was; «Отменить» meanwhile stops it."""
    m = get_meeting(meeting_id) or {}
    stage = m.get("stage_text") or ""
    print(f"[queue] meeting {meeting_id}: paused while running", flush=True)
    update_meeting_progress(meeting_id, stage_text=PAUSED_STAGE)
    _publish_queue_changed()
    try:
        while not _resumed.wait(0.5):
            with _jobs_lock:
                if meeting_id in _cancel_requested:
                    raise JobCancelled()
    finally:
        if (get_meeting(meeting_id) or {}).get("stage_text") == PAUSED_STAGE:
            update_meeting_progress(meeting_id, stage_text=stage)
    print(f"[queue] meeting {meeting_id}: goes on", flush=True)
    with _jobs_lock:
        if meeting_id in _cancel_requested:
            raise JobCancelled()


def clean_meeting_transcript(meeting_id: int) -> Dict[str, Any]:
    import copy

    removed_box = [0]

    def clean(m: Dict[str, Any]) -> tuple:
        segments = m.get("segments") or []
        before = copy.deepcopy(segments)
        cleaned, removed_box[0] = clean_filler_words_in_segments(segments)
        if not removed_box[0]:
            return ()
        m["segments"], m["segments_backup"] = cleaned, before
        return ("segments", "segments_backup")

    updated = edit_meeting(meeting_id, clean)
    if updated is None:
        raise ValueError("Встреча не найдена")
    return {"meeting": updated, "removed_count": removed_box[0]}


# The automatic analysis after a transcription is a row of its own in the queue (asked by the user: often only the
# transcript is needed, and the analysis could not be cancelled while the transcription ran). It still runs in the
# transcription's job, right after it — after the merge of the precise mode, with the models handed over at once, held
# by a meeting as before (app/meeting_guard) — but its entry ("follows": the transcription's token in "after") has its
# own «Отменить» (cancel_analysis): before or during the transcription, or while the analysis runs, only the analysis
# goes; the transcript is kept and the recording ends «completed». The cancel is kept (meeting_guard.skip), so a
# transcription resumed after a restart does not analyse either.
def _analysis_planned(meeting_id: int) -> bool:
    """The transcription of this recording is to be followed by its analysis: the processing chosen for it, else the
    settings (the work mode's «Итоги»), say so, and the user did not cancel it."""
    from app import meeting_guard
    from app.database import _db_lock, _loads_dict, effective_processing, get_connection

    try:
        with _db_lock:
            conn = get_connection()
            row = conn.execute("SELECT processing_json FROM meetings WHERE id = ?", (int(meeting_id),)).fetchone()
            conn.close()
        if not row or not effective_processing(_loads_dict(row[0])).get("summary"):
            return False
        return not meeting_guard.skipped(meeting_id)
    except Exception:
        traceback.print_exc()
        return False


def _add_follow(meeting_id: int, after: int) -> Dict[str, Any]:
    """Call with _jobs_lock held: the entry of the analysis after the transcription whose token is `after`."""
    _queue_add(meeting_id, "analysis")
    entry = _queue[-1]
    entry.update({"follows": True, "after": after, "prio": KIND_PRIORITY["transcribe"]})
    return entry


def _begin_analysis(meeting_id: int) -> bool:
    """The transcription is done and its analysis begins: its entry runs, the transcription's leaves the queue. False
    when the user cancelled it (cancel_analysis). An analysis the settings turned on after the transcription was queued
    gets its entry now."""
    with _jobs_lock:
        if meeting_id in _analysis_cancelled:
            return False
        own = next((q for q in _queue if q["id"] == meeting_id and not q.get("follows")), None)
        entry = next((q for q in _queue if q["id"] == meeting_id and q.get("follows")), None)
        if own is None and entry is None:
            return True  # not a job of the queue (nothing to show)
        if entry is None:
            entry = _add_follow(meeting_id, own["n"])
        if own is not None:
            _queue.remove(own)
        entry["started_at"] = time.time()
    _publish_queue_changed()
    return True


def analysis_cancelled(meeting_id: int) -> bool:
    """The user cancelled the analysis after this recording's transcription (the job runs on without it)."""
    with _jobs_lock:
        return meeting_id in _analysis_cancelled


def _analysis_finished(meeting_id: int) -> None:
    """The analysis itself is done; its row stays for the title and the note after it. A cancel from now on stops
    those, the analysis is not marked as cancelled (cancel_analysis)."""
    with _jobs_lock:
        for q in _queue:
            if q["id"] == meeting_id and q.get("follows"):
                q["analysed"] = True


def _end_analysis(meeting_id: int) -> None:
    """The analysis after the transcription is over (done, or deferred to the end of a meeting): its entry goes."""
    with _jobs_lock:
        _queue[:] = [q for q in _queue if not (q["id"] == meeting_id and q.get("follows"))]
    _publish_queue_changed()


def cancel_analysis(meeting_id: int) -> bool:
    """«Отменить» on the analysis of a recording in the queue: only the analysis goes. After a transcription (waiting,
    or running): the transcription goes on and the recording ends without the analysis; an analysis job of its own (one
    a meeting deferred, «Обработать всё»): taken out of the queue or broken off. Either way it is not done by itself
    again (meeting_guard.skip). False when no analysis of this recording is in the queue."""
    from app import cancel_scope, meeting_guard

    with _jobs_lock:
        follow = next((q for q in _queue if q["id"] == meeting_id and q.get("follows")), None)
        own = next((q for q in _queue if q["id"] == meeting_id and q["kind"] == "analysis" and not q.get("follows")), None)
        if follow is not None:
            _queue.remove(follow)
            _analysis_cancelled.add(meeting_id)
            # running: the request to the analysis model is broken off at once; the job resets it for the steps after
            if follow.get("started_at") and _running_id == meeting_id and _running_thread is not None:
                cancel_scope.abort(_running_thread)
    if follow is None and own is None:
        return False
    if own is not None and own.get("hand"):  # a section made by hand: the automatic analysis is left as it was
        return cancel_waiting(meeting_id) or request_cancel(meeting_id)
    if not (follow is not None and follow.get("analysed")):  # done already: only the steps after it stop
        meeting_guard.skip(meeting_id)
    if follow is not None:
        print(f"[queue] meeting {meeting_id}: the analysis after the transcription was cancelled by the user", flush=True)
        _publish_queue_changed()
        return True
    return cancel_waiting(meeting_id) or request_cancel(meeting_id)


# The steps of a transcription not begun yet, turned off or on in the queue (asked by the user: «Голоса» and «Итоги»
# chosen on the card of the job): kept as the recording's processing, which the job reads when it comes to the step
# (the split by voices, the analysis), so a job running or waiting follows it, and a run again does too
_BEFORE_VOICES = ("queued", "downloading", "extracting_audio", "transcribing")
QUEUE_STEPS = ("voices", "summary")


def set_queue_step(meeting_id: int, step: str, on: bool) -> bool:
    """«Голоса» (the split by voices) or «Итоги» (the analysis after the transcript) of a transcription in the queue,
    off or on. False when the recording has no transcription in the queue, or the step began already."""
    from app import meeting_guard
    from app.database import meeting_briefs, set_processing_flag

    if step not in QUEUE_STEPS:
        raise ValueError(step)
    status = (meeting_briefs([meeting_id]).get(meeting_id) or {}).get("status")

    def _open() -> bool:  # call with _jobs_lock held: a transcription in the queue whose step has not begun
        own = next((q for q in _queue if q["id"] == meeting_id and q["kind"] == "transcribe" and not q.get("follows")), None)
        follow = next((q for q in _queue if q["id"] == meeting_id and q.get("follows")), None)
        if own is None:
            return False
        if step == "voices":
            return not own.get("started_at") or status in _BEFORE_VOICES
        return not (follow is not None and follow.get("started_at"))  # running: «Без итогов» breaks it off

    with _jobs_lock:
        if not _open():
            return False
    # the database written outside the queue's lock: the two are not nested
    set_processing_flag(meeting_id, "diarization" if step == "voices" else "summary", on)
    if step == "summary":
        if on:
            meeting_guard.unskip(meeting_id)
            with _jobs_lock:
                _analysis_cancelled.discard(meeting_id)
                own = next((q for q in _queue if q["id"] == meeting_id and q["kind"] == "transcribe" and not q.get("follows")), None)
                if own is not None and not any(q["id"] == meeting_id and q.get("follows") for q in _queue):
                    _add_follow(meeting_id, own["n"])
        else:
            cancel_analysis(meeting_id)  # its row goes, and it is not done by itself again
    print(f"[queue] meeting {meeting_id}: {step} turned {'on' if on else 'off'} by the user", flush=True)
    _publish_queue_changed()
    return True


# Held while the settings of a waiting transcription are written (edit_waiting) and while a job is marked begun
# (_queue_start): a job beginning in between read half of the new settings while the user was told they were saved
_queued_edit_lock = threading.Lock()


def edit_waiting(meeting_id: int, write, restart: bool) -> bool:
    """Writes the settings of a transcription waiting in the queue (write()), the job not beginning meanwhile. False
    (nothing written) when it is not waiting. restart: what the sound or the text is made with changed, so a part
    recognized before a pause is recognized again (else that part kept the old language or processing and the rest
    took the new one)."""
    with _queued_edit_lock:
        if not transcription_waiting(meeting_id):
            return False
        write()
        if restart and _resume.pop(meeting_id, None) is not None:
            print(f"[queue] meeting {meeting_id}: the settings changed while paused: recognized again from the start",
                  flush=True)
        return True


def resumes(meeting_id: int) -> bool:
    """A paused transcription keeps the part recognized before its pause (it goes on from there)."""
    return meeting_id in _resume


def transcription_waiting(meeting_id: int) -> bool:
    """The recording's transcription is in the queue and has not begun: what it is done with (the model, the language,
    the speakers, the processing) can still be changed, the job reads them when it begins."""
    with _jobs_lock:
        return any(q["id"] == meeting_id and q["kind"] == "transcribe" and not q.get("follows") and not q.get("started_at")
                   for q in _queue)


def enqueue_meeting_job(meeting_id: int, manual: bool = False, progress: Optional[Dict[str, Any]] = None) -> bool:
    """Queues a job unless the same recording is already queued or being processed. manual: the user asked for
    it (the import window, «Повторить»): «Фоновая обработка» does not hold it. progress: the recording's status
    once the job is its own and before it can start (update_meeting_progress) — set before, it overwrote the
    status of a job queued meanwhile by another way."""
    analysis = _analysis_planned(meeting_id)
    with _jobs_lock:
        if meeting_id in _active_jobs:
            return False
        _active_jobs.add(meeting_id)
        _cancel_requested.discard(meeting_id)
        _analysis_cancelled.discard(meeting_id)
        if manual:
            _manual.add(int(meeting_id))
        else:
            _manual.discard(int(meeting_id))
        token = _queue_add(meeting_id, "transcribe")
        if analysis:
            _add_follow(meeting_id, token)
    if progress:
        update_meeting_progress(meeting_id, **progress)
    _submit_job(token, _run_job, meeting_id)
    _publish_queue_changed()
    return True


def _run_job(meeting_id: int, token: Optional[int] = None) -> None:
    if _skip_dropped(meeting_id, token):  # cancelled while it waited
        return
    _queue_start(meeting_id)
    # a transcription's own analysis («summarizing» after it) has no status to give back: one left by a side job
    # before would be restored by a restart over the new transcript (app/main._interrupted_to_resume)
    from app.database import update_meeting_progress as set_progress  # the name is imported again below, in this function

    set_progress(meeting_id, return_status="")
    again = False
    paused = False
    try:
        _process_meeting_job(meeting_id)
    except _WaitsForCaptions:
        again = True
    except _PausedAway:
        again = paused = True
    finally:
        # Sent back (a pause, the captions' wait): queued again under the same lock it leaves its old row by, so
        # nothing takes the recording in between (found in a review: a section asked meanwhile took it, the queuing
        # again failed unseen, and the transcription was lost). Cancelled meanwhile: not queued again.
        analysis = _analysis_planned(meeting_id) if again else False
        token = None
        cancelled_now = False
        _queue_finish(meeting_id)
        with _jobs_lock:
            if again and meeting_id in _cancel_requested:
                again = paused = False
                cancelled_now = True
            _cancel_requested.discard(meeting_id)
            _analysis_cancelled.discard(meeting_id)  # queued again, meeting_guard.skip keeps it cancelled
            _forced_captions.discard(meeting_id)
            if again:  # it keeps «Начать сейчас» given during the meeting, and the processor
                _active_jobs.add(meeting_id)
                token = _queue_add(meeting_id, "transcribe")
                if analysis:
                    _add_follow(meeting_id, token)
                if paused:
                    # written under the lock the entry was added by: a cancel of it (cancel_waiting) comes after and
                    # its «cancelled» stays (found in a review: written after, «queued» came back with no job)
                    set_progress(meeting_id, status="queued", stage_text=PAUSED_STAGE)
            else:
                _active_jobs.discard(meeting_id)
                _forced.discard(meeting_id)
                _gpu_failed.discard(meeting_id)
                _manual.discard(meeting_id)
            queue_empty = not _active_jobs
        if cancelled_now:
            from app.database import update_meeting_progress

            resumed = _resume.pop(meeting_id, None) is not None
            partial = resumed and _index_partial(meeting_id)
            update_meeting_progress(meeting_id, status="cancelled", progress=0, error_message="",
                                    stage_text="Обработка отменена" + (": показана часть, распознанная до отмены" if partial else ""))
            _publish_queue_changed()
            return
        if again:
            from app.database import update_meeting_progress

            if paused:
                print(f"[queue] meeting {meeting_id}: paused; back in the queue, goes on from where it was", flush=True)
                _let_models_go()
            else:
                print(f"[queue] meeting {meeting_id}: the video card failed; queued again to wait for the live captions "
                      f"(their model would be loaded twice on the processor)", flush=True)
            _submit_job(token, _run_job, meeting_id)
            _publish_queue_changed()
            return  # exports wait for the transcript
        if queue_empty:
            try:  # a driver failing here (after sleep) must not skip the exports below
                release_whisper_model()
                from app import asr_onnx

                asr_onnx.release_gpu()  # the video memory goes back to the summary model
            except Exception:
                traceback.print_exc()
        _run_pending_exports(meeting_id)


def _run_pending_exports(meeting_id: int) -> None:
    """Exports that waited for this recording's job (see app/pending_exports.py)."""
    try:
        from app.pending_exports import process

        process(meeting_id)
    except Exception:
        traceback.print_exc()
    _work_done_if_idle()  # an export that asked the analysis model counted as a use: the minute starts again


def _work_done_if_idle() -> None:
    """Nothing running or waiting in the queue: the models go a minute later unless used (app/idle_unload.py)."""
    with _jobs_lock:
        idle = not _queue and not _preloading and _running_id is None
    if idle:
        from app import idle_unload

        idle_unload.work_done("the processing finished")


# A job on a finished recording (dub, translation, cut, subtitles) gives it back the status it had:
# a cancelled or failed recording with half a transcript must not become "completed" (the retention
# setting deletes the sound of completed recordings)
FINISHED_STATUSES = ("completed", "failed", "cancelled", "cleared", "added")


def _status_to_return(meeting_id: int) -> str:
    status = meeting_status(meeting_id)
    return status if status in FINISHED_STATUSES else "completed"


def enqueue_dub_job(meeting_id: int, target_lang: str) -> bool:
    """Queues a translate-and-dub job in the same single worker, so it never shares VRAM with a transcription."""
    back = _status_to_return(meeting_id)
    with _jobs_lock:
        if meeting_id in _active_jobs:
            return False
        _active_jobs.add(meeting_id)
        _cancel_requested.discard(meeting_id)
        token = _queue_add(meeting_id, "dub", target_lang, back)
        # under the lock the entry was added by: a cancel of it comes after, and its status stays (see _run_job)
        update_meeting_progress(
            meeting_id, status="dubbing", progress=0, stage_text="Дубляж в очереди...", error_message="", return_status=back
        )
    _submit_job(token, _run_dub_job, meeting_id, target_lang, back)
    _publish_queue_changed()
    return True


def _run_dub_job(meeting_id: int, target_lang: str, back: str = "completed", token: Optional[int] = None) -> None:
    from app.dubbing import run_dub_job

    if _skip_dropped(meeting_id, token):  # taken out of the queue while it waited (cancel_waiting)
        return

    def _progress(pct: int, text: str) -> None:
        update_meeting_progress(meeting_id, progress=pct, stage_text=text)

    # The transcript stays valid whatever happens to the dub, so the recording goes back to the status
    # it had (`back`); the dub result (or error) is reported in stage_text / error_message.
    _queue_start(meeting_id)
    try:
        meeting = get_meeting(meeting_id)
        if not meeting:
            return
        # Whisper may still be cached from a previous job; the dub models need that VRAM
        release_whisper_model()
        entry = run_dub_job(meeting, target_lang, _progress, lambda: _check_cancel(meeting_id))
        save_meeting_dub(meeting_id, entry)
        update_meeting_progress(
            meeting_id,
            status=back,
            progress=100,
            stage_text=f"Дубляж ({target_lang.upper()}) готов: {Path(entry['path']).name}"
            + (f"; не удалось озвучить фраз: {failed}" if (failed := (entry.get("stats") or {}).get("failed_phrases")) else ""),
            error_message="",
        )
    except JobCancelled:
        update_meeting_progress(meeting_id, status=back, progress=100, stage_text="Дубляж отменён", error_message="")
    except Exception as e:
        tb = traceback.format_exc()
        print(tb, flush=True)  # the details stay in the log; the recording keeps what the user can read
        update_meeting_progress(
            meeting_id,
            status=back,
            progress=100,
            stage_text=f"Ошибка дубляжа: {str(e)[:140]}",
            error_message=str(e)[:600],
        )
    finally:
        _queue_finish(meeting_id)
        clear_vram()
        with _jobs_lock:
            _active_jobs.discard(meeting_id)
            _cancel_requested.discard(meeting_id)
        _run_pending_exports(meeting_id)


def _enqueue_side_job(meeting_id: int, kind: str, lang: str, status: str, queued_text: str, runner, *args,
                      auto: bool = False) -> bool:
    """Queues a job that works on a finished transcript (translation, subtitle rendering); auto: an automatic
    analysis, marked in its queue entry before the executor has it (park_window_analyses looks for the mark)."""
    back = _status_to_return(meeting_id)
    with _jobs_lock:
        if meeting_id in _active_jobs:
            return False
        _active_jobs.add(meeting_id)
        _cancel_requested.discard(meeting_id)
        token = _queue_add(meeting_id, kind, lang, back)
        if auto:
            _queue[-1]["auto"] = True  # «Фоновая обработка» holds it (_waits_for_window)
        # under the lock the entry was added by: a cancel of it comes after, and its status stays (see _run_job)
        update_meeting_progress(meeting_id, status=status, progress=0, stage_text=queued_text, error_message="", return_status=back)
    _submit_job(token, _run_side_job, meeting_id, back, runner, *args)
    _publish_queue_changed()
    return True


def _run_side_job(meeting_id: int, back: str, runner, *args, token: Optional[int] = None) -> None:
    # Like a dub, these jobs never invalidate the transcript: the recording goes back to the status it
    # had (`back`) and the outcome (done, cancelled, error) is reported in stage_text / error_message.
    if _skip_dropped(meeting_id, token):  # taken out of the queue while it waited (cancel_waiting)
        return
    _queue_start(meeting_id)
    # a task asked by hand (a title, a section, a check: run_section_job) tells its outcome to its request: the
    # recording gets back its own texts, a failure's reason or «Готово…» (found in a review: «Анализ готов» or the
    # request's error took their place)
    before = args[-1].get("before") if runner is _section_runner and args and isinstance(args[-1], dict) else None
    try:
        # cancelled while it waited without leaving the queue («Остановить и выгрузить всё»: stop_all_jobs): an
        # analysis checks only after its work, so it loaded the model and ran through (found in a review)
        if _cancel_wanted(meeting_id):
            raise JobCancelled()
        done_text = runner(meeting_id, *args)
        if before is not None:
            update_meeting_progress(meeting_id, status=back, **before)
        else:
            update_meeting_progress(meeting_id, status=back, progress=100, stage_text=done_text, error_message="")
    except JobCancelled:
        if before is not None:
            update_meeting_progress(meeting_id, status=back, **before)
        else:
            update_meeting_progress(meeting_id, status=back, progress=100, stage_text=_SIDE_JOB_NAMES[runner][1], error_message="")
    except Exception as e:
        tb = traceback.format_exc()
        print(tb, flush=True)  # the details stay in the log; the recording keeps what the user can read
        if before is not None:
            update_meeting_progress(meeting_id, status=back, **before)
        else:
            why = str(getattr(e, "detail", "") or e)  # an HTTPException's own text, not «503: …»
            update_meeting_progress(
                meeting_id,
                status=back,
                progress=100,
                stage_text=f"Ошибка ({_SIDE_JOB_NAMES[runner][0]}): {why[:140]}",
                error_message=why[:600],
            )
    finally:
        _queue_finish(meeting_id)
        with _jobs_lock:
            _active_jobs.discard(meeting_id)
            _cancel_requested.discard(meeting_id)
            _forced.discard(meeting_id)  # «Начать сейчас» of a waiting analysis: for this run only
        _run_pending_exports(meeting_id)


def _translate_runner(meeting_id: int, target_lang: str, model: Optional[str], only_changed: bool) -> str:
    from app.translation import run_translate_job

    res = run_translate_job(
        meeting_id,
        target_lang,
        model=model,
        only_changed=only_changed,
        progress=lambda pct, text: update_meeting_progress(meeting_id, progress=pct, stage_text=text),
        check_cancel=lambda: _check_cancel(meeting_id),
    )
    if not res.get("translated"):
        return f"Перевод ({target_lang.upper()}) уже актуален"
    return f"Перевод ({target_lang.upper()}) готов: {res['translated']} реплик, модель {res.get('model')}"


def _burn_runner(meeting_id: int, lang: str, srt_text: str, out_path: str, remember: bool = False) -> str:
    from app.video_subtitles import burn_subtitles, probe_media

    meeting = get_meeting(meeting_id)
    if not meeting:
        raise RuntimeError("Запись не найдена")
    media = Path(meeting["media_path"])
    if not media.exists():
        raise RuntimeError(f"Исходный файл не найден: {media}")
    # Whisper may still be cached; the encoder is CPU-bound, but free the VRAM anyway
    release_whisper_model()
    update_meeting_progress(meeting_id, progress=1, stage_text="Встраивание субтитров: подготовка...")
    duration = probe_media(media)["duration"] or float(meeting.get("duration") or 0.0)
    out = burn_subtitles(
        media,
        srt_text,
        Path(out_path),
        duration,
        lambda pct, text: update_meeting_progress(meeting_id, progress=pct, stage_text=text),
        lambda: _check_cancel(meeting_id),
    )
    if remember:  # listed with the recording once written, never before (app/main._remember_export_dir)
        add_export_path(meeting_id, str(out))
    return f"Видео с субтитрами ({lang.upper()}) готово: {out}"


def _cut_runner(meeting_id: int, kind: str, intervals: List[Tuple[float, float]], has_video: bool, out_path: str) -> str:
    from app.ffmpeg_manager import tool_cmd
    from app.media_cut import DENOISE_FILTER, run_cut

    meeting = get_meeting(meeting_id)
    if not meeting:
        raise RuntimeError("Запись не найдена")
    media = Path(meeting["media_path"])
    if not media.exists():
        raise RuntimeError(f"Исходный файл не найден: {media}")
    label = {"highlights": "Выжимка", "denoise": "Запись без шума"}.get(kind, "Запись без запинок и пауз")
    update_meeting_progress(meeting_id, progress=1, stage_text=f"{label}: подготовка...")
    out = run_cut(tool_cmd("ffmpeg"), media, intervals, has_video, Path(out_path),
                  lambda r: update_meeting_progress(meeting_id, progress=max(1, int(99 * r)), stage_text=f"{label}: {int(100 * r)}%"),
                  lambda: _check_cancel(meeting_id), afilter=DENOISE_FILTER if kind == "denoise" else "")
    add_export_path(meeting_id, str(out))  # listed with the recording once written, never before
    return f"{label} готова: {out}"


def enqueue_cut_job(meeting_id: int, kind: str, intervals: List[Tuple[float, float]], has_video: bool, out_path: str) -> bool:
    return _enqueue_side_job(
        meeting_id, "cut", kind, "rendering", "Нарезка в очереди...", _cut_runner, kind, intervals, has_video, out_path,
    )


def _merge_runner(meeting_id: int) -> str:
    """One transcript from the transcripts of several models (app/transcript_merge.py), shown as the
    version "merged"; the others stay."""
    from app import cancel_scope, llm
    from app.database import all_transcripts
    from app.model_manager import format_whisper_model_name
    from app.transcript_merge import MERGED, merge

    meeting = get_meeting(meeting_id)
    if not meeting:
        raise RuntimeError("Запись не найдена")
    versions = all_transcripts(meeting_id)
    update_meeting_progress(meeting_id, progress=5, stage_text="Сведение версий: сопоставление слов...")
    chat, note = None, ""
    try:
        chat = llm.target(None).chat
    except Exception as e:  # no analysis model: the disputed places go to the more accurate model
        print(f"[merge] no analysis model: {e}", flush=True)
        note = " Модель анализа недоступна: спорные места решены по точности моделей."
    # The version on screen is the base: its phrases and speakers — with the names given there — are
    # what the merged text keeps (the most accurate model's were taken, with the names before the renaming)
    shown = meeting.get("transcript_model") or ""
    try:
        res = merge(versions, meeting.get("language") or "", chat,
                    progress=lambda pct, text: update_meeting_progress(meeting_id, progress=pct, stage_text=text),
                    check_cancel=lambda: _check_cancel(meeting_id),
                    base=shown if shown not in ("", MERGED, "teams") else None)
    except cancel_scope.Aborted:  # stopped while the analysis model answered: the recording stays as it was
        raise JobCancelled()
    # names given on screen, only when the result is split by the same voices (the version shown is its
    # base): another model's split numbers other people alike, SPEAKER_00 there is not SPEAKER_00 here
    same_split = res["base"] == shown
    for sid, sp in ((meeting.get("speakers") or {}).items() if same_split else []):
        if sid in res["speakers"] and isinstance(sp, dict) and sp.get("name"):
            res["speakers"][sid] = {**res["speakers"][sid], "name": sp["name"], **({"color": sp["color"]} if sp.get("color") else {})}
    _check_cancel(meeting_id)
    stash_transcript_for(meeting_id, MERGED)
    save_segments_backup(meeting_id, [])
    save_meeting_results(meeting_id, speakers=res["speakers"], segments=res["segments"],
                         language=versions[res["base"]].get("language") or meeting.get("language"), transcript_model=MERGED)
    from app.database import set_merged_models

    set_merged_models(meeting_id, res["models"])
    names = ", ".join(format_whisper_model_name(m) for m in res["models"])
    return (f"Сведено из {len(res['models'])} версий ({names}): спорных мест {res['disputed']}, "
            f"из них выбрала модель анализа {res['by_llm']}.{note}")


def enqueue_merge_job(meeting_id: int) -> bool:
    return _enqueue_side_job(meeting_id, "merge", "", "merging", "Сведение версий в очереди...", _merge_runner)


def _words_text(seg: Dict[str, Any]) -> str:
    return " ".join("".join(str(w.get("word") or "") for w in seg.get("words") or []).split())


def resplit_input(segments: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """The lines of a transcript as the splitting by voices takes them. A line whose text is still its
    words may be cut at pauses; a line typed over (its text no longer its words) stays whole, so the
    correction is kept."""
    out = []
    for seg in segments:
        s = {k: v for k, v in seg.items() if k not in ("id", "speaker")}
        if seg.get("words") and _words_text(seg) != " ".join(str(seg.get("text") or "").split()):
            s["keep_whole"] = True
        out.append(s)
    return out


def carry_names(old_segments: List[Dict[str, Any]], old_speakers: Dict[str, Dict[str, Any]],
                new_segments: List[Dict[str, Any]], new_speakers: Dict[str, Dict[str, Any]]) -> int:
    """Names given before the new split: a voice still called «Участник N» takes the name of the earlier
    speaker it shares most of its time with, when that is more than half of its time. Each name once,
    to the voice sharing the most seconds with it (one person split in two: the larger part)."""
    from app.voice_profiles import is_default_name

    def spans(segs):
        return [(float(s.get("start") or 0), float(s.get("end") or 0), s.get("speaker")) for s in segs]

    old = spans(old_segments)
    taken = {str(m.get("name") or "").strip().lower() for m in new_speakers.values() if not is_default_name(str(m.get("name") or ""))}
    best: List[Tuple[float, str, str]] = []  # (seconds shared, new speaker, old speaker)
    for sid in new_speakers:
        mine = [(a, b) for a, b, s in spans(new_segments) if s == sid]
        total = sum(b - a for a, b in mine) or 1.0
        shared: Dict[str, float] = {}
        for a, b in mine:
            for oa, ob, os_ in old:
                ov = min(b, ob) - max(a, oa)
                if ov > 0:
                    shared[os_] = shared.get(os_, 0.0) + ov
        for os_, sec in shared.items():
            if sec / total > 0.5:
                best.append((sec, sid, os_))
    named = 0
    used = set()
    for _sec, sid, os_ in sorted(best, key=lambda b: -b[0]):
        meta = old_speakers.get(os_) or {}
        name = str(meta.get("name") or "").strip()
        if sid in used or not name or is_default_name(name) or name.lower() in taken:
            continue
        if not is_default_name(str(new_speakers[sid].get("name") or "")):
            continue
        new_speakers[sid]["name"] = name
        for k in ("color", "role", "is_me"):
            if meta.get(k) not in (None, ""):
                new_speakers[sid][k] = meta[k]
        used.add(sid)
        taken.add(name.lower())
        named += 1
    return named


def _resplit_runner(meeting_id: int, num_speakers: int) -> str:
    """The participants split by voices again on the text there is: nothing is recognized again, the
    corrections typed stay; names come back from the voices known, the studio's marks and Teams
    captions, and the names given before."""
    from app.diarizer import diarize_and_merge_segments, unload_diarizer

    meeting = get_meeting(meeting_id)
    if not meeting:
        raise RuntimeError("Запись не найдена")
    old_segments = meeting.get("segments") or []
    if not old_segments:
        raise RuntimeError("Нет расшифровки, которую можно разделить по голосам")
    wav = Path(meeting.get("audio_path") or "")
    made = None
    if not wav.is_file():
        media = Path(meeting.get("media_path") or "")
        if not media.is_file():
            raise RuntimeError(f"Исходный файл не найден: {media}")
        update_meeting_progress(meeting_id, progress=2, stage_text="Разделение участников: извлечение звука...")
        processing = meeting.get("processing") or {}
        made = wav = AUDIO_DIR / f"resplit_{meeting_id}.wav"
        extract_audio_16k_mono(media, wav, denoise=processing.get("denoise", True), loudnorm=processing.get("loudnorm", True),
                               check_cancel=lambda: _check_cancel(meeting_id))
    try:
        settings = get_all_settings()
        device = settings.get("device") or get_hardware_info()["recommended_device"]
        release_whisper_model()
        _release_onnx()

        def _cb(pct: int, msg: str) -> None:
            _check_cancel(meeting_id)
            update_meeting_progress(meeting_id, progress=pct, stage_text=msg)

        speakers, segments = diarize_and_merge_segments(
            wav_path=wav, raw_segments=resplit_input(old_segments), device=device,
            num_speakers_hint=max(0, int(num_speakers or 0)), diarization_enabled=True, progress_callback=_cb)
    finally:
        unload_diarizer()
        if made is not None:
            from app.database import delete_file

            delete_file(str(made))
    for seg in segments:
        seg.pop("keep_whole", None)
    try:
        from app.voice_profiles import apply_to_speakers

        apply_to_speakers(speakers)
    except Exception:
        traceback.print_exc()
    if meeting.get("speaker_marks"):
        apply_speaker_marks(speakers, segments, meeting["speaker_marks"])
    carry_names(old_segments, meeting.get("speakers") or {}, segments, speakers)
    _check_cancel(meeting_id)

    from app.database import edit_meeting

    def _put(m: Dict[str, Any]) -> tuple:
        # the backup of a cleaning (fillers) is of the lines before this split: brought back it would undo it
        m["segments_backup"] = []
        m["segments"], m["speakers"] = segments, speakers
        return ("segments", "speakers", "segments_backup")

    edit_meeting(meeting_id, _put, resplit=True)  # the speakers named in the analysis are found again (app/speaker_refs)
    try:  # and the tasks of a speaker found again under another name («Участник 2» is «Участник 3» now) follow it
        from app import commitments
        from app.speaker_refs import name_changes

        commitments.rename_people(meeting_id, name_changes(old_segments, meeting.get("speakers") or {}, segments, speakers))
    except Exception:
        traceback.print_exc()
    return f"Участники разделены заново: {len(speakers)}, реплик: {len(segments)}"


def enqueue_resplit_job(meeting_id: int, num_speakers: int = 0) -> bool:
    return _enqueue_side_job(meeting_id, "resplit", "", "splitting", "Разделение участников в очереди...",
                             _resplit_runner, num_speakers)


def _analysis_runner(meeting_id: int, asked: bool = False) -> str:
    """The analysis that waited for the end of a meeting (app/meeting_guard.py), with what needs the model
    after it: the title by content, the suggested features, the note in Obsidian. asked: the user asked for it
    («Обработать всё» in «Записи», app/pending.py), whatever «Анализ после расшифровки» says."""
    from app import cancel_scope, meeting_guard
    from app.database import get_all_settings

    settings = get_all_settings()
    if meeting_guard.busy(settings):  # a meeting began while it waited in the queue
        if asked:
            meeting_guard.defer(meeting_id, asked=True)  # done when it ends, still as asked
        meeting_guard.came_back(meeting_id)  # sent again after it, even when it was shorter than a poll
        return "Анализ — после окончания встречи"
    m = get_meeting(meeting_id) or {}
    segments, speakers = m.get("segments") or [], m.get("speakers") or {}
    if not segments:
        meeting_guard.done(meeting_id)
        return "Нет расшифровки для анализа"
    lang = m.get("language") or "ru"
    processing = m.get("processing") or {}
    want_summary = asked or processing.get("summary", settings.get("auto_summary", "true").lower() == "true")
    if want_summary:
        from app import llm

        if not llm.available(settings):
            # no analysis model now (Ollama removed): the mark stays, said plainly; sent again once there is one
            if asked:
                meeting_guard.defer(meeting_id, asked=True)
            meeting_guard.came_back(meeting_id, no_model=True)
            return "Анализ ждёт модель анализа: она недоступна"
        # «Пауза» pressed while it got ready (the calendar read, Ollama asked: seconds): the pause breaks off only an
        # analysis inside guard(), and this one ran through the pause (found in a review)
        if _paused[0]:
            if asked:
                meeting_guard.defer(meeting_id, asked=True)
            meeting_guard.came_back(meeting_id)
            return "Анализ — после паузы"
        with meeting_guard.guard(meeting_id):
            _auto_analysis(meeting_id, settings, segments, speakers, lang)
    if _cancel_wanted(meeting_id):
        meeting_guard.clear_interrupted(meeting_id)
        meeting_guard.done(meeting_id)  # cancelled by the user: not started again by itself
        raise JobCancelled()
    if meeting_guard.interrupted(meeting_id):
        meeting_guard.clear_interrupted(meeting_id)
        cancel_scope.reset(threading.get_ident())
        if asked:  # one asked for has no mark of its own yet
            meeting_guard.defer(meeting_id, asked=True)
        # still marked; check() may send it again: after the meeting, or after «Пауза» (broken off by the pause, it was
        # never sent again until the next meeting ended: found in a review)
        meeting_guard.came_back(meeting_id)
        return "Анализ — после паузы" if _paused[0] else "Анализ — после окончания встречи"
    meeting_guard.done(meeting_id)
    notes = _after_transcription(meeting_id, segments, speakers, lang, settings, first=False)
    err = ((get_meeting(meeting_id) or {}).get("summaries") or {}).get("error")
    return (f"Ошибка анализа: {str(err)[:140]}" if err else "Анализ готов") + "".join(f"; {n}" for n in notes)


def obsidian_generates(settings: Dict[str, str]) -> bool:
    try:
        from app import obsidian

        return obsidian.auto_export_enabled(settings) and (settings.get("obsidian_generate") or "true").lower() == "true"
    except Exception:
        return False


def _complete_runner(meeting_id: int) -> str:
    """«Реэкспорт» with «Дополнить» (asked by the user): what the note shows and the analysis lacks is made
    (the overview with the tasks and the chapters, or the chapters alone, the tasks section), then the note
    is written. Waits for the end of a meeting as the automatic analysis does."""
    from app import analysis_lang, cancel_scope, meeting_guard, obsidian
    from app.database import get_all_settings

    if meeting_guard.busy():
        return "Дополнение — после окончания встречи: запустите реэкспорт ещё раз"
    settings = get_all_settings()
    m = get_meeting(meeting_id) or {}
    segments, speakers = m.get("segments") or [], m.get("speakers") or {}
    if not segments:
        return "Нет расшифровки для анализа"
    lang = m.get("language") or "ru"
    missing = obsidian.missing_parts(m, settings)
    if _paused[0] and ("protocol" in missing or "chapters" in missing):  # not run through «Пауза» (see _analysis_runner)
        return "Дополнение — после паузы: запустите реэкспорт ещё раз"
    if "protocol" in missing:
        with meeting_guard.guard(meeting_id):
            _auto_analysis(meeting_id, settings, segments, speakers, lang)  # the chapters of a long one with it
    elif "chapters" in missing:
        with meeting_guard.guard(meeting_id):
            try:
                update_meeting_progress(meeting_id, stage_text="Темы разговора для таймлайна...")
                chapters = generate_meeting_summary(segments=segments, speakers=speakers, template_key="chapters",
                                                    answer_lang=analysis_lang.resolve(m, settings))
                merge_summaries(meeting_id, {"chapters": chapters})
            except Exception as e:
                if not meeting_guard.interrupted(meeting_id) and not _cancel_wanted(meeting_id):
                    print(f"[complete] meeting {meeting_id}: {e}", flush=True)
    if _cancel_wanted(meeting_id):
        meeting_guard.clear_interrupted(meeting_id)
        raise JobCancelled()
    if meeting_guard.interrupted(meeting_id):
        meeting_guard.clear_interrupted(meeting_id)
        cancel_scope.reset(threading.get_ident())
        return "Дополнение — после окончания встречи: запустите реэкспорт ещё раз"
    try:  # the tasks section and whatever is still missing, then the note
        path = obsidian.export_meeting(meeting_id, generate=True, explicit=False)
        left = obsidian.missing_parts(get_meeting(meeting_id) or {}, settings)
        return f"Заметка дополнена: {path.name}" + (" (не всё: модель анализа недоступна)" if left else "")
    except Exception as e:
        return f"Obsidian: {str(e)[:140]}"


def enqueue_complete_job(meeting_id: int) -> bool:
    """A recording's analysis completed for its note, in the queue (one model at a time)."""
    return _enqueue_side_job(meeting_id, "complete", "", "summarizing", "Дополнение заметки в очереди...", _complete_runner)


def enqueue_analysis_job(meeting_id: int, asked: bool = False) -> bool:
    """The analysis of a recording that waited for a meeting to end, in the queue (one model at a time);
    asked: one the user asked for (app/pending.py). An automatic one is not queued while «Фоновая обработка» holds
    the automatic work: it stays marked (app/meeting_guard), queued when nothing holds it (see park_window_analyses)."""
    if not asked:
        from app import meeting_guard

        if meeting_guard.window_hold():
            meeting_guard.defer(meeting_id)
            return False
    if not _enqueue_side_job(meeting_id, "analysis", "", "summarizing", "Анализ в очереди...", _analysis_runner, asked,
                             auto=not asked):
        return False
    if not asked:
        _park_due[0] = True  # held by the window when the queue next looks: parked even if its kind is unchanged
    return True


# A section of the analysis the user made or made again on the page («Пересоздать анализ», a question): a job of the
# queue as the others (asked by the user: it was not in the queue, the recording showed no status nor progress, and
# it ran beside a transcription on the same video card). Its row is an «Анализ» with «Отменить»; it goes next after
# the job running (a hand job, not held by a meeting nor by «Фоновая обработка»). The page's request waits for it.
class SectionBusy(Exception):
    """The recording has another job in the queue (a transcription, a translation…): the section waits for none.
    With a text: why the queue takes no job now (paused, «Только запись»), said to the user."""


def _section_runner(meeting_id: int, work: Callable[[Callable[[str], None]], Any], box: Dict[str, Any]) -> str:
    def stage(text: str) -> None:
        update_meeting_progress(meeting_id, stage_text=text)

    stage("Анализ...")
    try:
        box["result"] = work(stage)
    except BaseException as e:  # noqa: BLE001 - the page's request gets it
        if _cancel_wanted(meeting_id):  # broken off by «Отменить»: whatever the model's request raised
            box["error"] = JobCancelled()
            raise JobCancelled() from e
        box["error"] = e
        raise
    if _cancel_wanted(meeting_id):
        box.pop("result", None)
        box["error"] = JobCancelled()
        raise JobCancelled()
    return "Анализ готов"


def run_section_job(meeting_id: int, work: Callable[[Callable[[str], None]], Any], what: str = "analysis") -> Any:
    """Runs work(stage) as a job of the queue and returns what it returned (its error is raised here; JobCancelled
    when the user cancelled it in the queue, waiting or running). SectionBusy when the recording has a job already.
    what: the row's name on the page ("analysis", "tasks", "title", "check")."""
    if threading.current_thread().name.startswith("whisper_worker"):
        # called from a job of the queue itself (the worker would wait for itself): it is that job's work already
        return work(lambda text: update_meeting_progress(meeting_id, stage_text=text))
    # the queue takes no job now: said at once, not a request held for the whole pause (found in a review)
    from app import economy

    if _paused[0]:
        raise SectionBusy("Очередь на паузе: продолжите её, чтобы выполнить задачу")
    if economy.on():
        raise SectionBusy("Режим «Только запись»: задачи модели выполнятся после его окончания")
    box: Dict[str, Any] = {}
    back = _status_to_return(meeting_id)
    bare = 0  # looks at the recording taken with no entry of its own (only the moment a job ends: then it is busy)
    while True:
        # several sections asked at once (the page allows it): one after another, each its own job; a job of another
        # kind (a transcription, a translation) is not waited for
        with _jobs_lock:
            if meeting_id not in _active_jobs:
                _active_jobs.add(meeting_id)
                break
            mine = [q for q in _queue if q["id"] == meeting_id]
            bare = 0 if mine else bare + 1
            if (mine and not all(q.get("hand") for q in mine)) or bare > 10:
                raise SectionBusy()
        time.sleep(0.2)
        back = _status_to_return(meeting_id)
    with _jobs_lock:
        _cancel_requested.discard(meeting_id)
        token = _queue_add(meeting_id, "analysis", "", back)
        _queue[-1].update({"hand": True, "prio": -1, "what": what})
    cur = get_meeting(meeting_id) or {}
    box["before"] = {"progress": int(cur.get("progress") or 0), "stage_text": cur.get("stage_text") or "",
                     "error_message": cur.get("error_message") or ""}
    update_meeting_progress(meeting_id, status="summarizing", progress=0, stage_text="Анализ в очереди...",
                            error_message="", return_status=back)
    _submit_job(token, _run_side_job, meeting_id, back, _section_runner, work, box)
    _publish_queue_changed()
    # the request ends with the job: its entry gone (the recording's status given back) and the recording free for the
    # next one; taken out of the queue while it waited (cancel_waiting), the job never ran
    while True:
        with _jobs_lock:
            entry = next((q for q in _queue if q.get("n") == token), None)
            if entry is None:
                break
            waiting = not entry.get("started_at") and _running_id != meeting_id
        # the pause or «Только запись» began while it waited: the request is answered now, not held for the whole of it
        # (found in a review); the job leaves the queue and the recording shows what it showed before
        if waiting and (_paused[0] or economy.on()) and cancel_waiting(meeting_id):
            update_meeting_progress(meeting_id, status=back, **box["before"])
            raise SectionBusy("Очередь на паузе: продолжите её, чтобы выполнить задачу" if _paused[0]
                              else "Режим «Только запись»: задачи модели выполнятся после его окончания")
        time.sleep(0.1)
    for _ in range(30):  # the job lets the recording go right after its entry
        with _jobs_lock:
            if meeting_id not in _active_jobs or not box:
                break
        time.sleep(0.1)
    if "error" in box:
        raise box["error"]
    if "result" not in box:
        raise JobCancelled()
    return box["result"]


# runner -> (name for error messages, text after a cancel)
_SIDE_JOB_NAMES = {
    _section_runner: ("анализ", "Анализ отменён"),
    _analysis_runner: ("анализ", "Анализ отменён"),
    _complete_runner: ("дополнение заметки", "Дополнение заметки отменено"),
    _resplit_runner: ("разделение участников", "Разделение участников отменено"),
    _cut_runner: ("нарезка записи", "Нарезка отменена"),
    _translate_runner: ("перевод", "Перевод отменён"),
    _burn_runner: ("встраивание субтитров", "Встраивание субтитров отменено"),
    _merge_runner: ("сведение версий", "Сведение версий отменено"),
}


def enqueue_translate_job(meeting_id: int, target_lang: str, model: Optional[str] = None, only_changed: bool = False) -> bool:
    return _enqueue_side_job(
        meeting_id, "translate", target_lang, "translating", "Перевод в очереди...",
        _translate_runner, target_lang, model, only_changed,
    )


def enqueue_burn_subtitles_job(meeting_id: int, lang: str, srt_text: str, out_path: str, remember: bool = False) -> bool:
    """remember: the file is listed with the recording once written (an export the user saved)."""
    return _enqueue_side_job(
        meeting_id, "burn_subs", lang, "rendering", "Встраивание субтитров в очереди...",
        _burn_runner, lang, srt_text, out_path, remember,
    )


def _load_whisper_with_fallback(model_name: str, device: str, compute_type: str) -> WhisperModel:
    """
    Loads faster-whisper model with automatic fallback across compute_types and CPU
    so the program works reliably on ANY user's GPU or CPU.
    """
    from app.model_manager import get_whisper_model_path

    register_cuda_dlls()
    whisper_cache = MODELS_DIR / "whisper"
    whisper_cache.mkdir(parents=True, exist_ok=True)
    model_or_path = get_whisper_model_path(model_name)

    attempts = [
        (device, compute_type),
    ]
    if device == "cuda":
        if compute_type != "int8_float16":
            attempts.append(("cuda", "int8_float16"))
        if compute_type != "int8":
            attempts.append(("cuda", "int8"))
        attempts.append(("cpu", "int8"))
    elif compute_type != "int8":
        attempts.append(("cpu", "int8"))

    last_err = None
    for dev, ctype in attempts:
        try:
            from faster_whisper import WhisperModel

            # on the processor with the threads of «Потоки процессора» and the live captions' share (the ONNX
            # models had them, Whisper took its own default: audit В22)
            from app.asr_onnx import queue_threads

            model = WhisperModel(
                model_or_path,
                device=dev,
                compute_type=ctype,
                download_root=str(whisper_cache),
                cpu_threads=queue_threads() if dev == "cpu" else 0,
            )
            if (dev, ctype) != (device, compute_type):
                print(f"[transcriber] Whisper {model_name} loaded as {dev}/{ctype} instead of {device}/{compute_type}", flush=True)
            _whisper_cache["loaded_as"] = (dev, ctype)
            return model
        except Exception as e:
            last_err = e
            continue

    raise RuntimeError(f"Не удалось инициализировать модель Whisper ({model_name}): {last_err}")


# --- Whisper model reuse between queued jobs ---
# Loading large-v3 takes several seconds and a lot of disk I/O. When more recordings are waiting
# in the queue and the GPU has room, the model stays loaded for the next job instead of being
# reloaded every time. It is released when the queue becomes empty, before an LLM summary on
# GPUs without enough free memory, and after any error.
_KEEP_MIN_FREE_VRAM_GB = 3.0  # leave room for the speaker model while Whisper stays loaded
_whisper_cache: Dict[str, Any] = {"key": None, "model": None}


def _free_vram_gb() -> float:
    """Free memory of the video card for all programs (NVML first, app/vram.py): torch alone on Windows
    misses the caption worker's and Ollama's memory, and the waits below were made for exactly those."""
    try:
        from app.vram import gpu_memory

        mem = gpu_memory()
        return float(mem["free_gb"]) if mem else 0.0
    except Exception:
        return 0.0


# About how much VRAM a job needs for Whisper plus the speaker model, in GB
_JOB_VRAM_GB = {"large-v3": 5.0, "large-v3-turbo": 3.5, "medium": 3.0, "small": 2.0}
LIVE_WAIT_POLL_SEC = 5.0


def _wait_for_vram_after_live(meeting_id: int, model_name: str) -> None:
    """While a recording with live captions runs, its caption model shares the GPU. A job that would
    not fit next to it waits for the recording to end instead of running out of memory in the
    middle of both (which can abort the job or stop the captions)."""
    from app import live

    need = _JOB_VRAM_GB.get(model_name, 4.0)
    waited = False
    while live.active_session_count() and _free_vram_gb() < need:
        if not waited:
            update_meeting_progress(meeting_id, stage_text="Ожидание: видеопамять занята субтитрами идущей записи...")
            waited = True
        _check_cancel(meeting_id)
        time.sleep(LIVE_WAIT_POLL_SEC)
    if waited:
        update_meeting_progress(meeting_id, stage_text="Загрузка модели Whisper...")


def _get_whisper_model(model_name: str, device: str, compute_type: str) -> Tuple[WhisperModel, bool]:
    """Returns (model, reused)."""
    key = (model_name, device, compute_type)
    if _whisper_cache["model"] is not None and _whisper_cache["key"] == key:
        return _whisper_cache["model"], True
    release_whisper_model()
    model = _load_whisper_with_fallback(model_name, device, compute_type)
    _whisper_cache.update(key=key, model=model)
    return model, False


def release_whisper_model() -> None:
    if _whisper_cache["model"] is not None:
        _whisper_cache.update(key=None, model=None)
        clear_vram()


def whisper_cache_key() -> Optional[Tuple[str, str, str]]:
    """(model, device, compute_type) of the Whisper model kept in memory, as it was really loaded (a
    load on the video card that failed falls back to the processor), or None."""
    if _whisper_cache["model"] is None or not _whisper_cache["key"]:
        return None
    dev, ctype = _whisper_cache.get("loaded_as") or _whisper_cache["key"][1:]
    return (_whisper_cache["key"][0], dev, ctype)


def _whisper_device(requested: str) -> str:
    """Where the Whisper model in memory really runs: a processor fallback must not get the video
    card's batches (16 windows at once on the CPU: much slower, gigabytes of memory)."""
    key = whisper_cache_key()
    return key[1] if key else requested


def running_job_kind() -> Optional[str]:
    """Kind of the job the worker runs now ("transcribe", "dub", "translate", ...), or None."""
    with _jobs_lock:
        for q in _queue:
            if q["id"] == _running_id:
                return q["kind"]
        return "other" if _preloading else None


def _asr_label(meeting_id: int) -> str:
    """« — Whisper Turbo»: the model recognizing the recording now, for the stage text."""
    from app import app_status
    from app.model_manager import format_whisper_model_name

    model = app_status.asr_model(meeting_id)
    return f" — {format_whisper_model_name(model)}" if model else ""


def running_meeting_id() -> Optional[int]:
    with _jobs_lock:
        return _running_id


def stop_all_jobs(wait_sec: float = 0.0) -> int:
    """«Unload all» as a switch: every queued and running job is cancelled (it stops at its next
    checkpoint); waits up to wait_sec for the running one to end. Returns how many were asked."""
    with _jobs_lock:
        ids = list(_active_jobs)
        _cancel_requested.update(ids)
        thread = _running_thread if _running_id is not None else None
    if thread is not None:
        from app import cancel_scope

        cancel_scope.abort(thread)
    deadline = time.time() + wait_sec
    while wait_sec and time.time() < deadline:
        with _jobs_lock:
            if _running_id is None and not _preloading:
                break
        time.sleep(0.2)
    return len(ids)


_preloading = False


_preloading_name: Optional[str] = None


def _preload_whisper(model_name: Optional[str] = None) -> None:
    global _preloading, _preloading_name
    try:
        settings = get_all_settings()
        hw = get_hardware_info()
        _get_whisper_model(
            model_name or settings.get("whisper_model") or "large-v3-turbo",
            settings.get("device") or hw["recommended_device"],
            settings.get("compute_type") or hw["recommended_compute_type"],
        )
    except Exception:
        traceback.print_exc()
    finally:
        with _jobs_lock:
            _preloading = False
            _preloading_name = None


def enqueue_whisper_preload(model_name: Optional[str] = None) -> bool:
    """Loads a Whisper model (the one from the settings by default) in the job worker, so it never
    races a job. A transcription with the same model reuses it. False when the queue is busy."""
    global _preloading, _preloading_name
    from app import economy

    if economy.on():  # recording only: no model is loaded ahead
        return False
    if _paused[0] or _meeting_holds() or _window_holds():
        # the worker would not take it until the queue goes on, and the load waiting counted as work all that
        # time: no model was unloaded for idleness, memory or «Только запись» (found in an audit)
        return False
    with _jobs_lock:
        if _queue or _preloading:
            return False
        _preloading = True
        _preloading_name = model_name or get_all_settings().get("whisper_model") or "large-v3-turbo"
    _executor.submit(_preload_whisper, model_name)
    return True


def _other_jobs_waiting(meeting_id: int) -> bool:
    with _jobs_lock:
        return bool(_active_jobs - {meeting_id})


def _should_keep_whisper(meeting_id: int, device: str, settings: Dict[str, str]) -> bool:
    if settings.get("keep_model_loaded", "true").lower() != "true":
        return False
    if not _other_jobs_waiting(meeting_id):
        return False
    return device != "cuda" or _free_vram_gb() >= _KEEP_MIN_FREE_VRAM_GB


def _batch_size_for(device: str, hw: Dict[str, Any]) -> int:
    if device != "cuda":
        return 0  # batching gains little on CPU and raises RAM use: decode sequentially
    vram = float(hw.get("vram_total_gb") or 0.0)
    if vram >= 10:
        return 16
    if vram >= 5.5:
        return 8
    return 4


AUTO_CHAPTERS_MIN_SEC = 600  # chapters are made by themselves for recordings this long


def _model_hears(model: str, lang: str) -> bool:
    """The model recognizes speech in `lang` ("auto": any language heard, so not a model for Russian only)."""
    from app import asr_onnx

    if not asr_onnx.is_onnx_model(model):
        return True  # Whisper: every language
    langs = asr_onnx.ONNX_MODELS.get(model, {}).get("languages") or []
    return lang in langs if lang != "auto" else len(langs) > 1


def _detect_speech_language(wav_path: Path, main: str, device: str, compute_type: str, sure: bool = False) -> Optional[str]:
    """The language of the first minute, heard by the main model (app/speech_route.py): Whisper names
    it, GigaAM / Parakeet write text whose letters show it. None when it cannot tell (too little
    speech, the model not downloaded: it is not fetched only for this). sure: None unless the answer is clear
    (the check of a language chosen by hand, speech_route.guarded_language)."""
    import soundfile as sf

    from app import asr_onnx, speech_route
    from app.model_manager import is_whisper_model_installed

    audio, sr = sf.read(str(wav_path), dtype="float32", frames=int(16000 * speech_route.DETECT_SECONDS))
    if getattr(audio, "ndim", 1) > 1:
        audio = audio.mean(axis=1)
    if asr_onnx.is_onnx_model(main):
        if not asr_onnx.is_installed(main):
            return None
        clip = wav_path.with_name(wav_path.stem + ".lang.wav")
        try:
            sf.write(str(clip), audio, sr)
            from app import onnx_gpu

            # Where the recording would run, so the job reuses this copy instead of loading a second one
            segs = asr_onnx.transcribe(main, clip, speech_route.DETECT_SECONDS, lambda _r: None, lambda: None,
                                       gpu=onnx_gpu.gpu_for_job(main))
        finally:
            clip.unlink(missing_ok=True)
        return speech_route.lang_of_text(" ".join(s["text"] for s in segs), sure=sure)
    if not is_whisper_model_installed(main):
        return None
    model, _ = _get_whisper_model(main, device, compute_type)  # kept: the recording likely needs it next
    _segments, info = model.transcribe(audio, language=None, vad_filter=True, beam_size=1)
    # Silence or music in the first minute: Whisper still names a language, with a low probability
    least = speech_route.SURE_PROBABILITY if sure else speech_route.MIN_LANG_PROBABILITY
    if float(getattr(info, "language_probability", 0.0) or 0.0) < least:
        return None
    return "ru" if (info.language or "") == "ru" else "other"


# What Whisper's «Пропуск тишины» drops: also what «Прослушать, как слышит модель» silences (app/model_hearing.py)
WHISPER_VAD_PARAMETERS = {"min_silence_duration_ms": 450, "speech_pad_ms": 250}


def _start_transcription(
    whisper_model: WhisperModel,
    wav_path: Path,
    *,
    batch_size: int,
    duration: float,
    language: Optional[str],
    hotwords: str,
    vad_enabled: bool,
    multilingual: bool = False,
):
    vad_parameters = dict(WHISPER_VAD_PARAMETERS)
    if batch_size > 0:
        # BatchedInferencePipeline decodes several ~30 s windows at once (much faster on GPU).
        # Without VAD it needs the windows spelled out.
        clips = None
        if not vad_enabled:
            clips = []
            t = 0.0
            while t < duration - 0.2:
                clips.append({"start": t, "end": min(duration, t + 30.0)})
                t += 30.0
        from faster_whisper import BatchedInferencePipeline

        return BatchedInferencePipeline(model=whisper_model).transcribe(
            str(wav_path),
            language=language,
            hotwords=hotwords or None,
            word_timestamps=True,
            vad_filter=vad_enabled,
            vad_parameters=vad_parameters if vad_enabled else None,
            clip_timestamps=clips,
            batch_size=batch_size,
            multilingual=multilingual,
        )
    return whisper_model.transcribe(
        str(wav_path),
        language=language,
        hotwords=hotwords or None,
        word_timestamps=True,
        vad_filter=vad_enabled,
        vad_parameters=vad_parameters,
        condition_on_previous_text=False,
        multilingual=multilingual,
    )


PARTIAL_EVERY_SEC = 20.0


_partial_shown: set = set()  # recordings whose text on screen is a part saved by the job running


def _index_partial(meeting_id: int) -> bool:
    """A first transcription cancelled or failed half way leaves the text recognized so far on screen
    (_PartialTranscript): it is indexed, so it is found by the search like any text. True if there was one."""
    if meeting_id not in _partial_shown:
        return False
    _partial_shown.discard(meeting_id)
    try:
        m = get_meeting(meeting_id) or {}
        if m.get("transcript_model") or not m.get("segments"):
            return False
        save_meeting_results(meeting_id, segments=m["segments"], speakers=m.get("speakers") or {})
        return True
    except Exception:
        traceback.print_exc()
        return False


class _PartialTranscript:
    """Shows the text while it is recognized: every PARTIAL_EVERY_SEC the phrases so far are saved
    (one speaker until diarization runs) and the page is told to reload them."""

    def __init__(self, meeting_id: int):
        self.meeting_id = meeting_id
        self.last = time.time()
        # A recording transcribed again keeps its transcript (edits, speaker names) until the new
        # one is complete: a cancel or a failure must not leave only a fragment of it
        m = get_meeting(meeting_id) or {}
        # the text on screen is the part recognized before a pause: it goes on growing
        self.enabled = not (m.get("segments") or []) or meeting_id in _partial_shown

    def push(self, raw_segments: List[Dict[str, Any]], force: bool = False) -> None:
        # Longer transcripts are saved less often: each save writes the whole text so far
        every = PARTIAL_EVERY_SEC * max(1, len(raw_segments) // 300 + 1)
        if not self.enabled or not raw_segments or (not force and time.time() - self.last < every):
            return
        self.last = time.time()
        from app import events

        partial = [{**seg, "id": i, "speaker": "SPEAKER_00"} for i, seg in enumerate(raw_segments)]
        save_meeting_results(self.meeting_id, segments=partial, reindex=False,
                             speakers={"SPEAKER_00": {"name": "Участник 1", "color": "#0A84FF"}})
        _partial_shown.add(self.meeting_id)
        events.publish({"type": "segments", "id": self.meeting_id})


def _rest_of_sound(wav_path: Path, offset: float) -> Path:
    """The sound after `offset` seconds in a file of its own (a transcription going on after a pause)."""
    import soundfile as sf

    rest = wav_path.with_name(wav_path.stem + "_rest.wav")
    try:
        with sf.SoundFile(str(wav_path)) as src:
            src.seek(min(src.frames, int(offset * src.samplerate)))
            # in blocks of a minute: the rest of a long recording read at once took hundreds of megabytes
            with sf.SoundFile(str(rest), "w", samplerate=src.samplerate, channels=src.channels, subtype="PCM_16") as dst:
                for block in src.blocks(blocksize=src.samplerate * 60, dtype="int16"):
                    dst.write(block)
    except BaseException:
        # a disk full or a cancel half way: the part written goes (its name, «meeting_12_rest.wav», is never taken
        # for an orphan by database.orphan_files: it stayed for good — found in a review)
        rest.unlink(missing_ok=True)
        raise
    return rest


def _collect_segments(meeting_id: int, segments_iter, total_dur: float,
                      report: Optional[Callable[[float], None]] = None, out: Optional[List[Dict[str, Any]]] = None,
                      offset: float = 0.0) -> List[Dict[str, Any]]:
    """report(ratio): progress of another model's pass (the precise mode) instead of the job's own
    progress and the text shown while it is recognized. out: the list the phrases go to (the text recognized
    before a pause already in it); offset: where the sound recognized begins in the recording (after a pause)."""
    raw_segments: List[Dict[str, Any]] = out if out is not None else []
    partial = None if report else _PartialTranscript(meeting_id)
    for seg in segments_iter:
        _check_cancel(meeting_id)
        text = (seg.text or "").strip()
        if is_hallucination(text) or is_low_quality_segment(
            getattr(seg, "no_speech_prob", None),
            getattr(seg, "avg_logprob", None),
            getattr(seg, "compression_ratio", None),
        ):
            continue

        words_list = []
        if seg.words:
            for w in seg.words:
                words_list.append(
                    {
                        "start": round(float(w.start) + offset, 2),
                        "end": round(float(w.end) + offset, 2),
                        "word": w.word,
                        "prob": round(float(getattr(w, "probability", 1.0)), 2),
                    }
                )

        raw_segments.append(
            {
                "start": round(float(seg.start) + offset, 2),
                "end": round(float(seg.end) + offset, 2),
                "text": text,
                "words": words_list,
            }
        )

        ratio = min(1.0, (float(seg.end) + offset) / total_dur)
        if report:
            report(ratio)
            continue
        partial.push(raw_segments)
        # Update progress between 16% and 65%
        pct = 16 + int(49 * ratio)
        update_meeting_progress(
            meeting_id,
            progress=pct,
            stage_text=(
                f"Транскрибация{_asr_label(meeting_id)}: {format_timestamp(seg.end + offset)} из {format_timestamp(total_dur)} "
                f"({int(ratio * 100)}%)"
            ),
        )
    # Batched decoding yields windows in order, but keep the timeline strictly sorted
    raw_segments.sort(key=lambda s: (s["start"], s["end"]))
    return raw_segments


def _auto_analysis(meeting_id: int, settings: Dict[str, str], merged_segments: List[Dict[str, Any]],
                   speakers_meta: Dict[str, Any], detected_lang: str) -> None:
    """The analysis right after a transcript (the overview, the tasks, the chapters); also run later for a
    recording whose analysis waited for a meeting to end (app/meeting_guard.py). Never raises: a failure
    is kept in the summaries as «error» (a cancel or a meeting breaking it off is not one)."""
    from app import meeting_guard

    total_len = max((float(x.get("end") or 0) for x in merged_segments), default=0.0)
    summaries: Dict[str, Any] = {}
    from app import llm

    from app.analysis_lang import for_meeting as analysis_lang_for
    from app.features import note_for as features_note_for
    from app.meeting_context import note_for_summary as meeting_context_note

    if llm.available(settings):
        _release_speech_models()  # the analysis model loads alone: the speech models go first
        update_meeting_progress(
            meeting_id,
            status="summarizing",
            progress=90,
            stage_text="Подготовка итогов записи (Ollama)...",
        )
        try:
            where = "Ollama"
            # read once: a «Язык» chip changed meanwhile does not mark this overview as made in the new language
            answer_lang = analysis_lang_for(meeting_id, detected_lang, settings)
            part_notes: Dict[str, Any] = {}  # the parts of a long recording, read once for both
            try:  # who was there, their names written right (app/people.meeting_roster)
                from app.people import meeting_roster

                roster = meeting_roster({**(get_meeting(meeting_id) or {}), "speakers": speakers_meta})
            except Exception:
                roster = []
            from app import analysis_chain

            auto_tasks = settings.get("auto_commitments", "true").lower() == "true"
            summary_md = None
            in_steps = analysis_chain.enabled(settings)
            if in_steps:
                # In steps: the decisions, the tasks, the protocol with both (its result sections are
                # those lists word for word)
                try:
                    summary_md = analysis_chain.run(
                        meeting_id, None, answer_lang, find_tasks=auto_tasks,
                        stage=lambda text: update_meeting_progress(meeting_id, stage_text=text),
                        part_notes=part_notes,
                    )
                except Exception as chain_err:
                    if _analysis_stop(meeting_id):
                        raise
                    # a step failed (a timeout, the context): the protocol in one go instead, so the
                    # recording still gets its overview (found by an audit)
                    print(f"[analysis_chain] meeting {meeting_id}: {chain_err}; the protocol in one go", flush=True)
                    in_steps = False
            if summary_md is None:
                # The tasks first: they are checked against the transcript (a quote for each), and the
                # protocol is then told them, so its «Следующие шаги» are the same tasks
                if settings.get("auto_commitments", "true").lower() == "true":
                    try:
                        from app import commitments

                        update_meeting_progress(meeting_id, stage_text="Поиск задач и договорённостей...")
                        commitments.extract(meeting_id)
                    except Exception as c_err:
                        print(f"[commitments] meeting {meeting_id}: {c_err}", flush=True)
                    update_meeting_progress(meeting_id, stage_text=f"Подготовка итогов записи ({where})...")
                summary_md = generate_meeting_summary(
                    progress=lambda done, total: update_meeting_progress(
                        meeting_id, stage_text=f"Подготовка итогов записи ({where}): часть {done} из {total}..."),
                    segments=merged_segments,
                    speakers=speakers_meta,
                    template_key="protocol",
                    user_notes=(get_meeting(meeting_id) or {}).get("user_notes") or "",
                    mfu=(get_meeting(meeting_id) or {}).get("mfu") or "",
                    features_note=features_note_for(get_meeting(meeting_id) or {}),
                    context_note=meeting_context_note(get_meeting(meeting_id) or {}, "protocol"),
                    answer_lang=answer_lang,
                    part_notes=part_notes,
                    participants=roster,
                )
            from app.grounding import ground_summary

            # the analysis in steps checks its protocol itself, before the program's lists go in
            if settings.get("summary_grounding", "true").lower() == "true" and not in_steps:
                summary_md = ground_summary(summary_md, merged_segments, speakers_meta)
            summaries["protocol"] = summary_md
            merge_summaries(meeting_id, {"protocol": summary_md}, remove=("error",), lang=answer_lang)
            try:  # a task the protocol did not list is added to its «Следующие шаги»
                analysis_chain.sync_next_steps(meeting_id)
            except Exception as sync_err:
                print(f"[analysis_chain] meeting {meeting_id}: {sync_err}", flush=True)
            # The topics above the timeline: worth it for a meeting long enough to have several
            if settings.get("auto_chapters", "true").lower() == "true" and total_len >= AUTO_CHAPTERS_MIN_SEC:
                try:
                    update_meeting_progress(meeting_id, stage_text="Темы разговора для таймлайна...")
                    chapters_md = generate_meeting_summary(
                        segments=merged_segments, speakers=speakers_meta, template_key="chapters",
                        answer_lang=answer_lang, part_notes=part_notes,
                        participants=roster)
                    summaries["chapters"] = chapters_md
                    merge_summaries(meeting_id, {"chapters": chapters_md})
                except Exception as ch_err:
                    print(f"[chapters] meeting {meeting_id}: {ch_err}", flush=True)
            _extra_summary(meeting_id, settings, merged_segments, speakers_meta, detected_lang, part_notes, roster, summaries)
        except Exception as sum_err:
            # a cancel, or a meeting that began (app/meeting_guard.py), broke the request off: not an error
            if not _analysis_stop(meeting_id) and not meeting_guard.interrupted(meeting_id):
                summaries["error"] = str(sum_err)
                merge_summaries(meeting_id, {"error": str(sum_err)})


def _extra_summary(meeting_id: int, settings: Dict[str, str], segments: List[Dict[str, Any]], speakers: Dict[str, Any],
                   detected_lang: str, part_notes: Dict[str, Any], roster: List[str], summaries: Dict[str, Any]) -> None:
    """The work mode's «Итоги» beyond the protocol (auto_summary_extra, app/work_modes.py): a short summary, the
    follow-up letter, the synopsis, the decisions or a template of the user's, made right after the protocol. A
    failure is written to the log: the protocol is there."""
    key = (settings.get("auto_summary_extra") or "").strip()
    if not key or key == "protocol":
        return
    from app.analysis_lang import for_meeting as analysis_lang_for
    from app.database import summary_templates
    from app.grounding import maybe_ground

    template_prompt = ""
    if key.startswith("tpl:"):
        tpl = next((x for x in summary_templates() if f"tpl:{x['id']}" == key), None)
        if not tpl:
            return
        template_prompt = tpl["prompt"]
    try:
        update_meeting_progress(meeting_id, stage_text="Дополнительные итоги записи...")
        m = get_meeting(meeting_id) or {}
        md = generate_meeting_summary(
            segments=segments, speakers=speakers, template_key=key, template_prompt=template_prompt,
            user_notes=m.get("user_notes") or "", mfu=m.get("mfu") or "",
            answer_lang=analysis_lang_for(meeting_id, detected_lang, settings), part_notes=part_notes,
            participants=roster)
        md = maybe_ground(md, key, m)
        summaries[key] = md
        merge_summaries(meeting_id, {key: md})
    except Exception as e:
        if _analysis_stop(meeting_id):
            raise
        print(f"[summary] meeting {meeting_id}, {key}: {e}", flush=True)


def _after_transcription(
    meeting_id: int,
    segments: List[Dict[str, Any]],
    speakers: Dict[str, Any],
    lang: str,
    settings: Dict[str, str],
    with_llm: bool = True,
    first: bool = True,
) -> List[str]:
    """Optional steps that must never fail the transcription; returns short notes for the status.
    with_llm=False: none of them asks the analysis model (a meeting is going on, app/meeting_guard.py);
    first=False: run again after the analysis that waited, the steps without the model already done."""
    from app import obsidian
    from app.database import update_meeting_fields
    from app.analysis_lang import for_meeting as analysis_lang_for
    from app.ollama_client import generate_meeting_title, is_generic_title

    notes: List[str] = []
    meeting = get_meeting(meeting_id) or {}
    if (
        segments
        and with_llm
        and settings.get("auto_title", "true").lower() == "true"
        and meeting.get("title_is_default")
        and is_generic_title(meeting.get("title") or "")
    ):
        from app import llm

        if llm.available(settings):
            update_meeting_progress(meeting_id, progress=94, stage_text="Название записи по содержанию...")
            try:
                title = generate_meeting_title(segments, speakers, answer_lang=analysis_lang_for(meeting_id, lang, settings))
                if title and (get_meeting(meeting_id) or {}).get("title_is_default"):  # the calendar's may have come meanwhile
                    update_meeting_fields(meeting_id, title=title, title_is_default=0, title_source="ai")
                    from app.naming import rename_recording_file

                    rename_recording_file(meeting_id)
            except Exception as e:
                print(f"[title] meeting {meeting_id}: {e}", flush=True)
    elif meeting.get("title_source") == "calendar":
        # the title of the calendar came while the recording was processed: its file is named after it now
        from app.naming import rename_recording_file

        rename_recording_file(meeting_id)
    try:  # a recurring meeting joins the series of the earlier ones (app/series.py)
        from app import series

        if first:
            series.auto_assign(meeting_id)
    except Exception as e:
        print(f"[series] meeting {meeting_id}: {e}", flush=True)
    try:  # its features: the series' own (set by the user), else the analysis model's suggestion (app/features.py)
        from app import features, llm as llm_targets

        # put on at once: the series' features and the ones the title names (asked by the user: no
        # question about a feature known already); else the analysis model's guess, for ✓ / ✕
        suggest_on = settings.get("feature_suggest", "true").lower() == "true"
        if not features.apply_series_rule(meeting_id, by_title=suggest_on) and suggest_on and not features.suggest_by_title(meeting_id) \
                and with_llm and features.list_features() \
                and llm_targets.available(settings):
            features.suggest(meeting_id)
    except Exception as e:
        print(f"[features] meeting {meeting_id}: {e}", flush=True)
    if obsidian.auto_export_enabled(settings):
        update_meeting_progress(meeting_id, progress=97, stage_text="Сохранение заметки в Obsidian...")
        try:
            # The job is not "completed" yet: the note is written for the finished transcript
            path = obsidian.export_meeting(meeting_id, generate=with_llm, in_job=True)
            notes.append(f"заметка Obsidian: {path.name}")
        except Exception as e:
            notes.append(f"Obsidian: {str(e)[:120]}")
    return notes


def _live_captions_on() -> bool:
    try:
        from app import live

        return live.has_sessions()
    except Exception:
        return False


def _release_onnx(model: Optional[str] = None) -> None:
    """GigaAM / Parakeet out of memory, but not the copy the live captions of a recording going on
    use (the processor's): it reloaded for seconds each time, captions stalled, 2-3 times a job."""
    from app import asr_onnx

    if _live_captions_on():
        asr_onnx.release(model, keep_live=True)  # the job's copies (a copy of its own: app/asr_onnx._key)
    elif model:
        asr_onnx.release(model)
    else:
        asr_onnx.release()


def _release_speech_models() -> None:
    """Whisper and GigaAM / Parakeet out of memory: the next model (another one, or the analysis
    model) loads into a free computer instead of next to them."""
    release_whisper_model()
    try:
        _release_onnx()
    except Exception:
        traceback.print_exc()
    try:  # the worker of live captions keeps its Whisper after a recording: not while captions run
        from app import live

        worker = live._worker
        if worker is not None and worker.proc is not None and worker.proc.poll() is None and not live.has_sessions():
            with worker.lock:
                worker._kill()
    except Exception:
        traceback.print_exc()
    clear_vram()


def _release_analysis_models(need_gb: float = 3.0) -> None:
    """The analysis models Ollama holds go before a speech model loads (not while live captions run),
    and so does the Whisper the caption worker keeps for two minutes after a recording: with them still
    in the video memory GigaAM / Parakeet went to the processor for the whole recording. A model that
    shares a card of 8 GB and more with `need_gb` of speech models stays (app/vram.room_for_speech)."""
    try:
        from app.vram import ollama_loaded, ollama_release_others, room_for_speech

        asked = set() if room_for_speech(need_gb) else set(ollama_release_others())
        # Ollama frees the memory a while after it is asked: waited for (a second was often too short)
        deadline = time.time() + 6.0
        while asked and time.time() < deadline and asked & {m["name"] for m in ollama_loaded()}:
            time.sleep(0.3)
    except Exception as e:
        print(f"[transcriber] Ollama models not unloaded: {e}", flush=True)
    try:
        from app import live

        worker = live._worker
        if worker is not None and worker.proc is not None and worker.proc.poll() is None and not live.has_sessions():
            with worker.lock:
                worker._kill()
    except Exception:
        traceback.print_exc()


_WORD_RE = re.compile(r"\w+", re.UNICODE)


def _phrase_by_words(segments: List[Dict[str, Any]], at: float, text: str, window: float = 15.0) -> Optional[str]:
    """The speaker of the phrase within `window` s of `at` that shares most words with `text` (half of
    them at least), or None."""
    words = {w for w in _WORD_RE.findall(text.lower()) if len(w) > 2}
    if len(words) < 2:
        return None
    best, score = None, 0.5
    for seg in segments:
        a, b = float(seg.get("start") or 0), float(seg.get("end") or 0)
        if b < at - window or a > at + window:
            continue
        seg_words = {w for w in _WORD_RE.findall(str(seg.get("text") or "").lower()) if len(w) > 2}
        if not seg_words:
            continue
        share = len(words & seg_words) / len(words)
        if share > score:
            best, score = seg.get("speaker"), share
    return best


def apply_speaker_marks(speakers: Dict[str, Dict[str, Any]], segments: List[Dict[str, Any]],
                        marks: List[Dict[str, Any]]) -> int:
    """«Сейчас говорит» marked in the studio: the voice heard at those moments gets the name. Each
    mark votes for the speaker of the phrase going on then (or the nearest one within 3 s); each
    name goes to one voice and each voice takes one name, the strongest votes first. Returns how
    many voices were named."""
    votes: Dict[Tuple[str, str], int] = {}
    for mk in marks or []:
        at, name = float(mk.get("at") or 0), str(mk.get("name") or "").strip()
        if not name:
            continue
        # A caption line of Teams: the phrase near it with the same words (captions lag behind and the
        # moment can fall on the next speaker's phrase)
        by_text = _phrase_by_words(segments, at, mk.get("text") or "")
        if by_text is not None:
            if by_text in speakers:
                votes[(name, by_text)] = votes.get((name, by_text), 0) + 2  # a match of words weighs more
            continue
        best, gap = None, 3.0
        for seg in segments:
            a, b = float(seg.get("start") or 0), float(seg.get("end") or 0)
            d = 0.0 if a <= at <= b else min(abs(at - a), abs(at - b))
            if d < gap or (d == 0.0 and best is None):
                best, gap = seg.get("speaker"), d
                if d == 0.0:
                    break
        if best in speakers:
            votes[(name, best)] = votes.get((name, best), 0) + 1
    named, used_names, used_spk = 0, set(), set()
    for (name, spk), _n in sorted(votes.items(), key=lambda kv: -kv[1]):
        if name.lower() in used_names or spk in used_spk:
            continue
        speakers[spk]["name"] = name
        used_names.add(name.lower())
        used_spk.add(spk)
        named += 1
    return named


# --- The precise mode: other models recognize the recording too, and the versions are merged ---
ENSEMBLE_CANDIDATES = ("gigaam-v4", "large-v3", "parakeet-v3", "large-v3-turbo")
ENSEMBLE_MAX_MODELS = 4  # with the main one, every speech model (the user asked for all of them): each is one more pass
ENSEMBLE_ALWAYS = "large-v3"  # Whisper Pro


def ensemble_models(settings: Dict[str, str], main_model: str, lang: Optional[str], mixed: bool,
                    for_recording: Optional[List[str]] = None) -> List[str]:
    """The other models of the precise mode for a recording: installed and knowing its language. The
    ones chosen for this recording («Распознать заново», for_recording), else the ones chosen in the
    settings, else the most accurate installed ones (transcript_merge.ranked)."""
    from app import asr_onnx
    from app.model_manager import WHISPER_CATALOG, is_whisper_model_installed
    from app.transcript_merge import ranked

    chosen = [str(m).strip() for m in (for_recording or []) if str(m).strip()] \
        or [m.strip() for m in (settings.get("asr_ensemble_models") or "").split(",") if m.strip()]
    chosen = [asr_onnx.REPLACED.get(m, m) for m in chosen]  # a choice made before GigaAM v3 became v4
    whisper_ids = {m["id"] for m in WHISPER_CATALOG}
    out: List[str] = []
    for m in chosen or ENSEMBLE_CANDIDATES:
        if m == main_model or m in out:
            continue
        if asr_onnx.is_onnx_model(m):
            if not asr_onnx.is_installed(m) or not asr_onnx.supports_language(m, lang):
                continue
            if mixed and len(asr_onnx.ONNX_MODELS[m]["languages"]) == 1:
                continue
        elif m not in whisper_ids or not is_whisper_model_installed(m):
            continue
        out.append(m)
    if chosen:
        return out
    order = ranked(out, lang or "")
    # Whisper Pro is always among them when it is downloaded: the most robust for noisy calls and
    # accents, it is the variant the others are weighed against
    if ENSEMBLE_ALWAYS in order:
        order = [ENSEMBLE_ALWAYS] + [m for m in order if m != ENSEMBLE_ALWAYS]
    return order[: ENSEMBLE_MAX_MODELS - 1]


def _speakers_by_time(segments: List[Dict[str, Any]], base: List[Dict[str, Any]]) -> None:
    """Another model's phrases get the speaker of the phrase split by voices they overlap most."""
    for seg in segments:
        best, speaker = 0.0, (base[0].get("speaker") if base else "SPEAKER_00")
        for b in base:
            ov = min(seg["end"], float(b.get("end") or 0)) - max(seg["start"], float(b.get("start") or 0))
            if ov > best:
                best, speaker = ov, b.get("speaker")
        seg["speaker"] = speaker or "SPEAKER_00"


def _recognize_with(meeting_id: int, model: str, wav_path: Path, total_dur: float, language: Optional[str],
                    mixed: bool, processing: Dict[str, Any], settings: Dict[str, str], device: str,
                    compute_type: str, hw: Dict[str, Any], report: Callable[[float], None]) -> List[Dict[str, Any]]:
    """One more pass of another model over the recording: phrases with their words, no speakers."""
    from app import asr_onnx, onnx_gpu

    if asr_onnx.is_onnx_model(model):
        use_gpu = onnx_gpu.gpu_for_job(model)
        args = (model, wav_path, total_dur, report, lambda: _check_cancel(meeting_id))
        try:
            segs = asr_onnx.transcribe(*args, gpu=use_gpu, leveling=processing.get("leveling", True))
        except JobCancelled:
            raise
        except Exception:
            if not use_gpu:
                raise
            traceback.print_exc()
            asr_onnx.release(model, gpu=True)
            segs = asr_onnx.transcribe(*args, leveling=processing.get("leveling", True))
        _release_onnx(model)  # the next model or the analysis model needs the memory
        return segs
    whisper, _ = _get_whisper_model(model, device, compute_type)
    batch = _batch_size_for(_whisper_device(device), hw) if settings.get("batched_inference", "true").lower() == "true" else 0
    decode = dict(duration=total_dur, language=language, hotwords=vocab.hotwords(),
                  vad_enabled=processing.get("vad", True), multilingual=mixed)
    try:
        it, _info = _start_transcription(whisper, wav_path, batch_size=batch, **decode)
        return _collect_segments(meeting_id, it, total_dur, report=report)
    except JobCancelled:
        raise
    except Exception:
        if not batch:
            raise
        clear_vram()
        it, _info = _start_transcription(whisper, wav_path, batch_size=0, **decode)
        return _collect_segments(meeting_id, it, total_dur, report=report)


def _made_with(language: Optional[str], mixed: bool, processing: Dict[str, Any]) -> Dict[str, Any]:
    """What a model's version was recognized with: a version made with another language or other
    sound processing is not reused by a later precise run."""
    return {"language": "mixed" if mixed else (language or "auto"), "denoise": bool(processing.get("denoise", True)),
            "loudnorm": bool(processing.get("loudnorm", True)), "vad": bool(processing.get("vad", True))}


def _run_ensemble(meeting_id: int, main_model: str, extra: List[str], wav_path: Path, total_dur: float,
                  language: Optional[str], detected_lang: str, mixed: bool, processing: Dict[str, Any],
                  settings: Dict[str, str], device: str, compute_type: str, hw: Dict[str, Any],
                  segments: List[Dict[str, Any]], speakers: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """The other models recognize the recording, each version is kept, and all are merged into one
    (app/transcript_merge.py): where the models differ the analysis model picks the variant by the
    words around it, a portion of places at a time. Returns the merge result, None if it was not made."""
    from datetime import datetime

    from app import cancel_scope, llm
    from app.database import all_transcripts, save_transcript_version
    from app.model_manager import format_whisper_model_name
    from app.transcript_merge import MERGED, merge

    done: List[str] = []
    ready = all_transcripts(meeting_id)
    made_with = _made_with(language, mixed, processing)

    def reusable(version: Dict[str, Any]) -> bool:
        if not version.get("segments"):
            return False
        if version.get("made_with") is not None:
            return version["made_with"] == made_with
        # made before versions said how: only one in the language heard now
        return not detected_lang or (version.get("language") or "") in ("", detected_lang)

    for k, model in enumerate(extra):
        _check_cancel(meeting_id)
        if reusable(ready.get(model) or {}):
            # this model already transcribed the recording: its version is used as it is (its phrases
            # take the speakers of this run), not recognized again
            segs = ready[model]["segments"]
            _speakers_by_time(segs, segments)
            save_transcript_version(meeting_id, model, {**ready[model], "segments": segs, "speakers": speakers})
            done.append(model)
            continue
        _release_speech_models()  # one model in memory at a time: the one before goes first
        name = format_whisper_model_name(model)
        from app import app_status

        app_status.set_asr_model(meeting_id, model)
        lo, hi = 70 + 15 * k // len(extra), 70 + 15 * (k + 1) // len(extra)

        def report(ratio: float, name=name, lo=lo, hi=hi, k=k) -> None:
            update_meeting_progress(meeting_id, status="transcribing", progress=lo + int((hi - lo) * min(1.0, ratio)),
                                    stage_text=f"Точный режим: распознавание {name} ({k + 1} из {len(extra)}): "
                                               f"{format_timestamp(ratio * total_dur)} из {format_timestamp(total_dur)}")

        report(0.0)
        try:
            segs = _recognize_with(meeting_id, model, wav_path, total_dur, language, mixed, processing, settings,
                                   device, compute_type, hw, report)
        except JobCancelled:
            raise
        except Exception as e:  # one model failing leaves the others
            print(f"[ensemble] {model} failed on meeting {meeting_id}: {e}", flush=True)
            traceback.print_exc()
            continue
        segs = vocab.fix_segments([s for s in segs if (s.get("text") or "").strip()])
        _speakers_by_time(segs, segments)
        for i, seg in enumerate(segs):
            seg["id"] = i
        save_transcript_version(meeting_id, model, {"segments": segs, "speakers": speakers, "language": detected_lang,
                                                    "made_with": made_with,
                                                    "at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")})
        done.append(model)
    _release_speech_models()  # the analysis model resolves the disputed places next
    if not done:
        return None
    _check_cancel(meeting_id)
    # «transcribing», not «merging»: this is still the transcription job, resumed after a restart like
    # its other steps (a «merging» recording was taken for a manual merge and set completed, with no
    # summary or title ever made)
    update_meeting_progress(meeting_id, status="transcribing", progress=86, stage_text="Сведение версий: сопоставление слов...")
    chat = None
    try:
        chat = llm.target(None).chat
    except Exception as e:  # no analysis model: the disputed places go to the more accurate model
        print(f"[ensemble] no analysis model: {e}", flush=True)
    # the Teams captions of the recording (app/teams_captions.py) are one more voice, a light one
    versions = {m: v for m, v in all_transcripts(meeting_id).items() if m in [main_model, *done, "teams"]}
    try:
        res = merge(versions, detected_lang or "", chat, base=main_model,
                    progress=lambda pct, text: update_meeting_progress(meeting_id, progress=86 + 3 * pct // 100, stage_text=text),
                    check_cancel=lambda: _check_cancel(meeting_id))
    except cancel_scope.Aborted:  # stopped while the analysis model answered: the main model's text stays
        raise JobCancelled()
    _check_cancel(meeting_id)
    stash_transcript_for(meeting_id, MERGED)
    save_meeting_results(meeting_id, speakers=res["speakers"], segments=res["segments"], language=detected_lang,
                         transcript_model=MERGED)
    from app.database import set_merged_models

    set_merged_models(meeting_id, res["models"])
    res["chat"] = chat is not None
    return res


def _analysis_step(meeting_id: int, settings: Dict[str, str], auto_summary: bool, segments: List[Dict[str, Any]],
                   speakers: Dict[str, Any], lang: str) -> Tuple[bool, bool]:
    """The automatic analysis at the end of a transcription, as the row «Анализ» of the queue (_begin_analysis).
    Returns (deferred: it waits for the end of a meeting, cancelled: the user cancelled it in the queue — now, or
    before a restart: the transcript is finished without it, and without the other steps that ask the analysis
    model, the title and the suggestions)."""
    from app import cancel_scope, meeting_guard

    deferred = False
    no_analysis = auto_summary and analysis_cancelled(meeting_id)
    analysed = False
    if auto_summary and not no_analysis and segments:
        if meeting_guard.skipped(meeting_id):
            no_analysis = True
        elif meeting_guard.busy() or _paused[0]:  # read now: the mode may have been turned on during the transcription
            # a meeting is going on (recording, or the calendar): the analysis model would slow it down,
            # the recording is analysed when it ends (asked by the user). «Пауза» pressed just before: the same,
            # done after it (found in a review: the whole analysis ran during the pause)
            meeting_guard.defer(meeting_id)
            deferred = True
        elif not _begin_analysis(meeting_id):  # cancelled just now
            no_analysis = True
        else:
            analysed = True
            with meeting_guard.guard(meeting_id):
                _auto_analysis(meeting_id, settings, segments, speakers, lang)
            _analysis_finished(meeting_id)
            if analysis_cancelled(meeting_id) and not _cancel_wanted(meeting_id):
                no_analysis = True
                cancel_scope.reset(threading.get_ident())  # broken off: the steps after it are not cut off by it
            elif meeting_guard.interrupted(meeting_id) and not _cancel_wanted(meeting_id):
                meeting_guard.defer(meeting_id)  # a meeting began during it: done again after
                deferred = True
                cancel_scope.reset(threading.get_ident())  # the steps after it are not cut off by it
            meeting_guard.clear_interrupted(meeting_id)
    if not analysed or no_analysis or deferred:
        _end_analysis(meeting_id)  # its row goes: not done now (a job of its own after the meeting, if deferred)
    return deferred, no_analysis


def _process_meeting_job(meeting_id: int) -> None:
    meeting = get_meeting(meeting_id)
    if not meeting:
        return
    from app.database import update_meeting_fields

    whisper_model = None

    settings = get_all_settings()
    hw = get_hardware_info()

    media_path = Path(meeting["media_path"])
    if not media_path.exists():
        update_meeting_progress(
            meeting_id,
            status="failed",
            progress=0,
            stage_text="Ошибка: исходный медиафайл не найден",
            error_message=f"Файл не найден: {media_path}",
        )
        return

    _pause_away.add(meeting_id)  # «Пауза» sends it back to the queue until its transcript is saved
    asr_result: Optional[Dict[str, Any]] = None  # the recognition done, kept by a pause during the split by voices
    resumed_from: Optional[Dict[str, Any]] = None  # what an earlier pause kept, given back if paused again before more is done
    asr_model = ""
    try:
        # 1. Extract 16kHz mono WAV + Studio Voice Denoising & Loudness Normalization
        # What is done to the sound and the text: chosen for this recording, else the settings
        processing = meeting.get("processing") or {}
        denoise, loudnorm = processing.get("denoise", True), processing.get("loudnorm", True)
        update_meeting_progress(
            meeting_id,
            status="extracting_audio",
            progress=4,
            stage_text=(
                "Шумоподавление и нормализация громкости (FFmpeg)..." if denoise and loudnorm
                else "Шумоподавление (FFmpeg)..." if denoise
                else "Нормализация громкости (FFmpeg)..." if loudnorm
                else "Извлечение аудиодорожки (FFmpeg 16 kHz mono)..."
            ),
            error_message="",
        )

        wav_path = AUDIO_DIR / f"meeting_{meeting_id}.wav"
        _check_cancel(meeting_id)  # cancelled while waiting: do not spend minutes extracting audio
        if not (meeting_id in _resume and wav_path.is_file()):  # after a pause: the sound prepared before it
            extract_audio_16k_mono(media_path, wav_path, denoise=denoise, loudnorm=loudnorm,
                                   check_cancel=lambda: _check_cancel(meeting_id))
        duration = get_media_duration(wav_path) or get_media_duration(media_path)
        # the speech model gets the memory an analysis model held (GigaAM / Parakeet with the speaker
        # model take about 3 GB, Whisper more)
        _release_analysis_models(max(_JOB_VRAM_GB.get(str(meeting.get("model_name") or ""), 3.0),
                                     _JOB_VRAM_GB.get(str(settings.get("whisper_model") or ""), 3.0)))

        update_meeting_progress(
            meeting_id,
            progress=10,
            stage_text=f"Звук очищен и выровнен ({format_timestamp(duration)}). Загрузка модели Whisper...",
            duration=duration,
            audio_path=str(wav_path),
        )

        # 2. Load Whisper model
        from app.model_manager import format_whisper_model_name

        model_name = meeting.get("model_name") or settings.get("whisper_model") or "large-v3-turbo"
        if model_name in ("merged", "teams"):  # not models (a recording that showed one could get its name as its model)
            from app import speech_route

            model_name = speech_route.default_choice(settings)
        device = settings.get("device") or hw["recommended_device"]
        compute_type = settings.get("compute_type") or hw["recommended_compute_type"]
        # The language chosen for the recording: kept apart from the one heard (stored in language below),
        # so "several languages" or "auto" stay for the next run
        lang_setting = meeting.get("language_choice") or meeting.get("language") or settings.get("language") or "auto"
        if not meeting.get("language_choice"):
            from app.database import update_meeting_fields

            update_meeting_fields(meeting_id, language_choice=lang_setting)
        from app import speech_route

        # A language chosen by hand is checked on the first minute (setting language_guard): Russian chosen by default
        # and an English meeting came out as Cyrillic nonsense from the Russian model, and the other way round (asked by
        # the user). On a clear answer the language heard is taken; the choice stays for the next run
        heard: Optional[str] = None
        language_note = ""  # said in the recording's state at the end
        if lang_setting not in ("auto", "mixed", "", None) and str(settings.get("language_guard") or "true").lower() != "false":
            update_meeting_progress(meeting_id, stage_text="Проверка языка речи...")
            try:
                heard = _detect_speech_language(wav_path, speech_route.main_model(settings), device, compute_type, sure=True)
            except Exception as e:  # the choice is kept: never worse than before the check
                print(f"[speech_route] language not checked: {e}", flush=True)
            _check_cancel(meeting_id)
            corrected = speech_route.guarded_language(lang_setting, heard)
            if corrected:
                print(f"[speech_route] meeting {meeting_id}: «{lang_setting}» chosen, the first minute is "
                      f"{'Russian' if heard == 'ru' else 'not Russian'}: recognized as {corrected}", flush=True)
                language_note = ("выбран русский язык, речь не на русском: распознана по услышанному языку"
                                 if corrected == "auto" else f"выбран язык {lang_setting.upper()}, речь на русском: "
                                 "распознана как русская")
                lang_setting = corrected
                if model_name != speech_route.AUTO and not _model_hears(model_name, corrected):
                    model_name = speech_route.AUTO  # a model for Russian only on speech that is not Russian
        if model_name == speech_route.AUTO:
            # The model for Russian or the main one, by the language of the speech (app/speech_route.py)
            if speech_route.routing_on(settings) and lang_setting in ("auto", "", None) and heard is None:
                update_meeting_progress(meeting_id, stage_text="Определение языка речи...")
            model_name, routed_lang = speech_route.resolve(
                settings, lang_setting,
                (lambda: heard) if heard is not None else
                (lambda: _detect_speech_language(wav_path, speech_route.main_model(settings), device, compute_type)))
            if routed_lang == "ru" and lang_setting in ("auto", "", None):
                lang_setting = "ru"
            from app import asr_onnx as _onnx

            if _onnx.is_onnx_model(model_name) and not _onnx.is_onnx_model(speech_route.main_model(settings)):
                release_whisper_model()  # Whisper heard the language; GigaAM / Parakeet does the rest
            _check_cancel(meeting_id)
        pretty_whisper = format_whisper_model_name(model_name)
        # "mixed": people switch languages (Russian and English in one call): detected per window
        mixed = lang_setting == "mixed"
        language = None if lang_setting in ("auto", "mixed", "", None) else lang_setting
        vad_enabled = processing.get("vad", True)

        _check_cancel(meeting_id)
        from app import asr_onnx

        from app.model_manager import WHISPER_REPLACED

        model_name = {**WHISPER_REPLACED, **asr_onnx.REPLACED}.get(model_name, model_name)
        from app import app_status

        app_status.set_asr_model(meeting_id, model_name)
        # The precise mode on a recording this model already transcribed («Все модели» to add the
        # others): its text is used as it is — recognizing it again took minutes and replaced the
        # corrections made in it. A language chosen since then that differs from the one heard: done anew
        shown = meeting.get("segments") or []
        heard = (meeting.get("language") or "").strip()
        diarization_enabled = processing.get("diarization", True)
        num_speakers_hint = int(meeting.get("num_speakers_hint") or settings.get("num_speakers") or 0)
        made_with_now = json.dumps({**_made_with(language, lang_setting == "mixed", processing),
                                    "diarization": bool(diarization_enabled), "speakers": num_speakers_hint}, sort_keys=True)
        before = meeting.get("transcript_made_with") or ""
        reuse_main = bool(processing.get("ensemble") and shown and meeting.get("transcript_model") == model_name
                          # made the same way (the number of people, the processing, the language);
                          # a text from before this was kept: by the language alone
                          and (before == made_with_now if before
                               else lang_setting in ("auto", "mixed", "", None) or lang_setting == heard))
        marks_named = 0
        mixed = lang_setting == "mixed"
        if reuse_main:
            _pause_away.discard(meeting_id)
            _resume.pop(meeting_id, None)
            merged_segments = [dict(x) for x in shown]
            speakers_meta = dict(meeting.get("speakers") or {})
            # the language heard: the page's re-run writes its choice («auto») over it, so a real one
            # is taken from the text itself when it is not there
            if heard in ("", "auto", "mixed"):
                heard = asr_onnx.guess_language(" ".join(str(x.get("text") or "") for x in shown[:80])) or ""
            detected_lang = language or heard or "ru"
            whisper_model = None
            update_meeting_progress(meeting_id, status="transcribing", progress=66,
                                    stage_text=f"Точный режим: расшифровка {pretty_whisper} уже есть — берётся она")
        else:
            # sent back by a pause: the text recognized before it is kept, only the rest of the sound is recognized
            prev = _resume.pop(meeting_id, None)
            if prev and prev.get("model") != model_name:
                prev = None  # another model chosen meanwhile: from the start
            done_before: List[Dict[str, Any]] = [dict(x) for x in prev["segments"]] if prev else []
            offset = float(prev.get("until") or 0.0) if prev and not prev.get("complete") else 0.0
            asr_model = model_name
            resumed_from = prev
            if prev:
                print(f"[queue] meeting {meeting_id}: goes on after a pause from {format_timestamp(offset)}"
                      + (" (recognized already)" if prev.get("complete") else ""), flush=True)
            onnx_engine = asr_onnx.is_onnx_model(model_name)
            if prev and prev.get("complete"):
                raw_segments = done_before
                detected_lang = prev.get("lang") or language or "ru"
                whisper_model = None
                reused = False
            elif onnx_engine:
                # GigaAM / Parakeet on ONNX Runtime (app/asr_onnx.py): on the GPU when its build is installed
                # and there is room (app/onnx_gpu.py), else on the CPU
                if mixed and len(asr_onnx.ONNX_MODELS[model_name]["languages"]) == 1:
                    raise RuntimeError(f"{asr_onnx.ONNX_MODELS[model_name]['name']} понимает только один язык. Для записей на "
                                       "нескольких языках выберите Parakeet или Whisper.")
                if not asr_onnx.supports_language(model_name, language):
                    raise RuntimeError(f"{asr_onnx.ONNX_MODELS[model_name]['name']} не распознаёт язык «{language}». "
                                       "Выберите Whisper или другую модель для этой записи.")
                from app import onnx_gpu

                onnx_name = asr_onnx.ONNX_MODELS[model_name]["name"]
                if not asr_onnx.is_installed(model_name):  # picked before it was downloaded: its files first
                    update_meeting_progress(meeting_id, progress=12, stage_text=f"Скачивание модели {onnx_name}...")
                    try:
                        asr_onnx.ensure_downloaded(model_name, lambda pct: update_meeting_progress(
                            meeting_id, stage_text=f"Скачивание модели {onnx_name}: {pct}%"))
                    except Exception as e:
                        raise RuntimeError(f"Не удалось скачать модель {onnx_name}: {download_failure(e)}")
                    _check_cancel(meeting_id)
                # (a recording whose job failed on the video card goes on the processor)
                use_gpu = meeting_id not in _gpu_failed and onnx_gpu.gpu_for_job(model_name)
                if not use_gpu and asr_onnx.shares_live_copy(model_name):
                    from app import live

                    # the captions ended (the job waited for them): their copy does not stay beside the job's
                    # until the idle unload; after «Начать сейчас» during them it stays
                    if not live.model_in_use(model_name) and asr_onnx.release_live(model_name):
                        print(f"[queue] meeting {meeting_id}: the copy of live captions of {model_name} released", flush=True)
                update_meeting_progress(meeting_id, status="transcribing", progress=15,
                                        stage_text=f"Распознавание речи — {asr_onnx.ONNX_MODELS[model_name]['name']}"
                                        + (" на видеокарте" if use_gpu else ""))
                total_dur = max(1.0, float(duration or 1.0))

                where = {"gpu": " на видеокарте" if use_gpu else ""}

                def _onnx_progress(ratio: float) -> None:
                    update_meeting_progress(meeting_id, progress=16 + int(49 * ratio),
                                            stage_text=f"Транскрибация — {onnx_name}{where['gpu']}: {format_timestamp(ratio * total_dur)} из {format_timestamp(total_dur)}")

                partial = _PartialTranscript(meeting_id)
                onnx_done: List[Dict[str, Any]] = done_before
                _asr_partial[meeting_id] = onnx_done

                def _onnx_progress_and_partial(ratio: float) -> None:
                    _onnx_progress(ratio)
                    partial.push(onnx_done)

                try:
                    raw_segments = asr_onnx.transcribe(model_name, wav_path, total_dur, _onnx_progress_and_partial,
                                                       lambda: _check_cancel(meeting_id), out=onnx_done, gpu=use_gpu,
                                                       leveling=processing.get("leveling", True), offset=offset)
                except (JobCancelled, sqlite3.Error):  # a database error is no failure of the video card (see above)
                    raise
                except Exception:
                    if not use_gpu:
                        raise
                    traceback.print_exc()  # CUDA out of memory, a missing DLL: the CPU does the same work
                    asr_onnx.release(model_name, gpu=True)
                    _gpu_failed.add(meeting_id)
                    from app import live

                    if meeting_id not in _forced_captions and asr_onnx.shares_live_copy(model_name) \
                            and live.model_in_use(model_name):
                        # the processor would load a second copy of the captions' model (Parakeet fp32: 6 GB with
                        # the two): back to the queue, which starts it once the captions end
                        update_meeting_progress(meeting_id, status="queued", progress=0,
                                                stage_text="В очереди на распознавание")
                        # what a pause before kept is kept for the next run too (found in a review: it was taken out
                        # of _resume above, and the whole recording was recognized again from its start)
                        if resumed_from:
                            _resume[meeting_id] = resumed_from
                        raise _WaitsForCaptions()
                    del onnx_done[len(prev["segments"]) if prev else 0:]  # what was before a pause stays
                    where["gpu"] = " на процессоре"
                    update_meeting_progress(meeting_id, stage_text="Сбой видеокарты — распознавание на процессоре")
                    raw_segments = asr_onnx.transcribe(model_name, wav_path, total_dur, _onnx_progress_and_partial,
                                                       lambda: _check_cancel(meeting_id), out=onnx_done,
                                                       leveling=processing.get("leveling", True), offset=offset)
                text_all = " ".join(s["text"] for s in raw_segments)
                detected_lang = language or asr_onnx.guess_language(text_all)
                whisper_model = None
                reused = False
            else:
                from app.model_manager import ensure_whisper_model, is_whisper_model_installed

                if not is_whisper_model_installed(model_name):  # picked before it was downloaded: the model first
                    update_meeting_progress(meeting_id, progress=12, stage_text=f"Скачивание модели {pretty_whisper}...")
                    shown = {"mb": -100.0}

                    def _download_progress(mb: float, total: float) -> None:
                        _check_cancel(meeting_id)  # a cancel stops the download too
                        if mb - shown["mb"] >= 20 or mb >= total:
                            shown["mb"] = mb
                            update_meeting_progress(meeting_id, stage_text=f"Скачивание модели {pretty_whisper}: {mb:.0f} из {total:.0f} МБ")

                    try:
                        ensure_whisper_model(model_name, _download_progress, lambda: _check_cancel(meeting_id))
                    except JobCancelled:
                        raise
                    except Exception as e:
                        raise RuntimeError(f"Не удалось скачать модель {pretty_whisper}: {download_failure(e)}")
                if device == "cuda" and _whisper_cache["key"] != (model_name, device, compute_type):
                    _wait_for_vram_after_live(meeting_id, model_name)
                whisper_model, reused = _get_whisper_model(model_name, device, compute_type)
                _check_cancel(meeting_id)  # a pause pressed while the model loaded (see below)

                # `hotwords` is applied to every 30s window; `initial_prompt` would only affect the first
                # window because condition_on_previous_text is disabled.
                hotwords = vocab.hotwords()
                runs_on = _whisper_device(device)
                batch_size = (
                    _batch_size_for(runs_on, hw)
                    if settings.get("batched_inference", "true").lower() == "true"
                    else 0
                )
                update_meeting_progress(
                    meeting_id,
                    status="transcribing",
                    progress=15,
                    stage_text=f"Распознавание речи — {pretty_whisper}"
                    + (" на процессоре: видеокарта не загрузила модель" if device == "cuda" and runs_on != "cuda" else "")
                    + (f", пакетами по {batch_size}" if batch_size else "")
                    + (" (модель уже загружена)" if reused else ""),
                )
                total_dur = max(1.0, float(duration or 1.0))
                # after a pause: the rest of the sound in a file of its own, its times shifted back (_collect_segments)
                asr_wav = _rest_of_sound(wav_path, offset) if offset > 0 else wav_path
                decode = dict(duration=max(1.0, total_dur - offset), language=language, hotwords=hotwords,
                              vad_enabled=vad_enabled, multilingual=mixed)
                whisper_done: List[Dict[str, Any]] = done_before
                _asr_partial[meeting_id] = whisper_done
                kept = len(whisper_done)

                try:
                    # «Пауза» and «Отменить» are also heard between the steps before the first phrase: the load of the
                    # model, the cut of the rest of the sound and the VAD of all of it (in _start_transcription) took
                    # 24 s on 2.4 h of sound, all that while a pause pressed then waited (found on a PC)
                    _check_cancel(meeting_id)
                    segments_iter, info = _start_transcription(whisper_model, asr_wav, batch_size=batch_size, **decode)
                    _check_cancel(meeting_id)
                    raw_segments = _collect_segments(meeting_id, segments_iter, total_dur, out=whisper_done, offset=offset)
                except (JobCancelled, sqlite3.Error):
                    # a database error of the progress or the partial save (a full disk): no failure of the batches —
                    # all recognized so far was thrown away and done again the slow way (found in a review)
                    raise
                except Exception as batch_err:
                    if not batch_size:
                        raise
                    # e.g. out of GPU memory with a large batch: redo the file the classic way
                    print(f"[transcriber] Batched decoding failed ({batch_err}); retrying sequentially", flush=True)
                    clear_vram()
                    update_meeting_progress(
                        meeting_id, progress=16, stage_text=f"Распознавание речи — {pretty_whisper} (обычный режим)"
                    )
                    del whisper_done[kept:]
                    segments_iter, info = _start_transcription(whisper_model, asr_wav, batch_size=0, **decode)
                    raw_segments = _collect_segments(meeting_id, segments_iter, total_dur, out=whisper_done, offset=offset)
                finally:
                    if asr_wav != wav_path:
                        asr_wav.unlink(missing_ok=True)

                detected_lang = getattr(info, "language", None) or (language or "ru")
                if not raw_segments and not language:
                    # nothing was said (silence, a tone): Whisper's guess from no speech is random, and the list showed
                    # «NN» (Norwegian) for 30 s of silence (found on a PC)
                    detected_lang = "ru"

            # a pause from now on keeps the whole recognition: after it only the split by voices is done again
            asr_result = {"model": model_name, "segments": [dict(x) for x in raw_segments], "complete": True,
                          "lang": detected_lang}
            _asr_partial.pop(meeting_id, None)
            # The dictionary for every model: Whisper only took it as a hint, GigaAM and Parakeet not at all
            raw_segments = vocab.fix_segments(raw_segments)

            # Free Whisper before diarization unless the next queued job can reuse it
            whisper_model = None
            if not _should_keep_whisper(meeting_id, device, settings):
                release_whisper_model()
            clear_vram()
            _check_cancel(meeting_id)

            # 3. Speaker Diarization (token-free ECAPA-TDNN clustering): as chosen now (turned off or on in the queue
            # while the text was recognized, set_queue_step); what the transcript says it was made with follows
            from app.database import meeting_processing

            diarization_enabled = meeting_processing(meeting_id).get("diarization", processing.get("diarization", True))
            if diarization_enabled != processing.get("diarization", True):
                made_with_now = json.dumps({**json.loads(made_with_now), "diarization": bool(diarization_enabled)}, sort_keys=True)
            num_speakers_hint = int(meeting.get("num_speakers_hint") or settings.get("num_speakers") or 0)

            update_meeting_progress(
                meeting_id,
                status="diarizing",
                progress=68,
                stage_text="Разделение участников встречи по голосам...",
            )

            def _diar_cb(pct: int, msg: str) -> None:
                _check_cancel(meeting_id)  # called per batch of voices: a cancel stops the splitting at once
                update_meeting_progress(meeting_id, progress=pct, stage_text=msg)

            from app.diarizer import diarize_and_merge_segments

            speakers_meta, merged_segments = diarize_and_merge_segments(
                wav_path=wav_path,
                raw_segments=raw_segments,
                device=device,
                num_speakers_hint=num_speakers_hint,
                diarization_enabled=diarization_enabled,
                progress_callback=_diar_cb,
            )
            # Speakers whose voice was named in earlier recordings get that name again
            try:
                from app.voice_profiles import apply_to_speakers

                named = apply_to_speakers(speakers_meta)
                if named:
                    print(f"[voice profiles] recognised {named} speaker(s) in meeting {meeting_id}")
            except Exception:
                traceback.print_exc()
            # «Сейчас говорит» marked in the studio while recording: those names win over a remembered voice
            marks_named = 0
            if meeting.get("speaker_marks") and diarization_enabled:
                marks_named = apply_speaker_marks(speakers_meta, merged_segments, meeting["speaker_marks"])

            _check_cancel(meeting_id)
            # The transcript of another model stays among the versions (the dropdown above the text)
            stash_transcript_for(meeting_id, model_name)
            save_segments_backup(meeting_id, [])  # a backup of the previous run does not belong to this one
            # Fillers stay in the text: «Без запинок» hides them only when the text is shown
            # (text_utils.filler_view); the setting clean_fillers turns that view on by default

            if mixed:
                # Each phrase keeps its own language: shown in the transcript, used by translation
                for seg in merged_segments:
                    seg["lang"] = asr_onnx.guess_language(seg.get("text") or "")
                langs = [seg["lang"] for seg in merged_segments]
                detected_lang = max(set(langs), key=langs.count) if langs else detected_lang

            save_meeting_results(
                meeting_id,
                speakers=speakers_meta,
                segments=merged_segments,
                language=detected_lang,
                transcript_model=model_name,
            )
            from app.database import update_meeting_fields as _fields

            _fields(meeting_id, transcript_made_with=made_with_now)
            # the transcript is saved: a pause from now on waits where it is (the precise mode) or breaks off the
            # analysis (pause_queue), it does not send the job back
            _pause_away.discard(meeting_id)

            clear_vram()

        # The count of speakers said for the recording was corrected by the voices (app/diarizer.py)
        speakers_note = ""
        if diarization_enabled and num_speakers_hint in (1, 2) and len(speakers_meta) >= 3:
            speakers_note = f"участников больше, чем указано: по голосам их {len(speakers_meta)}"

        # The precise mode: other models recognize the recording too, and the versions are merged
        ensemble_note = ""
        if processing.get("ensemble") and merged_segments and not _cancel_wanted(meeting_id):
            extra = ensemble_models(settings, model_name, detected_lang or language, mixed,
                                    processing.get("ensemble_models"))
            if not extra:
                ensemble_note = "точный режим: нет других установленных моделей для этого языка"
            else:
                try:
                    res = _run_ensemble(meeting_id, model_name, extra, wav_path, max(1.0, float(duration or 1.0)),
                                        language, detected_lang, mixed, processing, settings, device, compute_type, hw,
                                        merged_segments, speakers_meta)
                except JobCancelled:
                    # the main transcript is saved and complete: it stays, like a cancel after it (below)
                    _release_speech_models()
                    res = None
                    ensemble_note = "точный режим отменён: оставлена расшифровка основной модели"
                if res:
                    merged_segments, speakers_meta = res["segments"], res["speakers"]
                    ensemble_note = (f"сведено из {len(res['models'])} моделей, спорных мест {res['disputed']}"
                                     + (f", по смыслу выбрано {res['by_llm']}" if res["chat"] else
                                        " (модель анализа недоступна: решено по точности моделей)"))
                elif not ensemble_note:
                    ensemble_note = "точный режим: другие модели завершились с ошибкой, оставлена расшифровка основной"

        try:  # recorded during a calendar meeting: are the voices its invitees (else a call meanwhile)
            from app import calendar_match

            calendar_match.recheck(meeting_id, speakers_meta)
        except Exception as cal_err:
            print(f"[calendar] meeting {meeting_id}: {cal_err}", flush=True)

        # Cancelled once the transcript is saved: it is complete and stays; the steps after it (the
        # overview, the title, the note) are skipped instead of running for minutes
        skipped = _cancel_wanted(meeting_id)

        # 4. Automatic AI Summary via local Ollama (if enabled and Ollama has a model)
        # as chosen now: «Итоги» turned off or on in the queue during the transcription (set_queue_step)
        from app.database import meeting_processing as _processing_now

        auto_summary = _processing_now(meeting_id).get("summary", processing.get("summary", True)) and not skipped
        deferred, no_analysis = _analysis_step(meeting_id, settings, bool(auto_summary), merged_segments, speakers_meta,
                                               detected_lang)

        clear_vram()

        # 5. A title from the content instead of a file name, and the note in Obsidian
        skipped = skipped or _cancel_wanted(meeting_id)
        if not deferred and not skipped and not no_analysis:
            from app import meeting_guard

            if meeting_guard.busy():
                # a meeting (or recording only) without the analysis to wait: the title by content, the
                # features and the note's overview wait with an analysis of their own
                deferred = bool(settings.get("auto_title", "true").lower() == "true" or obsidian_generates(settings))
                if deferred:
                    meeting_guard.defer(meeting_id)
        notes = ["итоги и название пропущены (отмена)"] if skipped else \
            _after_transcription(meeting_id, merged_segments, speakers_meta, detected_lang, settings,
                                 with_llm=not deferred and not no_analysis)
        if deferred:
            notes = ["анализ — после паузы" if _paused[0] else "анализ — после окончания встречи", *notes]
        elif no_analysis and not skipped:
            notes = ["анализ отменён", *notes]
        if ensemble_note:
            notes = [ensemble_note, *notes]
        if language_note:
            notes = [language_note, *notes]
        if speakers_note:
            notes = [speakers_note, *notes]
        if marks_named:
            notes = [f"имена по отметкам «Сейчас говорит»: {marks_named}", *notes]
        from app import semantic

        semantic.kick()  # indexed for search by meaning once the queue is free

        update_meeting_progress(
            meeting_id,
            status="completed",
            progress=100,
            stage_text=f"Готово. Участников: {len(speakers_meta)}, реплик: {len(merged_segments)}" + "".join(f"; {n}" for n in notes),
        )
        # The recording is done: what is tidied after it never makes it «failed» (found in a review: a thumbnail held
        # by the page, WinError 32, wrote «failed» over a saved transcript and analysis)
        try:
            if settings.get("delete_media_after", "false").lower() == "true":
                # Privacy setting: the transcript stays, the sound goes
                from app.database import remove_media

                remove_media(meeting_id)
            else:
                _drop_work_audio(meeting_id, wav_path)
        except Exception:
            traceback.print_exc()

    except _WaitsForCaptions:
        raise
    except _PausedAway:
        whisper_model = None
        done = _asr_partial.get(meeting_id) or []
        if asr_result:
            _resume[meeting_id] = asr_result
        elif done and asr_model:
            _resume[meeting_id] = {"model": asr_model, "segments": [dict(x) for x in done],
                                   "until": float(done[-1]["end"])}
        elif resumed_from:
            _resume[meeting_id] = resumed_from  # paused again before anything new was recognized
        print(f"[queue] meeting {meeting_id}: paused"
              + (f" after {format_timestamp(_resume[meeting_id].get('until') or 0)} recognized" if meeting_id in _resume
                 and not _resume[meeting_id].get("complete") else " with its recognition done" if asr_result else ""),
              flush=True)
        raise
    except JobCancelled:
        _resume.pop(meeting_id, None)
        whisper_model = None
        release_whisper_model()
        try:  # a cancel inside the splitting by voices left its model loaded
            from app.diarizer import unload_diarizer

            unload_diarizer()
        except Exception:
            pass
        partial = _index_partial(meeting_id)
        update_meeting_progress(
            meeting_id,
            status="cancelled",
            stage_text="Обработка отменена" + (": показана часть, распознанная до отмены" if partial else ""),
            error_message="",
        )
    except Exception as e:
        whisper_model = None
        release_whisper_model()
        tb = traceback.format_exc()
        print(tb, flush=True)  # the details stay in the log; the recording keeps what the user can read
        _resume.pop(meeting_id, None)
        _index_partial(meeting_id)
        update_meeting_progress(
            meeting_id,
            status="failed",
            stage_text=f"Ошибка: {str(e)[:140]}",
            error_message=str(e)[:600],
        )
    finally:
        _pause_away.discard(meeting_id)
        _asr_partial.pop(meeting_id, None)
