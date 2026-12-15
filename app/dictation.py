"""
Dictation into any program: a system-wide hotkey (Ctrl+Alt+D by default) starts recording the
microphone; the same keys again stop it, the speech is recognized and the text is typed into the
window that has the focus (through the clipboard and Ctrl+V; the clipboard is put back after; with an
image or copied files in the clipboard, as keystrokes, the clipboard untouched).

Recognition uses the models already downloaded: GigaAM v4 for Russian, Parakeet for other
languages (both on the CPU, a second or two), otherwise the live-caption Whisper worker. Each
dictation is also kept in the library (folder "Dictations"): the sound, the
text and its translation; off in Settings ("dictation_save").

Dictation with translation has a hotkey of its own (Ctrl+Alt+T by default): the recognized text is
translated into the chosen language before it is typed. The local Ollama model of «Качество» of live captions
translates (a translator such as Hy-MT3 when installed, else the analysis model). When the
translation fails, the original is typed and the notice says so: nothing that was said is lost.
"""

import sys
import threading
import time
import traceback
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from app.ui_lang import tr

SR = 16000
MAX_SEC = 300  # a forgotten dictation stops by itself

_state: Dict[str, Any] = {"active": False, "busy": False, "error": "", "last_text": "", "started_at": 0.0, "translate_to": ""}
TRANSLATE_TIMEOUT_SEC = 30.0  # the first translation may wait for Ollama to load its model
_lock = threading.Lock()
_toggle_lock = threading.Lock()  # a press of the hotkey (or the button) at a time: toggle()
_chunks: List[np.ndarray] = []
_thread: Optional[threading.Thread] = None
_finish_args: Dict[str, Any] = {"notify": None, "type_out": True}  # how the dictation started: used when MAX_SEC ends it


def status() -> Dict[str, Any]:
    with _lock:
        return dict(_state)


def toggle(notify=None, translate: bool = False, type_out: bool = True) -> str:
    """Starts or stops (and types) a dictation; returns "started", "stopped" or "busy". `translate`: the
    dictation with translation (its own hotkey); either hotkey stops a running dictation.
    `type_out=False` (the button of the home page): the text is only kept, not typed, since the
    window with the focus is Verbaliox itself; the page shows it (status()["last_text"]).
    While the last dictation is still being recognized or translated: "busy", nothing starts (a new
    one would reset that one's state and its target language)."""
    # One press at a time, and the state turned over before the next one is read: two quick presses started two
    # recorders, or recognized one dictation twice (the second with nothing) (found in an audit)
    with _toggle_lock:
        with _lock:
            active, busy = _state["active"], _state.get("busy")
            if active:
                _state.update(active=False, busy=True)  # the recorder stops; _finish recognizes what it heard
        if busy and not active:
            return "busy"
        if active:
            threading.Thread(target=_finish, args=(notify, type_out), daemon=True, name="dictation_finish").start()
            return "stopped"
        _finish_args.update(notify=notify, type_out=type_out)
        _start(translate_target() if translate else "")
        return "started"


def cancel() -> None:
    """Stops a dictation and throws its sound away: nothing is recognized, typed or kept."""
    with _lock:
        _state.update(active=False, error="")
    if _thread is not None:
        _thread.join(timeout=2)
    with _lock:
        _chunks.clear()


def translate_target() -> str:
    from app.database import get_all_settings

    return (get_all_settings().get("dictation_translate_to") or "en").strip()


def _start(translate_to: str = "") -> None:
    global _thread
    with _lock:
        _chunks.clear()
        _state.update(active=True, error="", last_text="", busy=False, started_at=time.time(), translate_to=translate_to)
    _thread = threading.Thread(target=_record, daemon=True, name="dictation_mic")
    _thread.start()


def _record() -> None:
    try:
        import soundcard as sc

        mic = sc.default_microphone()
        with mic.recorder(samplerate=SR, channels=1, blocksize=SR // 10) as rec:
            while True:
                with _lock:
                    if not _state["active"]:
                        break
                    if time.time() - _state["started_at"] > MAX_SEC:
                        # a forgotten dictation: what was said is recognized as if the keys were pressed again
                        _state.update(active=False, busy=True)
                        threading.Thread(target=_finish, kwargs=dict(_finish_args), daemon=True, name="dictation_finish").start()
                        break
                block = rec.record(numframes=SR // 10)
                with _lock:
                    _chunks.append(np.asarray(block, dtype=np.float32).reshape(-1))
    except Exception as e:
        traceback.print_exc()
        with _lock:
            _state.update(active=False, error=f"Микрофон: {str(e)[:200]}")


def _finish(notify=None, type_out: bool = True) -> None:
    with _lock:
        _state.update(active=False, busy=True)
    if _thread is not None:
        _thread.join(timeout=2)
    with _lock:
        audio = np.concatenate(_chunks) if _chunks else np.zeros(0, dtype=np.float32)
        _chunks.clear()
        translate_to = _state.get("translate_to") or ""
    try:
        text, model = recognize(audio) if audio.size > SR // 2 else ("", "")
        original, note = text, ""
        if text and translate_to:
            text, note = translate(text, translate_to)
        with _lock:
            _state.update(last_text=text, busy=False, error="" if text else "Речь не распознана")
        if text:
            if type_out:
                type_text(text)
            # After the typing, so the text is not held up; the translation is kept only when it is one
            threading.Thread(target=save_to_library, args=(audio, original, model, translate_to if text != original else "", text),
                             daemon=True, name="dictation_save").start()
        if notify:  # in the UI language, as all that the tray shows (app/ui_lang.py)
            if not text:
                notify(tr("Диктовка", "Dictation"), tr("Речь не распознана", "No speech recognized"))
            elif note:
                notify(tr("Диктовка: вставлено без перевода", "Dictation: inserted without translation"),
                       f"{note}. {text[:100]}", warning=True)
            else:
                notify(tr("Диктовка с переводом", "Dictation with translation") if translate_to
                       else tr("Диктовка", "Dictation"), text[:120])
    except Exception as e:
        traceback.print_exc()
        with _lock:
            _state.update(error=str(e)[:200], busy=False)
        # what was said is not lost with the recognition: kept in the library, to be recognized again from there
        if audio.size > SR // 2:
            threading.Thread(target=save_unrecognized, args=(audio, str(e)), daemon=True, name="dictation_save").start()
        if notify:
            notify(tr("Диктовка", "Dictation"), tr("Не получилось: ", "Failed: ") + str(e)[:120])


_DICTATION_PROMPT = (
    "You translate dictated text into {tgt}. The user's message is what a person dictated: an e-mail, a "
    "message, a note or a sentence of a document. Translate it faithfully and naturally as written {tgt}, "
    "keeping names, numbers, links and the paragraph breaks. If it is already in {tgt}, return it unchanged. "
    "Output only the translation: no quotes, notes or explanations."
)


def translate(text: str, target: str) -> "tuple[str, str]":
    """(text to type, note). The note is empty when the text was translated or already in `target`;
    otherwise it says why the original is typed (in the UI language: it goes to the tray's notice).
    The model is the one of «Качество» of live captions (Settings → ИИ-анализ → «Модели перевода»): a translator
    (Hy-MT, TranslateGemma) gets the prompt of its model card, a general model the dictation's prompt."""
    from app import llm
    from app.live_translate import phrase_language, translation_model, translator_chat
    from app.ollama_client import is_translate_only_model
    from app.translation import TEXT_LANGUAGES

    said = phrase_language(text)
    if said == target[:2]:
        return text, ""
    name = TEXT_LANGUAGES.get(target, target)
    model = translation_model("quality", start_ollama=True)
    if model and is_translate_only_model(model):
        src = said or _language()
        ask = lambda: translator_chat(model, text, src, target, timeout=TRANSLATE_TIMEOUT_SEC, long=True)  # noqa: E731
    else:
        try:
            tgt = llm.target(model)
        except Exception as e:
            return text, tr("Перевод недоступен: ", "Translation unavailable: ") + str(e)[:100]
        ask = lambda: tgt.chat(_DICTATION_PROMPT.format(tgt=name), text)  # noqa: E731
    from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout

    pool = ThreadPoolExecutor(1)
    try:
        answer = pool.submit(ask).result(TRANSLATE_TIMEOUT_SEC)
    except FutureTimeout:
        sec = int(TRANSLATE_TIMEOUT_SEC)
        return text, tr(f"модель не ответила за {sec} с", f"the model did not answer within {sec} s")
    except Exception as e:
        return text, tr("Перевод не удался: ", "Translation failed: ") + str(e)[:100]
    finally:
        pool.shutdown(wait=False)  # a late answer is dropped
    from app.llm_text import strip_think

    out = strip_think(answer or "").strip().strip('"«»`').strip()
    if not out:
        return text, tr("модель вернула пустой ответ", "the model returned an empty answer")
    return out, ""


def _language() -> Optional[str]:
    from app.database import get_all_settings

    lang = (get_all_settings().get("dictation_language") or get_all_settings().get("language") or "auto").strip()
    return None if lang in ("", "auto") else lang


def recognize(audio: np.ndarray) -> "tuple[str, str]":
    """(text, the model that made it)."""
    from app import asr_onnx, live, vocab
    from app.database import get_all_settings
    from app.hardware import get_hardware_info

    lang = _language()
    settings = get_all_settings()
    model = live.caption_onnx_model({**settings, "live_whisper_model": "auto"}, lang)
    if model:
        parts = asr_onnx.recognize_array(model, audio)
        return vocab.fix_text(" ".join(t for _, _, t in parts).strip(), vocab.current()), model
    # a dictation of minutes on the processor takes longer than a caption window: the worker was taken for hung at 60 s,
    # killed, and the dictation lost (found in a review)
    segs, _lang, _prob = live._caption_worker().transcribe(audio, lang, answer_sec=60.0 + 2.0 * audio.size / SR)
    text = " ".join(s.text.strip() for s in segs).strip()
    return vocab.fix_text(text, vocab.current()), live.caption_model(settings, get_hardware_info())


def save_to_library(audio: np.ndarray, text: str, model: str, translated_to: str = "", translation: str = "") -> Optional[int]:
    """Keeps a dictation as a recording of the library, in its folder "Dictations": the sound
    (16 kHz WAV), the recognized text and, for a dictation with translation, the typed translation as
    the recording's translation. Returns its id (None when it is off or failed: the typing is done)."""
    from datetime import datetime

    from app.database import (create_meeting, get_all_settings, save_meeting_results, save_meeting_translation,
                              update_meeting_progress)

    settings = get_all_settings()
    if (settings.get("dictation_save") or "true").lower() != "true" or not text or not audio.size:
        return None
    try:
        now = datetime.now()
        path = _write_wav(audio, settings, now)
        words = text.split()
        title = "Диктовка: " + " ".join(words[:6]) + ("…" if len(words) > 6 else "")
        lang = _language() or ""
        m = create_meeting(title=title, filename=path.name, media_path=str(path), language=lang or "auto", model_name=model,
                           source="dictation", owns_media=True, recorded_at=now.strftime("%Y-%m-%d %H:%M:%S"), has_video=False)
        duration = round(audio.size / SR, 2)
        segments = [{"id": 0, "start": 0.0, "end": duration, "speaker": "SPEAKER_00", "text": text}]
        save_meeting_results(m["id"], speakers={"SPEAKER_00": {"name": "Я", "color": "#0A84FF"}}, segments=segments,
                             language=lang or None, transcript_model=model)
        if translated_to and translation:
            from app.translation import merge_translated_items

            save_meeting_translation(m["id"], translated_to, merge_translated_items(
                None, segments, {0: translation}, model="dictation", source_lang=lang or "auto"))
        update_meeting_progress(m["id"], status="completed", progress=100, stage_text="", duration=duration)
        return m["id"]
    except Exception:
        traceback.print_exc()
        return None


def _write_wav(audio: np.ndarray, settings: Dict[str, Any], now: "Any") -> "Any":
    """The dictation's sound as a 16 kHz WAV in the recordings folder (its date folder); the path."""
    import uuid
    import wave

    from app.naming import in_date_folder
    from app.paths import recordings_dir

    folder = in_date_folder(recordings_dir(settings.get("recordings_dir") or ""), now)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{uuid.uuid4().hex[:8]}_dictation_{now:%Y%m%d_%H%M%S}.wav"
    pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2").tobytes()
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)
    return path


def save_unrecognized(audio: np.ndarray, why: str) -> Optional[int]:
    """A dictation whose recognition failed, kept in the library with its sound («Повторить» recognizes it there):
    up to 5 minutes said were lost with the error (found in a review). Its id; None when saving is off or failed."""
    from datetime import datetime

    from app.database import create_meeting, get_all_settings, update_meeting_progress

    settings = get_all_settings()
    if (settings.get("dictation_save") or "true").lower() != "true" or not audio.size:
        return None
    try:
        now = datetime.now()
        path = _write_wav(audio, settings, now)
        m = create_meeting(title=f"Диктовка {now:%d.%m %H:%M}", filename=path.name, media_path=str(path),
                           language=_language() or "auto", source="dictation", owns_media=True,
                           recorded_at=now.strftime("%Y-%m-%d %H:%M:%S"), has_video=False)
        update_meeting_progress(m["id"], status="failed", progress=0, stage_text="Не распознана",
                                error_message=f"Диктовка не распознана: {why[:300]}", duration=round(audio.size / SR, 2))
        return m["id"]
    except Exception:
        traceback.print_exc()
        return None


# ---- typing into the focused window (Windows) ----
# Clipboard formats only text is put back from: an image (bitmap, DIB, metafile) or copied files (HDROP).
# With one of them in the clipboard the text is typed as keystrokes instead, and the clipboard is not
# touched (saving every format of another program would make it render all its delayed formats)
_NON_TEXT_FORMATS = {2, 3, 8, 14, 15, 17}  # CF_BITMAP, CF_METAFILEPICT, CF_DIB, CF_ENHMETAFILE, CF_HDROP, CF_DIBV5


def _clipboard_holds_more_than_text(formats: List[int]) -> bool:
    return any(f in _NON_TEXT_FORMATS for f in formats)


def _unicode_keystrokes(text: str) -> List[Tuple[int, int, int]]:
    """(virtual key, UTF-16 unit, flags) of the key presses that type the text: each UTF-16 unit as a
    KEYEVENTF_UNICODE press and release (a character outside the BMP is two), a line break as Enter."""
    KEYUP, UNICODE, VK_RETURN = 0x0002, 0x0004, 0x0D
    out: List[Tuple[int, int, int]] = []
    for line_no, line in enumerate(text.replace("\r\n", "\n").replace("\r", "\n").split("\n")):
        if line_no:
            out += [(VK_RETURN, 0, 0), (VK_RETURN, 0, KEYUP)]
        data = line.encode("utf-16-le")
        for i in range(0, len(data), 2):
            unit = int.from_bytes(data[i:i + 2], "little")
            out += [(0, unit, UNICODE), (0, unit, UNICODE | KEYUP)]
    return out


def _global_copy(kernel32, data: bytes):
    """A movable global memory block holding `data`, as SetClipboardData wants it; None when Windows gave none
    (the block is freed then). Nothing is written through a NULL pointer: the process crashed (found in an audit)."""
    import ctypes

    GMEM_MOVEABLE = 0x0002
    h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
    if not h:
        return None
    p = kernel32.GlobalLock(h)
    if not p:
        kernel32.GlobalFree(h)
        return None
    try:
        ctypes.memmove(p, data, len(data))
    finally:
        kernel32.GlobalUnlock(h)
    return h


def _write_clipboard(user32, kernel32, value: str, tries: int = 10) -> bool:
    """Puts the text into the clipboard, kept out of its history. A block the clipboard did not take (it was busy:
    a remote desktop, a clipboard manager) is freed here; one it took belongs to Windows."""
    CF_UNICODETEXT = 13
    h = _global_copy(kernel32, (value + "\0").encode("utf-16-le"))
    if h is None:
        return False
    for _ in range(tries):
        if user32.OpenClipboard(None):
            break
        time.sleep(0.05)
    else:
        kernel32.GlobalFree(h)
        return False
    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, h):
            kernel32.GlobalFree(h)
            return False
        # Kept out of the clipboard history (Win+V) and its sync to other devices: the dictated text
        # is in the clipboard only for the moment of the paste
        # (not ExcludeClipboardContentFromMonitorProcessing: remote desktops and virtual machines watch
        # the clipboard that way, and the paste there would get nothing)
        for name in ("CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"):
            fmt = user32.RegisterClipboardFormatW(name)
            if not fmt:
                continue
            hz = _global_copy(kernel32, b"\0\0\0\0")  # a DWORD 0: «no»
            if hz is not None and not user32.SetClipboardData(fmt, hz):
                kernel32.GlobalFree(hz)
    finally:
        user32.CloseClipboard()
    return True


def type_text(text: str) -> None:
    if sys.platform != "win32":
        return
    import ctypes
    from ctypes import wintypes

    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
    kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalFree.restype = wintypes.HGLOBAL
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    # Handles are 64-bit: without argtypes ctypes passes them as a 32-bit int and fails (OverflowError)
    kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
    user32.GetClipboardData.restype = wintypes.HANDLE
    user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
    user32.SetClipboardData.restype = wintypes.HANDLE
    user32.RegisterClipboardFormatW.argtypes = [wintypes.LPCWSTR]
    user32.RegisterClipboardFormatW.restype = wintypes.UINT
    user32.EnumClipboardFormats.argtypes = [wintypes.UINT]
    user32.EnumClipboardFormats.restype = wintypes.UINT
    CF_UNICODETEXT = 13

    def clip_formats() -> Optional[List[int]]:
        """The formats in the clipboard, without asking their owner to render any."""
        if not user32.OpenClipboard(None):
            return None
        try:
            out, fmt = [], 0
            while True:
                fmt = user32.EnumClipboardFormats(fmt)
                if not fmt:
                    return out
                out.append(fmt)
        finally:
            user32.CloseClipboard()

    def send_keystrokes(value: str) -> None:
        class KEYBDINPUT(ctypes.Structure):
            _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                        ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

        class MOUSEINPUT(ctypes.Structure):  # the largest member: it sets the size of INPUT
            _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                        ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]

        class _U(ctypes.Union):
            _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT)]

        class INPUT(ctypes.Structure):
            _anonymous_ = ("u",)
            _fields_ = [("type", wintypes.DWORD), ("u", _U)]

        keys = _unicode_keystrokes(value)
        arr = (INPUT * len(keys))()
        for i, (vk, unit, flags) in enumerate(keys):
            arr[i].type = 1  # INPUT_KEYBOARD
            arr[i].ki = KEYBDINPUT(vk, unit, flags, 0, 0)
        user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
        user32.SendInput.restype = wintypes.UINT
        user32.SendInput(len(keys), arr, ctypes.sizeof(INPUT))

    def read_clip() -> Optional[str]:
        if not user32.OpenClipboard(None):
            return None
        try:
            h = user32.GetClipboardData(CF_UNICODETEXT)
            if not h:
                return None
            p = kernel32.GlobalLock(h)
            try:
                return ctypes.wstring_at(p) if p else None
            finally:
                kernel32.GlobalUnlock(h)
        finally:
            user32.CloseClipboard()

    def write_clip(value: str) -> bool:
        return _write_clipboard(user32, kernel32, value)

    VK_CONTROL, VK_V, KEYUP = 0x11, 0x56, 0x0002

    def release_hotkey() -> None:
        for vk in (0x12, 0x10):  # Alt and Shift of the hotkey may still be held
            user32.keybd_event(vk, 0, KEYUP, 0)

    def paste() -> None:
        user32.keybd_event(VK_CONTROL, 0, 0, 0)
        user32.keybd_event(VK_V, 0, 0, 0)
        user32.keybd_event(VK_V, 0, KEYUP, 0)
        user32.keybd_event(VK_CONTROL, 0, KEYUP, 0)
        time.sleep(0.4)  # the program reads the clipboard before it is put back

    _type_into(text, clip_formats(), read_clip, write_clip, send_keystrokes, release_hotkey, paste)


def _type_into(text: str, formats: Optional[List[int]], read_clip, write_clip, send_keystrokes, release_hotkey, paste) -> None:
    """How the text goes into the window: by the clipboard and Ctrl+V, the clipboard put back after; as key presses
    when the clipboard holds more than text (only text would come back), is busy (another program or a remote desktop
    holds it: what it holds could not be read to be put back) or does not take the text. Found in a review: a busy
    clipboard left the window without the text while the notice said it was typed, and the user's copied text was
    replaced by the dictation."""
    if formats is None or _clipboard_holds_more_than_text(formats):
        release_hotkey()
        send_keystrokes(text + " ")
        return
    previous = read_clip()
    if not write_clip(text + " "):
        if previous is not None:  # emptied, and the text not taken: what was there comes back
            write_clip(previous)
        release_hotkey()
        send_keystrokes(text + " ")
        return
    release_hotkey()
    paste()
    if previous is not None:
        write_clip(previous)
