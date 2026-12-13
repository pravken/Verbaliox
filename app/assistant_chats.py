"""
The conversations of the assistant (questions about the library): kept in one JSON file of the
data folder, on this computer only. The page sends the whole list after each change; it is checked
and trimmed here, so a bad or huge list cannot fill the disk or break the next start. As the window closes it
sends only the conversations changed since (merge_chats): a request that outlives the page carries 64 KB at most.

An answer can also be saved as a document (Word, Markdown, plain text) with its sources.
"""

import io
import json
import os
import re
import threading
from typing import Any, Dict, List

from app.paths import DATA_DIR

CHATS_FILE = DATA_DIR / "assistant_chats.json"
MAX_CHATS = 200  # the oldest are dropped
MAX_ITEMS = 100  # questions in one conversation
MAX_BYTES = 4 * 1024 * 1024  # the whole file
_lock = threading.Lock()
_merge_lock = threading.Lock()  # one read-change-write of the list at a time

_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ITEM_KEYS = {"id", "question", "scope", "scopeLabel", "status", "data", "error", "at", "doneAt"}  # doneAt: when answered
# meeting: the recording a conversation is about (the card «Спросить о записи» of «Итоги»)
_CHAT_KEYS = {"id", "title", "created", "updated", "model", "items", "meeting"}


def _clean_item(item: Any) -> Dict[str, Any]:
    if not isinstance(item, dict):
        raise ValueError("Неверный формат разговора")
    out = {k: v for k, v in item.items() if k in _ITEM_KEYS}
    # the page puts the id and the period into its markup: a number and dates, whatever the file says
    try:
        out["id"] = int(out.get("id"))
    except (TypeError, ValueError):
        raise ValueError("Неверный формат разговора")
    scope = out.get("scope")
    if scope is not None:
        if not isinstance(scope, dict):
            scope = {}
        for k in ("from", "to"):
            if k in scope and not (isinstance(scope[k], str) and _DATE.match(scope[k])):
                scope.pop(k)
        out["scope"] = scope
    out["question"] = str(out.get("question") or "")[:1000]
    # an answer still running is saved as stopped: it never comes back after a restart
    if out.get("status") not in ("done", "error", "stopped"):
        out["status"] = "stopped"
    return out


def _clean_chat(chat: Any) -> Dict[str, Any]:
    if not isinstance(chat, dict) or not str(chat.get("id") or "").strip():
        raise ValueError("Неверный формат разговора")
    out = {k: v for k, v in chat.items() if k in _CHAT_KEYS}
    out["id"] = str(out["id"])[:64]
    out["title"] = str(out.get("title") or "")[:200]
    if "meeting" in out:  # a number, or the conversation is about no recording
        try:
            out["meeting"] = int(out["meeting"])
        except (TypeError, ValueError):
            out.pop("meeting")
    items = out.get("items") or []
    if not isinstance(items, list):
        raise ValueError("Неверный формат разговора")
    out["items"] = []
    for i in items[-MAX_ITEMS:]:  # a broken question is dropped, not the whole conversation
        try:
            out["items"].append(_clean_item(i))
        except ValueError:
            continue
    return out


def clean_chats(chats: Any) -> List[Dict[str, Any]]:
    """The list to store: valid conversations, the newest MAX_CHATS of them."""
    if not isinstance(chats, list):
        raise ValueError("Неверный формат разговора")
    out = [_clean_chat(c) for c in chats]
    out.sort(key=lambda c: str(c.get("updated") or c.get("created") or ""), reverse=True)
    return out[:MAX_CHATS]


def load_chats() -> List[Dict[str, Any]]:
    with _lock:
        try:
            data = json.loads(CHATS_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
    try:
        return clean_chats(data)
    except ValueError:
        return []


def save_chats(chats: Any) -> List[Dict[str, Any]]:
    clean = clean_chats(chats)
    text = json.dumps(clean, ensure_ascii=False)
    # too big: the oldest conversations go first, then the sources of the old answers
    while len(text.encode("utf-8")) > MAX_BYTES and len(clean) > 1:
        clean = clean[:-1]
        text = json.dumps(clean, ensure_ascii=False)
    if len(text.encode("utf-8")) > MAX_BYTES:
        raise ValueError("Разговор слишком большой, чтобы его сохранить")
    with _lock:
        CHATS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = CHATS_FILE.with_suffix(".json.tmp")
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, CHATS_FILE)  # a crash while writing leaves the old file, never half of one
    return clean


def merge_chats(chats: Any, deleted: Any = None) -> List[Dict[str, Any]]:
    """Some conversations changed and some removed since the last save (the window closing): each one given
    replaces the stored one of its id or joins the list, those of `deleted` go; the others stay as stored."""
    fresh = clean_chats(chats)
    if deleted is not None and not isinstance(deleted, list):
        raise ValueError("Неверный формат разговора")
    gone = {str(x)[:64] for x in deleted or [] if isinstance(x, (str, int))} | {c["id"] for c in fresh}
    with _merge_lock:
        return save_chats(fresh + [c for c in load_chats() if c["id"] not in gone])


def _sources_lines(sources: List[Dict[str, Any]]) -> List[str]:
    lines = []
    for s in sources or []:
        who = f"{s.get('speaker')}: " if s.get("speaker") else ""
        if s.get("whole"):  # the whole recording (a brief, a digest, an overview): no moment to name
            lines.append(f"[{s.get('n')}] {s.get('title', '')} · {s.get('date', '')}")
            continue
        start = float(s.get("start") or 0)
        t = f"{int(start // 3600):02d}:{int(start % 3600 // 60):02d}:{int(start % 60):02d}"
        lines.append(f"[{s.get('n')}] {s.get('title', '')} · {s.get('date', '')} · {t} — {who}{s.get('text', '')}")
    return lines


def answer_text(question: str, answer: str, sources: List[Dict[str, Any]], heading_sources: str) -> str:
    parts = [f"# {question.strip()}", "", answer.strip()]
    lines = _sources_lines(sources)
    if lines:
        parts += ["", f"## {heading_sources}", ""] + [f"- {x}" for x in lines]
    return "\n".join(parts) + "\n"


def answer_docx(question: str, answer: str, sources: List[Dict[str, Any]], heading_sources: str) -> bytes:
    from docx import Document

    from app.exporter import _xml_safe  # a vertical tab from Word refused the whole file

    question, answer, sources, heading_sources = _xml_safe([question, answer, sources, heading_sources])
    doc = Document()
    doc.add_heading(question.strip() or "—", level=1)
    for raw in (answer or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("### "):
            doc.add_heading(line[4:], level=3)
        elif line.startswith("## "):
            doc.add_heading(line[3:], level=2)
        elif re.match(r"^[-*] ", line):
            doc.add_paragraph(re.sub(r"\*\*(.+?)\*\*", r"\1", line[2:]), style="List Bullet")
        else:
            doc.add_paragraph(re.sub(r"\*\*(.+?)\*\*", r"\1", line))
    lines = _sources_lines(sources)
    if lines:
        doc.add_heading(heading_sources, level=2)
        for x in lines:
            doc.add_paragraph(x, style="List Bullet")
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()
