"""
Features (a product's features, «фичи»): a tag across the library, the meetings about one feature
together, whatever folder they are in. A meeting may be about several features (most often one); its
tasks belong to its features (they are not tagged one by one).

Three ways a feature comes to a meeting besides the user's own choice:
- its series: the features of a series of recurring meetings, set by the user or else the ones of its
  latest tagged meeting, go to every new meeting of the series (app/series.py puts a recording into
  its series);
- its title: a feature named in it (by its name or a keyword) is put on at once;
- a suggestion of the analysis model, out of the existing features only, shown greyed with ✓ / ✕:
  nothing is put on a meeting until the user accepts it.
"""

import json
import re
from datetime import datetime
from typing import Any, Dict, Iterable, List, Optional

from app.database import _db_lock, get_connection, get_meeting

# Colours given in turn to new features (the user can change them)
COLORS = ["#64B5FF", "#BF5AF2", "#30D158", "#FF9F0A", "#FF6482", "#5AC8FA", "#FFD60A", "#AC8E68"]
NAME_MAX = 60


def _init(conn) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS features (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL)""")
    # what a feature is about (Словарь → Фичи): each field has a use, none is required
    have = {r["name"] for r in conn.execute("PRAGMA table_info(features)").fetchall()}
    for column in ("description", "keywords", "terms"):
        if column not in have:
            conn.execute(f"ALTER TABLE features ADD COLUMN {column} TEXT NOT NULL DEFAULT ''")
    conn.execute("CREATE TABLE IF NOT EXISTS meeting_features (meeting_id INTEGER NOT NULL, feature_id INTEGER NOT NULL, "
                 "PRIMARY KEY (meeting_id, feature_id))")
    conn.execute("CREATE TABLE IF NOT EXISTS series_features (series_id INTEGER NOT NULL, feature_id INTEGER NOT NULL, "
                 "PRIMARY KEY (series_id, feature_id))")
    conn.execute("CREATE TABLE IF NOT EXISTS feature_suggestions (meeting_id INTEGER NOT NULL, feature_id INTEGER NOT NULL, "
                 "PRIMARY KEY (meeting_id, feature_id))")
    # a suggestion the user turned down is not made again for that meeting
    conn.execute("CREATE TABLE IF NOT EXISTS feature_declined (meeting_id INTEGER NOT NULL, feature_id INTEGER NOT NULL, "
                 "PRIMARY KEY (meeting_id, feature_id))")
    # the meetings and series of a feature (its card, its delete): the keys above start with the meeting or series
    conn.execute("CREATE INDEX IF NOT EXISTS meeting_features_feature ON meeting_features (feature_id)")
    conn.execute("CREATE INDEX IF NOT EXISTS series_features_feature ON series_features (feature_id)")


_READY_AT: List[int] = []  # database.schema_epoch when the tables were made: they were made before every reading


def _conn():
    from app import database

    conn = get_connection()
    if not (_READY_AT and _READY_AT[0] == database.schema_epoch):
        _init(conn)
        conn.commit()
        _READY_AT[:] = [database.schema_epoch]
    return conn


# Direction overrides and other invisible characters: a name that reads differently from what it is
_INVISIBLE = re.compile("[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]")


def _clean(name: str) -> str:
    return re.sub(r"\s+", " ", _INVISIBLE.sub("", str(name or ""))).strip()[:NAME_MAX]


def _by_name(conn, name: str) -> Optional[Dict[str, Any]]:
    key = name.casefold()
    return next((dict(r) for r in conn.execute("SELECT id, name, color FROM features").fetchall() if r["name"].casefold() == key), None)


def list_features() -> List[Dict[str, Any]]:
    """Every feature with how many recordings are about it, by name."""
    with _db_lock:
        conn = _conn()
        rows = conn.execute(
            "SELECT f.id, f.name, f.color, f.description, f.keywords, f.terms, COUNT(m.id) AS count FROM features f "
            "LEFT JOIN meeting_features mf ON mf.feature_id = f.id LEFT JOIN meetings m ON m.id = mf.meeting_id "
            "GROUP BY f.id ORDER BY f.name COLLATE NOCASE").fetchall()
        conn.close()
    out = [dict(r) for r in rows]
    for i, f in enumerate(out):  # the page puts it into a style: a restored backup's table may hold anything
        if not re.fullmatch(r"#[0-9A-Fa-f]{6}", f.get("color") or ""):
            f["color"] = COLORS[i % len(COLORS)]
    return out


def create_feature(name: str, color: str = "") -> Dict[str, Any]:
    """A new feature; a name there is already (in any letter case) gives that one."""
    name = _clean(name)
    if not name:
        raise ValueError("Название фичи пустое")
    with _db_lock:
        conn = _conn()
        row = _by_name(conn, name)  # SQLite's lower() leaves Cyrillic as it is: compared here
        if row:
            conn.close()
            return row
        n = conn.execute("SELECT COUNT(*) FROM features").fetchone()[0]
        color = color if re.fullmatch(r"#[0-9A-Fa-f]{6}", color or "") else COLORS[n % len(COLORS)]
        cur = conn.execute("INSERT INTO features (name, color, created_at) VALUES (?, ?, ?)",
                           (name, color, datetime.now().strftime("%Y-%m-%d %H:%M:%S")))
        conn.commit()
        fid = int(cur.lastrowid)
        conn.close()
    return {"id": fid, "name": name, "color": color}


DESCRIPTION_MAX = 400
LIST_MAX = 400  # keywords: comma-separated
TERMS_MAX = 1200  # terms: about a hundred (400 characters held 40, the PC check of 0.8.7-beta.2)


def _clean_list(text: Optional[str], limit: int = LIST_MAX) -> str:
    """«возвраты, эквайринг ,payments» -> «возвраты, эквайринг, payments» (each once, in order)."""
    items: List[str] = []
    size = 0
    for x in re.split(r"[,;\n]", str(text or "")):  # split first: a line break separates too
        x = " ".join(_INVISIBLE.sub("", x).split())[:NAME_MAX]
        if not x or x.casefold() in {i.casefold() for i in items}:
            continue
        size += len(x) + (2 if items else 0)
        if size > limit:  # whole items only: a cut one would reach recognition and the glossary
            break
        items.append(x)
    return ", ".join(items)


def split_list(text: Optional[str]) -> List[str]:
    return [x.strip() for x in str(text or "").split(",") if x.strip()]


def update_feature(feature_id: int, name: Optional[str] = None, color: Optional[str] = None,
                   description: Optional[str] = None, keywords: Optional[str] = None, terms: Optional[str] = None) -> None:
    with _db_lock:
        conn = _conn()
        if name is not None:
            name = _clean(name)
            if not name:
                conn.close()
                raise ValueError("Название фичи пустое")
            other = _by_name(conn, name)
            if other and other["id"] != feature_id:
                conn.close()
                raise ValueError("Фича с таким названием уже есть")
            conn.execute("UPDATE features SET name = ? WHERE id = ?", (name, feature_id))
        if color is not None and re.fullmatch(r"#[0-9A-Fa-f]{6}", color):
            conn.execute("UPDATE features SET color = ? WHERE id = ?", (color, feature_id))
        if description is not None:
            text = " ".join(_INVISIBLE.sub("", description).split())[:DESCRIPTION_MAX]
            conn.execute("UPDATE features SET description = ? WHERE id = ?", (text, feature_id))
        if keywords is not None:
            conn.execute("UPDATE features SET keywords = ? WHERE id = ?", (_clean_list(keywords), feature_id))
        if terms is not None:
            conn.execute("UPDATE features SET terms = ? WHERE id = ?", (_clean_list(terms, TERMS_MAX), feature_id))
        conn.commit()
        conn.close()


def delete_feature(feature_id: int) -> None:
    """The feature and its tags go; the recordings and their tasks stay."""
    with _db_lock:
        conn = _conn()
        for table in ("meeting_features", "series_features", "feature_suggestions", "feature_declined"):
            conn.execute(f"DELETE FROM {table} WHERE feature_id = ?", (feature_id,))
        conn.execute("DELETE FROM features WHERE id = ?", (feature_id,))
        conn.commit()
        conn.close()


def _pairs(table: str, meeting_ids: Optional[Iterable[int]]):
    """(meeting_id, feature_id) rows of a table, of the given recordings only when they are few."""
    wanted = None if meeting_ids is None else sorted({int(i) for i in meeting_ids})
    with _db_lock:
        conn = _conn()
        if wanted is not None and len(wanted) <= 500:  # SQLite's limit on parameters
            rows = conn.execute(f"SELECT meeting_id, feature_id FROM {table} WHERE meeting_id IN ({','.join('?' * len(wanted))}) "
                                "ORDER BY rowid", wanted).fetchall() if wanted else []
        else:
            rows = conn.execute(f"SELECT meeting_id, feature_id FROM {table} ORDER BY rowid").fetchall()
        conn.close()
    return rows, (None if wanted is None else set(wanted))


def feature_map(meeting_ids: Optional[Iterable[int]] = None) -> Dict[int, List[int]]:
    """{meeting id: [feature ids]} of the given recordings (all of them when None), one query."""
    rows, wanted = _pairs("meeting_features", meeting_ids)
    out: Dict[int, List[int]] = {}
    for r in rows:
        if wanted is None or r["meeting_id"] in wanted:
            out.setdefault(r["meeting_id"], []).append(r["feature_id"])
    return out


def suggestion_map(meeting_ids: Optional[Iterable[int]] = None) -> Dict[int, List[int]]:
    rows, wanted = _pairs("feature_suggestions", meeting_ids)
    out: Dict[int, List[int]] = {}
    for r in rows:
        if wanted is None or r["meeting_id"] in wanted:
            out.setdefault(r["meeting_id"], []).append(r["feature_id"])
    return out


def set_meeting_features(meeting_id: int, feature_ids: List[int], for_series: bool = False) -> List[int]:
    """The features of a recording, as chosen (the earlier ones replaced). for_series: the same
    features for every new meeting of its series too. A suggestion is settled by the choice."""
    with _db_lock:
        conn = _conn()
        known = {r[0] for r in conn.execute("SELECT id FROM features").fetchall()}
        ids = [int(f) for f in dict.fromkeys(feature_ids) if int(f) in known]
        # one taken off is remembered as turned down: put on by its series or title, it is not put back by
        # the next processing of the recording; one chosen again is no longer turned down
        was = {r[0] for r in conn.execute("SELECT feature_id FROM meeting_features WHERE meeting_id = ?", (meeting_id,)).fetchall()}
        conn.executemany("INSERT OR IGNORE INTO feature_declined (meeting_id, feature_id) VALUES (?, ?)",
                         [(meeting_id, f) for f in was - set(ids)])
        conn.executemany("DELETE FROM feature_declined WHERE meeting_id = ? AND feature_id = ?", [(meeting_id, f) for f in ids])
        conn.execute("DELETE FROM meeting_features WHERE meeting_id = ?", (meeting_id,))
        conn.executemany("INSERT INTO meeting_features (meeting_id, feature_id) VALUES (?, ?)", [(meeting_id, f) for f in ids])
        # a suggestion of a feature now chosen is settled; the others stay to be answered
        conn.executemany("DELETE FROM feature_suggestions WHERE meeting_id = ? AND feature_id = ?", [(meeting_id, f) for f in ids])
        if for_series:
            row = conn.execute("SELECT series_id FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            if row and row["series_id"]:
                conn.execute("DELETE FROM series_features WHERE series_id = ?", (row["series_id"],))
                conn.executemany("INSERT INTO series_features (series_id, feature_id) VALUES (?, ?)",
                                 [(row["series_id"], f) for f in ids])
        conn.commit()
        conn.close()
    try:  # its Obsidian note goes to the feature's folder (app/obsidian.follow)
        from app import obsidian

        obsidian.follow(meeting_id)
    except Exception:
        pass
    return ids


def series_rule(series_id: Optional[int]) -> List[int]:
    if not series_id:
        return []
    with _db_lock:
        conn = _conn()
        rows = conn.execute("SELECT feature_id FROM series_features WHERE series_id = ?", (series_id,)).fetchall()
        conn.close()
    return [r[0] for r in rows]


def _declined(meeting_id: int) -> set:
    with _db_lock:
        conn = _conn()
        rows = conn.execute("SELECT feature_id FROM feature_declined WHERE meeting_id = ?", (meeting_id,)).fetchall()
        conn.close()
    return {r[0] for r in rows}


def series_features(m: Dict[str, Any]) -> List[int]:
    """The features of the series a meeting belongs to: the ones the user set for the series, else the
    ones of its latest earlier meeting that has any (asked by the user: a weekly meeting tagged once
    keeps its feature, with no question the next week)."""
    sid = m.get("series_id")
    if not sid:
        return []
    ids = series_rule(sid)
    if ids:
        return ids
    from app import series

    tags = feature_map()
    key = lambda r: (series._when(r), r["id"])  # noqa: E731 - recorded in the same second: the one added later
    earlier = sorted((r for r in series.series_meetings(int(sid)) if r["id"] != m["id"] and tags.get(r["id"])), key=key)
    before = [r for r in earlier if key(r) <= key(m)]  # only earlier ones: an old recording added later takes none
    return list(tags[before[-1]["id"]]) if before else []


def title_features(m: Dict[str, Any]) -> List[int]:
    """The features whose name or a keyword is in the meeting's title (a Teams meeting is often named
    after its feature: «Платежи: синк», «[Возвраты] демо»)."""
    title = str(m.get("title") or "")
    return [f["id"] for f in list_features()
            if any(_mentions(title, p) for p in [f["name"], *split_list(f.get("keywords"))])]


def apply_series_rule(meeting_id: int, by_title: Optional[bool] = None) -> List[int]:
    """A new meeting gets its features without a question, when it has none of its own: the ones of
    its series (series_features), and the ones its title names while «Предлагать фичу для новой записи»
    is on (by_title; None: as the setting says). One the user removed from this meeting is not put back."""
    m = get_meeting(meeting_id)
    if not m or feature_map([meeting_id]).get(meeting_id):
        return []
    if by_title is None:
        from app.database import get_all_settings

        by_title = (get_all_settings().get("feature_suggest") or "true").lower() == "true"
    no = _declined(meeting_id)
    ids = [f for f in dict.fromkeys(series_features(m) + (title_features(m) if by_title else [])) if f not in no]
    return set_meeting_features(meeting_id, ids) if ids else []


def decline_suggestion(meeting_id: int, feature_id: int) -> None:
    with _db_lock:
        conn = _conn()
        conn.execute("DELETE FROM feature_suggestions WHERE meeting_id = ? AND feature_id = ?", (meeting_id, feature_id))
        conn.execute("INSERT OR IGNORE INTO feature_declined (meeting_id, feature_id) VALUES (?, ?)", (meeting_id, feature_id))
        conn.commit()
        conn.close()


def accept_suggestion(meeting_id: int, feature_id: int) -> List[int]:
    ids = feature_map([meeting_id]).get(meeting_id, [])
    return set_meeting_features(meeting_id, ids + [feature_id])


def _mentions(text: str, phrase: str) -> bool:
    """The phrase as whole words of the text, any letter case («Платежи» in «Синк: платежи и возвраты»),
    in any of their forms: «Синк по платежам» is about «Платежи» too (_same_word)."""
    phrase = phrase.strip()
    if len(phrase) < 2:
        return False
    if re.search(r"(?<!\w)" + re.escape(phrase.casefold()) + r"(?!\w)", text.casefold()):
        return True
    if re.search(r"[^\w\s-]", phrase):  # «C++», «Q3/Q4»: as written only
        return False
    want, words = _words(phrase), _words(text)
    return bool(want) and any(all(_same_word(w, t) for w, t in zip(want, words[i:i + len(want)]))
                              for i in range(len(words) - len(want) + 1))


def _words(text: str) -> List[str]:
    return re.findall(r"\w+", text.casefold().replace("ё", "е"))


def _same_word(word: str, other: str) -> bool:
    """One word in another form (платежи / платежам / платежей, отчёты / отчётам, report / reports): a word
    of 5 letters or more and the other share all of it but an ending of up to 2 letters, the other's ending
    up to 3. Shorter words only as they are: «пла» is no «платежи», «план» no «планёрка»."""
    if word == other:
        return True
    if len(word) < 5:
        return False
    k = 0
    for a, b in zip(word, other):
        if a != b:
            break
        k += 1
    return k >= max(4, len(word) - 2) and len(other) - k <= 3


def suggest_by_title(meeting_id: int) -> List[int]:
    """The features the meeting's title names, kept as suggestions for ✓ / ✕ (apply_series_rule puts
    them on a new meeting at once). Not for a meeting that has features; one the user turned down
    for it is not suggested again."""
    m = get_meeting(meeting_id)
    if not m or feature_map([meeting_id]).get(meeting_id):
        return []
    return _keep_suggestions(meeting_id, title_features(m))


def _keep_suggestions(meeting_id: int, ids: List[int]) -> List[int]:
    with _db_lock:
        conn = _conn()
        if not conn.execute("SELECT 1 FROM meetings WHERE id = ?", (meeting_id,)).fetchone():
            conn.close()  # deleted while the model was asked (found in an audit)
            return []
        declined = {r[0] for r in conn.execute("SELECT feature_id FROM feature_declined WHERE meeting_id = ?", (meeting_id,)).fetchall()}
        ids = [f for f in ids if f not in declined]
        conn.execute("DELETE FROM feature_suggestions WHERE meeting_id = ?", (meeting_id,))
        conn.executemany("INSERT INTO feature_suggestions (meeting_id, feature_id) VALUES (?, ?)", [(meeting_id, f) for f in ids])
        conn.commit()
        conn.close()
    return ids


def describe(feature_ids: Iterable[int]) -> str:
    """What the given features are, for a model's request: name, description, keywords and terms."""
    by_id = {f["id"]: f for f in list_features()}
    lines = []
    for fid in feature_ids:
        f = by_id.get(int(fid))
        if not f:
            continue
        extra = [x for x in (f.get("description") or "",
                             ("ключевые слова: " + f["keywords"]) if f.get("keywords") else "",
                             ("термины: " + f["terms"]) if f.get("terms") else "") if x]
        lines.append(f"- {f['name']}" + (": " + "; ".join(extra) if extra else ""))
    return "\n".join(lines)


def note_for(meeting: Dict[str, Any]) -> str:
    """describe() of a recording's own features ('' when it has none)."""
    try:
        return describe(meeting.get("features") or [])
    except Exception:
        return ""


def all_terms() -> List[str]:
    """The terms of every feature (for recognition and the models' glossary)."""
    out: List[str] = []
    for f in list_features():
        for t in split_list(f.get("terms")):
            if t.casefold() not in {x.casefold() for x in out}:
                out.append(t)
    return out


_SUGGEST = (
    "Тебе дан список фич продукта и материалы встречи. Выбери из списка фичи, которым посвящена встреча: обычно "
    "одну, реже две-три. Только если о фиче на встрече действительно говорили по существу; не выбирай по одному "
    "упоминанию. Новых названий не придумывай. Ответ — только JSON-массив названий из списка, например "
    '["Платежи"]; если ни одна не подходит — [].'
)
SUGGEST_TEXT_CHARS = 12000


def parse_names(answer: str, features: List[Dict[str, Any]]) -> List[int]:
    """The ids of the features the model named (only names of the list, in any letter case)."""
    by_name = {f["name"].casefold(): f["id"] for f in features}
    m = re.search(r"\[[^\[\]]*\]", answer or "")
    try:
        names = json.loads(m.group(0)) if m else []
    except ValueError:
        names = []
    out = []
    for n in names if isinstance(names, list) else []:
        fid = by_name.get(str(n).strip().casefold())
        if fid and fid not in out:
            out.append(fid)
    return out[:3]


def suggest(meeting_id: int, model_name: Optional[str] = None) -> List[int]:
    """The analysis model's guess which existing features the meeting is about, kept as suggestions
    (shown with ✓ / ✕). Not for a meeting that has features, nor when there are none to choose from;
    a feature the user turned down for this meeting is not suggested again."""
    from app.llm import target
    from app.ollama_client import build_transcript_lines

    features = list_features()
    m = get_meeting(meeting_id)
    if not features or not m or feature_map([meeting_id]).get(meeting_id):
        return []
    sums = m.get("summaries") or {}
    body = "\n\n".join(x for x in (sums.get("tldr"), sums.get("protocol")) if (x or "").strip())
    if not body.strip():
        body = "\n".join(build_transcript_lines(m.get("segments") or [], m.get("speakers") or {}))
    text = (f"Название встречи: {m.get('title') or ''}\n\n" + (f"MFU:\n{m['mfu']}\n\n" if (m.get("mfu") or "").strip() else "")
            + body)[:SUGGEST_TEXT_CHARS]
    llm = target(model_name)
    listing = "Фичи:\n" + describe(f["id"] for f in features)  # with what each is about, when written
    ids = parse_names(llm.chat(_SUGGEST, listing + "\n\n" + text, short=True), features)
    return _keep_suggestions(meeting_id, ids)


# --- The page of a feature: its meetings, the decisions written in their summaries, its tasks ---
DECISIONS_PER_MEETING = 12


def decisions_of(summary_md: str) -> List[str]:
    """The points under a «Решения» / «Договорённости» / «Decisions» heading of a summary. Read as the analysis
    reads its sections (app/analysis_chain.section_points): a topic «### Решение проблемы с кэшем» of the
    discussion was taken for the decisions, and «## Решения / ### Бюджет / - Утвердили» gave none (found in an audit)."""
    from app.analysis_chain import section_points

    return section_points(str(summary_md or ""), "decisions")[:DECISIONS_PER_MEETING]


def overview(feature_id: int, today=None) -> Optional[Dict[str, Any]]:
    """Everything of one feature: its meetings (newest first) with the decisions of their summaries,
    and the tasks of those meetings; the card (asked by the user) adds the people met in them, the
    meetings and hours of each of the last WEEKS weeks, the hours in all. None when there is no such feature."""
    from app import commitments
    from app.speaker_refs import resolve_raw

    f = next((x for x in list_features() if x["id"] == int(feature_id)), None)
    if not f:
        return None
    with _db_lock:
        conn = _conn()
        rows = conn.execute(
            "SELECT m.id, m.title, m.recorded_at, m.created_at, m.duration, m.summaries_json, m.speakers_json FROM meetings m "
            "JOIN meeting_features mf ON mf.meeting_id = m.id WHERE mf.feature_id = ?", (int(feature_id),)).fetchall()
        conn.close()
    meetings = []
    for r in rows:
        sums = resolve_raw(r["summaries_json"], r["speakers_json"])  # the speakers by their current names
        meetings.append({"id": r["id"], "title": r["title"] or "", "date": str(r["recorded_at"] or r["created_at"] or "")[:16],
                         "duration": r["duration"] or 0, "tldr": str(sums.get("tldr") or "")[:400],
                         "decisions": decisions_of(sums.get("protocol") or "")})
    meetings.sort(key=lambda m: m["date"], reverse=True)
    tasks = commitments.for_meetings([m["id"] for m in meetings]) if meetings else []
    return {"feature": f, "meetings": meetings, "tasks": tasks, **_card(rows, meetings, today),
            "next": next_meeting(f, [m["id"] for m in meetings]), "week": _week(meetings, tasks, today)}


def _week(meetings: List[Dict[str, Any]], tasks: List[Dict[str, Any]], today=None) -> Dict[str, int]:
    """What changed in the last 7 days: decisions of the meetings recorded then, tasks made and done then."""
    from datetime import date, timedelta

    since = ((today or date.today()) - timedelta(days=6)).isoformat()
    return {"decisions": sum(len(m["decisions"]) for m in meetings if m["date"][:10] >= since),
            "tasks_new": sum(1 for t in tasks if str(t.get("created_at") or "")[:10] >= since),
            "tasks_done": sum(1 for t in tasks if t.get("status") == "done" and str(t.get("done_at") or "")[:10] >= since)}


def next_meeting(f: Dict[str, Any], meeting_ids: List[int]) -> Optional[Dict[str, Any]]:
    """The feature's next calendar meeting within two weeks: its title names the feature (its name or a
    keyword), or it continues a series whose recordings are the feature's. None without a calendar."""
    try:
        from app import calendar_ics, series
        from app.database import get_all_settings, list_meetings

        if not (get_all_settings().get("calendar_ics") or "").strip():
            return None
        ours = set(meeting_ids)
        done = [r for r in list_meetings() if r.get("status") == "completed"]
        series_ids = {r.get("series_id") for r in done if r["id"] in ours and r.get("series_id")}
        phrases = [f["name"], *split_list(f.get("keywords"))]
        for e in calendar_ics.upcoming(hours=24 * 14, limit=60):
            if any(_mentions(e["title"], p) for p in phrases) or \
                    (series_ids and series.match_event(e["title"], [], done).get("series_id") in series_ids):
                return e
    except Exception:
        return None
    return None


WEEKS = 12


def _card(rows, meetings: List[Dict[str, Any]], today=None) -> Dict[str, Any]:
    """The people met in the feature's meetings (most first; not the user), each of the last WEEKS weeks
    (from Monday: meetings and hours), the hours in all and the last meeting's date."""
    from datetime import date, timedelta

    from app.database import _loads_dict
    from app.people import _rows, canonical, my_names
    from app.voice_profiles import is_default_name

    today = today or date.today()
    week0 = today - timedelta(days=today.weekday())
    weeks = [{"start": (week0 - timedelta(days=7 * k)).isoformat(), "meetings": 0, "hours": 0.0} for k in range(WEEKS - 1, -1, -1)]
    try:
        directory = _rows()
    except Exception:
        directory = []
    me = set(my_names())
    met: Dict[str, Dict[str, Any]] = {}
    speakers = {r["id"]: r["speakers_json"] for r in rows}
    for m in meetings:
        try:
            day = date.fromisoformat(m["date"][:10])
        except ValueError:
            day = None
        if day:
            for w in weeks:
                a = date.fromisoformat(w["start"])
                if a <= day < a + timedelta(days=7):
                    w["meetings"] += 1
                    w["hours"] = round(w["hours"] + float(m["duration"] or 0) / 3600, 2)
        seen = set()
        for sp in _loads_dict(speakers.get(m["id"])).values():
            n = (sp or {}).get("name") if isinstance(sp, dict) else ""
            if not n or is_default_name(n):
                continue
            n = canonical(n, directory)
            if n.lower() in seen or n.lower() in me:
                continue
            seen.add(n.lower())
            e = met.setdefault(n.lower(), {"name": n, "color": (sp or {}).get("color") or "", "meetings": 0, "last": ""})
            e["meetings"] += 1
            e["last"] = max(e["last"], m["date"][:10])
    people = sorted(met.values(), key=lambda x: (-x["meetings"], x["name"].lower()))[:12]
    return {"people": people, "weeks": weeks, "hours": round(sum(float(m["duration"] or 0) for m in meetings) / 3600, 1),
            "last": meetings[0]["date"][:10] if meetings else ""}
