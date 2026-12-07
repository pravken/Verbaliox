"""Series, voices, segment edits, summaries, promises, notes and templates."""

import math
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional
from fastapi import File, HTTPException, UploadFile
from pydantic import BaseModel
from app.database import edit_meeting, get_meeting, update_meeting_fields
from app.ollama_client import generate_meeting_summary
from app.text_utils import realign_words
from app.api import in_queue

from fastapi import APIRouter

from app.main import (  # noqa: E402 - shared helpers live in app/main.py
    _ensure_not_processing, _ensure_not_transcribing, _pick_export_path, _remember_export, api_get_meeting,
)

router = APIRouter()


def _cancelled(meeting_id: int) -> bool:
    """«Отменить» in the queue broke the model's request off: the job ends as cancelled, not as an error."""
    from app.transcriber import _cancel_wanted

    return _cancel_wanted(meeting_id)

# --- Series of recurring meetings (app/series.py) ---
@router.get("/api/series")
def api_list_series() -> List[Dict[str, Any]]:
    from app.series import list_series

    return list_series()

class SeriesAssignPayload(BaseModel):
    series_id: Optional[int] = None  # None: out of any series
    new_name: Optional[str] = None   # a new series with this name

@router.patch("/api/meetings/{meeting_id}/series")
def api_meeting_series(meeting_id: int, payload: SeriesAssignPayload) -> Dict[str, Any]:
    from app.series import create_series

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    sid = create_series(payload.new_name) if payload.new_name else payload.series_id
    update_meeting_fields(meeting_id, series_id=sid)
    from app.features import apply_series_rule

    apply_series_rule(meeting_id)  # the features the series is about, when the meeting has none
    return api_get_meeting(meeting_id)

# --- Features (app/features.py): a tag across the library; a meeting's tasks belong to its features ---
class FeaturePayload(BaseModel):
    name: Optional[str] = None
    color: Optional[str] = None
    description: Optional[str] = None  # Словарь → Фичи: what it is about, for the models
    keywords: Optional[str] = None     # words of a meeting's title, comma-separated
    terms: Optional[str] = None        # names to write right: recognition and the models' glossary

@router.get("/api/features")
def api_features() -> List[Dict[str, Any]]:
    from app.features import list_features

    return list_features()

@router.post("/api/features")
def api_create_feature(payload: FeaturePayload) -> Dict[str, Any]:
    from app.features import create_feature

    try:
        return create_feature(payload.name or "", payload.color or "")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.get("/api/features/{feature_id}")
def api_feature_page(feature_id: int) -> Dict[str, Any]:
    """The page of a feature: its meetings with their decisions, and their tasks."""
    from app.features import overview

    data = overview(feature_id)
    if data is None:
        raise HTTPException(status_code=404, detail="Фича не найдена")
    return data

@router.patch("/api/features/{feature_id}")
def api_update_feature(feature_id: int, payload: FeaturePayload) -> List[Dict[str, Any]]:
    from app.features import list_features, update_feature

    if feature_id not in {f["id"] for f in list_features()}:
        raise HTTPException(status_code=404, detail="Фича не найдена")
    try:
        update_feature(feature_id, payload.name, payload.color, payload.description, payload.keywords, payload.terms)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    from app import vocab

    vocab.invalidate()  # its terms join recognition at once
    return list_features()

@router.delete("/api/features/{feature_id}")
def api_delete_feature(feature_id: int) -> List[Dict[str, Any]]:
    from app.features import delete_feature, list_features

    if feature_id not in {f["id"] for f in list_features()}:
        raise HTTPException(status_code=404, detail="Фича не найдена")
    delete_feature(feature_id)
    from app import vocab

    vocab.invalidate()
    return list_features()

class MeetingFeaturesPayload(BaseModel):
    ids: List[int] = []
    for_series: bool = False  # the same features for every new meeting of its series

@router.put("/api/meetings/{meeting_id}/features")
def api_meeting_features(meeting_id: int, payload: MeetingFeaturesPayload) -> Dict[str, Any]:
    from app.features import set_meeting_features

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    set_meeting_features(meeting_id, payload.ids, payload.for_series)
    try:  # the note in Obsidian follows: another feature's folder, {feature} in its name, its tags
        from app.obsidian import refresh_if_exported

        refresh_if_exported(meeting_id)
    except Exception:
        traceback.print_exc()
    m = get_meeting(meeting_id) or {}
    return {"features": m.get("features", []), "feature_suggestions": m.get("feature_suggestions", [])}

@router.post("/api/meetings/{meeting_id}/feature-suggestions/{feature_id}")
def api_accept_feature(meeting_id: int, feature_id: int) -> Dict[str, Any]:
    from app.features import accept_suggestion, list_features

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    if feature_id not in {f['id'] for f in list_features()}:
        raise HTTPException(status_code=404, detail="Фича не найдена")

    accept_suggestion(meeting_id, feature_id)
    m = get_meeting(meeting_id) or {}
    return {"features": m.get("features", []), "feature_suggestions": m.get("feature_suggestions", [])}

@router.delete("/api/meetings/{meeting_id}/feature-suggestions/{feature_id}")
def api_decline_feature(meeting_id: int, feature_id: int) -> Dict[str, Any]:
    from app.features import decline_suggestion, list_features

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    if feature_id not in {f['id'] for f in list_features()}:
        raise HTTPException(status_code=404, detail="Фича не найдена")

    decline_suggestion(meeting_id, feature_id)
    m = get_meeting(meeting_id) or {}
    return {"features": m.get("features", []), "feature_suggestions": m.get("feature_suggestions", [])}

class SeriesRenamePayload(BaseModel):
    name: str

@router.patch("/api/series/{series_id}")
def api_rename_series(series_id: int, payload: SeriesRenamePayload) -> Dict[str, Any]:
    from app.series import rename_series

    rename_series(series_id, payload.name)
    return {"ok": True}

class SinceLastPayload(BaseModel):
    lang: Optional[str] = None  # none: the language of the recording's analysis (app/analysis_lang.py)
    model: Optional[str] = None

@router.post("/api/meetings/{meeting_id}/since-last")
def api_since_last(meeting_id: int, payload: SinceLastPayload) -> Dict[str, Any]:
    """"Since last time": the previous meeting's tasks checked against this one."""
    from app.series import since_last_time

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    lang = _analysis_lang(meeting_id, m, payload.lang)

    def work(stage):
        stage("Анализ: с прошлой встречи...")
        try:
            return since_last_time(meeting_id, payload.model or None, lang)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            if _cancelled(meeting_id):
                raise
            raise HTTPException(status_code=503, detail=str(e)[:300])

    md = in_queue(meeting_id, work)
    from app.database import merge_summaries

    sums = merge_summaries(meeting_id, {"since_last": md})
    from app.obsidian import refresh_if_exported

    refresh_if_exported(meeting_id)
    return {"summaries": sums}

class BriefPayload(BaseModel):
    series_id: Optional[int] = None
    person: Optional[str] = None
    lang: str = "ru"
    model: Optional[str] = None

@router.post("/api/library/brief")
def api_library_brief(payload: BriefPayload) -> Dict[str, Any]:
    """A brief before the next meeting of a series or with a person (app/series.py)."""
    from app.series import brief

    try:
        return brief(payload.series_id, payload.person, payload.model, payload.lang)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=503, detail=str(e)[:300])

class DigestPayload(BaseModel):
    folder_id: Optional[int] = None  # a folder with its subfolders; None: the whole library
    days: Optional[int] = None       # only what was recorded in the last days
    lang: str = "ru"
    model: Optional[str] = None

@router.post("/api/library/digest")
def api_library_digest(payload: DigestPayload) -> Dict[str, Any]:
    """A digest of a folder or of a period (app/digest.py)."""
    from app.database import get_folder
    from app.digest import make_digest

    if payload.folder_id is not None and not get_folder(payload.folder_id):
        raise HTTPException(status_code=404, detail="Папка не найдена")
    try:
        return make_digest(payload.folder_id, payload.days, answer_lang=payload.lang, model_name=payload.model)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))

@router.get("/api/people")
def api_people() -> List[Dict[str, Any]]:
    """Named speakers across the library and the recordings they speak in (app/voice_profiles.py)."""
    from app.voice_profiles import people

    return people()

# --- The people directory ("Все люди", app/people.py) and the speakers of one recording ---
class PersonPayload(BaseModel):
    name: str
    kind: str = "person"

class PersonUpdatePayload(BaseModel):
    name: str
    new_name: Optional[str] = None
    role: Optional[str] = None
    kind: Optional[str] = None
    is_me: Optional[bool] = None

class PeopleMergePayload(BaseModel):
    names: List[str]

@router.get("/api/people/directory")
def api_people_directory() -> List[Dict[str, Any]]:
    from app.people import directory

    return directory()

@router.post("/api/meetings/{meeting_id}/analysis/expand-names")
def api_expand_names(meeting_id: int) -> Dict[str, Any]:
    """The contacts' short spellings in the analysis of a recording written out as their full names (after
    one was confirmed as a contact's variant on the page)."""
    from app.database import get_meeting, merge_summaries
    from app.people import expand_names

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    changed = {}
    for key, value in (m.get("summaries") or {}).items():
        if key != "error" and isinstance(value, str) and value.strip():
            new = expand_names(value)
            if new != value:
                changed[key] = new
    sums = merge_summaries(meeting_id, changed) if changed else (m.get("summaries") or {})
    return {"summaries": sums, "changed": sorted(changed)}

class AnalysisPersonPayload(BaseModel):
    old: str
    new: str

@router.post("/api/meetings/{meeting_id}/analysis/rename-person")
def api_analysis_rename_person(meeting_id: int, payload: AnalysisPersonPayload) -> Dict[str, Any]:
    """A person the analysis named is someone else (asked by the user: a contribution was put under a wrong
    surname): every mention in this recording's analysis and its tasks take the other person."""
    from app import commitments
    from app.database import get_meeting
    from app.people import rename_in_analysis

    old, new = payload.old.strip()[:120], payload.new.strip()[:120]
    if not old or not new:
        raise HTTPException(status_code=400, detail="Укажите, кого на кого заменить")
    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    changed = rename_in_analysis(meeting_id, old, new)
    tasks = commitments.rename_person(meeting_id, old, new)
    return {"summaries": (get_meeting(meeting_id) or {}).get("summaries") or {}, "changed": changed, "tasks": tasks}

@router.get("/api/people/card")
def api_people_card(name: str) -> Dict[str, Any]:
    from app.people import card

    data = card(name)
    if data is None:
        raise HTTPException(status_code=404, detail="Такого человека нет в контактах")
    return data

@router.post("/api/people/directory")
def api_people_add(payload: PersonPayload) -> Dict[str, Any]:
    from app.people import add

    try:
        return add(payload.name, payload.kind)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

@router.patch("/api/people/directory")
def api_people_update(payload: PersonUpdatePayload) -> Dict[str, Any]:
    from app.people import update

    try:
        person = update(payload.name, role=payload.role, kind=payload.kind, is_me=payload.is_me, new_name=payload.new_name)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if payload.new_name and person["name"].lower() != payload.name.strip().lower():
        from app.people import rename_everywhere

        rename_everywhere(payload.name, person["name"])  # the analyses and tasks that named them follow
    return person

@router.post("/api/people/merge")
def api_people_merge(payload: PeopleMergePayload) -> Dict[str, Any]:
    from app.people import merge

    try:
        return merge(payload.names)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

class PersonPhotoPayload(BaseModel):
    name: str
    data: str  # base64 of a JPEG or PNG (the page makes a 256 px square)

@router.get("/api/people/photos")
def api_people_photos() -> Dict[str, int]:
    """Names (lower case, variants too) with a photo → its version, for the page's cache."""
    from app.people import photos

    return photos()

@router.get("/api/people/photo")
def api_people_photo(name: str):
    from fastapi.responses import Response

    from app.people import photo_kind, photo_path

    path = photo_path(name)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Фото не найдено")
    data = path.read_bytes()
    return Response(content=data, media_type=photo_kind(data) or "application/octet-stream",
                    headers={"Cache-Control": "private, max-age=31536000"})  # the page adds ?v= when it changes

@router.put("/api/people/photo")
def api_people_set_photo(payload: PersonPhotoPayload) -> Dict[str, int]:
    from app.people import photos, set_photo

    try:
        set_photo(payload.name, payload.data)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return photos()

@router.delete("/api/people/photo")
def api_people_remove_photo(name: str) -> Dict[str, int]:
    from app.people import photos, remove_photo

    remove_photo(name)
    return photos()

@router.get("/api/meetings/{meeting_id}/people")
def api_meeting_people(meeting_id: int) -> Dict[str, Any]:
    """For the speakers of a recording: the calendar's invited people, who is mentioned in the text,
    the names of the directory (suggestions for a name), «Кто был на встрече» and the voices left to match."""
    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return _meeting_people(m)


def _meeting_people(m: Dict[str, Any]) -> Dict[str, Any]:
    from app.people import _rows, calendar_attendees, directory, meeting_attendees, mentions, voice_matching
    from app.transcriber import is_transcribing

    people = directory()
    attendees, saved = meeting_attendees(m)
    # Every invited person, also one a speaker already took: one person split into two speakers is
    # named the same and then merged (the page marks the names already in the recording)
    return {
        "calendar": calendar_attendees(m),
        "mentions": mentions(m, people),
        "names": [{"name": p["name"], "kind": p["kind"], "role": p["role"], "is_me": p["is_me"]} for p in people],
        "attendees": attendees,
        "attendees_saved": saved,
        # while it is recognized the voices are not split yet: there is nothing to match
        "transcribing": is_transcribing(m["id"]),
        "matching": voice_matching(m, attendees, _rows()),
    }


class AttendeesPayload(BaseModel):
    names: List[str]


@router.put("/api/meetings/{meeting_id}/attendees")
def api_set_attendees(meeting_id: int, payload: AttendeesPayload) -> Dict[str, Any]:
    """«Кто был на встрече»: kept also while the recording is recognized (asked by the user: the speakers could
    not be named then). It changes neither the text nor the speakers, so a job's result does not overwrite it."""
    import json

    from app.people import clean_attendees

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    names = clean_attendees(payload.names)
    update_meeting_fields(meeting_id, attendees_json=json.dumps(names, ensure_ascii=False))
    m = get_meeting(meeting_id)
    if not m:  # deleted meanwhile
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return _meeting_people(m)

class SpeakerMergePayload(BaseModel):
    source: str
    target: str

class SpeakerSplitPayload(BaseModel):
    speaker_id: str
    positions: List[int]
    new_name: str = ""

class SpeakerMetaPayload(BaseModel):
    speaker_id: str
    role: Optional[str] = None
    is_me: Optional[bool] = None

def _speaker_edit(meeting_id: int, run) -> Dict[str, Any]:
    _ensure_not_transcribing(meeting_id)
    try:
        m = run()
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if m is None:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return m

@router.post("/api/meetings/{meeting_id}/speakers/merge")
def api_merge_speakers(meeting_id: int, payload: SpeakerMergePayload) -> Dict[str, Any]:
    from app.people import merge_speakers

    before = (get_meeting(meeting_id) or {}).get("speakers") or {}
    names = [str((before.get(k) or {}).get("name") or "") for k in (payload.source, payload.target)]
    m = _speaker_edit(meeting_id, lambda: merge_speakers(meeting_id, payload.source, payload.target))
    if all(names):
        from app import commitments

        commitments.rename_person(meeting_id, names[0], names[1])  # the tasks of the merged one go with it
    return m

@router.post("/api/meetings/{meeting_id}/speakers/split")
def api_split_speaker(meeting_id: int, payload: SpeakerSplitPayload) -> Dict[str, Any]:
    from app.people import split_speaker

    return _speaker_edit(meeting_id, lambda: split_speaker(meeting_id, payload.speaker_id, payload.positions, payload.new_name))

class SpeakerResplitPayload(BaseModel):
    num_speakers: int = 0  # 0: the voices decide; else the most there are


@router.post("/api/meetings/{meeting_id}/speakers/resplit")
def api_resplit_speakers(meeting_id: int, payload: SpeakerResplitPayload) -> Dict[str, Any]:
    """The participants split by voices again, in the background: the text is not recognized again."""
    from app.transcriber import enqueue_resplit_job

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_processing(meeting_id)
    if not m.get("segments"):
        raise HTTPException(status_code=400, detail="Нет расшифровки, которую можно разделить по голосам")
    if m.get("transcript_model") == "teams":
        raise HTTPException(status_code=400, detail="В версии из субтитров Teams участники взяты из субтитров: выберите расшифровку модели")
    n = payload.num_speakers if 0 <= payload.num_speakers <= 20 else 0
    update_meeting_fields(meeting_id, num_speakers_hint=n)
    if not enqueue_resplit_job(meeting_id, n):
        raise HTTPException(status_code=409, detail="Запись уже обрабатывается. Дождитесь окончания или отмените обработку.")
    return get_meeting(meeting_id)

@router.patch("/api/meetings/{meeting_id}/speakers/meta")
def api_speaker_meta(meeting_id: int, payload: SpeakerMetaPayload) -> Dict[str, Any]:
    from app.people import set_speaker_meta

    return _speaker_edit(meeting_id, lambda: set_speaker_meta(meeting_id, payload.speaker_id, payload.role, payload.is_me))

@router.post("/api/voice-profiles/apply-all")
def api_voice_profiles_apply_all() -> Dict[str, Any]:
    from app.voice_profiles import apply_to_library

    result = apply_to_library()
    if result["meetings"]:
        from app import events

        events.publish({"type": "list"})
    return result

@router.get("/api/voice-profiles")
def api_voice_profiles() -> Dict[str, Any]:
    from app.voice_profiles import enabled, list_profiles

    return {"enabled": enabled(), "profiles": list_profiles()}

@router.delete("/api/voice-profiles/{profile_id}")
def api_delete_voice_profile(profile_id: int) -> Dict[str, Any]:
    from app.voice_profiles import delete_profile, enabled, list_profiles

    if not delete_profile(profile_id):
        raise HTTPException(status_code=404, detail="Голосовой профиль не найден")
    return {"enabled": enabled(), "profiles": list_profiles()}

class SegmentUpdatePayload(BaseModel):
    text: Optional[str] = None
    speaker: Optional[str] = None

@router.patch("/api/meetings/{meeting_id}/segments/{segment_id}")
def api_update_segment(
    meeting_id: int, segment_id: int, payload: SegmentUpdatePayload
) -> Dict[str, Any]:
    _ensure_not_transcribing(meeting_id)
    if payload.text is not None and not payload.text.strip():
        raise HTTPException(status_code=400, detail="Текст реплики не может быть пустым")

    def change(m: Dict[str, Any]) -> tuple:
        if payload.speaker is not None and payload.speaker not in (m.get("speakers") or {}):
            raise HTTPException(status_code=400, detail="Неизвестный участник")
        seg = next((s for s in m.get("segments") or [] if int(s.get("id", -1)) == segment_id), None)
        if seg is None:
            raise HTTPException(status_code=404, detail="Реплика не найдена")
        if payload.text is not None:
            new_text = payload.text.strip()
            if new_text != (seg.get("text") or "").strip():
                # The player renders words, so they must follow the edited text
                seg["words"] = realign_words(
                    seg.get("words") or [],
                    new_text,
                    float(seg.get("start", 0.0)),
                    float(seg.get("end", 0.0)),
                )
                seg["text"] = new_text
        if payload.speaker is not None:
            seg["speaker"] = payload.speaker
        return ("segments",)

    m = edit_meeting(meeting_id, change)
    if m is None:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return m

class AlternativePayload(BaseModel):
    word: int
    text: str


@router.post("/api/meetings/{meeting_id}/segments/{segment_id}/alternative")
def api_choose_alternative(meeting_id: int, segment_id: int, payload: AlternativePayload) -> Dict[str, Any]:
    """A disputed word of a merged transcript: another model's variant (app/transcript_merge.py)."""
    from app.transcript_merge import choose_alternative

    _ensure_not_transcribing(meeting_id)

    def change(m: Dict[str, Any]) -> tuple:
        seg = next((s for s in m.get("segments") or [] if int(s.get("id", -1)) == segment_id), None)
        if seg is None:
            raise HTTPException(status_code=404, detail="Реплика не найдена")
        try:
            choose_alternative(seg, payload.word, payload.text)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        if not seg["text"]:
            raise HTTPException(status_code=400, detail="Текст реплики не может быть пустым")
        return ("segments",)

    m = edit_meeting(meeting_id, change)
    if m is None:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return m


@router.post("/api/meetings/{meeting_id}/segments/{segment_id}/merge")
def api_merge_segment(meeting_id: int, segment_id: int) -> Dict[str, Any]:
    from app.database import merge_segment_with_previous

    _ensure_not_transcribing(meeting_id)

    updated = merge_segment_with_previous(meeting_id, segment_id)
    if not updated:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return updated

class UnmergePayload(BaseModel):
    first: Dict[str, Any]
    second: Dict[str, Any]


@router.post("/api/meetings/{meeting_id}/segments/{segment_id}/unmerge")
def api_unmerge_segment(meeting_id: int, segment_id: int, payload: UnmergePayload) -> Dict[str, Any]:
    """«Отменить» after «Объединить»: the merged line (segment_id, the earlier of the two) goes back to the
    two lines it was made of — only while it is still exactly their join, so a later edit is not undone."""
    _ensure_not_transcribing(meeting_id)
    keys = ("start", "end", "text", "speaker", "words", "lang")

    def num(v: Any) -> float:  # "abc" raised (HTTP 500), NaN was stored and broke every later answer
        try:
            x = float(v)
        except (TypeError, ValueError):
            x = float("nan")
        if not math.isfinite(x) or x < 0:
            raise HTTPException(status_code=400, detail="Число вне допустимого диапазона")
        return x

    def clean(seg: Dict[str, Any]) -> Dict[str, Any]:
        out = {k: seg[k] for k in keys if k in seg}
        out["start"], out["end"] = num(out.get("start", 0.0)), num(out.get("end", 0.0))
        out["text"] = str(out.get("text") or "").strip()
        if not isinstance(out.get("words"), list):
            out["words"] = []
        return out

    first, second = clean(payload.first), clean(payload.second)

    def change(m: Dict[str, Any]) -> tuple:
        segments = m.get("segments") or []
        idx = next((i for i, s in enumerate(segments) if int(s.get("id", -1)) == segment_id), -1)
        if idx < 0:
            raise HTTPException(status_code=404, detail="Реплика не найдена")
        merged = segments[idx]
        if (merged.get("text") or "").strip() != f"{first['text']} {second['text']}".strip():
            raise HTTPException(status_code=409, detail="Реплику уже изменили — объединение не отменить")
        speaker = merged.get("speaker")
        segments[idx:idx + 1] = [{**merged, **first, "speaker": first.get("speaker", speaker)},
                                 {**merged, **second, "speaker": second.get("speaker", speaker)}]
        for i, s in enumerate(segments):
            s["id"] = i + 1
        m["segments"] = segments
        return ("segments",)

    m = edit_meeting(meeting_id, change)
    if m is None:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return m


@router.post("/api/meetings/{meeting_id}/clean-fillers")
def api_clean_fillers(meeting_id: int) -> Dict[str, Any]:
    from app.transcriber import clean_meeting_transcript

    _ensure_not_transcribing(meeting_id)
    try:
        return clean_meeting_transcript(meeting_id)
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))

@router.get("/api/meetings/{meeting_id}/analytics")
def api_meeting_analytics(meeting_id: int) -> Dict[str, Any]:
    from app.analytics import conversation_analytics

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return conversation_analytics(m)

@router.get("/api/meetings/{meeting_id}/fillers")
def api_filler_stats(meeting_id: int) -> Dict[str, Any]:
    from app.database import filler_stats

    return filler_stats(meeting_id)

@router.post("/api/meetings/{meeting_id}/restore-segments")
def api_restore_segments(meeting_id: int) -> Dict[str, Any]:
    """Undoes the last filler cleanup (automatic or manual) for this recording."""
    from app.database import restore_segments_backup

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    _ensure_not_transcribing(meeting_id)
    if not restore_segments_backup(meeting_id):
        raise HTTPException(status_code=400, detail="Нет сохранённой версии для восстановления")
    return get_meeting(meeting_id)

# --- AI Summary & Custom Q&A via Ollama ---
@router.post("/api/meetings/{meeting_id}/remove-media")
def api_remove_media(meeting_id: int) -> Dict[str, Any]:
    """Deletes the sound of a recording, keeps the transcript and the analysis."""
    from app.database import remove_media

    _ensure_not_processing(meeting_id)
    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    remove_media(meeting_id)
    return get_meeting(meeting_id)

@router.delete("/api/meetings/{meeting_id}/summaries")
def api_delete_summary(meeting_id: int, key: str) -> Dict[str, Any]:
    """One analysis of a recording (a tab of Analysis: overview, tasks, chapters, a template...)."""
    from app.database import merge_summaries
    from app.obsidian import refresh_if_exported

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    merge_summaries(meeting_id, {}, remove=(key,))
    refresh_if_exported(meeting_id)
    return get_meeting(meeting_id)

class SummaryTextPayload(BaseModel):
    text: str
    base: Optional[str] = None  # the text the editor opened with: a section changed meanwhile is not overwritten

@router.put("/api/meetings/{meeting_id}/summaries/{key}")
def api_edit_summary(meeting_id: int, key: str, payload: SummaryTextPayload) -> Dict[str, Any]:
    """A section of the analysis edited by hand. Returns the summaries and the words the edit replaced,
    which the page offers for the dictionary."""
    from app.analysis_edits import word_changes
    from app.obsidian import refresh_if_exported

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    if key == "error":
        raise HTTPException(status_code=400, detail="Этот раздел не правится")
    old = (m.get("summaries") or {}).get(key)
    if not isinstance(old, str) or not old.strip():
        raise HTTPException(status_code=404, detail="Раздел ещё не создан")
    text = payload.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Пустой текст: чтобы убрать раздел, удалите его")
    from app.database import change_summaries

    stale = {"yes": False}

    def change(current: Dict[str, Any]) -> Dict[str, Any]:
        # «Пересоздать» or a task found meanwhile changed the section: the edit would overwrite it (an audit)
        if payload.base is not None and (current.get(key) or "").strip() != payload.base.strip():
            stale["yes"] = True
            return {}
        return {key: text}

    summaries = change_summaries(meeting_id, change)
    if stale["yes"]:
        raise HTTPException(status_code=409, detail="Раздел изменился, пока вы его правили: откройте его заново")
    refresh_if_exported(meeting_id)
    suggest = word_changes(old, text)
    try:  # kept for «Словарь → Предложено из записей» until learned or hidden
        from app.dictionary_page import remember

        remember(meeting_id, suggest)
    except Exception:
        pass
    return {"summaries": summaries, "suggest": suggest}

class SummaryFixPayload(BaseModel):
    wrong: str
    right: str
    key: Optional[str] = None  # one section; None: every section of the recording
    learn: bool = True  # the right spelling goes to the dictionary with the wrong one as its variant

@router.post("/api/meetings/{meeting_id}/summaries/fix")
def api_fix_summary_word(meeting_id: int, payload: SummaryFixPayload) -> Dict[str, Any]:
    """A word or term written wrong in the analysis, put right in every section (or one)."""
    from app.analysis_edits import PHRASE_MAX_WORDS, learn, replace_in_summaries
    from app.obsidian import refresh_if_exported

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    wrong, right = " ".join(payload.wrong.split()), " ".join(payload.right.split())
    if not wrong or not right:
        raise HTTPException(status_code=400, detail="Укажите, что и на что исправить")
    from app.database import change_summaries

    counted = {"n": 0}

    def change(current: Dict[str, Any]) -> Dict[str, Any]:  # on the summaries as they are now, under the lock
        updates, counted["n"] = replace_in_summaries(current, wrong, right, [payload.key] if payload.key else None)
        return updates

    summaries = change_summaries(meeting_id, change)
    count = counted["n"]
    changed = count > 0
    if changed:
        refresh_if_exported(meeting_id)
    learned: List[str] = []
    if payload.learn and len(wrong.split()) <= PHRASE_MAX_WORDS and len(right.split()) <= PHRASE_MAX_WORDS:
        learned = learn([{"wrong": wrong, "right": right}])
    return {"summaries": summaries, "replaced": count, "learned": learned}

@router.get("/api/meetings/{meeting_id}/analysis/suspects")
def api_analysis_suspects(meeting_id: int) -> Dict[str, Any]:
    """The words of the analysis the recognition was not sure of (underlined on the page)."""
    from app.analysis_edits import suspects

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return {"words": suspects(m)}

@router.post("/api/meetings/{meeting_id}/analysis/check")
def api_analysis_check(meeting_id: int) -> Dict[str, Any]:
    """A model reads the analysis for words heard wrong: suggestions, nothing is changed."""
    from app.analysis_edits import check_with_model

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    def work(stage):
        stage("Проверка анализа...")
        try:
            return {"suggestions": check_with_model(get_meeting(meeting_id) or m)}
        except Exception as e:
            if _cancelled(meeting_id):
                raise
            raise HTTPException(status_code=400, detail=str(e))

    return in_queue(meeting_id, work, "check")

class DictionaryLearnPayload(BaseModel):
    pairs: List[Dict[str, Any]] = []  # {"wrong", "right"} (and "sure" as the edit gave it)

@router.post("/api/dictionary/learn")
def api_dictionary_learn(payload: DictionaryLearnPayload) -> Dict[str, Any]:
    """Corrections made by hand: each right spelling becomes a term with the wrong one as its variant."""
    from app.analysis_edits import learn

    return {"learned": learn(payload.pairs[:50])}

@router.delete("/api/meetings/{meeting_id}/commitments")
def api_delete_meeting_commitments(meeting_id: int) -> Dict[str, Any]:
    from app import commitments

    return {"deleted": commitments.delete_for_meeting(meeting_id)}

@router.delete("/api/meetings/{meeting_id}/dubs/{lang}")
def api_delete_dub(meeting_id: int, lang: str) -> Dict[str, Any]:
    from app.database import delete_meeting_dub

    _ensure_not_processing(meeting_id)
    if not delete_meeting_dub(meeting_id, lang):
        raise HTTPException(status_code=404, detail="Дубляж не найден")
    return get_meeting(meeting_id)

@router.post("/api/meetings/{meeting_id}/clear-results")
def api_clear_results(meeting_id: int) -> Dict[str, Any]:
    """Deletes the transcript and the analysis of a recording, keeps its sound (to transcribe it again)."""
    from app.database import clear_results

    _ensure_not_processing(meeting_id)
    if not clear_results(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    return get_meeting(meeting_id)


class CommitmentExtractPayload(BaseModel):
    model: Optional[str] = None

@router.post("/api/meetings/{meeting_id}/commitments")
def api_extract_commitments(meeting_id: int, payload: CommitmentExtractPayload) -> List[Dict[str, Any]]:
    from app import commitments

    # A job of the queue (one model at a time). The recording being recognized (or merged, translated): its text is
    # not final, and the analysis model loaded beside the speech models took the video card from both — «Сохранить и
    # обновить задачи» on the MFU during recognition ran 13 minutes and the computer hung (reported by the user with
    # the log). The page asks again once the job ends; the job's own analysis reads the MFU as it is then
    def work(stage):
        stage("Поиск задач...")
        try:
            return commitments.extract(meeting_id, payload.model or None)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            if _cancelled(meeting_id):
                raise
            raise HTTPException(status_code=503, detail=str(e)[:300])

    items = in_queue(meeting_id, work, "tasks", busy="Запись обрабатывается: задачи обновятся после окончания обработки")
    from app.analysis_chain import sync_next_steps

    try:  # a task found now is in the overview's «Следующие шаги» too
        sync_next_steps(meeting_id)
    except Exception as e:
        print(f"[analysis_chain] next steps: {e}", flush=True)
    from app.obsidian import refresh_if_exported

    refresh_if_exported(meeting_id)  # and in the note
    return items

@router.get("/api/meetings/{meeting_id}/commitments")
def api_meeting_commitments(meeting_id: int) -> List[Dict[str, Any]]:
    from app import commitments

    return commitments.for_meetings([meeting_id])

@router.get("/api/commitments")
def api_commitments(series_id: Optional[int] = None) -> List[Dict[str, Any]]:
    """Open promises: of a series, or of all recordings."""
    from app import commitments

    return commitments.open_for_series(series_id) if series_id else commitments.all_open()

class CommitmentExportPayload(BaseModel):
    fmt: str = "md"  # md | todoist | csv
    meeting_id: Optional[int] = None  # one recording, or all open promises
    lang: str = "ru"

@router.post("/api/commitments/export")
def api_commitments_export(payload: CommitmentExportPayload) -> Dict[str, Any]:
    """Saves promises as tasks for another app (Save as dialog)."""
    from app import commitments
    from app.naming import base_name

    if payload.fmt not in ("md", "todoist", "csv"):
        raise HTTPException(status_code=400, detail="Неизвестный формат")
    items = commitments.for_meetings([payload.meeting_id]) if payload.meeting_id else commitments.all_open()
    if not items:
        raise HTTPException(status_code=404, detail="Нет задач для выгрузки")
    text = commitments.export_text(items, payload.fmt, payload.lang)
    m = get_meeting(payload.meeting_id) if payload.meeting_id else None
    ext = "md" if payload.fmt == "md" else "csv"
    base = (base_name(m) + " — ") if m else ""
    name = f"{base}{'tasks' if payload.lang == 'en' else 'задачи'}{'-todoist' if payload.fmt == 'todoist' else ''}.{ext}"
    chosen = _pick_export_path(m, name, ext)
    if not chosen:
        return {"ok": False, "cancelled": True}
    out = Path(chosen)
    # Excel and Todoist read a CSV with a BOM as UTF-8
    out.write_text(text, encoding="utf-8-sig" if ext == "csv" else "utf-8")
    if payload.meeting_id:
        _remember_export(payload.meeting_id, out)
    return {"ok": True, "path": str(out)}

class CommitmentStatusPayload(BaseModel):
    status: str

@router.patch("/api/commitments/{commitment_id}")
def api_commitment_status(commitment_id: int, payload: CommitmentStatusPayload) -> Dict[str, Any]:
    from app import commitments

    try:
        commitments.set_status(commitment_id, payload.status)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"ok": True}

class NotesPayload(BaseModel):
    notes: str = ""

@router.patch("/api/meetings/{meeting_id}/notes")
def api_save_notes(meeting_id: int, payload: NotesPayload) -> Dict[str, Any]:
    """The user's own notes of a recording (written during the meeting or after it)."""
    from app.database import update_meeting_fields

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    update_meeting_fields(meeting_id, user_notes=payload.notes[:50000])
    return {"ok": True}

class MfuPayload(BaseModel):
    text: str = ""

@router.put("/api/meetings/{meeting_id}/mfu")
def api_save_mfu(meeting_id: int, payload: MfuPayload) -> Dict[str, Any]:
    """The organizer's meeting follow-up (MFU), pasted by the user. Saved on its own; the page then asks
    for the tasks again (POST .../commitments), so a list is made once per change, not per keystroke."""
    from app.database import update_meeting_fields

    if not get_meeting(meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    update_meeting_fields(meeting_id, mfu=payload.text.strip()[:50000])
    return {"ok": True}

class TemplatesPayload(BaseModel):
    templates: List[Dict[str, Any]]

@router.get("/api/summary-templates")
def api_get_templates() -> List[Dict[str, Any]]:
    from app.database import summary_templates

    return summary_templates()

@router.put("/api/summary-templates")
def api_put_templates(payload: TemplatesPayload) -> List[Dict[str, Any]]:
    from app.database import save_summary_templates

    return save_summary_templates(payload.templates)

class SummaryRequestPayload(BaseModel):
    template: str = "protocol"
    custom_prompt: str = ""
    model: Optional[str] = None
    # the language chosen for this recording's analysis (its «Язык» chip), kept as the recording's choice;
    # none — the recording's own choice, the setting, the transcript's language (app/analysis_lang.py)
    lang: Optional[str] = None


class AnalysisLangPayload(BaseModel):
    lang: str = ""  # "" — none of its own: the setting «Язык анализа» decides


def _analysis_lang(meeting_id: int, m: Dict[str, Any], lang: Optional[str]) -> str:
    """The language of an analysis asked for from the page: a language given becomes the recording's choice
    (its later analyses, the automatic ones too, take it), then the one order of app/analysis_lang.py."""
    from app import analysis_lang
    from app.database import update_meeting_fields

    asked = str(lang or "").strip()
    if asked and asked != analysis_lang.AUTO:
        code = analysis_lang.chosen(asked)
        if not code:
            raise HTTPException(status_code=400, detail="Язык анализа не поддерживается")
        if code != (m.get("analysis_lang") or ""):
            update_meeting_fields(meeting_id, analysis_lang=code)
        m = {**m, "analysis_lang": code}
    return analysis_lang.resolve(m)


def analysis_lang_info(m: Dict[str, Any]) -> Dict[str, str]:
    """What the «Язык» chip of «Анализ» shows: the recording's choice ("" none), the language its next analysis
    is made in, the one its overview was made in ("" unknown)."""
    from app import analysis_lang

    return {"analysis_lang": analysis_lang.chosen(m.get("analysis_lang")), "analysis_lang_next": analysis_lang.resolve(m),
            "summary_lang": m.get("summary_lang") or ""}


@router.put("/api/meetings/{meeting_id}/analysis-lang")
def api_set_analysis_lang(meeting_id: int, payload: AnalysisLangPayload) -> Dict[str, str]:
    """The language of this recording's analysis; "" gives the choice back to the setting «Язык анализа»."""
    from app import analysis_lang
    from app.database import update_meeting_fields

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    asked = payload.lang.strip()
    code = "" if asked in ("", analysis_lang.AUTO) else analysis_lang.chosen(asked)
    if asked not in ("", analysis_lang.AUTO) and not code:
        raise HTTPException(status_code=400, detail="Язык анализа не поддерживается")
    update_meeting_fields(meeting_id, analysis_lang=code)
    return analysis_lang_info({**m, "analysis_lang": code})

def _roster(m: Dict[str, Any]) -> List[str]:
    try:
        from app.people import meeting_roster

        return meeting_roster(m)
    except Exception:
        return []

@router.post("/api/meetings/{meeting_id}/summary")
def api_generate_summary(meeting_id: int, payload: SummaryRequestPayload) -> Dict[str, Any]:
    from app.diarizer import unload_diarizer
    from app.hardware import clear_vram

    m = get_meeting(meeting_id)
    if not m:
        raise HTTPException(status_code=404, detail="Встреча не найдена")

    if not (m.get("segments") or []):
        raise HTTPException(status_code=400, detail="Нет текста записи для анализа")
    answer_lang = _analysis_lang(meeting_id, m, payload.lang)
    template_prompt = ""
    if payload.template.startswith("tpl:"):
        from app.database import summary_templates

        tpl = next((x for x in summary_templates() if f"tpl:{x['id']}" == payload.template), None)
        if not tpl:
            raise HTTPException(status_code=404, detail="Шаблон не найден")
        template_prompt = tpl["prompt"]

    def work(stage):
        # the job of the queue holds the video card: the speech models it cached go before the analysis model
        unload_diarizer()
        clear_vram()
        stage("Анализ: подготовка раздела...")
        return _make_section(meeting_id, payload, answer_lang, template_prompt, stage)

    out = in_queue(meeting_id, work)
    from app.obsidian import refresh_if_exported

    # the job over, the recording is «completed» again: every section made goes into the note too, the answers to
    # questions included
    refresh_if_exported(meeting_id)
    return {**out, **analysis_lang_info(get_meeting(meeting_id) or m)}


def _make_section(meeting_id: int, payload: "SummaryRequestPayload", answer_lang: str, template_prompt: str,
                  stage) -> Dict[str, Any]:
    from app.features import note_for as features_note_for
    from app.meeting_context import note_for_summary as meeting_context_note

    m = get_meeting(meeting_id) or {}  # as it is when its turn comes
    segments = m.get("segments") or []
    speakers = m.get("speakers") or {}
    try:
        from app import analysis_chain

        if payload.template == "protocol" and not payload.custom_prompt.strip() and analysis_chain.enabled():
            # the analysis in steps: decisions, then tasks, then the protocol with both
            from app import commitments

            # «Пересоздать» the overview: the tasks the recording has stay (ticked off, edited) and the protocol
            # takes them; they are found only when there are none yet (found by an audit)
            has_tasks = any(t.get("status") != "deleted" for t in commitments.for_meetings([meeting_id]))
            result_md = analysis_chain.run(meeting_id, payload.model or None, answer_lang,
                                           find_tasks=not has_tasks, stage=stage)
            in_steps = True
        else:
            in_steps = False
            result_md = generate_meeting_summary(
                segments=segments,
                speakers=speakers,
                template_key=payload.template,
                custom_prompt=payload.custom_prompt,
                model_name=payload.model or None,
                answer_lang=answer_lang,
                user_notes=m.get("user_notes") or "", mfu=m.get("mfu") or "", features_note=features_note_for(m),
                context_note=meeting_context_note(m, payload.template),
                template_prompt=template_prompt,
                participants=_roster(m),
            )
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

    from app.database import merge_summaries
    from app.grounding import maybe_ground

    key = "custom" if payload.custom_prompt.strip() else payload.template
    if not in_steps:  # the analysis in steps checks its protocol before its lists go in
        result_md = maybe_ground(result_md, key, m)
    summaries = merge_summaries(meeting_id, {key: result_md}, remove=("error",), lang=answer_lang)
    if key == "protocol":  # made by hand: the analysis that waited for a meeting to end is not redone over it
        from app import meeting_guard

        meeting_guard.done(meeting_id)
    return {"key": key, "summary": result_md, "summaries": summaries, "lang": answer_lang}


@router.post("/api/meetings/{meeting_id}/teams-transcript")
async def api_import_teams_transcript(meeting_id: int, file: UploadFile = File(...)) -> Dict[str, Any]:
    """The transcript Teams saves after a meeting (.vtt): the «Субтитры Teams» version and the names it
    gives the voices (app/teams_transcript.py)."""
    from starlette.concurrency import run_in_threadpool

    from app import teams_transcript

    if not await run_in_threadpool(get_meeting, meeting_id):
        raise HTTPException(status_code=404, detail="Встреча не найдена")
    data = await file.read(teams_transcript.MAX_BYTES + 1)
    if len(data) > teams_transcript.MAX_BYTES:
        raise HTTPException(status_code=413, detail="Файл расшифровки слишком большой")
    text = data.decode("utf-8-sig", "replace")
    try:
        lines, named = await run_in_threadpool(teams_transcript.import_into, meeting_id, text)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"lines": lines, "named": named}
