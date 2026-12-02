"""
What currently occupies the GPU, for the chips next to the GPU badge: Whisper (cached in this
process), the speaker-embedding model, the model Ollama keeps loaded (/api/ps) and the dub worker
processes. Unloading frees VRAM; preloading saves the load time of the next job.
"""

import ctypes
import sys
import threading
import traceback
from typing import Any, Dict, List, Optional, Tuple

import httpx

from app.database import get_all_settings


def ecapa_loaded_on() -> Optional[str]:
    """Device of the speaker model, or None, without importing app/diarizer.py when nothing did: it imports
    torch and scikit-learn (seconds and hundreds of MB), and the page's first look at the models
    (/api/vram) or an idle unload imported them only to learn that nothing was loaded."""
    mod = sys.modules.get("app.diarizer")
    # a module still being imported by another thread (a transcription starting) has no function yet: nothing is
    # loaded then — the page's look at the models failed with «partially initialized module» (seen in a user's log)
    fn = getattr(mod, "ecapa_loaded_on", None) if mod is not None else None
    return fn() if fn is not None else None


def _ollama_base() -> str:
    url = get_all_settings().get("ollama_url") or "http://127.0.0.1:11434"
    return url.replace("localhost", "127.0.0.1").rstrip("/")


class _NvmlMemory(ctypes.Structure):
    _fields_ = [("total", ctypes.c_ulonglong), ("free", ctypes.c_ulonglong), ("used", ctypes.c_ulonglong)]


_nvml_lock = threading.Lock()
_ollama_loading = threading.Event()  # set while the preload button loads an Ollama model
_ollama_loading_name: List[Optional[str]] = [None]
_nvml: Dict[str, Any] = {"lib": None, "handle": None, "failed": False, "failed_at": 0.0}
# NVML that failed is tried again after this pause, not never: a driver not ready after the PC woke up, or reset
# after a hang of the video card, left the video memory unknown until the app was restarted (audit В22)
NVML_RETRY_SEC = 300.0


def _nvml_memory() -> Optional[Tuple[int, int]]:
    """
    (used, total) bytes of GPU 0 from the driver's NVML library, loaded once into this process.
    Faster than starting nvidia-smi on every poll, and nothing is left hanging if the driver stalls.
    """
    import time

    with _nvml_lock:
        if _nvml["failed"]:
            if time.monotonic() - _nvml["failed_at"] < NVML_RETRY_SEC:
                return None
            _nvml.update(lib=None, handle=None, failed=False)  # loaded again: the old handle may be dead
        try:
            if _nvml["lib"] is None:
                lib = ctypes.CDLL("nvml.dll") if sys.platform == "win32" else ctypes.CDLL("libnvidia-ml.so.1")
                if lib.nvmlInit_v2() != 0:
                    raise OSError("nvmlInit failed")
                handle = ctypes.c_void_p()
                if lib.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(handle)) != 0:
                    raise OSError("no GPU 0")
                _nvml.update(lib=lib, handle=handle)
            mem = _NvmlMemory()
            if _nvml["lib"].nvmlDeviceGetMemoryInfo(_nvml["handle"], ctypes.byref(mem)) != 0:
                _nvml.update(lib=None, handle=None)  # the next poll starts NVML again (a handle dead after a reset)
                return None
            return int(mem.used), int(mem.total)
        except Exception:
            # no NVIDIA driver, or it stopped answering: not tried again on every poll
            _nvml.update(failed=True, failed_at=time.monotonic())
            return None


class _NvmlProcess(ctypes.Structure):  # nvmlProcessInfo_v1_t: what the unversioned call fills
    _fields_ = [("pid", ctypes.c_uint), ("usedGpuMemory", ctypes.c_ulonglong)]


_NVML_NOT_AVAILABLE = 0xFFFFFFFFFFFFFFFF  # the driver does not know it (Windows in its WDDM mode)


def nvml_process_memory() -> Optional[Dict[int, int]]:
    """{pid: bytes} of the video memory each process holds on GPU 0, for the processes the driver tells it
    of; None without NVML or when it tells none (the load window then shows what Ollama reports)."""
    if not _nvml_memory():
        return None
    with _nvml_lock:
        try:
            count = ctypes.c_uint(64)
            procs = (_NvmlProcess * 64)()
            if _nvml["lib"].nvmlDeviceGetComputeRunningProcesses(_nvml["handle"], ctypes.byref(count), procs) != 0:
                return None
            out = {int(p.pid): int(p.usedGpuMemory) for p in procs[:min(64, count.value)]
                   if p.usedGpuMemory and p.usedGpuMemory != _NVML_NOT_AVAILABLE}
            return out or None
        except Exception:
            return None


class _NvmlUtilization(ctypes.Structure):  # nvmlUtilization_t
    _fields_ = [("gpu", ctypes.c_uint), ("memory", ctypes.c_uint)]


class _NvmlProcessUtil(ctypes.Structure):  # nvmlProcessUtilizationSample_t
    _fields_ = [("pid", ctypes.c_uint), ("timeStamp", ctypes.c_ulonglong), ("smUtil", ctypes.c_uint),
                ("memUtil", ctypes.c_uint), ("encUtil", ctypes.c_uint), ("decUtil", ctypes.c_uint)]


def gpu_utilization() -> Optional[int]:
    """The load of GPU 0's compute units over the last moment, % (all programs); None without NVML."""
    if not _nvml_memory():
        return None
    with _nvml_lock:
        try:
            u = _NvmlUtilization()
            if _nvml["lib"].nvmlDeviceGetUtilizationRates(_nvml["handle"], ctypes.byref(u)) != 0:
                return None
            return max(0, min(100, int(u.gpu)))
        except Exception:
            return None


def gpu_process_utilization(since_us: int = 0) -> Optional[Dict[int, int]]:
    """{pid: % of the compute units} of the processes that used GPU 0 since `since_us` (the driver's clock, µs);
    None when the driver does not tell it (Windows in its WDDM mode often does not)."""
    if not _nvml_memory():
        return None
    with _nvml_lock:
        try:
            size = 64
            for _ in range(2):
                count = ctypes.c_uint(size)
                samples = (_NvmlProcessUtil * size)()
                rc = _nvml["lib"].nvmlDeviceGetProcessUtilization(_nvml["handle"], samples, ctypes.byref(count),
                                                                   ctypes.c_ulonglong(int(since_us)))
                # NVML_ERROR_INSUFFICIENT_SIZE: more samples than room (many programs on the card), count says
                # how many: asked again with room for them
                if rc != 7 or count.value <= size:
                    break
                size = min(4096, int(count.value))
            if rc == 6:  # NVML_ERROR_NOT_FOUND: no process used it since then
                return {}
            if rc != 0:
                return None
            out: Dict[int, int] = {}
            for s in samples[:min(size, count.value)]:
                out[int(s.pid)] = max(out.get(int(s.pid), 0), min(100, int(s.smUtil)))
            return out
        except Exception:
            return None


def nvml_device() -> Optional[Tuple[str, int, int]]:
    """(name, used bytes, total bytes) of GPU 0 from NVML, or None."""
    mem = _nvml_memory()
    if not mem:
        return None
    with _nvml_lock:
        buf = ctypes.create_string_buffer(96)
        try:
            ok = _nvml["lib"].nvmlDeviceGetName(_nvml["handle"], buf, 96) == 0
        except Exception:
            ok = False
    return (buf.value.decode("utf-8", "replace") if ok else "NVIDIA GPU"), mem[0], mem[1]


def gpu_memory() -> Optional[Dict[str, float]]:
    """
    Device-wide used/free/total in GB (all programs), or None without an NVIDIA GPU. NVML is asked
    first: on Windows (WDDM) torch.cuda.mem_get_info misses other programs' memory.
    """
    gb = 2**30
    nv = _nvml_memory()
    if nv:
        used, total = nv
        return {"total_gb": round(total / gb, 1), "free_gb": round((total - used) / gb, 1), "used_gb": round(used / gb, 1)}
    try:
        import torch

        if not torch.cuda.is_available():
            return None
        free, total = torch.cuda.mem_get_info(0)
    except Exception:
        return None
    return {"total_gb": round(total / gb, 1), "free_gb": round(free / gb, 1), "used_gb": round((total - free) / gb, 1)}


# An analysis model that shares the card with speech recognition, and the video memory it takes at
# a 32k context (bench-report/llm-profiles.md: gemma4:e4b with GigaAM fits even an 8 GB card, and
# neither pushes the other out). Any other model still takes the card alone, as before.
# The translators of live captions, at the captions' 2k context (bench-report/translation-2026-11.md: Hy-MT3-7B
# leaves ~4 GB of a 10 GB card with GigaAM); the 1.8B by its downloaded name and by the program's one.
SHARES_THE_CARD_GB = {"gemma4:e4b": 5.8, "gemma4:e2b": 3.1,
                      "hf.co/tencent/hy-mt3-7b-gguf:q4_k_m": 5.3,
                      "hf.co/tencent/hy-mt3-1.8b-gguf:q4_k_m": 1.5, "hy-mt3-1.8b:latest": 1.5}
SHARE_MIN_CARD_GB = 7.5  # an "8 GB" card reports a little under 8


def _sharing_size(model: str) -> Optional[float]:
    name = (model if ":" in model else f"{model}:latest").lower()  # Ollama keeps the case of hf.co names
    for tag, gb in SHARES_THE_CARD_GB.items():
        if name == tag or name.startswith(tag + "-"):  # gemma4:e4b-it-q4_K_M too
            return gb
    return None


def room_for_analysis(model: Optional[str]) -> bool:
    """The speech models may stay while `model` answers: a card of 8 GB and more, a model measured to
    share it, and the memory it needs free now (or the model already loaded)."""
    gb = _sharing_size(model or "")
    mem = gpu_memory() if gb else None
    if not mem or mem["total_gb"] < SHARE_MIN_CARD_GB:
        return False
    try:
        if any(_same_model(m["name"], model or "") for m in ollama_loaded()):
            return True
    except Exception:
        pass
    return mem["free_gb"] - _vram_reserve() >= gb


def _vram_reserve() -> float:
    """The video memory left to the system (Settings → General): not counted as free for the models."""
    try:
        from app.mem_reserve import vram_reserve_gb

        return vram_reserve_gb()
    except Exception:
        return 0.0


def room_for_speech(need_gb: float) -> bool:
    """The analysis models Ollama holds may stay while a recording is recognized: all of them share the
    card, it has 8 GB and more, and the speech model's memory is free now."""
    mem = gpu_memory()
    if not mem or mem["total_gb"] < SHARE_MIN_CARD_GB or mem["free_gb"] - _vram_reserve() < need_gb:
        return False
    try:
        loaded = [m["name"] for m in ollama_loaded()]
    except Exception:
        return False
    return all(_sharing_size(n) for n in loaded)


def _same_model(a: str, b: str) -> bool:
    norm = lambda n: n if ":" in n else f"{n}:latest"  # noqa: E731
    return norm(a) == norm(b)


def ollama_release_others(keep: Optional[str] = None) -> List[str]:
    """One heavy model at a time: Ollama lets go of every model but `keep` (none: all of them). Asked,
    not waited for; skipped while live captions run (their translation model works next to others).
    Returns the names it asked to unload."""
    from app import live

    if live.has_sessions():
        return []
    names = [m["name"] for m in ollama_loaded() if not (keep and _same_model(m["name"], keep))]
    for name in names:
        try:
            with httpx.Client(timeout=10.0) as client:
                client.post(f"{_ollama_base()}/api/generate", json={"model": name, "keep_alive": 0})
        except Exception as e:
            print(f"[vram] Ollama did not unload {name}: {e}", flush=True)
    return names


def _ollama_ps(timeout: float = 0.8) -> Optional[List[Dict[str, Any]]]:
    """/api/ps of Ollama, or None when it did not answer (a busy video card slows it down)."""
    from app.ollama_client import _is_ollama_port_open

    if not _is_ollama_port_open():
        return []
    try:
        with httpx.Client(timeout=timeout) as client:
            resp = client.get(f"{_ollama_base()}/api/ps")
            resp.raise_for_status()
            return resp.json().get("models") or []
    except Exception:
        return None


_DISK: Dict[str, Any] = {"at": 0.0, "sizes": {}}  # the models' file sizes (/api/tags), asked once a minute
_SIZES_LOGGED: set = set()


def _disk_sizes() -> Dict[str, float]:
    import time

    if time.time() - _DISK["at"] < 60:
        return _DISK["sizes"]
    _DISK["at"] = time.time()
    try:
        with httpx.Client(timeout=0.8) as client:
            tags = client.get(f"{_ollama_base()}/api/tags").json().get("models") or []
        _DISK["sizes"] = {(t.get("name") or t.get("model") or ""): float(t.get("size") or 0) for t in tags}
    except Exception:
        pass
    return _DISK["sizes"]


def ollama_loaded() -> List[Dict[str, Any]]:
    """Models Ollama keeps in memory. Never starts Ollama."""
    models = _ollama_ps() or []
    disk = _disk_sizes() if models else {}
    out = []
    for m in models:
        name = m.get("name") or m.get("model") or "?"
        size = _shown_size(m)
        # Ollama said ~0.5 GB for gemma that takes gigabytes (reported by the user: «always 0.5 GB»): a size under
        # 60 % of the model's own file is not believed, the file's size is shown
        file_size = disk.get(name) or 0.0
        if file_size and size < file_size * 0.6:
            size = file_size
        if name not in _SIZES_LOGGED:  # what Ollama says, once a model, to check this on the user's computer
            _SIZES_LOGGED.add(name)
            print(f"[vram] {name}: ps size={m.get('size')} size_vram={m.get('size_vram')} file={file_size:.0f} "
                  f"shown={size / 2**30:.1f} GB", flush=True)
        out.append({"name": name, "size_vram_gb": round(size / 2**30, 1), "expires_at": m.get("expires_at")})
    return out


def _shown_size(m: Dict[str, Any]) -> float:
    """The memory a loaded model takes. Ollama says 0.5 GB on the card for gemma4 that takes ~5 GB there
    (the PC check of 0.8.7-beta.2): a card share under half of the model's whole size is not believed and
    the whole size is shown."""
    vram, whole = float(m.get("size_vram") or 0), float(m.get("size") or 0)
    return whole if whole and vram < whole / 2 else vram


# How long Ollama gets to let a model go by itself before its runner is stopped: with the video card
# busy it takes longer (8 s was not enough: «Ollama не выгрузила модель»)
OLLAMA_UNLOAD_WAIT_SEC = 15.0
OLLAMA_AFTER_STOP_SEC = 10.0
_BLOBS: Dict[str, List[str]] = {}  # model -> its weight files, kept from a moment Ollama answered
RETRY_FOR_SEC = 180.0  # a model still there: tried again in the background this long


def _model_blobs(names: List[str]) -> List[str]:
    """The weight files («sha256-…») of these models, which their runner's command line names."""
    import re

    out: List[str] = []
    with httpx.Client(timeout=15.0) as client:
        for name in names:
            if name in _BLOBS:  # learnt earlier: a busy Ollama answers /api/show slowly or not at all
                out += _BLOBS[name]
                continue
            try:
                info = client.post(f"{_ollama_base()}/api/show", json={"model": name}).json()
            except Exception:
                continue
            found = re.findall(r"sha256-[0-9a-f]{12,64}", str(info.get("modelfile") or ""))
            if found:
                _BLOBS[name] = found
            out += found
    return list(dict.fromkeys(out))


def remember_blobs(names: List[str]) -> None:
    """The weight files of loaded models, learnt while Ollama answers quickly (the memory panel asks
    it often): a forced unload under load then finds their runner without asking."""
    import threading

    missing = [n for n in names if n not in _BLOBS and n not in _blobs_asked]
    if not missing:
        return
    _blobs_asked.update(missing)

    def ask() -> None:  # in the background: the memory panel does not wait for Ollama
        try:
            _model_blobs(missing)
        except Exception:
            pass
        finally:
            _blobs_asked.difference_update(missing)

    threading.Thread(target=ask, daemon=True, name="ollama_blobs").start()


_blobs_asked: set = set()


def _stop_ollama_runners(names: List[str]) -> None:
    """The processes in which Ollama holds these models (its "runner"; ollama_llama_server in older
    versions), found by their weight file: the runners of other models — another program's — stay (all
    of them were stopped before). Its server stays and starts a new runner at the next request."""
    import subprocess

    blobs = _model_blobs(names)
    if not blobs:
        print(f"[vram] runner of {', '.join(names)} not found: not stopped", flush=True)
        return
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if sys.platform == "win32":
        match = " -or ".join(f"$_.CommandLine -match '{b}'" for b in blobs)
        script = ("Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'ollama.exe' -or $_.Name -eq 'ollama_llama_server.exe') "
                  f"-and ({match}) }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force }}")
        from app.paths import powershell_exe

        subprocess.run([powershell_exe(), "-NoProfile", "-Command", script], capture_output=True, timeout=30, creationflags=flags)
    else:
        for b in blobs:
            subprocess.run(["pkill", "-f", f"ollama.*{b}"], capture_output=True, timeout=30)


def ollama_unload(names: List[str], force: bool = True) -> List[str]:
    """Asks Ollama to let the models go and waits until they are out of memory: Ollama does it a moment
    later, or only after the answer it is writing. Still there after OLLAMA_UNLOAD_WAIT_SEC (force, Ollama
    on this computer): its runner is stopped. Returns the models still loaded."""
    import time

    from app.ollama_client import _ollama_address

    base = _ollama_base()
    with httpx.Client(timeout=5.0) as client:
        for name in names:
            try:
                client.post(f"{base}/api/generate", json={"model": name, "keep_alive": 0})
            except httpx.HTTPError:
                pass  # busy with an answer: the wait below covers it
    left = list(names)

    def still(left: List[str], seconds: float) -> List[str]:
        end = time.time() + seconds
        while left and time.time() < end:
            time.sleep(0.5)
            ps = _ollama_ps(timeout=3.0)
            if ps is None:
                continue  # no answer is not «gone»: a busy Ollama answers late
            loaded = {m.get("name") or m.get("model") for m in ps}
            left = [n for n in left if n in loaded]
        return left

    left = still(left, OLLAMA_UNLOAD_WAIT_SEC)
    if left and force and _ollama_address(base)[0] == "127.0.0.1":
        try:
            _stop_ollama_runners(left)
        except Exception:
            traceback.print_exc()
        left = still(left, OLLAMA_AFTER_STOP_SEC)
    if left and force:
        _retry_unload_later(left)
    return left


_retrying: Dict[str, float] = {}


def _retry_unload_later(names: List[str]) -> None:
    """A model Ollama would not let go (an answer still being written, the video card at its limit):
    asked again every 10 s in the background for RETRY_FOR_SEC, so it does go once the card is free."""
    import threading
    import time

    fresh = [n for n in names if time.time() - _retrying.get(n, 0) > RETRY_FOR_SEC]
    if not fresh:
        return
    for n in fresh:
        _retrying[n] = time.time()

    def run() -> None:
        # imported here, as in ollama_unload: the name is not the module's (a NameError every 10 s kept the
        # model loaded after «Выгрузить всё», reported by the user with the log)
        from app.ollama_client import _ollama_address, analysis_running

        left, end = list(fresh), time.time() + RETRY_FOR_SEC
        while left and time.time() < end:
            time.sleep(10)

            if set(left) & set(analysis_running()):
                print(f"[vram] {', '.join(left)} in use again: not unloaded", flush=True)
                break  # an overview or an answer asked since: the model is wanted
            try:
                left = ollama_unload(left, force=False)
                if left and _ollama_address(_ollama_base())[0] == "127.0.0.1":
                    _stop_ollama_runners(left)
            except Exception:
                traceback.print_exc()
        print(f"[vram] unloaded later: {', '.join(fresh)}" if not left else f"[vram] still loaded: {', '.join(left)}", flush=True)
        for n in fresh:
            _retrying.pop(n, None)

    threading.Thread(target=run, daemon=True, name="ollama_unload_retry").start()


def ollama_installed() -> List[str]:
    """Models downloaded into Ollama (whether loaded or not). Never starts Ollama."""
    from app.ollama_client import _is_ollama_port_open

    if not _is_ollama_port_open():
        return []
    try:
        with httpx.Client(timeout=0.8) as client:
            return [m.get("name") for m in client.get(f"{_ollama_base()}/api/tags").json().get("models") or []]
    except Exception:
        return []


def vram_snapshot() -> Dict[str, Any]:
    """
    Every model the app can use, loaded (in memory) or ready to load (downloaded): all Whisper
    models on disk, the speaker model, every Ollama model, the live-caption worker and the dub
    workers. A click on a chip unloads or loads that model.
    """
    from app import transcriber
    from app.dubbing import live_workers
    from app.model_manager import WHISPER_CATALOG, format_whisper_model_name, is_whisper_model_installed
    from app.ollama_client import format_llm_model_name

    settings = get_all_settings()
    busy = transcriber.running_job_kind()
    stage = job_stage()
    asr_busy = stage in _ASR_STAGES
    on_gpu = (settings.get("device") or "cuda") == "cuda"
    chips: List[Dict[str, Any]] = []

    key = transcriber.whisper_cache_key()
    wanted_whisper = settings.get("whisper_model") or "large-v3-turbo"
    loading_whisper = transcriber._preloading_name if transcriber._preloading else (
        wanted_whisper if busy == "transcribe" and not key else None)
    whisper_ids = [m["id"] for m in WHISPER_CATALOG if is_whisper_model_installed(m["id"])]
    if key and key[0] not in whisper_ids:
        whisper_ids.insert(0, key[0])
    for mid in whisper_ids or [wanted_whisper]:
        loaded = bool(key) and key[0] == mid
        chips.append({
            "kind": "whisper", "name": mid, "label": format_whisper_model_name(mid),
            "default": mid == wanted_whisper,
            "loaded": loaded, "loading": not loaded and loading_whisper == mid,
            "device": key[1] if loaded else None,
            # The transcription that uses it must finish first; loading goes through the job queue
            "can_unload": loaded and not asr_busy, "in_use": loaded and asr_busy,
            "can_preload": not loaded and on_gpu and busy is None and not transcriber._preloading,
        })

    ecapa = ecapa_loaded_on()
    if ecapa and ecapa.startswith("cuda"):
        chips.append({"kind": "speakers", "name": "ECAPA", "loaded": True,
                      "can_unload": stage != "diarizing", "in_use": stage == "diarizing", "can_preload": False})

    # Live captions run their own Whisper in a worker process (app/live.py)
    try:
        from app import live

        worker = live._worker
        if worker is not None and worker.proc is not None and worker.proc.poll() is None:
            with live._sessions_lock:
                active = bool(live._sessions)
            cap = worker.model_name or wanted_whisper
            chips.append({"kind": "live", "name": cap, "label": format_whisper_model_name(cap),
                          "loaded": True, "can_unload": not active, "in_use": active, "can_preload": False})
    except Exception:
        pass

    # GigaAM / Parakeet (app/asr_onnx.py) live in this process: in RAM, or on the GPU for a job (app/onnx_gpu.py)
    try:
        from app import asr_onnx, live

        loaded = set(asr_onnx.loaded_models())
        with live._sessions_lock:
            live_onnx = {s.onnx_model for s in live._sessions.values() if s.onnx_model}
        for mid in asr_onnx.ONNX_MODELS:
            if mid in loaded or asr_onnx.is_installed(mid):
                in_use = mid in loaded and (mid in live_onnx or asr_busy)
                chips.append({"kind": "onnx", "name": mid, "label": asr_onnx.ONNX_MODELS[mid]["name"],
                              "default": mid == wanted_whisper, "loaded": mid in loaded,
                              "live": mid in live_onnx, "device": "cuda" if asr_onnx.on_gpu(mid) else "cpu",
                              "can_unload": mid in loaded and not in_use, "in_use": in_use, "can_preload": mid not in loaded})
    except Exception:
        traceback.print_exc()

    loaded_ollama = {m["name"]: m for m in ollama_loaded()}
    remember_blobs(list(loaded_ollama))
    installed = ollama_installed()
    wanted_llm = settings.get("ollama_model") or ""
    names = list(dict.fromkeys(list(loaded_ollama) + installed)) or ([wanted_llm] if wanted_llm else [])
    loading_llm = _ollama_loading_name[0] if _ollama_loading.is_set() else None
    from app.ollama_client import analysis_running

    writing = set(analysis_running())
    for name in names:
        m = loaded_ollama.get(name)
        in_use = bool(m) and name in writing  # an overview or an answer is being written with it (not `busy`: the job)
        chips.append({
            "kind": "ollama", "name": name, "label": format_llm_model_name(name), "default": name == wanted_llm,
            "loaded": bool(m), "size_gb": m["size_vram_gb"] if m else None,
            "loading": not m and loading_llm == name,
            "can_unload": bool(m) and not in_use, "in_use": in_use,
            "can_preload": not m and not _ollama_loading.is_set(),
        })

    workers = [w for w in live_workers() if w["purpose"] == "dub"]
    if workers:
        chips.append({"kind": "dub", "name": "VoxCPM2 / Demucs", "loaded": True, "count": len(workers),
                      "can_unload": False, "can_preload": False})

    from app import idle_unload, sysinfo
    from app.ollama_client import is_embedding_model

    gpu = gpu_memory()
    onnx_gpu = (settings.get("onnx_gpu") or "true").lower() == "true"
    for c in chips:
        # Where the model runs (or will, when it is not loaded): the sidebar shows it under that device
        if not gpu:
            c["where"] = "cpu"
        elif c["kind"] in ("speakers", "dub"):
            c["where"] = "gpu"
        elif c["kind"] == "whisper":
            c["where"] = "gpu" if (c.get("device") or ("cuda" if on_gpu else "cpu")) == "cuda" else "cpu"
        elif c["kind"] == "live":
            c["where"] = "gpu" if on_gpu else "cpu"
        elif c["kind"] == "onnx":
            from app.onnx_gpu import device_setting

            c["where"] = "gpu" if (c.get("device") == "cuda" or (not c.get("loaded") and onnx_gpu
                                                                  and device_setting(c["name"]) != "cpu")) else "cpu"
        elif c["kind"] == "ollama":
            c["where"] = "cpu" if c.get("loaded") and not c.get("size_gb") else "gpu"
            c["embedding"] = is_embedding_model(c["name"])  # the model of search by meaning
    return {"gpu": gpu, "chips": chips, "busy": busy, "system": sysinfo.snapshot(), "idle": idle_unload.status(),
            "own": _own_share(chips, gpu)}


def _own_share(chips: List[Dict[str, Any]], gpu: Optional[Dict[str, float]]) -> Optional[Dict[str, Any]]:
    """The program's own share for the load window (app/procstat.py); the live-caption and dub chips get the
    memory and processor of their processes. None when it cannot be measured."""
    try:
        from app import procstat
        from app.dubbing import live_workers

        workers: Dict[str, List[int]] = {"dub": [int(w["pid"]) for w in live_workers() if w.get("pid")]}
        try:
            from app import live

            w = live._worker
            if w is not None and w.proc is not None and w.proc.poll() is None:
                workers["live"] = [int(w.proc.pid)]
        except Exception:
            pass
        ollama_vram = sum(float(c.get("size_gb") or 0) for c in chips
                          if c["kind"] == "ollama" and c.get("loaded") and c.get("where") == "gpu")
        own = procstat.snapshot(workers, ollama_vram if gpu else 0.0, nvml_process_memory() if gpu else None)
        for c in chips:
            part = own["parts"].get(c["kind"]) if c["kind"] in ("live", "dub") else None
            if part:
                c["ram_gb"], c["cpu_percent"] = part["ram_gb"], part["cpu_percent"]
        return own
    except Exception:
        traceback.print_exc()
        return None


# What the running job does now (the status of its recording): a speech model is in use only while
# the job recognizes, the speaker model only while it splits by voices. While the overview is written
# (minutes on Ollama) they are free, and the buttons unload them.
_ASR_STAGES = ("extracting_audio", "transcribing")  # extracting: Whisper may hear the language first


def job_stage() -> Optional[str]:
    from app import transcriber

    if transcriber.running_job_kind() != "transcribe":
        return None
    mid = transcriber.running_meeting_id()
    # the status alone: the whole recording was read for it every 5 s and before every LLM request
    from app.database import meeting_status

    return (meeting_status(mid) if mid is not None else "") or "transcribing"


def release_idle_speech_models(model: Optional[str] = None) -> List[str]:
    """Before an analysis model answers: every speech model nothing uses now leaves the memory —
    Whisper, GigaAM / Parakeet, the speaker model and the idle worker of live captions (it kept its
    Whisper loaded after a recording). Not while a job recognizes or captions run, nor when `model`
    fits next to them (room_for_analysis). Returns what went."""
    from app import asr_onnx, live, transcriber

    if job_stage() in _ASR_STAGES or job_stage() == "diarizing" or live.has_sessions():
        return []
    if model and room_for_analysis(model):
        return []
    gone: List[str] = []
    if transcriber.whisper_cache_key():
        transcriber.release_whisper_model()
        gone.append("whisper")
    if asr_onnx.loaded_models():
        asr_onnx.release()
        gone.append("onnx")
    if ecapa_loaded_on():
        from app.diarizer import unload_diarizer

        unload_diarizer()
        gone.append("speakers")
    worker = live._worker
    if worker is not None and worker.proc is not None and worker.proc.poll() is None:
        with worker.lock:
            worker._kill()
        gone.append("live")
    if gone:
        from app.hardware import clear_vram

        clear_vram()
    return gone


def stop_work() -> None:
    """The switch: the jobs are cancelled, the captions of a recording end, and Ollama lets its models
    go (an overview being written breaks off), so nothing loads a model again right after."""
    from app import live, transcriber
    from app.ollama_client import stop_analysis

    transcriber.stop_all_jobs()
    stop_analysis()  # an overview or an answer asked on the page: not a job, stopped too
    with live._sessions_lock:
        ids = list(live._sessions)
    for sid in ids:
        live.stop_session(sid)
    try:
        ollama_unload([m["name"] for m in ollama_loaded()])
    except Exception:
        traceback.print_exc()
    transcriber.stop_all_jobs(wait_sec=30.0)


def unload(kind: str, name: str = "", stop: bool = False) -> Dict[str, Any]:
    """stop: the model is in use and the user chose to stop the work that uses it."""
    if stop:
        stop_work()
    stage = job_stage()
    if kind == "whisper":
        if stage in _ASR_STAGES:
            raise RuntimeError("Whisper сейчас распознаёт запись")
        from app import transcriber

        transcriber.release_whisper_model()
    elif kind == "speakers":
        if stage == "diarizing":
            raise RuntimeError("Модель распознавания участников сейчас используется")
        from app.diarizer import unload_diarizer

        unload_diarizer()
    elif kind == "ollama":
        if not name:
            raise ValueError("Не указана модель Ollama")
        from app.ollama_client import analysis_running

        if name in analysis_running():
            # unloaded now, the next part of the overview would load it again at once
            raise RuntimeError("Модель анализа сейчас пишет ответ")
        if ollama_unload([name]):
            raise RuntimeError(f"Видеокарта занята: Ollama выгрузит модель {name}, как только освободится — программа повторяет попытку")
    elif kind == "live":
        from app import live

        with live._sessions_lock:
            if live._sessions:
                raise RuntimeError("Модель субтитров сейчас используется записью")
        if live._worker is not None:
            with live._worker.lock:
                live._worker._kill()
    elif kind == "onnx":
        from app import asr_onnx, live

        with live._sessions_lock:
            if any(s.onnx_model == name for s in live._sessions.values()):
                raise RuntimeError("Модель сейчас пишет субтитры")
        if stage in _ASR_STAGES:
            raise RuntimeError("Модель сейчас распознаёт запись")
        asr_onnx.release(name)
    elif kind == "dub":
        raise RuntimeError("Процессы дубляжа завершаются вместе с задачей — отмените её в очереди")
    else:
        raise ValueError(f"Неизвестный тип модели {kind!r}")
    return vram_snapshot()


def preload(kind: str, name: str = "") -> Dict[str, Any]:
    from app import idle_unload, transcriber

    idle_unload.touch(name if kind == "ollama" else None)

    if kind == "whisper":
        from app.model_manager import is_whisper_model_installed

        if name and not is_whisper_model_installed(name):
            raise ValueError("Эта модель Whisper не скачана")
        if not transcriber.enqueue_whisper_preload(name or None):
            raise RuntimeError("Очередь занята — модель загрузится вместе со следующей задачей")
    elif kind == "ollama":
        from app.ollama_client import ensure_ollama_running

        model = name or get_all_settings().get("ollama_model") or ""
        if not model:
            raise ValueError("Модель Ollama не выбрана в настройках")
        base = _ollama_base()
        ensure_ollama_running(base)  # explicit user action: starting Ollama is expected here
        _ollama_loading_name[0] = model
        _ollama_loading.set()
        try:
            with httpx.Client(timeout=120.0) as client:
                # An empty prompt only loads the model; it stays for Ollama's usual keep-alive time
                client.post(f"{base}/api/generate", json={"model": model, "keep_alive": idle_unload.ollama_keep_alive() or "10m"}).raise_for_status()
        finally:
            _ollama_loading.clear()
    elif kind == "onnx":
        from app import asr_onnx

        if not asr_onnx.is_onnx_model(name) or not asr_onnx.is_installed(name):
            raise ValueError("Эта модель не скачана")
        threading.Thread(target=asr_onnx.preload, args=(name,), daemon=True).start()
    else:
        raise ValueError(f"Модель {kind!r} нельзя загрузить заранее")
    return vram_snapshot()
