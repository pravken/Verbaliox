import contextlib
import json
import os
import re
import sqlite3
import threading
import time
import traceback
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from app import events
from app.hardware import get_hardware_info
from app.paths import (  # noqa: F401  (re-exported for older imports)
    APP_DIR as BASE_DIR,
    AUDIO_DIR,
    DATA_DIR,
    DB_PATH,
    EXPORTS_DIR,
    MODELS_DIR,
    UPLOADS_DIR,
)

# Reentrant: a change made under the lock (edit_meeting) may read the settings or a voice profile
_db_lock = threading.RLock()


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False, timeout=10)
    conn.row_factory = sqlite3.Row
    # WAL (set in init_db): a commit is written to the log, synced at checkpoints — safe against a crash
    # of the app, and every recognized phrase's progress no longer waits for the disk
    # (only with WAL really on: a data folder where it cannot be has the rollback journal, which needs FULL)
    if _wal_on or _check_wal(conn):
        conn.execute("PRAGMA synchronous=NORMAL")
    return conn


_wal_on = False  # remembered once true (init_db turns WAL on after the first connections of a new database)

# How many times init_db has run: the tables a module makes on first use (app/commitments.py) are made
# once per database opened, not before every query
schema_epoch = 0


def _check_wal(conn: sqlite3.Connection) -> bool:
    global _wal_on
    try:
        _wal_on = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower() == "wal"
    except sqlite3.Error:
        _wal_on = False
    return _wal_on


def init_db() -> None:
    try:
        from app import backup

        backup.apply_pending()  # a backup restored in Settings takes the place of this database
    except Exception as e:
        print(f"[backup] restore failed: {e}", flush=True)
    hw = get_hardware_info()
    forget_settings()  # the defaults and the one-time changes below write the table directly
    with _db_lock:
        conn = get_connection()
        # WAL lets the UI read while the worker writes progress updates
        conn.execute("PRAGMA journal_mode=WAL")
        cur = conn.cursor()

        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS meetings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                filename TEXT NOT NULL,
                media_path TEXT NOT NULL,
                audio_path TEXT DEFAULT '',
                duration REAL DEFAULT 0.0,
                status TEXT DEFAULT 'queued',
                progress INTEGER DEFAULT 0,
                stage_text TEXT DEFAULT 'В очереди на обработку...',
                error_message TEXT DEFAULT '',
                language TEXT DEFAULT 'ru',
                model_name TEXT DEFAULT 'large-v3-turbo',
                num_speakers_hint INTEGER DEFAULT 0,
                speakers_json TEXT DEFAULT '{}',
                segments_json TEXT DEFAULT '[]',
                summaries_json TEXT DEFAULT '{}',
                segments_backup_json TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                completed_at TEXT DEFAULT ''
            )
            """
        )

        # Migrations for databases created by earlier versions
        existing_cols = {r["name"] for r in cur.execute("PRAGMA table_info(meetings)").fetchall()}
        if "segments_backup_json" not in existing_cols:
            cur.execute("ALTER TABLE meetings ADD COLUMN segments_backup_json TEXT DEFAULT ''")
        if "dubs_json" not in existing_cols:
            cur.execute("ALTER TABLE meetings ADD COLUMN dubs_json TEXT DEFAULT '[]'")
        if "translations_json" not in existing_cols:
            cur.execute("ALTER TABLE meetings ADD COLUMN translations_json TEXT DEFAULT '{}'")
        # Library folders, where a recording came from and who owns its file (see _MEETING_EXTRA_COLUMNS)
        for col, ddl in _MEETING_EXTRA_COLUMNS.items():
            if col not in existing_cols:
                cur.execute(f"ALTER TABLE meetings ADD COLUMN {col} {ddl}")

        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS folders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                parent_id INTEGER DEFAULT NULL,
                system_key TEXT DEFAULT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        folder_cols = {r["name"] for r in cur.execute("PRAGMA table_info(folders)").fetchall()}
        if "local_only" not in folder_cols:  # the former «только локально» mark: no longer read
            cur.execute("ALTER TABLE folders ADD COLUMN local_only INTEGER DEFAULT 0")
        _ensure_system_folders(cur)
        # Sorted once. The column is added in autocommit and the sorting committed at the end: a
        # first start cut off in between left the column without the sorting, so the marker decides
        # (a library with folders but no marker was sorted by an older version)
        cur.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        sorted_once = cur.execute("SELECT 1 FROM settings WHERE key = 'folders_sorted_v1'").fetchone()
        if not sorted_once and ("folder_id" not in existing_cols
                                or not cur.execute("SELECT 1 FROM meetings WHERE folder_id IS NOT NULL LIMIT 1").fetchone()):
            _sort_existing_meetings(cur)
        cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('folders_sorted_v1', '1')")
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'formerly_local_v1'").fetchone():
            _fix_formerly_local(cur)
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('formerly_local_v1', '1')")

        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS dictionary (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                term TEXT NOT NULL UNIQUE,
                category TEXT DEFAULT 'Общее',
                active INTEGER DEFAULT 1,
                created_at TEXT NOT NULL
            )
            """
        )

        dict_cols = {r["name"] for r in cur.execute("PRAGMA table_info(dictionary)").fetchall()}
        if "variants" not in dict_cols:
            # How a term may be recognized ("клод, klot" for Claude): replaced by it after recognition
            cur.execute("ALTER TABLE dictionary ADD COLUMN variants TEXT DEFAULT ''")

        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
            """
        )

        default_settings = {
            "whisper_model": hw["recommended_whisper_model"],
            "speech_model_ru": "",  # a model of its own for Russian speech (app/speech_route.py); "" = the main one
            "device": hw["recommended_device"],
            "compute_type": hw["recommended_compute_type"],
            "language": "auto",
            "diarization_enabled": "true",
            "diarizer_engine": "ecapa",  # "nemotron": Nemotron 3 Diarization, downloaded on request (app/nemotron_diar.py)
            "feature_suggest": "true",  # the analysis model suggests a recording's features (app/features.py)
            "num_speakers": "0",  # 0 = auto-detect
            "auto_summary": "true",
            "analysis_after_meetings": "true",
            "mcp_local_only": "false",  # the agent (app/mcp_server.py) also gets the dictations
            "show_disputed": "true",  # the dotted underline of the places the models heard differently
            "economy_mode": "false",  # «Только запись»: no model works (app/economy.py; the tray menu)
            "economy_for": "0",  # for how long it is turned on: "0" until turned off, minutes, "day"
            "economy_until": "",  # when it ends (unix seconds), "" when turned off by hand only
            "live_captions_auto": "false",  # captions start with a recording; off by default (asked by the user: they load a model)
            "hint_studio_entry_seen": "false",  # the hint under «Студия ›» of the recording capsule was shown and closed (static/js/shell.js)
            # when the automatic work of the queue may start (app/queue_window.py): always, the computer free,
            # by the schedule, or either; «free»: the load of the other programs below queue_cpu_max /
            # queue_gpu_max % for 2 minutes (the keyboard and the mouse do not count)
            "queue_when": "always",
            "queue_cpu_max": "30",
            "queue_gpu_max": "30",
            "queue_from": "19:00",
            "queue_to": "08:00",
            "cpu_threads": "auto",  # threads of GigaAM / Parakeet on the processor (app/asr_onnx.cpu_threads)
            "ollama_url": "http://localhost:11434",
            "ollama_model": hw["recommended_ollama_model"],
            "live_translate_model_quality": "",  # the translation model of live captions; "" = «Авто» (app/live_translate.py)
            "live_translate_model_fast": "",
            # live_translate_to and live_speed (the studio's translation and «Качество / Скорость») have no default:
            # absent until chosen, so the page takes the choice an earlier version kept in its localStorage once
            "vad_filter": "true",
            "language_guard": "true",  # a language chosen by hand is checked on the first minute (app/speech_route.py)
            "audio_enhance": "true",
            "clean_fillers": "true",
            "ui_level": "full",  # «Всё»; «Основное» (basic) is chosen in the rail or the first-run wizard
            "ui_accent": "steel",  # the accent colour (static/js/core.js THEME_ACCENTS); the background stays one
            "ui_scale": "100",  # the interface scale of the page, % (static/js/core.js applyUiScale)
            "record_mic_device": "",
            "batched_inference": "true",  # faster-whisper BatchedInferencePipeline on GPU
            "keep_model_loaded": "true",  # reuse Whisper between queued recordings if VRAM allows
            "onnx_gigaam_device": "auto",  # «auto»: the video card when its memory is enough, «cpu»: the processor always
            "onnx_parakeet_device": "auto",
            "onnx_gpu": "true",  # GigaAM / Parakeet jobs on the NVIDIA GPU, its ONNX Runtime fetched once (app/onnx_gpu.py)
            "onnx_gpu_batch": "8",  # phrases per batch on the GPU (app/asr_onnx.GPU_BATCH)
            "onnx_gpu_vad": "false",  # the VAD on the GPU too
            "voice_profiles": "true",  # name known voices automatically (app/voice_profiles.py)
            "update_check": "true",  # look for a new release on GitHub at start (app/updater.py)
            "idle_unload_minutes": "10",  # free models from memory after this long unused; 0 = never
            "mem_reserve_ram": "auto",  # RAM left to the system, GB or auto (app/mem_reserve.py)
            "mem_reserve_vram": "auto",  # video memory left to the system, GB or auto
            "recordings_dir": "",  # where recordings made in the app are saved; "" = <data>/recordings
            "live_whisper_model": "auto",
            "record_hotkey": "Ctrl+Alt+R",
            "dictation_hotkey": "Ctrl+Alt+D",  # dictation into any program (app/dictation.py); empty: off
            "dictation_language": "auto",
            "dictation_translate_hotkey": "Ctrl+Alt+T",  # dictation typed in another language; empty: off
            "dictation_translate_to": "en",
            "dictation_save": "true",
            "start_with_windows": "false",  # in the tray, without a window, when the user signs in (app/autostart.py)
            "close_to_tray": "false",  # closing the window keeps the app in the tray (quit from its menu)  # each dictation is kept in the library, folder "Dictations"
            "quiet_mode": "false",  # no tray notifications (run.py TrayController)
            "call_auto_record": "false",  # record calls by themselves (app/call_watch.py)
            "rec_voice_filter": "true",  # the microphone cleaned by DeepFilterNet when downloaded (app/voice_filter.py)
            "import_copy": "false",  # imported files stay where they are; on: a copy in the data folder
            "meeting_follow": "true",  # a new Teams meeting: a new recording; the meeting over: it stops (app/meeting_watch.py)
            "call_apps": "zoom,teams,telegram",
            "call_preset": "call",  # system-wide start/stop of a recording (app/tray.py); "" = off
            "semantic_search": "false",  # search by meaning with a local embedding model (app/semantic.py)
            "semantic_model": "bge-m3",  # the embedding model of search by meaning (Ollama)
            "auto_title": "true",  # name recordings by their content (LLM) when the title is generic
            "obsidian_auto": "false",  # save a note to the Obsidian vault after processing
            "obsidian_vault": "",
            "obsidian_subfolder": "",  # former: a folder inside the vault; one folder for the notes now (obsidian_vault)
            "obsidian_filename": "",  # the note's own file name; "" = as the recordings' files (file_name_template)
            "obsidian_feature_folders": "true",  # a note of a recording with a feature goes into the feature's folder
            "file_name_template": "{date} {title}",  # recordings and exports (app/naming.py)
            "date_folders": "off",  # off | day | month | year_month: folders by date (app/naming.py)
            "summary_templates": "[]",  # the user's own summary templates, JSON (summary_templates())
            "analysis_chain": "true",  # the protocol in steps: decisions, tasks, then the protocol (app/analysis_chain.py)
            "summary_grounding": "true",  # summaries checked against the transcript (app/grounding.py)
            "auto_commitments": "true",  # promises found after the automatic summary (app/commitments.py)
            "dictionary_fuzzy": "true",  # dictionary terms replace words that sound like them (app/vocab.py)
            "teams_captions": "false",  # who speaks, read from the Teams captions while recording (app/teams_captions.py)
            "rec_sounds": "true",  # a chime before a meeting is recorded by itself, at the start and after the stop
            "rec_echo_cancel": "true",  # the speakers' echo taken out of the microphone on save (app/echo_cancel.py)
            "asr_ensemble": "false",  # the precise mode for new recordings (several models + merging)
            "asr_ensemble_models": "",  # its models, comma separated; "" = the most accurate installed ones
            "auto_chapters": "true",  # the topics above the timeline, after the automatic summary (> 10 min)
            "analysis_lang": "auto",  # the language of the analysis: "auto" as in the recording, or one (app/analysis_lang.py)
            "delete_media_after": "false",  # the sound deleted once a recording is transcribed (privacy)
            "media_retention_days": "0",  # the sound of older recordings deleted; 0: kept
            "update_auto": "true",  # download updates by themselves, install on exit (app/updater.py)
            "update_beta": "false",  # offer beta versions (pre-releases) too: for testing before a release
            "calendar_ics": "",  # an .ics file or link: titles and participants of recordings (app/calendar_ics.py)
            "calendar_title": "true",  # a recording made during a calendar meeting takes its title (apply_to_recording)
            "obsidian_summary": "true",
            "obsidian_tasks": "true",
            "obsidian_chapters": "true",
            "obsidian_transcript": "true",
            "obsidian_stats": "true",  # «Участники»: who spoke how long, turns, pace, monologues, interruptions
            # the other parts of the note, each its own switch (app/obsidian.PARTS)
            "obsidian_props": "true", "obsidian_participants_line": "true", "obsidian_contents": "true",
            "obsidian_decisions": "true", "obsidian_tasks_checklist": "true", "obsidian_promises": "true",
            "obsidian_since_last": "true", "obsidian_followup": "true", "obsidian_synopsis": "true",
            "obsidian_templates": "true", "obsidian_answers": "true", "obsidian_notes": "true",
            "obsidian_transcript_times": "true", "obsidian_transcript_speakers": "true",
            "obsidian_generate": "true",  # make the overview and tasks for the note if they are missing
            "ask_import_params": "true",  # the import window asks the processing of new files (static/js/importdlg.js)
            "work_day_start": "9",  # the working day of the home page, hours; an end before the start runs past midnight
            "work_day_end": "18",
            "work_day_fit": "true",  # ...stretched for a meeting that runs a little past its edges
            "meet_auto_all": "false",  # record every calendar meeting by itself (static/js/home.js)
            "meet_ask_inperson": "true",  # ...but ask first for a meeting without a link to a call
            "meet_notify": "true",  # Windows notifications of calendar meetings: a reminder, the call at the start (app/brief_notice.py)
            "meet_notify_before": "300",  # ...the reminder this many seconds ahead; 0 = only the call at the start
            "holiday_country": "",  # public holidays of this country count as days off (app/holidays_cal.py); "" = none
            "holiday_subdiv": "",  # ...and of its region
            "days_off": "[]",  # the user's own days off and vacations: [{from, to, title}] (app/holidays_cal.py)
            "worktime_track": "true",  # count the minutes this computer is in use: the working day (app/worktime.py)
            "apps_track": "false",  # ...and the program in front of each worked minute: «Мои программы», off until turned on
            "work_remind_hours": "8",  # ...and tell when this many hours are worked; 0 = never
            "work_reminded_day": "",  # the working day told about already
            "setup_done": "[]",  # the steps of the setup after an update already answered (static/js/settings.js SETUP_STEPS)
            "meet_ignore": "[]",  # calendar events that are no meeting: [{id: series, key: one, title}] (calendar_ics.is_meeting)
            "meet_never": "[]",  # calendar meetings never recorded or asked about: [{id: series, title}], JSON
            "meet_overrides": "{}",  # per meeting of the calendar: "rec" (record it) or "skip", JSON
            # what follows a recording (a work mode decides it, app/work_modes.py): «now» its transcription is not held
            # by «Фоновая обработка», «background» it is (as before), «manual» it waits for «Расшифровать»
            "record_transcribe": "background",
            "auto_summary_extra": "",  # a template made after the automatic protocol: tldr, followup, notes, decisions, tpl:<id>
            "record_screen": "none",  # the screen recorded with a meeting by itself and the Record button: none, desktop, window
        }

        for k, v in default_settings.items():
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (k, str(v)))

        # «Записывать» (record_source_mode) decided nothing: a recording takes its source from its preset (the
        # studio's ★, record_default_preset; static/js/studio.js applyRecordPreset). Its stored value is dropped
        cur.execute("DELETE FROM settings WHERE key IN ('record_source_mode', 'record_default_v2')")

        # One-time switch of the interface scale default from 75 % (0.6.0-beta.1) to 100 %
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'ui_scale_default_v2'").fetchone():
            cur.execute("UPDATE settings SET value = '100' WHERE key = 'ui_scale' AND value = '75'")
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('ui_scale_default_v2', '1')")

        # One-time: the single switch «Остальной анализ» (obsidian_more) became a switch per part; turned off,
        # it turns off each part it held (app/obsidian.FORMER_MORE)
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'obsidian_parts_v1'").fetchone():
            if cur.execute("SELECT 1 FROM settings WHERE key = 'obsidian_more' AND value = 'false'").fetchone():
                for k in ("obsidian_decisions", "obsidian_since_last", "obsidian_followup", "obsidian_synopsis",
                          "obsidian_templates", "obsidian_answers"):
                    cur.execute("UPDATE settings SET value = 'false' WHERE key = ?", (k,))
            cur.execute("DELETE FROM settings WHERE key = 'obsidian_more'")
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('obsidian_parts_v1', '1')")

        # One-time: «Удалять звук после расшифровки» and «Хранить звук записей» became one choice
        # (app/settings_schema.audio_keep_choice); the two settings are set to what that choice holds
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'audio_keep_v1'").fetchone():
            from app.settings_schema import audio_keep_choice, audio_keep_settings

            stored = dict(cur.execute("SELECT key, value FROM settings WHERE key IN "
                                      "('delete_media_after', 'media_retention_days')").fetchall())
            for k, v in audio_keep_settings(audio_keep_choice(stored)).items():
                cur.execute("UPDATE settings SET value = ? WHERE key = ?", (v, k))
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('audio_keep_v1', '1')")
        # One-time: the note's file name had a template of its own, the same as the recordings' by default; left
        # as it came, it follows the recordings' template now ("" = «Как у файлов записей», app/obsidian.note_template)
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'obsidian_filename_v2'").fetchone():
            cur.execute("UPDATE settings SET value = '' WHERE key = 'obsidian_filename' AND value = '{date} {title}' "
                        "AND (SELECT value FROM settings WHERE key = 'file_name_template') = '{date} {title}'")
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('obsidian_filename_v2', '1')")

        # One-time: 32 phrases per batch on the GPU, the former default stored by every installation, becomes 8 (the
        # same speed, gigabytes of video memory less: app/asr_onnx.GPU_BATCH); another number was the user's choice
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'onnx_gpu_batch_v2'").fetchone():
            cur.execute("UPDATE settings SET value = '8' WHERE key = 'onnx_gpu_batch' AND value = '32'")
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('onnx_gpu_batch_v2', '1')")

        _one_notes_folder(cur)
        drop_cloud_leftovers(cur)

        # Search by meaning (app/semantic.py): transcript chunks with their embedding vectors, and
        # which recordings are indexed with which model. A changed transcript drops its meta row.
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS semantic_chunks (
                meeting_id INTEGER NOT NULL,
                chunk INTEGER NOT NULL,
                start REAL NOT NULL,
                speaker TEXT DEFAULT '',
                text TEXT NOT NULL,
                vec BLOB NOT NULL,
                PRIMARY KEY (meeting_id, chunk)
            )
            """
        )
        cur.execute(
            "CREATE TABLE IF NOT EXISTS semantic_meta (meeting_id INTEGER PRIMARY KEY, model TEXT NOT NULL, updated_at TEXT NOT NULL)"
        )
        if "stale" not in {r["name"] for r in cur.execute("PRAGMA table_info(semantic_meta)").fetchall()}:
            # 1: the transcript changed since it was indexed (its chunks still answer until it is redone)
            cur.execute("ALTER TABLE semantic_meta ADD COLUMN stale INTEGER DEFAULT 0")

        # Full-text index of transcript segments for the global search (SQLite FTS5).
        # Only `text` is indexed; the other columns are stored to build results without JSON parsing.
        cur.execute(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
                text,
                meeting_id UNINDEXED,
                segment_id UNINDEXED,
                start UNINDEXED,
                speaker UNINDEXED,
                tokenize = 'unicode61 remove_diacritics 2'
            )
            """
        )
        cur.execute(_FTS_ROWS_DDL)
        cur.execute(_FTS_ROWS_INDEX)
        for ddl in _MEETING_INDEXES:  # made once on a database of an earlier version
            cur.execute(ddl)
        # The transcript: one row per line (see _write_segments), not one JSON in the recording's row
        cur.execute(_SEGMENTS_DDL)
        cur.execute(_VERSIONS_DDL)
        cur.execute(_TALK_DDL)
        for ddl in _TALK_TRIGGERS:
            cur.execute(ddl)
        cur.execute("DROP TRIGGER IF EXISTS meetings_flags_segments")  # has_transcript is set by _write_segments
        for ddl in _FLAG_TRIGGERS:
            cur.execute(ddl)
        if not cur.execute("SELECT 1 FROM settings WHERE key = 'meeting_flags_v1'").fetchone():
            # Recordings made before the triggers existed (read once)
            cur.execute(f"UPDATE meetings SET has_transcript = ({_HAS_TRANSCRIPT.format(row='meetings')} "
                        "OR EXISTS (SELECT 1 FROM segments WHERE segments.meeting_id = meetings.id)), "
                        f"has_summary = {_HAS_SUMMARY.format(row='meetings')}")
            cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('meeting_flags_v1', '1')")
        moved = _move_segments_to_table(conn)
        # Transcripts made before the versions: by the model the recording names
        # Only a completed one: the fragment a cancelled or failed run left is no version of any model, and
        # "auto" names no model (each run stores the one it used)
        cur.execute("UPDATE meetings SET transcript_model = model_name, transcript_at = COALESCE(completed_at, '') "
                    "WHERE COALESCE(transcript_model, '') = '' AND has_transcript = 1 AND status = 'completed' "
                    "AND COALESCE(model_name, '') NOT IN ('', 'auto')")
        # What earlier versions of this line wrote for such fragments
        cur.execute("UPDATE meetings SET transcript_model = '' WHERE transcript_model = 'auto'")
        if cur.execute("PRAGMA user_version").fetchone()[0] < _FTS_SCHEMA_VERSION:
            # First start with the index (or a newer index format): build it from stored transcripts
            cur.execute("DELETE FROM segments_fts")
            cur.execute("DELETE FROM segments_fts_rows")
            for row in cur.execute("SELECT id FROM meetings").fetchall():
                _reindex_segments(conn, row["id"], _read_segments(conn, row["id"]))
            cur.execute(f"PRAGMA user_version = {_FTS_SCHEMA_VERSION}")
        elif not _fts_rows_match(conn):
            # The index made before this table (or changed by an older version after a downgrade):
            # its rows listed again, once (under a second for a library of 300 000 lines)
            cur.execute("DELETE FROM segments_fts_rows")
            cur.execute("INSERT INTO segments_fts_rows (id, meeting_id, segment_id) "
                        "SELECT rowid, meeting_id, segment_id FROM segments_fts")

        conn.commit()
        forget_settings()
        global schema_epoch
        schema_epoch += 1
        if moved:
            # The transcripts' old place is free space in the file: given back to the disk once
            try:
                conn.execute("VACUUM")
            except sqlite3.Error as e:  # not enough room for the copy VACUUM makes: the space is reused later
                print(f"[data] database not compacted: {e}", flush=True)
        conn.close()


_FTS_SCHEMA_VERSION = 1

# The recordings by what is looked up among them (audit В20): the state polled every few seconds (a download
# going on), a folder's recordings, a series', the others using the same file before it is deleted. Under a
# millisecond without them for a library of 1200 recordings, but each lookup read the whole table
_MEETING_INDEXES = (
    "CREATE INDEX IF NOT EXISTS meetings_status ON meetings (status)",
    "CREATE INDEX IF NOT EXISTS meetings_folder ON meetings (folder_id)",
    "CREATE INDEX IF NOT EXISTS meetings_series ON meetings (series_id)",
    "CREATE INDEX IF NOT EXISTS meetings_media ON meetings (media_path)",
)

# Where each line of a recording is in segments_fts (its rowid): the index stores meeting_id and
# segment_id UNINDEXED, so deleting by them scanned the whole index (an edit of 300 lines took 16 s
# under the lock); a delete by the rowid found here is a lookup
_FTS_ROWS_DDL = """CREATE TABLE IF NOT EXISTS segments_fts_rows (
    id INTEGER PRIMARY KEY,
    meeting_id INTEGER NOT NULL,
    segment_id INTEGER NOT NULL
)"""
_FTS_ROWS_INDEX = "CREATE INDEX IF NOT EXISTS segments_fts_rows_line ON segments_fts_rows (meeting_id, segment_id)"


def _fts_count(conn: sqlite3.Connection) -> int:
    try:  # the index's own row sizes, one per row: counted without reading the texts
        return int(conn.execute("SELECT count(*) FROM segments_fts_docsize").fetchone()[0])
    except sqlite3.Error:
        return int(conn.execute("SELECT count(*) FROM segments_fts").fetchone()[0])


def _fts_last(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT rowid FROM segments_fts ORDER BY rowid DESC LIMIT 1").fetchone()
    return int(row[0]) if row else 0


def _fts_rows_match(conn: sqlite3.Connection) -> bool:
    """Whether segments_fts_rows lists the index as it is (same number of rows, same last rowid)."""
    count, last = conn.execute("SELECT count(*), COALESCE(max(id), 0) FROM segments_fts_rows").fetchone()
    return _fts_count(conn) == int(count) and _fts_last(conn) == int(last)


def _fts_delete(conn: sqlite3.Connection, meeting_id: int, segment_ids: Optional[List[int]] = None) -> None:
    """Deletes the index rows of a recording (or of its lines with these ids) by their rowids."""
    if segment_ids is None:
        rows = conn.execute("SELECT id FROM segments_fts_rows WHERE meeting_id = ?", (meeting_id,)).fetchall()
    else:
        rows = []
        ids = sorted(set(segment_ids))
        for i in range(0, len(ids), 500):  # SQLite's limit on the number of parameters
            part = ids[i:i + 500]
            rows += conn.execute(f"SELECT id FROM segments_fts_rows WHERE meeting_id = ? AND segment_id IN "
                                 f"({','.join('?' * len(part))})", (meeting_id, *part)).fetchall()
    rowids = [(r[0],) for r in rows]
    conn.executemany("DELETE FROM segments_fts WHERE rowid = ?", rowids)
    conn.executemany("DELETE FROM segments_fts_rows WHERE id = ?", rowids)


def _fts_insert(conn: sqlite3.Connection, rows: List[tuple]) -> None:
    """Adds index rows (text, meeting_id, segment_id, start, speaker), each listed in segments_fts_rows."""
    if not rows:
        return
    mine = conn.execute("SELECT COALESCE(max(id), 0) FROM segments_fts_rows").fetchone()[0]
    first = max(_fts_last(conn), int(mine)) + 1
    conn.executemany("INSERT INTO segments_fts (rowid, text, meeting_id, segment_id, start, speaker) VALUES (?, ?, ?, ?, ?, ?)",
                     [(first + i, *r) for i, r in enumerate(rows)])
    conn.executemany("INSERT INTO segments_fts_rows (id, meeting_id, segment_id) VALUES (?, ?, ?)",
                     [(first + i, r[1], r[2]) for i, r in enumerate(rows)])

# Columns added after the first release, with their SQL type and default
_MEETING_EXTRA_COLUMNS = {
    "folder_id": "INTEGER DEFAULT NULL",
    "source": "TEXT DEFAULT 'import'",  # 'recording' (made in the app), 'import' (copied in), 'local' (used in place)
    "owns_media": "INTEGER DEFAULT 0",  # 1: the media file was created by the app and is deleted with the recording
    "recorded_at": "TEXT DEFAULT ''",  # when the meeting took place (file date for imports)
    # where recorded_at came from: 'meta' (the file's metadata), 'file' (its modification date), 'recording'
    # (made in the program), 'link' (the site's date), 'added' (none: the date added); '' — not known yet (app/media_date.py)
    "recorded_from": "TEXT DEFAULT ''",
    "title_is_default": "INTEGER DEFAULT 0",  # 1: the title came from a file name and may be replaced
    # who gave the title: 'ai' (made from the content by itself), 'calendar' (the meeting of the calendar), 'user'
    # (typed, or asked for by the user), '' (a file name, a call's people, before this column). A title from the
    # content gives way to the calendar's (app/calendar_ics.apply_to_recording), a user's title never does
    "title_source": "TEXT DEFAULT ''",
    "obsidian_path": "TEXT DEFAULT ''",
    "obsidian_hash": "TEXT DEFAULT ''",  # sha256 of the part of the note Verbaliox wrote last
    "pending_exports_json": "TEXT DEFAULT '[]'",
    "exports_json": "TEXT DEFAULT '[]'",  # files saved by exports (Save as), deleted with the recording on request
    "user_notes": "TEXT DEFAULT ''",  # the user's own notes of the meeting (studio or "My notes" tab)
    "mfu": "TEXT DEFAULT ''",  # the organizer's meeting follow-up, pasted by the user: tasks and summary lean on it
    "media_removed": "INTEGER DEFAULT 0",  # 1: the sound was deleted for privacy, the transcript kept
    "transcript_verified": "INTEGER DEFAULT 0",  # 1: the user checked and corrected it: a reference for app/bench.py
    "has_video": "INTEGER DEFAULT NULL",  # NULL: told from the file extension (see is_video)
    "local_only": "INTEGER DEFAULT 0",  # the former «только локально» mark: no longer read
    "media_size": "INTEGER DEFAULT NULL",  # bytes of the media file; NULL: not measured yet
    "series_id": "INTEGER DEFAULT NULL",  # a series of recurring meetings (app/series.py)
    # the calendar meeting going on when it was recorded, and whether it is that meeting (app/calendar_match.py)
    "calendar_json": "TEXT DEFAULT ''",
    # Whether there is a transcript / a summary, kept by triggers (_FLAG_TRIGGERS): the library list
    # reads these instead of the transcripts themselves (megabytes per recording)
    "has_transcript": "INTEGER DEFAULT 0",
    "has_summary": "INTEGER DEFAULT 0",
    # The model the transcript shown was made with, and when (the transcripts of other models are in
    # transcript_versions)
    "processing_json": "TEXT DEFAULT '{}'",  # what is done to the sound and text when transcribed (see effective_processing)
    "transcript_model": "TEXT DEFAULT ''",
    "transcript_at": "TEXT DEFAULT ''",
    "merged_models_json": "TEXT DEFAULT '[]'",  # the models a merged transcript was made from (the chips light them)
    # «Сейчас говорит» clicked in the studio while recording: [{at: seconds into the recording, name}]
    "speaker_marks_json": "TEXT DEFAULT '[]'",
    # The speech language the user chose ("auto", "mixed", "ru"...): language holds the one heard, which a
    # transcription overwrites; a new run starts from this choice ('' before the first run: language is it)
    "language_choice": "TEXT DEFAULT ''",
    # How the transcript shown was made (language, sound processing, speakers): a precise run reuses it
    # only when nothing of that changed since ('' — made before this was kept, or a version switched in)
    "transcript_made_with": "TEXT DEFAULT ''",
    # The status a job on a finished recording (dub, translation, cut, subtitles) gives back when it ends: kept
    # here too, so a start after a crash in the middle of it gives it back as well ('' — none running)
    "return_status": "TEXT DEFAULT ''",
    # When a backup's restore put the sound back (app/backup.py): the retention counts its days from then too
    "media_restored_at": "TEXT DEFAULT ''",
    # «Кто был на встрече»: the names the user listed for the recording, typed while it is recognized too (its
    # voices are split only at the end): the voices left unnamed are matched to them after. '' — never set
    # (the calendar's invitees stand for it, app/people.meeting_attendees), '[]' — emptied by the user
    "attendees_json": "TEXT DEFAULT ''",
    # The language of the analysis chosen for this recording ('' — the setting decides, app/analysis_lang.py),
    # and the one its overview was made in ('' — none made since this was kept)
    "analysis_lang": "TEXT DEFAULT ''",
    "summary_lang": "TEXT DEFAULT ''",
}

_HAS_TRANSCRIPT = "(COALESCE({row}.segments_json, '') NOT IN ('', '[]'))"  # recordings stored before the segments table
_HAS_SUMMARY = "(COALESCE({row}.summaries_json, '') NOT IN ('', '{{}}'))"
_FLAG_TRIGGERS = [
    f"""CREATE TRIGGER IF NOT EXISTS meetings_flags_insert AFTER INSERT ON meetings BEGIN
        UPDATE meetings SET has_transcript = {_HAS_TRANSCRIPT.format(row="NEW")},
            has_summary = {_HAS_SUMMARY.format(row="NEW")} WHERE id = NEW.id; END""",
    f"""CREATE TRIGGER IF NOT EXISTS meetings_flags_summaries AFTER UPDATE OF summaries_json ON meetings BEGIN
        UPDATE meetings SET has_summary = {_HAS_SUMMARY.format(row="NEW")} WHERE id = NEW.id; END""",
]

# A transcript is a list of lines (segments); each is stored as its own row, in order. The row of the
# recording stays small, so the library list reads it fast, and an edit of one line writes one row.
# `data` is the line as it is (JSON: start, end, speaker, text, words, ...), nothing is lost.
_SEGMENTS_DDL = """CREATE TABLE IF NOT EXISTS segments (
    meeting_id INTEGER NOT NULL,
    pos INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (meeting_id, pos)
) WITHOUT ROWID"""


# How long each speaker talks in a recording (speaker_seconds), kept between starts: worked out from every
# line of the library, it took seconds after each start (3.3 s for 2000 recordings) before «Задачи», «Люди»
# or the name suggestions of an opened recording could answer. Any change of a recording's lines drops its
# row, by triggers inside the database: also a change made by another version of the app, which knows
# nothing of this table, never leaves a stale row behind.
_TALK_DDL = "CREATE TABLE IF NOT EXISTS speaker_talk (meeting_id INTEGER PRIMARY KEY, data TEXT NOT NULL)"
_TALK_TRIGGERS = [
    """CREATE TRIGGER IF NOT EXISTS speaker_talk_insert AFTER INSERT ON segments BEGIN
        DELETE FROM speaker_talk WHERE meeting_id = NEW.meeting_id; END""",
    """CREATE TRIGGER IF NOT EXISTS speaker_talk_update AFTER UPDATE ON segments BEGIN
        DELETE FROM speaker_talk WHERE meeting_id IN (OLD.meeting_id, NEW.meeting_id); END""",
    """CREATE TRIGGER IF NOT EXISTS speaker_talk_delete AFTER DELETE ON segments BEGIN
        DELETE FROM speaker_talk WHERE meeting_id = OLD.meeting_id; END""",
]

# The transcripts of a recording made with other models, one per model, to compare them and switch to
# one (switch_transcript_version). The one shown is in `segments` (meetings.transcript_model): search,
# analysis and exports read it as before. `data` (JSON) is what belongs to that text: segments,
# speakers, translations, the copy before the filler cleanup, language, verified flag, date.
_VERSIONS_DDL = """CREATE TABLE IF NOT EXISTS transcript_versions (
    meeting_id INTEGER NOT NULL,
    model TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (meeting_id, model)
) WITHOUT ROWID"""


def _read_segments(conn: sqlite3.Connection, meeting_id: int) -> List[Dict[str, Any]]:
    out = []
    for (data,) in conn.execute("SELECT data FROM segments WHERE meeting_id = ? ORDER BY pos", (meeting_id,)):
        try:
            seg = json.loads(data)
        except ValueError:
            continue
        if isinstance(seg, dict):
            out.append(seg)
    return out


def _segment_rows(segments: List[Dict[str, Any]]) -> List[str]:
    return [json.dumps(seg, ensure_ascii=False) for seg in segments]


def _write_segments(conn: sqlite3.Connection, meeting_id: int, segments: List[Dict[str, Any]],
                    before: Optional[List[str]] = None) -> None:
    """Stores the transcript of a recording; call inside the caller's transaction. `before`: the
    stored rows as they were read in this transaction (_segment_rows); with the same number of lines
    only the lines that changed are written (an edit of one line writes one row)."""
    _speaker_seconds_cache.pop(meeting_id, None)
    rows = _segment_rows(segments)
    whole = True
    if before is not None and len(before) == len(segments):
        changed = [(r, meeting_id, i) for i, (r, o) in enumerate(zip(rows, before)) if r != o]
        # A line whose row is not at its place (a transcript moved from an older version's JSON skipped its empty
        # entries) was not written, and its edit lost without a word (found in an audit): written whole then
        whole = conn.executemany("UPDATE segments SET data = ? WHERE meeting_id = ? AND pos = ?", changed).rowcount != len(changed)
    if whole:
        conn.execute("DELETE FROM segments WHERE meeting_id = ?", (meeting_id,))
        conn.executemany("INSERT INTO segments (meeting_id, pos, data) VALUES (?, ?, ?)",
                         [(meeting_id, i, r) for i, r in enumerate(rows)])
    # The JSON of an older version (read as a fallback until moved) is replaced by these rows: left
    # behind, it would overwrite them at the next start
    conn.execute("UPDATE meetings SET has_transcript = ?, segments_json = '' WHERE id = ?", (1 if segments else 0, meeting_id))


def _move_segments_to_table(conn: sqlite3.Connection) -> int:
    """Transcripts still kept in meetings.segments_json go to the segments table, and the column is
    emptied; returns how many recordings were moved. At every start: a recording an older version
    transcribed (after going back to it) is moved too, its newer transcript replacing the rows of
    the earlier one. The search index was built from this same text (or is built from the table
    right after, see init_db), so it is left alone."""
    pending = "COALESCE(segments_json, '') NOT IN ('', '[]')"
    ids = [r["id"] for r in conn.execute(f"SELECT id FROM meetings WHERE {pending}").fetchall()]
    if not ids:
        return 0
    conn.execute(f"DELETE FROM segments WHERE meeting_id IN (SELECT id FROM meetings WHERE {pending})")
    try:
        # In SQL: a library of a million lines moves in seconds, not minutes
        conn.execute(f"""INSERT INTO segments (meeting_id, pos, data)
            SELECT m.id, j.key, j.value FROM meetings AS m, json_each(m.segments_json) AS j
            WHERE m.{pending} AND json_valid(m.segments_json) AND j.type = 'object'""")
    except sqlite3.OperationalError:  # SQLite without JSON functions
        for row in conn.execute(f"SELECT id, segments_json FROM meetings WHERE {pending}").fetchall():
            _write_segments(conn, row["id"], [x for x in _loads_list(row["segments_json"]) if isinstance(x, dict)])
    conn.execute(f"UPDATE meetings SET has_transcript = EXISTS (SELECT 1 FROM segments WHERE meeting_id = meetings.id), "
                 f"segments_json = '' WHERE {pending}")
    print(f"[data] transcripts of {len(ids)} recording(s) moved to the segments table", flush=True)
    return len(ids)


# The names stored for a new library; the page shows its own translated ones (folderSystem_* in i18n.js)
SYSTEM_FOLDERS = {"recordings": "Из студии", "imports": "Импортированные", "dictations": "Диктовки"}
_VIDEO_EXTS = {".mp4", ".mkv", ".mov", ".avi", ".m4v", ".webm", ".wmv", ".flv", ".mpg", ".mpeg", ".ts", ".mts", ".3gp"}


def _ensure_system_folders(cur: sqlite3.Cursor) -> None:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    for key, name in SYSTEM_FOLDERS.items():
        if not cur.execute("SELECT 1 FROM folders WHERE system_key = ?", (key,)).fetchone():
            cur.execute("INSERT INTO folders (name, parent_id, system_key, created_at) VALUES (?, NULL, ?, ?)", (name, key, now))


# What the cloud models of earlier versions stored: their choice, the consent, the services' addresses and
# models, and the dictation's permission. Analysis runs on Ollama only now
_CLOUD_SETTINGS = ("llm_provider", "llm_cloud_provider", "llm_cloud_consent", "llm_base_url_openai_compat",
                   "dictation_translate_cloud")


def drop_cloud_leftovers(cur: sqlite3.Cursor) -> None:
    """The API keys (the `secrets` table), the log of cloud requests and the cloud settings of earlier
    versions are deleted: a key must not stay on the disk once nothing uses it. Every start (cheap): a
    backup made by an older version may bring them back."""
    cur.execute("DROP TABLE IF EXISTS secrets")
    cur.execute("DROP TABLE IF EXISTS cloud_log")
    cur.execute(f"DELETE FROM settings WHERE key IN ({','.join('?' * len(_CLOUD_SETTINGS))}) "
                "OR key LIKE 'llm\\_model\\_%' ESCAPE '\\'", _CLOUD_SETTINGS)


def _sort_existing_meetings(cur: sqlite3.Cursor) -> None:
    """First start with folders: recordings made in the app go to "Recordings", everything else to
    "Imports". Older versions did not store the origin, so it is told from the file."""
    rec_id = cur.execute("SELECT id FROM folders WHERE system_key = 'recordings'").fetchone()[0]
    imp_id = cur.execute("SELECT id FROM folders WHERE system_key = 'imports'").fetchone()[0]
    uploads = str(UPLOADS_DIR.resolve()).casefold()
    for row in cur.execute("SELECT id, media_path, filename, created_at FROM meetings").fetchall():
        media = str(row[1] or "")
        in_uploads = media.casefold().startswith(uploads)
        name = Path(media).name
        # Recordings: the app's own mix ("<8 hex>_<title>.m4a") or the page's microphone file (.webm)
        recorded = in_uploads and (
            (name.lower().endswith(".m4a") and re.match(r"^[0-9a-f]{8}_", name))
            or (name.lower().endswith(".webm") and (row[2] or "").lower().endswith(".webm")
                and re.match(r"^[0-9a-f]{8}_(запись|recording)", name, re.IGNORECASE))
        )
        cur.execute(
            "UPDATE meetings SET folder_id = ?, source = ?, owns_media = ?, recorded_at = ? WHERE id = ?",
            (rec_id if recorded else imp_id, "recording" if recorded else ("import" if in_uploads else "local"),
             1 if in_uploads else 0, row[3] or "", row[0]),
        )


def is_video_path(path: str) -> bool:
    return Path(path or "").suffix.lower() in _VIDEO_EXTS


def is_video(row: Dict[str, Any]) -> bool:
    """A recording with a picture. Recordings made in the app are audio unless they captured the
    screen; for other files the extension decides (a .webm may be either, it is shown as video)."""
    if row.get("has_video") is not None:
        return bool(row["has_video"])
    return row.get("source") != "recording" and is_video_path(row.get("media_path") or "")


def _loads_list(raw: Optional[str]) -> List[Dict[str, Any]]:
    try:
        value = json.loads(raw or "[]")
        return value if isinstance(value, list) else []
    except Exception:
        return []


# How many times the text of each recording was written in this run: the meaning index (app/semantic.py)
# compares it before and after its embedding, which takes seconds, to know whether it embedded old text
text_edits: Dict[int, int] = {}


def _reindex_segments(conn: sqlite3.Connection, meeting_id: int, segments: List[Dict[str, Any]],
                      before: Optional[List[str]] = None) -> None:
    """Replaces the search index rows of one recording. Call inside the caller's transaction.
    `before` (the stored rows before an edit, see _write_segments): with the same lines, each with
    its own id, only the lines that changed are indexed again."""
    # The meaning index of this recording is out of date: app/semantic.py indexes it again a while
    # after the last edit, embedding only the chunks whose text changed
    conn.execute("UPDATE semantic_meta SET stale = 1, updated_at = datetime('now', 'localtime') WHERE meeting_id = ?",
                 (meeting_id,))
    text_edits[meeting_id] = text_edits.get(meeting_id, 0) + 1

    def seg_id(seg: Dict[str, Any]) -> int:
        return int(seg.get("id", 0) or 0)

    lines = segments
    if before is not None and len(before) == len(segments):
        old = [json.loads(r) for r in before]
        ids, old_ids = [seg_id(x) for x in segments], [seg_id(x) for x in old]
        if len(set(ids)) == len(ids) and len(set(old_ids)) == len(old_ids):
            rows = _segment_rows(segments)
            changed = [i for i, (r, o) in enumerate(zip(rows, before)) if r != o]
            _fts_delete(conn, meeting_id, [old_ids[i] for i in changed])
            lines = [segments[i] for i in changed]
        else:
            before = None
    if before is None or len(before) != len(segments):
        _fts_delete(conn, meeting_id)
    _fts_insert(
        conn,
        [
            (
                seg.get("text") or "",
                meeting_id,
                seg_id(seg),
                float(seg.get("start", 0.0) or 0.0),
                seg.get("speaker") or "SPEAKER_00",
            )
            for seg in lines
            if (seg.get("text") or "").strip()
        ],
    )


# Settings helpers
# The settings as last read: about a hundred places read them, some every few seconds (call detection,
# the calendar per event), each with a new connection. Only update_settings, init_db and a restored
# backup (forget_settings) change the table.
_settings_cache: Optional[Dict[str, str]] = None


def forget_settings() -> None:
    """The settings are read again at the next get_all_settings (the table was changed some other way)."""
    global _settings_cache
    with _db_lock:
        _settings_cache = None


def _one_notes_folder(cur) -> None:
    """One folder for the notes (asked by the user: «почему дважды выбирается папка?»): the vault and the folder
    inside it become the folder they made (app/obsidian.vault_dir), so the notes stay where they are; without a
    vault the folder inside it is dropped. Runs at every start: after it nothing is left to join."""
    row = cur.execute("SELECT value FROM settings WHERE key = 'obsidian_subfolder'").fetchone()
    sub = (row[0] if row else "") or ""
    if not sub.strip():
        return
    row = cur.execute("SELECT value FROM settings WHERE key = 'obsidian_vault'").fetchone()
    vault = ((row[0] if row else "") or "").strip()
    if vault:
        try:
            from app.obsidian import vault_dir
        except Exception:  # the app's packages are not there (the release CI): the two settings keep working
            return
        folder = vault_dir({"obsidian_vault": vault, "obsidian_subfolder": sub})
        cur.execute("UPDATE settings SET value = ? WHERE key = 'obsidian_vault'", (str(folder),))
    cur.execute("UPDATE settings SET value = '' WHERE key = 'obsidian_subfolder'")


def get_all_settings() -> Dict[str, str]:
    global _settings_cache
    cached = _settings_cache
    if cached is not None:
        return dict(cached)  # a copy: a caller changing it does not change the settings
    with _db_lock:
        conn = get_connection()
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
        conn.close()
        _settings_cache = {r["key"]: r["value"] for r in rows}
        return dict(_settings_cache)


def update_settings(new_settings: Dict[str, Any]) -> Dict[str, str]:
    global _settings_cache
    with _db_lock:
        conn = get_connection()
        try:
            for k, v in new_settings.items():
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (k, str(v)),
                )
            conn.commit()
        finally:
            _settings_cache = None
            conn.close()
    try:  # a setting a work mode decides, changed here, goes into the mode in force (app/work_modes.py)
        from app import work_modes

        work_modes.settings_written(list(new_settings))
    except ImportError:
        pass
    return get_all_settings()


# Dictionary helpers
def list_dictionary(active_only: bool = False) -> List[Dict[str, Any]]:
    with _db_lock:
        conn = get_connection()
        if active_only:
            rows = conn.execute(
                "SELECT * FROM dictionary WHERE active = 1 ORDER BY category, term"
            ).fetchall()
        else:
            rows = conn.execute("SELECT * FROM dictionary ORDER BY category, term").fetchall()
        conn.close()
        return [dict(r) for r in rows]


def _clean_variants(term: str, variants: str) -> str:
    from app.vocab import split_variants

    seen, out = {term.lower()}, []
    for v in split_variants(variants):
        if v.lower() not in seen:
            seen.add(v.lower())
            out.append(v)
    return ", ".join(out)


def add_dictionary_term(term: str, category: str = "Термин", variants: Optional[str] = None) -> Dict[str, Any]:
    term = " ".join(term.split())
    if not term:
        raise ValueError("Пустое слово")
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with _db_lock:
        conn = get_connection()
        conn.execute(
            """
            INSERT INTO dictionary (term, category, active, created_at, variants)
            VALUES (?, ?, 1, ?, ?)
            ON CONFLICT(term) DO UPDATE SET category = excluded.category, active = 1,
                variants = CASE WHEN ? THEN excluded.variants ELSE dictionary.variants END
            """,
            (term, category.strip() or "Термин", now, _clean_variants(term, variants or ""), variants is not None),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM dictionary WHERE term = ?", (term,)).fetchone()
        conn.close()
        return dict(row)


def toggle_dictionary_term(term_id: int, active: bool) -> None:
    with _db_lock:
        conn = get_connection()
        conn.execute("UPDATE dictionary SET active = ? WHERE id = ?", (1 if active else 0, term_id))
        conn.commit()
        conn.close()


def set_dictionary_variants(term_id: int, variants: str) -> None:
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT term FROM dictionary WHERE id = ?", (term_id,)).fetchone()
        if row:
            conn.execute("UPDATE dictionary SET variants = ? WHERE id = ?",
                         (_clean_variants(row["term"], variants), term_id))
            conn.commit()
        conn.close()


def rename_dictionary_term(term_id: int, term: Optional[str] = None, category: Optional[str] = None) -> None:
    """A word of the dictionary written anew (a typo in it, asked by the user) or put in another category;
    its spellings stay, without the new word itself."""
    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT term, variants FROM dictionary WHERE id = ?", (term_id,)).fetchone()
            if not row:
                return
            new = " ".join((term or "").split()) or row["term"]
            if new != row["term"]:
                other = conn.execute("SELECT id FROM dictionary WHERE term = ? AND id != ?", (new, term_id)).fetchone()
                if other:
                    raise ValueError("Такое слово уже есть в словаре")
                conn.execute("UPDATE dictionary SET term = ?, variants = ? WHERE id = ?",
                             (new, _clean_variants(new, row["variants"] or ""), term_id))
            if category is not None and category.strip():
                conn.execute("UPDATE dictionary SET category = ? WHERE id = ?", (category.strip()[:40], term_id))
            conn.commit()
        finally:
            conn.close()


def delete_dictionary_term(term_id: int) -> None:
    with _db_lock:
        conn = get_connection()
        conn.execute("DELETE FROM dictionary WHERE id = ?", (term_id,))
        conn.commit()
        conn.close()


def clear_dictionary() -> None:
    with _db_lock:
        conn = get_connection()
        conn.execute("DELETE FROM dictionary")
        conn.commit()
        conn.close()


# Meetings helpers
def _file_size(path: str) -> Optional[int]:
    try:
        return os.path.getsize(path) if path else None
    except OSError:
        return None


def create_meeting(
    title: str,
    filename: str,
    media_path: str,
    language: str = "auto",
    model_name: str = "large-v3-turbo",
    num_speakers_hint: int = 0,
    source: str = "import",
    folder_id: Optional[int] = None,
    owns_media: bool = False,
    recorded_at: str = "",
    title_is_default: bool = False,
    has_video: Optional[bool] = None,
    recorded_from: str = "",
) -> Dict[str, Any]:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    if not recorded_from:  # made in the program: its start; otherwise without a date: the day it is added
        recorded_from = "recording" if source in ("recording", "dictation") else ("" if recorded_at else "added")
    with _db_lock:
        conn = get_connection()
        cur = conn.cursor()
        if folder_id is None or not cur.execute("SELECT 1 FROM folders WHERE id = ?", (folder_id,)).fetchone():
            # New recordings land in the system folder of their kind
            key = {"recording": "recordings", "dictation": "dictations"}.get(source, "imports")
            row = cur.execute("SELECT id FROM folders WHERE system_key = ?", (key,)).fetchone()
            folder_id = row[0] if row else None
        cur.execute(
            """
            INSERT INTO meetings (
                title, filename, media_path, status, progress, stage_text,
                language, model_name, num_speakers_hint, created_at,
                folder_id, source, owns_media, recorded_at, title_is_default, has_video, media_size, recorded_from
            ) VALUES (?, ?, ?, 'queued', 0, 'В очереди на обработку...', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (title, filename, media_path, language, model_name, num_speakers_hint, now,
             folder_id, source, 1 if owns_media else 0, recorded_at or now, 1 if title_is_default else 0,
             None if has_video is None else int(bool(has_video)), _file_size(media_path), recorded_from),
        )
        meeting_id = cur.lastrowid
        conn.commit()
        row = conn.execute("SELECT * FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        m = _deserialize_meeting(dict(row), conn)
        conn.close()
    events.publish({"type": "list"})
    return m


def update_meeting_progress(
    meeting_id: int,
    status: Optional[str] = None,
    progress: Optional[int] = None,
    stage_text: Optional[str] = None,
    error_message: Optional[str] = None,
    duration: Optional[float] = None,
    audio_path: Optional[str] = None,
    return_status: Optional[str] = None,
) -> None:
    fields = []
    values = []
    if return_status is not None:
        fields.append("return_status = ?")
        values.append(return_status)
    if status is not None:
        fields.append("status = ?")
        values.append(status)
        if status == "completed":
            fields.append("completed_at = ?")
            values.append(datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
    if progress is not None:
        fields.append("progress = ?")
        values.append(int(max(0, min(100, progress))))
    if stage_text is not None:
        fields.append("stage_text = ?")
        values.append(stage_text)
    if error_message is not None:
        fields.append("error_message = ?")
        values.append(error_message)
    if duration is not None:
        fields.append("duration = ?")
        values.append(float(duration))
    if audio_path is not None:
        fields.append("audio_path = ?")
        values.append(audio_path)

    if not fields:
        return

    values.append(meeting_id)
    with _db_lock:
        conn = get_connection()
        conn.execute(f"UPDATE meetings SET {', '.join(fields)} WHERE id = ?", tuple(values))
        conn.commit()
        conn.close()

    event: Dict[str, Any] = {"type": "progress", "id": meeting_id}
    for key, value in (
        ("status", status),
        ("progress", None if progress is None else int(max(0, min(100, progress)))),
        ("stage_text", stage_text),
        ("error_message", error_message),
        ("duration", duration),
    ):
        if value is not None:
            event[key] = value
    from app import app_status

    asr_now = app_status.asr_model(meeting_id)
    if asr_now:
        event["asr_now"] = asr_now  # the model recognizing it now
    if meeting_id in app_status.mixing:
        event.update(_mix_fields(meeting_id))
    events.publish(event)


def _mix_fields(meeting_id: int) -> Dict[str, Any]:
    """A recording whose tracks are being mixed: when its mix begins (mix_wait: a time, 0 after the meeting,
    None not waiting) and whether it is deleted once mixed — both keys always, so the page drops an old value."""
    from app import app_status

    st = app_status.mix_state(meeting_id)
    return {"mix_wait": st.get("mix_wait"), "mix_why": st.get("mix_why"), "mix_deleting": bool(st.get("mix_deleting"))}


def save_meeting_results(
    meeting_id: int,
    speakers: Optional[Dict[str, Any]] = None,
    segments: Optional[List[Dict[str, Any]]] = None,
    summaries: Optional[Dict[str, Any]] = None,
    language: Optional[str] = None,
    reindex: bool = True,
    transcript_model: Optional[str] = None,
) -> None:
    """reindex=False: a partial transcript shown while recognizing (search is indexed at the end).
    transcript_model: the model the new segments were made with (see stash_transcript_for)."""
    fields = []
    values = []
    if transcript_model is not None:
        fields.append("transcript_model = ?, transcript_at = ?")
        values.extend([transcript_model, datetime.now().strftime("%Y-%m-%d %H:%M:%S")])
    if speakers is not None:
        fields.append("speakers_json = ?")
        values.append(json.dumps(speakers, ensure_ascii=False))
    summaries_at = len(values) if summaries is not None else -1
    if summaries is not None:
        fields.append("summaries_json = ?")
        values.append("")  # with the speakers' names as markers, below
    if language is not None:
        fields.append("language = ?")
        values.append(language)

    if not fields and segments is None:
        return

    values.append(meeting_id)
    with _db_lock:
        conn = get_connection()
        if segments is not None and not conn.execute("SELECT 1 FROM meetings WHERE id = ?", (meeting_id,)).fetchone():
            # deleted while it was transcribed: its lines would stay in the search for good (found in an audit)
            conn.close()
            return
        if summaries is not None or (speakers is not None and segments is not None and reindex):
            row = conn.execute("SELECT speakers_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            stored = _loads_dict(row[0]) if row else {}
            if summaries is not None:
                from app.speaker_refs import mark_summaries

                values[summaries_at] = json.dumps(mark_summaries(summaries, speakers if speakers is not None else stored),
                                                  ensure_ascii=False)
            elif row is not None:
                # a new transcript (another model, the merged one): the analysis follows its speakers
                _carry_refs(conn, meeting_id, lambda: _read_segments(conn, meeting_id), stored, segments, speakers, every=True)
        if fields:
            conn.execute(f"UPDATE meetings SET {', '.join(fields)} WHERE id = ?", tuple(values))
        if segments is not None:
            _write_segments(conn, meeting_id, segments)
            if reindex:
                _reindex_segments(conn, meeting_id, segments)
        conn.commit()
        conn.close()


_VERSION_COLUMNS = ("transcript_model, transcript_at, speakers_json, segments_backup_json, translations_json, language, "
                    "transcript_verified, merged_models_json")


def _stash_active(conn: sqlite3.Connection, meeting_id: int) -> Optional[str]:
    """Copies the transcript shown (with what belongs to it) into transcript_versions under its model;
    returns the model, None when there is no transcript or no model to file it under."""
    row = conn.execute(f"SELECT {_VERSION_COLUMNS} FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
    segments = _read_segments(conn, meeting_id)
    if not row or not row["transcript_model"] or not segments:
        return None
    data = {"segments": segments, "speakers": _loads_dict(row["speakers_json"]),
            "segments_backup": _loads_list(row["segments_backup_json"]), "translations": _loads_dict(row["translations_json"]),
            "language": row["language"] or "", "verified": bool(row["transcript_verified"]), "at": row["transcript_at"] or ""}
    if row["transcript_model"] == "merged":
        data["merged_models"] = _loads_list(row["merged_models_json"])
    conn.execute("INSERT OR REPLACE INTO transcript_versions (meeting_id, model, data) VALUES (?, ?, ?)",
                 (meeting_id, row["transcript_model"], json.dumps(data, ensure_ascii=False)))
    return row["transcript_model"]


def stash_transcript_for(meeting_id: int, model: str) -> None:
    """A job is about to save the transcript `model` made. The one shown, made with another model,
    is kept among the versions; what belongs only to it (translations, the verified flag) does not
    pass to the new text. An older version of this same model is replaced by the new one."""
    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT transcript_model FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            if row and row["transcript_model"] and row["transcript_model"] != model and _stash_active(conn, meeting_id):
                conn.execute("UPDATE meetings SET translations_json = '{}', transcript_verified = 0 WHERE id = ?", (meeting_id,))
            else:
                # the same model made it anew: «checked by a person» was said of the old text, not this one
                # (its translations are matched to the lines by their text and stay where they still fit)
                conn.execute("UPDATE meetings SET transcript_verified = 0 WHERE id = ?", (meeting_id,))
            conn.execute("DELETE FROM transcript_versions WHERE meeting_id = ? AND model = ?", (meeting_id, model))
            conn.commit()
        finally:
            conn.close()


def set_speaker_marks(meeting_id: int, marks: List[Dict[str, Any]]) -> None:
    """Who spoke when, as marked in the studio (app/transcriber.apply_speaker_marks names the voices)."""
    clean = []
    for mk in marks or []:
        try:
            at, name = float(mk.get("at")), " ".join(str(mk.get("name") or "").split())[:80]
        except (TypeError, ValueError, AttributeError):
            continue
        if name and 0 <= at < 24 * 3600:
            text = " ".join(str(mk.get("text") or "").split())[:200]  # a Teams caption line: matched by its words
            clean.append({"at": round(at, 2), "name": name, **({"text": text} if text else {})})
    with _db_lock:
        conn = get_connection()
        try:
            conn.execute("UPDATE meetings SET speaker_marks_json = ? WHERE id = ?",
                         (json.dumps(clean[:3000], ensure_ascii=False), meeting_id))
            conn.commit()
        finally:
            conn.close()


def set_merged_models(meeting_id: int, models: List[str]) -> None:
    """The models the merged transcript shown was made from (app/transcriber.py, both merges)."""
    with _db_lock:
        conn = get_connection()
        try:
            conn.execute("UPDATE meetings SET merged_models_json = ? WHERE id = ?", (json.dumps(list(models)), meeting_id))
            conn.commit()
        finally:
            conn.close()


def save_transcript_version(meeting_id: int, model: str, data: Dict[str, Any]) -> None:
    """Files a transcript `model` made among the versions without showing it (the precise mode:
    the other models of a recording, app/transcriber.py)."""
    with _db_lock:
        conn = get_connection()
        try:
            conn.execute("INSERT OR REPLACE INTO transcript_versions (meeting_id, model, data) VALUES (?, ?, ?)",
                         (meeting_id, model, json.dumps(data, ensure_ascii=False)))
            conn.commit()
        finally:
            conn.close()


def transcript_versions(conn: sqlite3.Connection, meeting_id: int) -> List[Dict[str, Any]]:
    """The models a recording has a stored transcript of (besides the one shown), with its date."""
    # read by SQLite itself: each version is the whole transcript with its words (MB for a long
    # recording), and every look at a recording asked for this list
    try:
        rows = conn.execute("SELECT model, json_extract(data, '$.at') AS at, json_array_length(data, '$.segments') AS n, "
                            "json_extract(data, '$.merged_models') AS mm "
                            "FROM transcript_versions WHERE meeting_id = ? AND json_valid(data) ORDER BY model",
                            (meeting_id,)).fetchall()
        return [_version_row(r["model"], r["at"], int(r["n"] or 0), _loads_list(r["mm"])) for r in rows]
    except sqlite3.OperationalError:  # an SQLite without JSON functions
        pass
    out = []
    for r in conn.execute("SELECT model, data FROM transcript_versions WHERE meeting_id = ? ORDER BY model", (meeting_id,)):
        try:
            data = json.loads(r["data"])
        except ValueError:
            continue
        out.append(_version_row(r["model"], data.get("at"), len(data.get("segments") or []), data.get("merged_models") or []))
    return out


def _version_row(model: str, at: Optional[str], lines: int, merged_models: Any) -> Dict[str, Any]:
    """One stored version for the page; a merged one names the models it was made from (the dialog
    «Распознать заново» starts from them)."""
    row: Dict[str, Any] = {"model": model, "at": at or "", "lines": lines}
    if model == "merged":
        row["models"] = [str(x) for x in (merged_models if isinstance(merged_models, list) else []) if isinstance(x, str)]
    return row


def all_transcripts(meeting_id: int) -> Dict[str, Dict[str, Any]]:
    """Every transcript of a recording by model: the one shown and the stored versions (for merging)."""
    with _db_lock:
        conn = get_connection()
        try:
            out = {}
            for r in conn.execute("SELECT model, data FROM transcript_versions WHERE meeting_id = ?", (meeting_id,)):
                try:
                    out[r["model"]] = json.loads(r["data"])
                except ValueError:
                    pass
            row = conn.execute(f"SELECT {_VERSION_COLUMNS} FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            segments = _read_segments(conn, meeting_id)
            if row and row["transcript_model"] and segments:
                out[row["transcript_model"]] = {"segments": segments, "speakers": _loads_dict(row["speakers_json"]),
                                                "language": row["language"] or ""}
            return out
        finally:
            conn.close()


def switch_transcript_version(meeting_id: int, model: str) -> bool:
    """Shows the transcript `model` made: the one shown goes to the versions, this one takes its
    place (search index included). False when there is no such version."""
    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT transcript_model FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            if not row:
                return False
            if row["transcript_model"] == model:
                return True
            got = conn.execute("SELECT data FROM transcript_versions WHERE meeting_id = ? AND model = ?",
                               (meeting_id, model)).fetchone()
            data = _version_data(meeting_id, model, got["data"]) if got else None
            if data is None:
                return False
            _stash_active(conn, meeting_id)
            _show_version(conn, meeting_id, model, data)
            conn.commit()
            return True
        finally:
            conn.close()


def read_transcript_version(meeting_id: int, model: str) -> Optional[Dict[str, Any]]:
    """A stored version as it is, without showing it (the page reads one made while the recording is
    still processed by its other models). None when there is no such version."""
    conn = get_connection()
    try:
        got = conn.execute("SELECT data FROM transcript_versions WHERE meeting_id = ? AND model = ?",
                           (meeting_id, model)).fetchone()
    finally:
        conn.close()
    return _version_data(meeting_id, model, got["data"]) if got else None


def _version_data(meeting_id: int, model: str, raw: Optional[str]) -> Optional[Dict[str, Any]]:
    """A stored version read back; None (and a line in the log) for a damaged one: one bad row made
    switching or deleting versions fail with an error."""
    try:
        data = json.loads(raw or "")
    except ValueError:
        data = None
    if not isinstance(data, dict):
        print(f"[db] the transcript version «{model}» of meeting {meeting_id} is damaged: skipped", flush=True)
        return None
    return data


def _show_version(conn: sqlite3.Connection, meeting_id: int, model: str, data: Dict[str, Any]) -> None:
    """A stored version takes the place of the transcript shown (which the caller has filed or dropped)."""
    segments = [s for s in data.get("segments") or [] if isinstance(s, dict)]
    backup = data.get("segments_backup") or []
    # A model's name stays the one the next Transcribe uses; the merged text and the Teams captions are
    # not made by one (Transcribe and the precise mode then failed on the model «teams»)
    next_model = ", model_name = ?" if model not in ("merged", "teams") else ""
    # the speakers named in the analysis: those of the version shown now (another model splits otherwise)
    row = conn.execute("SELECT speakers_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
    _carry_refs(conn, meeting_id, lambda: _read_segments(conn, meeting_id), _loads_dict(row[0]) if row else {},
                segments, data.get("speakers") or {}, every=True)
    conn.execute(
        "UPDATE meetings SET transcript_model = ?, transcript_at = ?, speakers_json = ?, segments_backup_json = ?, "
        f"translations_json = ?, language = ?, transcript_verified = ?, transcript_made_with = ''{next_model} WHERE id = ?",
        (model, data.get("at") or "", json.dumps(data.get("speakers") or {}, ensure_ascii=False),
         json.dumps(backup, ensure_ascii=False) if backup else "", json.dumps(data.get("translations") or {}, ensure_ascii=False),
         data.get("language") or "", 1 if data.get("verified") else 0, *([model] if next_model else []), meeting_id))
    conn.execute("UPDATE meetings SET merged_models_json = ? WHERE id = ?",
                 (json.dumps(data.get("merged_models") or [], ensure_ascii=False), meeting_id))
    _write_segments(conn, meeting_id, segments)
    _reindex_segments(conn, meeting_id, segments)
    conn.execute("DELETE FROM transcript_versions WHERE meeting_id = ? AND model = ?", (meeting_id, model))


def delete_transcript_version(meeting_id: int, model: str) -> bool:
    """Deletes the transcript one model made (the button next to the model dropdown). When it is the
    one shown, the best of the others takes its place (the merged one, then by the models'
    accuracy); with none left the recording has no transcript (its analysis stays). False when the
    recording has no transcript of this model."""
    from app.transcript_merge import MERGED, ranked

    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT transcript_model, language FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            if not row:
                return False
            if row["transcript_model"] != model:
                gone = conn.execute("DELETE FROM transcript_versions WHERE meeting_id = ? AND model = ?", (meeting_id, model)).rowcount
                conn.commit()
                return bool(gone)
            others = {r["model"]: r["data"] for r in conn.execute(
                "SELECT model, data FROM transcript_versions WHERE meeting_id = ?", (meeting_id,))}
            order = ([MERGED] if MERGED in others else []) + ranked([m for m in others if m != MERGED], row["language"] or "")
            best = next(((m, d) for m in order if (d := _version_data(meeting_id, m, others[m])) is not None), None)
            if best:
                _show_version(conn, meeting_id, best[0], best[1])
            else:
                conn.execute("UPDATE meetings SET transcript_model = '', transcript_at = '', speakers_json = '{}', "
                             "segments_backup_json = '', translations_json = '{}', transcript_verified = 0, "
                             "status = 'cleared', progress = 0, stage_text = '', error_message = '' WHERE id = ?", (meeting_id,))
                _write_segments(conn, meeting_id, [])
                _reindex_segments(conn, meeting_id, [])
            conn.commit()
            return True
        finally:
            conn.close()


def edit_meeting(meeting_id: int, mutate: Callable[[Dict[str, Any]], Iterable[str]],
                 resplit: bool = False) -> Optional[Dict[str, Any]]:
    """
    Changes the transcript and/or the participants of a recording in one step under the lock, so two
    edits at once (two segments, a rename while "apply voice profiles" runs) never undo each other.
    mutate(meeting) changes meeting["segments"] / ["speakers"] in place (and may set
    meeting["segments_backup"]) and returns what it changed: "segments", "speakers", "segments_backup".
    An exception leaves the recording as it was.
    Returns the recording after the change, or None when there is none.
    The speakers named in the analysis follow (app/speaker_refs.carry): a speaker that is gone (merged into
    another) goes over to the one that has its lines now; resplit=True (split anew, an id may now be someone
    else's): every speaker named is found again by its name, or by its time for a «Участник N».
    """
    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT * FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            if not row:
                return None
            m = _deserialize_meeting(dict(row), conn)
            # As text: mutate changes the lines (and their words) in place. Only rows that are stored
            # can be updated one by one (a transcript read from older JSON is written whole)
            stored = conn.execute("SELECT 1 FROM segments WHERE meeting_id = ? LIMIT 1", (meeting_id,)).fetchone()
            before = _segment_rows(m["segments"]) if stored else None
            # who said what before the change: the speakers named in the analysis follow a merge or a new split
            old_spans = [{"start": s.get("start"), "end": s.get("end"), "speaker": s.get("speaker")}
                         for s in m["segments"] if isinstance(s, dict)]
            old_speakers = json.loads(json.dumps(m.get("speakers") or {}))
            changed = set(mutate(m) or ())
            if "segments" in changed:
                _write_segments(conn, meeting_id, m["segments"], before)
                _reindex_segments(conn, meeting_id, m["segments"], before)
            if "speakers" in changed:
                conn.execute("UPDATE meetings SET speakers_json = ? WHERE id = ?",
                             (json.dumps(m["speakers"], ensure_ascii=False), meeting_id))
            if "segments_backup" in changed:
                backup = m.get("segments_backup") or []
                conn.execute("UPDATE meetings SET segments_backup_json = ? WHERE id = ?",
                             (json.dumps(backup, ensure_ascii=False) if backup else "", meeting_id))
            if not changed:
                return m
            if changed & {"segments", "speakers"}:
                sums = _carry_refs(conn, meeting_id, old_spans, old_speakers, m.get("segments") or [],
                                   m.get("speakers") or {}, every=resplit)
                if sums is not None:  # the names of the analysis as they are after the change (a rename)
                    from app.speaker_refs import resolve

                    m["summaries"] = resolve(sums, m.get("speakers") or {})
            conn.commit()
            if changed <= {"speakers"}:  # a rename or a colour: the recording read above, as it is now
                return m
            row = conn.execute("SELECT * FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            return _deserialize_meeting(dict(row), conn)
        finally:
            conn.close()


def summary_templates() -> List[Dict[str, Any]]:
    """Summary templates the user made: [{id, name, prompt}] (Settings → Analysis)."""
    try:
        items = json.loads(get_all_settings().get("summary_templates") or "[]")
    except ValueError:
        return []
    return [t for t in items if isinstance(t, dict) and t.get("id") and t.get("name") and t.get("prompt")]


def save_summary_templates(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    import re as _re

    clean = []
    for t in items[:30]:
        name, prompt = str(t.get("name") or "").strip()[:60], str(t.get("prompt") or "").strip()[:4000]
        tid = _re.sub(r"[^a-z0-9_-]", "", str(t.get("id") or "").lower())[:24]
        if name and prompt:
            clean.append({"id": tid or uuid.uuid4().hex[:8], "name": name, "prompt": prompt})
    update_settings({"summary_templates": json.dumps(clean, ensure_ascii=False)})
    return clean


def merge_summaries(meeting_id: int, updates: Dict[str, Any], remove: tuple = (),
                    lang: Optional[str] = None) -> Dict[str, Any]:
    """Sets some summaries of a recording, keeping the others: two analyses running at once (each
    takes minutes) must not overwrite each other's result. The names of the speakers in the new texts are
    kept as references to them (app/speaker_refs). Returns all summaries, with the speakers' names.
    A new overview keeps the language it was made in (lang; by default the one app/analysis_lang.py gives
    the recording now, as its makers asked for it): the «Язык» chip of «Анализ» shows it."""
    from app.speaker_refs import mark_summaries, resolve

    made_in = None
    if updates.get("protocol"):
        try:
            from app import analysis_lang

            made_in = lang or analysis_lang.for_meeting(meeting_id)
        except Exception:
            traceback.print_exc()
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT summaries_json, speakers_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        if row is None:
            conn.close()
            return {}
        current = _loads_dict(row[0])
        speakers = _loads_dict(row[1])
        current.update(mark_summaries(updates, speakers))
        for k in remove:
            current.pop(k, None)
        conn.execute("UPDATE meetings SET summaries_json = ? WHERE id = ?",
                     (json.dumps(current, ensure_ascii=False), meeting_id))
        if made_in:
            conn.execute("UPDATE meetings SET summary_lang = ? WHERE id = ?", (made_in, meeting_id))
        conn.commit()
        conn.close()
    return resolve(current, speakers)


def change_summaries(meeting_id: int, change, raw: bool = False) -> Dict[str, Any]:
    """Like merge_summaries, with the updates worked out from the summaries as they are at that moment
    (change: summaries → {key: new text}), under the lock: a section another job saved meanwhile is not
    overwritten by a change made from an older read. change sees the speakers' names (raw=True: the stored
    texts with their markers, app/speaker_refs; change(summaries, speakers) then). Returns all summaries,
    with the speakers' names."""
    from app.speaker_refs import mark_summaries, resolve

    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT summaries_json, speakers_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            if row is None:
                return {}
            current = _loads_dict(row[0])
            speakers = _loads_dict(row[1])
            updates = (change(dict(current), speakers) if raw else change(resolve(current, speakers))) or {}
            if updates:
                current.update(mark_summaries(updates, speakers))
                conn.execute("UPDATE meetings SET summaries_json = ? WHERE id = ?",
                             (json.dumps(current, ensure_ascii=False), meeting_id))
                conn.commit()
            return resolve(current, speakers)
        finally:
            conn.close()


def _carry_refs(conn: sqlite3.Connection, meeting_id: int, old_segments: Any, old_speakers: Dict[str, Any],
                new_segments: List[Dict[str, Any]], new_speakers: Dict[str, Any], every: bool) -> Optional[Dict[str, Any]]:
    """The speakers named in a recording's analysis carried over to its speakers after they changed (merged,
    split anew, another transcript shown: app/speaker_refs.carry), in the caller's transaction. old_segments
    may be a function giving them (read only when the analysis names a speaker). Returns the stored
    summaries when they name one, else None."""
    row = conn.execute("SELECT summaries_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
    raw = row[0] if row else ""
    if not raw or "⟦spk:" not in raw:
        return None
    from app.speaker_refs import carry, refresh_names

    sums = _loads_dict(raw)
    changed = carry(sums, old_segments() if callable(old_segments) else old_segments, old_speakers,
                    new_segments or [], new_speakers or {}, every)
    # and the name each keeps is the current one (a rename): shown when the speaker is gone later
    changed.update(refresh_names({**sums, **changed}, new_speakers or {}))
    if changed:
        sums.update(changed)
        conn.execute("UPDATE meetings SET summaries_json = ? WHERE id = ?", (json.dumps(sums, ensure_ascii=False), meeting_id))
    return sums


def save_segments_backup(meeting_id: int, segments: List[Dict[str, Any]]) -> None:
    """Keeps a copy of the segments before a destructive operation (e.g. filler cleanup)."""
    with _db_lock:
        conn = get_connection()
        conn.execute(
            "UPDATE meetings SET segments_backup_json = ? WHERE id = ?",
            (json.dumps(segments, ensure_ascii=False) if segments else "", meeting_id),
        )
        conn.commit()
        conn.close()


def filler_stats(meeting_id: int) -> Dict[str, Any]:
    """What the last cleanup removed, compared with the copy kept before it: how many words and
    how long they took to say. {"cleaned": False} when there is no such copy."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT segments_backup_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        current = _read_segments(conn, meeting_id)
        conn.close()
    if not row or not row["segments_backup_json"]:
        return {"cleaned": False, "words": 0, "seconds": 0.0}

    def words(segs: List[Dict[str, Any]]) -> Dict[tuple, float]:
        out = {}
        for s in segs:
            for w in s.get("words") or []:
                key = (round(float(w.get("start") or 0), 2), str(w.get("word") or "").strip().casefold().strip(".,!?…"))
                out[key] = max(0.0, float(w.get("end") or 0) - float(w.get("start") or 0))
        return out

    before, after = words(_loads_list(row["segments_backup_json"])), words(current)
    gone = [d for k, d in before.items() if k not in after]
    if not before:  # no word timings: count words of the text
        n_before = sum(len((s.get("text") or "").split()) for s in _loads_list(row["segments_backup_json"]))
        n_after = sum(len((s.get("text") or "").split()) for s in current)
        return {"cleaned": True, "words": max(0, n_before - n_after), "seconds": 0.0}
    return {"cleaned": True, "words": len(gone), "seconds": round(sum(gone), 1)}


def restore_segments_backup(meeting_id: int) -> bool:
    with _db_lock:
        conn = get_connection()
        row = conn.execute(
            "SELECT segments_backup_json FROM meetings WHERE id = ?", (meeting_id,)
        ).fetchone()
        if not row or not row["segments_backup_json"]:
            conn.close()
            return False
        restored = _loads_list(row["segments_backup_json"])
        _write_segments(conn, meeting_id, restored)
        conn.execute("UPDATE meetings SET segments_backup_json = '' WHERE id = ?", (meeting_id,))
        _reindex_segments(conn, meeting_id, restored)
        conn.commit()
        conn.close()
    return True


def update_meeting_fields(meeting_id: int, **fields: Any) -> None:
    allowed = {"title", "model_name", "language", "language_choice", "num_speakers_hint", "folder_id", "title_is_default", "obsidian_path", "obsidian_hash", "user_notes", "mfu",
               "transcript_verified", "audio_path", "transcript_made_with",
               "series_id", "calendar_json", "attendees_json", "analysis_lang", "title_source"}
    items = [(k, v) for k, v in fields.items() if k in allowed]
    if not items:
        return
    with _db_lock:
        conn = get_connection()
        conn.execute(
            f"UPDATE meetings SET {', '.join(f'{k} = ?' for k, _ in items)} WHERE id = ?",
            tuple(v for _, v in items) + (meeting_id,),
        )
        conn.commit()
        conn.close()
    events.publish({"type": "list"})
    if "title" in fields:
        try:  # its Obsidian note takes the new name (app/obsidian.follow)
            from app import obsidian

            obsidian.follow(meeting_id)
        except Exception:
            pass


# Files whose length could not be read, by recording: (its id, the file's mtime). Asked on every load of
# «Главная»: not read again until the file changes (found in the review: ffprobe ran on them each time)
_duration_failed: set = set()
# A recording still being made or mixed: its file is not whole yet, a length read now is not its own
_DURATION_UNSETTLED = ("recording", "mixing")


def fill_durations(meetings: List[Dict[str, Any]]) -> int:
    """The length of recordings that have none yet, read from their files and kept (reported by the user:
    the meeting hours of «Главная» stood still). It was written only when a transcription began, so a
    recording waiting in the queue, or whose transcription was cancelled, counted 0 hours. The dicts given
    get it too. Returns how many got one."""
    from app.audio_utils import get_media_duration

    lacking = {int(m["id"]): m for m in meetings if m.get("id") and float(m.get("duration") or 0) <= 0
               and m.get("status") not in _DURATION_UNSETTLED}
    if not lacking:
        return 0
    with _db_lock:  # the list given to the page has no file paths
        conn = get_connection()
        ids, rows = list(lacking), []
        for k in range(0, len(ids), 500):  # SQLite takes up to 999 values in one query
            part = ids[k:k + 500]
            rows += conn.execute(f"SELECT id, media_path, status FROM meetings WHERE id IN ({','.join('?' * len(part))})",
                                 part).fetchall()
        conn.close()
    found = []
    for mid, path, status in rows:
        if not path or status in _DURATION_UNSETTLED:
            continue
        try:
            key = (int(mid), Path(path).stat().st_mtime)
        except OSError:  # no such file
            continue
        if key in _duration_failed:
            continue
        try:
            d = float(get_media_duration(path) or 0)
        except Exception:
            d = 0.0
        if d > 0:
            lacking[int(mid)]["duration"] = d
            found.append((d, int(mid)))
        else:
            _duration_failed.add(key)
    if found:
        with _db_lock:
            conn = get_connection()
            conn.executemany("UPDATE meetings SET duration = ? WHERE id = ? AND (duration IS NULL OR duration <= 0) "
                             f"AND COALESCE(status, '') NOT IN ({','.join('?' * len(_DURATION_UNSETTLED))})",
                             [(d, mid, *_DURATION_UNSETTLED) for d, mid in found])
            conn.commit()
            conn.close()
    return len(found)


def relink_media(meeting_id: int, path: str) -> None:
    """The recording's file is now at `path` (it was moved; «Указать файл…»)."""
    with _db_lock:
        conn = get_connection()
        conn.execute("UPDATE meetings SET media_path = ?, filename = ? WHERE id = ?", (path, Path(path).name, meeting_id))
        conn.commit()
        conn.close()
    events.publish({"type": "list"})


_DUB_PATH_KEYS = ("path", "srt_path")


def _is_dub_file(p: Path) -> bool:
    """A file a dub made: in the data folder's dubs/ (app/dubbing.DUBS_DIR). Only these are deleted with
    a dub; a path of a restored database naming the database itself or bin/ffmpeg.exe is left alone."""
    try:
        return bool(p.name) and (DATA_DIR / "dubs").resolve() in p.resolve().parents
    except (OSError, RuntimeError, ValueError):
        return False


def _dub_paths_to_storage(entry: Dict[str, Any]) -> Dict[str, Any]:
    """Dub files live in the data folder; store them relative to it so moving the folder keeps them."""
    out = dict(entry)
    for key in _DUB_PATH_KEYS:
        if out.get(key):
            try:
                out[key] = Path(out[key]).resolve().relative_to(DATA_DIR).as_posix()
            except ValueError:
                pass
    return out


def _dub_paths_from_storage(entry: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(entry)
    for key in _DUB_PATH_KEYS:
        if out.get(key) and not Path(out[key]).is_absolute():
            out[key] = str(DATA_DIR / out[key])
    return out


def save_meeting_dub(meeting_id: int, entry: Dict[str, Any]) -> None:
    """Stores the result of a dubbing job; a newer dub for the same language replaces the old entry."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT dubs_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        if row is None:
            conn.close()
            return
        try:
            dubs = json.loads(row["dubs_json"] or "[]")
        except Exception:
            dubs = []
        replaced = [_dub_paths_from_storage(d) for d in dubs if d.get("lang") == entry.get("lang")]
        dubs = [d for d in dubs if d.get("lang") != entry.get("lang")] + [_dub_paths_to_storage(entry)]
        conn.execute("UPDATE meetings SET dubs_json = ? WHERE id = ?", (json.dumps(dubs, ensure_ascii=False), meeting_id))
        conn.commit()
        conn.close()
    for old in replaced:
        for key in ("path", "srt_path"):
            p = Path(old.get(key) or "")
            if p.exists() and _is_dub_file(p) and p.resolve() != Path(entry.get(key) or "").resolve():
                try:
                    p.unlink()
                except Exception:
                    pass


def delete_meeting_dub(meeting_id: int, lang: str) -> bool:
    """Removes one dub of a recording and its files (only the ones the app made, in the data folder)."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT dubs_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        if row is None:
            conn.close()
            return False
        try:
            dubs = json.loads(row["dubs_json"] or "[]")
        except Exception:
            dubs = []
        gone = [_dub_paths_from_storage(d) for d in dubs if d.get("lang") == lang]
        conn.execute("UPDATE meetings SET dubs_json = ? WHERE id = ?",
                     (json.dumps([d for d in dubs if d.get("lang") != lang], ensure_ascii=False), meeting_id))
        conn.commit()
        conn.close()
    for old in gone:
        for key in _DUB_PATH_KEYS:
            p = Path(old.get(key) or "")
            if p.exists() and _is_dub_file(p):
                delete_file(str(p))
    events.publish({"type": "list"})
    return bool(gone)


def get_meeting_translations_raw(meeting_id: int) -> Dict[str, Any]:
    """Stored translations as saved ({lang: entry}), see app/translation.py."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT translations_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        conn.close()
    return _loads_dict(row["translations_json"] if row else None)


def save_meeting_translation(meeting_id: int, lang: str, entry: Optional[Dict[str, Any]]) -> None:
    """Writes (or with entry=None removes) the translation of one language."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT translations_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        if row is None:
            conn.close()
            return
        data = _loads_dict(row["translations_json"])
        if entry is None:
            data.pop(lang, None)
        else:
            data[lang] = entry
        conn.execute(
            "UPDATE meetings SET translations_json = ? WHERE id = ?",
            (json.dumps(data, ensure_ascii=False), meeting_id),
        )
        conn.commit()
        conn.close()


def _loads_dict(raw: Optional[str]) -> Dict[str, Any]:
    try:
        value = json.loads(raw or "{}")
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def meeting_status(meeting_id: int) -> str:
    """The status alone (no transcript is read); "" when there is no such recording."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT status FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        conn.close()
    return str(row["status"] or "") if row else ""


def set_recording_media(meeting_id: int, media_path: str, has_video: bool) -> None:
    """A stopped recording gets the file its tracks were mixed into (app/api/recording.py): it owns it."""
    with _db_lock:
        conn = get_connection()
        try:
            conn.execute("UPDATE meetings SET media_path = ?, filename = ?, has_video = ?, owns_media = 1 WHERE id = ?",
                         (media_path, Path(media_path).name, 1 if has_video else 0, meeting_id))
            conn.commit()
        finally:
            conn.close()
    events.publish({"type": "list"})


def meeting_files(meeting_id: int) -> Optional[Dict[str, Any]]:
    """The files of a recording and what the player needs of them (no transcript is read): the media
    and thumbnail requests asked for the whole recording at every seek."""
    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT media_path, audio_path, duration, has_video, source FROM meetings WHERE id = ?",
                               (meeting_id,)).fetchone()
        finally:
            conn.close()
    if not row:
        return None
    d = dict(row)
    d["is_video"] = is_video(d)
    return d


# speaker_seconds of a recording until its lines change (_write_segments): «Все люди» and the speakers
# across the library read it for every recording, and a scan of all lines held the database for long
_speaker_seconds_cache: Dict[int, Dict[str, float]] = {}
SPEAKER_SECONDS_STEP = 40  # recordings read under one hold of the lock


def _talk_from_lines(conn: sqlite3.Connection, ids: List[int], out: Dict[int, Dict[str, float]]) -> None:
    """speaker_seconds of these recordings worked out from their lines, and kept (speaker_talk). Call with
    _db_lock held: the reading and the keeping in one hold, so no change of the lines comes between."""
    q = (f"SELECT meeting_id, json_extract(data, '$.speaker') AS spk, "
         f"SUM(MAX(0.0, COALESCE(json_extract(data, '$.end'), 0) - COALESCE(json_extract(data, '$.start'), 0))) AS sec "
         f"FROM segments WHERE meeting_id IN ({','.join('?' * len(ids))}) GROUP BY meeting_id, spk")
    try:
        for r in conn.execute(q, ids):
            out[r["meeting_id"]][r["spk"]] = float(r["sec"] or 0.0)
    except sqlite3.OperationalError:  # SQLite without JSON functions
        for mid in ids:
            for seg in _read_segments(conn, mid):
                spk = seg.get("speaker")
                out[mid][spk] = out[mid].get(spk, 0.0) + max(0.0, float(seg.get("end") or 0) - float(seg.get("start") or 0))
    try:
        conn.executemany("INSERT OR REPLACE INTO speaker_talk (meeting_id, data) VALUES (?, ?)",
                         [(mid, json.dumps({str(k): v for k, v in out[mid].items() if k is not None})) for mid in ids])
        conn.commit()
    except sqlite3.Error:  # read-only, busy, or a database not opened by init_db: worked out again next time
        pass


def speaker_seconds(meeting_ids: Iterable[int]) -> Dict[int, Dict[str, float]]:
    """How long each speaker talks in each recording: {meeting_id: {speaker_id: seconds}}, read from
    the lines without loading whole transcripts."""
    asked = [int(i) for i in meeting_ids]
    cached = {i: dict(_speaker_seconds_cache[i]) for i in asked if i in _speaker_seconds_cache}
    ids = [i for i in asked if i not in cached]
    out: Dict[int, Dict[str, float]] = {i: {} for i in ids}
    if not ids:
        return cached
    # A few recordings at a time, the lock let go between them: the first reading after a start goes
    # through every line of the library (seconds for thousands of recordings), and held in one piece it
    # stopped every other request and the worker's progress meanwhile
    for i in range(0, len(ids), SPEAKER_SECONDS_STEP):
        part = ids[i:i + SPEAKER_SECONDS_STEP]
        with _db_lock:
            conn = get_connection()
            try:
                marks = ','.join('?' * len(part))
                kept = {}
                try:
                    for r in conn.execute(f"SELECT meeting_id, data FROM speaker_talk WHERE meeting_id IN ({marks})", part):
                        kept[r["meeting_id"]] = _loads_dict(r["data"])
                except sqlite3.OperationalError:  # a database not opened by init_db yet
                    pass
                for mid, talk in kept.items():
                    out[mid] = {k: float(v or 0.0) for k, v in talk.items()}
                part_new = [mid for mid in part if mid not in kept]
                if part_new:
                    _talk_from_lines(conn, part_new, out)
            finally:
                conn.close()
                for mid in part:  # under the lock: an edit (_write_segments) drops it after, never before
                    _speaker_seconds_cache[mid] = dict(out[mid])
        time.sleep(0.002)  # the lock is not handed over by itself: a thread waiting for it gets it now
    return {**out, **cached}


def meeting_langs(meeting_id: int) -> Dict[str, Any]:
    """The languages of a recording without its transcript: the one heard, the analysis' choice, the summary's,
    and how it was recognized (several languages: app/analysis_lang.resolve)."""
    with _db_lock:
        conn = get_connection()
        try:
            row = conn.execute("SELECT language, analysis_lang, summary_lang, transcript_made_with FROM meetings WHERE id = ?",
                               (meeting_id,)).fetchone()
        finally:
            conn.close()
    return dict(row) if row else {}


def get_meeting(meeting_id: int) -> Optional[Dict[str, Any]]:
    with _db_lock:
        conn = get_connection()
        try:  # closed also when a damaged row fails to read (audit В20: the connection stayed open)
            row = conn.execute("SELECT * FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
            m = _deserialize_meeting(dict(row), conn) if row else None
        finally:
            conn.close()
    if m is not None:
        try:
            from app.features import feature_map, suggestion_map

            m["features"] = feature_map([meeting_id]).get(meeting_id, [])
            m["feature_suggestions"] = suggestion_map([meeting_id]).get(meeting_id, [])
        except Exception:
            traceback.print_exc()
    return m


_LIST_COLUMNS = """id, title, filename, media_path, duration, status, progress, stage_text,
    error_message, language, model_name, num_speakers_hint,
    speakers_json, created_at, completed_at, folder_id, source, recorded_at, recorded_from, has_video, media_size, series_id,
    transcript_verified, transcript_model,
    obsidian_path, exports_json,
    has_transcript, has_summary,
    CASE WHEN has_summary = 1 AND summaries_json LIKE '{"error"%' AND length(summaries_json) < 4000
         THEN summaries_json END AS summary_probe"""

# What a recording has been through, for the badges in the library: the languages of its
# translations and dubs (read inside SQLite, so the large JSON is not loaded for every row)
_LIST_LANGS_SQL = """,
    (SELECT group_concat(key) FROM json_each(CASE WHEN json_valid(translations_json) THEN translations_json ELSE '{}' END)) AS tr_langs,
    (SELECT group_concat(json_extract(value, '$.lang')) FROM json_each(CASE WHEN json_valid(dubs_json) THEN dubs_json ELSE '[]' END)) AS dub_langs"""


def meeting_briefs(ids: List[int]) -> Dict[int, Dict[str, Any]]:
    """Title and progress of a few recordings (the queue, polled often): no full library scan."""
    if not ids:
        return {}
    with _db_lock:
        conn = get_connection()
        rows = conn.execute(
            f"SELECT id, title, status, progress, stage_text FROM meetings WHERE id IN ({','.join('?' * len(ids))})",
            [int(i) for i in ids]).fetchall()
        conn.close()
    return {r["id"]: dict(r) for r in rows}


def meeting_speech_choice(meeting_id: int) -> Dict[str, Any]:
    """The model and the language chosen for a recording (the queue asks while live captions run): one short row."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT model_name, language, language_choice FROM meetings WHERE id = ?",
                           (int(meeting_id),)).fetchone()
        conn.close()
    return dict(row) if row else {}


# The participants of each recording as the list shows them (names, colours: no voice prints), kept by
# the text they were read from: a library of thousands parsed megabytes of voice prints at every list
_LIST_SPEAKERS: Dict[int, Tuple[int, Dict[str, Any]]] = {}


def _list_speakers(meeting_id: int, raw: str) -> Dict[str, Any]:
    key = hash(raw)
    hit = _LIST_SPEAKERS.get(meeting_id)
    if hit and hit[0] == key:
        return hit[1]
    try:
        speakers = json.loads(raw or "{}")
    except Exception:
        speakers = {}
    # without the voice prints (192 numbers each): the list went to the page with all of them every
    # 30 s and after every event, megabytes for a large library; one recording's reading has them
    if isinstance(speakers, dict):
        speakers = {k: {f: v for f, v in sp.items() if f != "embedding"} if isinstance(sp, dict) else sp
                    for k, sp in speakers.items()}
    else:
        speakers = {}
    _LIST_SPEAKERS[meeting_id] = (key, speakers)
    return speakers


def _has_results(probe: Optional[str]) -> bool:
    """summaries_json that may be only an error (read when it starts with one): any other section filled."""
    if not probe:
        return True
    try:
        sums = json.loads(probe)
    except ValueError:
        return True
    return not isinstance(sums, dict) or any(k != "error" and str(v or "").strip() for k, v in sums.items())


def list_meetings() -> List[Dict[str, Any]]:
    with _db_lock:  # only the reading holds the lock; what is made of the rows is done after it
        conn = get_connection()
        try:
            rows = conn.execute(f"SELECT {_LIST_COLUMNS}{_LIST_LANGS_SQL} FROM meetings ORDER BY id DESC").fetchall()
        except sqlite3.OperationalError:  # SQLite without JSON functions
            rows = conn.execute(f"SELECT {_LIST_COLUMNS}, translations_json, dubs_json FROM meetings ORDER BY id DESC").fetchall()
        conn.close()
    result = []
    unmeasured = []
    if len(_LIST_SPEAKERS) > 2 * len(rows) + 100:  # deleted recordings
        _LIST_SPEAKERS.clear()
    for r in rows:
        d = dict(r)
        if "translations_json" in d:
            d["tr_langs"] = ",".join(_loads_dict(d.pop("translations_json")))
            try:
                d["dub_langs"] = ",".join(str(x.get("lang")) for x in json.loads(d.pop("dubs_json") or "[]"))
            except Exception:
                d["dub_langs"] = ""
        d["translations_langs"] = [x for x in (d.pop("tr_langs") or "").split(",") if x]
        d["dub_langs"] = [x for x in (d.pop("dub_langs") or "").split(",") if x and x != "None"]
        d["has_transcript"] = bool(d["has_transcript"])
        # an analysis that failed keeps only its error: that is no results (found by the user: «Итоги готовы»,
        # «Открыть итоги» and an empty analysis)
        d["has_summary"] = bool(d["has_summary"]) and _has_results(d.pop("summary_probe", None))
        d["speakers"] = {k: dict(v) if isinstance(v, dict) else v
                         for k, v in _list_speakers(d["id"], d.pop("speakers_json", "{}") or "{}").items()}
        d["is_video"] = is_video(d)
        d["exports"] = [p for p in _loads_list(d.pop("exports_json", None)) if isinstance(p, str)]
        # Measured once and kept: the list must not touch every file (a network drive is slow)
        if d.get("media_size") is None:
            d["media_size"] = _file_size(d.get("media_path") or "")
            if d["media_size"] is not None:
                unmeasured.append((d["media_size"], d["id"]))
        d["size_bytes"] = d.pop("media_size") or 0
        d.pop("media_path", None)
        if d.get("status") == "mixing":
            d.update(_mix_fields(d["id"]))
        result.append(d)
    try:  # the features each recording is about, and the model's suggestions (app/features.py)
        from app.features import feature_map, suggestion_map

        tags, guesses = feature_map(), suggestion_map()
        for d in result:
            d["features"] = tags.get(d["id"], [])
            d["feature_suggestions"] = guesses.get(d["id"], [])
    except Exception:
        traceback.print_exc()
    if unmeasured:
        with _db_lock:
            conn = get_connection()
            conn.executemany("UPDATE meetings SET media_size = ? WHERE id = ?", unmeasured)
            conn.commit()
            conn.close()
    return result


def delete_file(path: str) -> bool:
    """Deletes a file of the app. Windows refuses while a file is open (the player streams it): such a
    file is remembered and deleted at the next start (retry_pending_deletes), never left forever."""
    p = Path(path)
    try:
        p.unlink(missing_ok=True)
        return True
    except OSError as e:
        print(f"[delete] {path}: {e} (deleted at the next start)", flush=True)
    with _db_lock:
        conn = get_connection()
        conn.execute("CREATE TABLE IF NOT EXISTS pending_deletes (path TEXT PRIMARY KEY, since TEXT NOT NULL)")
        conn.execute("INSERT OR IGNORE INTO pending_deletes (path, since) VALUES (?, datetime('now'))", (str(p),))
        conn.commit()
        conn.close()
    return False


def retry_pending_deletes() -> int:
    """Files that could not be deleted before (see delete_file); returns how many are gone now."""
    with _db_lock:
        conn = get_connection()
        conn.execute("CREATE TABLE IF NOT EXISTS pending_deletes (path TEXT PRIMARY KEY, since TEXT NOT NULL)")
        paths = [r["path"] for r in conn.execute("SELECT path FROM pending_deletes").fetchall()]
        conn.close()
    gone = []
    for path in paths:
        try:
            Path(path).unlink(missing_ok=True)
            gone.append(path)
        except OSError:
            pass
    if gone:
        with _db_lock:
            conn = get_connection()
            conn.executemany("DELETE FROM pending_deletes WHERE path = ?", [(g,) for g in gone])
            conn.commit()
            conn.close()
    return len(gone)


def remove_media(meeting_id: int) -> bool:
    """Deletes the sound of a recording and keeps its transcript and analysis (privacy settings, or
    by hand). Only files the app made or copied in; a file used in place is the user's and stays."""
    m = get_meeting(meeting_id)
    if not m or m.get("media_removed"):
        return False
    paths = [m.get("audio_path")]
    if m.get("owns_media"):
        paths.append(m.get("media_path"))
    for p_str in paths:
        if p_str:
            delete_file(p_str)
    with _db_lock:
        conn = get_connection()
        if m.get("owns_media"):
            conn.execute("UPDATE meetings SET media_path = '', audio_path = '', media_removed = 1, media_size = 0 WHERE id = ?", (meeting_id,))
        else:
            conn.execute("UPDATE meetings SET audio_path = '' WHERE id = ?", (meeting_id,))
        conn.commit()
        conn.close()
    (DATA_DIR / "thumbs" / f"{meeting_id}.jpg").unlink(missing_ok=True)
    events.publish({"type": "list"})
    return bool(m.get("owns_media"))


def expired_media_ids(days: int) -> List[int]:
    """Completed recordings that still keep their sound, older than `days` both by when they were made and
    by when they came into the app: an old file imported today keeps its sound for `days` too, and so does
    the sound a backup's restore put back today."""
    if days <= 0:
        return []
    from datetime import datetime, timedelta

    cutoff = (datetime.now() - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
    with _db_lock:
        conn = get_connection()
        rows = conn.execute(
            "SELECT id FROM meetings WHERE status = 'completed' AND owns_media = 1 AND COALESCE(media_removed, 0) = 0 "
            "AND media_path != '' AND COALESCE(NULLIF(recorded_at, ''), created_at) < ? AND created_at < ? "
            "AND COALESCE(media_restored_at, '') < ?",
            (cutoff, cutoff, cutoff)).fetchall()
        conn.close()
    return [int(r["id"]) for r in rows]


def add_export_path(meeting_id: int, path: str) -> None:
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT exports_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        if row is not None:
            items = [p for p in _loads_list(row[0]) if p != path] + [path]
            conn.execute("UPDATE meetings SET exports_json = ? WHERE id = ?",
                         (json.dumps(items[-200:], ensure_ascii=False), meeting_id))
            conn.commit()
        conn.close()


# Work folders of the data folder whose files belong to recordings (exports and recordings are the
# user's files and are never scanned)
ORPHAN_DIRS = ("uploads", "audio", "dubs", "thumbs")
ORPHAN_MIN_AGE_SEC = 24 * 3600  # younger files may belong to work in progress (an upload, a dub)
_ID_NAME = re.compile(r"^(?:meeting_|work_meeting_)?(\d+)(?=[._]|$)")


def orphan_files() -> List[Path]:
    """Files in the work folders that no recording refers to: left by a crash, a failed delete or an
    older version. A file named after a recording that exists (thumbs/12.jpg, audio/meeting_12.wav)
    or changed within a day is kept; system_*.wav belongs to the start-up recovery of recordings."""
    import time

    with _db_lock:
        conn = get_connection()
        rows = conn.execute("SELECT id, media_path, audio_path, dubs_json FROM meetings").fetchall()
        conn.close()
    ids = {int(r["id"]) for r in rows}
    used = set()
    for r in rows:
        paths = [r["media_path"], r["audio_path"]]
        try:
            for d in json.loads(r["dubs_json"] or "[]"):
                d = _dub_paths_from_storage(d)
                paths += [d.get("path"), d.get("srt_path")]
        except (ValueError, TypeError):
            pass
        for p in paths:
            if p:
                try:
                    used.add(os.path.normcase(str(Path(p).resolve())))
                except OSError:
                    pass
    now = time.time()
    out: List[Path] = []
    for folder in ORPHAN_DIRS:
        base = DATA_DIR / folder
        if not base.is_dir():
            continue
        for p in base.rglob("*"):
            try:
                if not p.is_file() or p.is_symlink() or now - p.stat().st_mtime < ORPHAN_MIN_AGE_SEC:
                    continue
            except OSError:
                continue
            if folder == "uploads" and p.name.startswith("system_"):
                continue
            if os.path.normcase(str(p.resolve())) in used:
                continue
            # A file (or a dub's work folder) named after a recording that still exists
            m = _ID_NAME.match(p.relative_to(base).parts[0])
            if m and int(m.group(1)) in ids:
                continue
            out.append(p)
    return out


def delete_orphan_files() -> Dict[str, int]:
    """Deletes what orphan_files() finds; {"files": n, "bytes": freed}."""
    files, freed = 0, 0
    for p in orphan_files():
        try:
            size = p.stat().st_size
        except OSError:
            continue
        if delete_file(str(p)):
            files += 1
            freed += size
    for folder in ORPHAN_DIRS:  # the work folders of dubs emptied above, deepest first
        base = DATA_DIR / folder
        if not base.is_dir():
            continue
        for d in sorted((x for x in base.rglob("*") if x.is_dir()), key=lambda x: len(x.parts), reverse=True):
            try:
                d.rmdir()  # only an empty folder goes
            except OSError:
                pass
    return {"files": files, "bytes": freed}


def _other_meetings_use(meeting_id: int, path: str) -> bool:
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT 1 FROM meetings WHERE id != ? AND media_path = ? LIMIT 1", (meeting_id, path)).fetchone()
        conn.close()
    return row is not None


def delete_meeting(meeting_id: int, with_source: bool = False, with_exports: bool = False,
                   with_note: bool = False) -> bool:
    """with_source: the media file used in place (added by its path) is deleted too; with_exports: the
    files its exports saved; with_note: its Obsidian note."""
    meeting = get_meeting(meeting_id)
    if not meeting:
        return False
    extra = (meeting.get("exports") or []) if with_exports else []
    if with_note and meeting.get("obsidian_path"):
        extra.append(meeting["obsidian_path"])
    for p_str in extra:
        try:
            Path(p_str).unlink(missing_ok=True)
        except OSError as e:
            print(f"[delete] {p_str}: {e}", flush=True)
    if with_source and meeting.get("source") == "local" and meeting.get("media_path") \
            and not _other_meetings_use(meeting_id, meeting["media_path"]):  # another recording of the same file keeps it
        # a file Windows keeps open (the player read it) goes at the next start, not never (an outside review)
        delete_file(meeting["media_path"])

    dub_paths = [d.get(k) for d in meeting.get("dubs") or [] for k in ("path", "srt_path")]
    for p_str in dub_paths:
        if p_str and Path(p_str).exists() and _is_dub_file(Path(p_str)):
            delete_file(p_str)
    owned = [meeting.get("media_path")] if meeting.get("owns_media") else []
    for p_str in [meeting.get("media_path"), meeting.get("audio_path")]:
        if p_str:
            p = Path(p_str)
            # Files in the data folder, and the app's own recordings wherever the recordings folder is;
            # a file used in place (added by its path) is never touched
            if p.exists() and (DATA_DIR in p.resolve().parents or p_str in owned):
                delete_file(p_str)
    thumb = DATA_DIR / "thumbs" / f"{meeting_id}.jpg"
    thumb.unlink(missing_ok=True)
    (AUDIO_DIR / f"meeting_{meeting_id}.peaks.json").unlink(missing_ok=True)  # the player's waveform

    with _db_lock:
        conn = get_connection()
        conn.execute("DELETE FROM meetings WHERE id = ?", (meeting_id,))
        conn.execute("DELETE FROM segments WHERE meeting_id = ?", (meeting_id,))
        _speaker_seconds_cache.pop(meeting_id, None)
        conn.execute("DELETE FROM transcript_versions WHERE meeting_id = ?", (meeting_id,))
        _fts_delete(conn, meeting_id)
        conn.execute("DELETE FROM semantic_chunks WHERE meeting_id = ?", (meeting_id,))
        conn.execute("DELETE FROM semantic_meta WHERE meeting_id = ?", (meeting_id,))
        # its tasks, the tasks deleted from it (they were examples for the model: a recording kept to
        # local analysis must not leave them behind) and its feature tags (app/features.py)
        for table in ("commitments", "commitments_dismissed", "meeting_features", "feature_suggestions", "feature_declined"):
            try:
                conn.execute(f"DELETE FROM {table} WHERE meeting_id = ?", (meeting_id,))
            except sqlite3.OperationalError:
                pass  # the table is made on first use of its module
        conn.commit()
        conn.close()
    events.publish({"type": "list"})
    return True


def clear_results(meeting_id: int) -> bool:
    """Everything the processing made (transcript, speakers, summaries, translations, promises,
    search index) is deleted; the sound, the title and the user's notes stay. Status "cleared": the
    recording waits for Retry. Dubs (made from the old transcript) go with their files, and exports
    waiting for the end of processing are dropped: they would run on the next Retry unasked."""
    m = get_meeting(meeting_id)
    if not m:
        return False
    for d in m.get("dubs") or []:
        for key in _DUB_PATH_KEYS:
            p = Path(d.get(key) or "")
            if p.exists() and _is_dub_file(p):
                delete_file(str(p))
    with _db_lock:
        conn = get_connection()
        conn.execute(
            "UPDATE meetings SET segments_json = '', has_transcript = 0, speakers_json = '{}', summaries_json = '{}', translations_json = '{}', "
            "segments_backup_json = '', dubs_json = '[]', pending_exports_json = '[]', status = 'cleared', progress = 0, "
            "stage_text = '', error_message = '', transcript_verified = 0, transcript_model = '', transcript_at = '' WHERE id = ?",
            (meeting_id,))
        conn.execute("DELETE FROM segments WHERE meeting_id = ?", (meeting_id,))
        _speaker_seconds_cache.pop(meeting_id, None)
        # the Teams captions stay: read during the recording, they cannot be made again
        conn.execute("DELETE FROM transcript_versions WHERE meeting_id = ? AND model != 'teams'", (meeting_id,))
        _fts_delete(conn, meeting_id)
        conn.execute("DELETE FROM semantic_chunks WHERE meeting_id = ?", (meeting_id,))
        conn.execute("DELETE FROM semantic_meta WHERE meeting_id = ?", (meeting_id,))
        try:
            conn.execute("DELETE FROM commitments WHERE meeting_id = ?", (meeting_id,))
        except sqlite3.OperationalError:
            pass
        conn.commit()
        conn.close()
    events.publish({"type": "list"})
    return True


# What is done to a recording when it is transcribed, chosen per recording above the text (the
# "Recognition" row); what a recording has not chosen comes from the settings
# (fillers are no longer taken out of the text: «Без запинок» is a view, so there is no switch for them)
PROCESSING_KEYS = ("denoise", "loudnorm", "leveling", "vad", "diarization", "summary", "ensemble",
                   "transcribe")  # transcribe: false — the import window's «add without recognition»


ENSEMBLE_MODELS_KEY = "ensemble_models"  # the models of the precise mode for one recording (a list, checked by the API)


def effective_processing(stored: Optional[Dict[str, Any]], settings: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    s = settings if settings is not None else get_all_settings()
    on = lambda key: (s.get(key) or "true").lower() == "true"  # noqa: E731
    # proc_*: one switch each, saved by the import window; without them both follow audio_enhance
    sound = lambda key: on(key) if s.get(key) else on("audio_enhance")  # noqa: E731
    out = {
        "denoise": sound("proc_denoise"),  # FFmpeg: hiss and hum, clicks, the voice band
        "loudnorm": sound("proc_loudnorm"),  # FFmpeg: loudness levelled over time
        "leveling": on("proc_leveling"),  # quiet parts raised before GigaAM / Parakeet (asr_onnx.level)
        "vad": on("vad_filter"),  # Whisper skips the silence
        "diarization": on("diarization_enabled"),
        "summary": on("auto_summary"),  # the analysis right after the transcript
        # the precise mode: other models recognize the recording too, their versions are merged
        "ensemble": (s.get("asr_ensemble") or "false").lower() == "true",
    }
    out.update({k: bool(v) for k, v in (stored or {}).items() if k in PROCESSING_KEYS})
    # the models of the precise mode chosen for this recording («Распознать заново»); none: the settings'
    models = (stored or {}).get(ENSEMBLE_MODELS_KEY)
    if out["ensemble"] and isinstance(models, list) and models:
        out[ENSEMBLE_MODELS_KEY] = [str(x) for x in models]
    return out


def _flag(v: Any) -> bool:
    """A switch of the processing: true/false, or the words of a form ("false" is off, not a non-empty string)."""
    if isinstance(v, str):
        return v.strip().lower() in ("true", "1", "yes", "on")
    return bool(v)


def meeting_processing(meeting_id: int) -> Dict[str, Any]:
    """The processing of a recording as its job does it now: chosen for it, else the settings (effective_processing)."""
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT processing_json FROM meetings WHERE id = ?", (int(meeting_id),)).fetchone()
        conn.close()
    return effective_processing(_loads_dict(row[0]) if row else None)


def set_processing_flag(meeting_id: int, key: str, on: bool) -> None:
    """One switch of a recording's processing, the others kept (a step turned off or on in the queue). Unlike
    set_meeting_processing, an analysis cancelled in the queue stays cancelled."""
    if key not in PROCESSING_KEYS:
        raise ValueError(key)
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT processing_json FROM meetings WHERE id = ?", (int(meeting_id),)).fetchone()
        stored = _loads_dict(row[0]) if row else {}
        stored[key] = bool(on)
        conn.execute("UPDATE meetings SET processing_json = ? WHERE id = ?", (json.dumps(stored), int(meeting_id)))
        conn.commit()
        conn.close()


def set_meeting_processing(meeting_id: int, processing: Dict[str, Any]) -> None:
    clean: Dict[str, Any] = {k: _flag(v) for k, v in (processing or {}).items() if k in PROCESSING_KEYS}
    models = (processing or {}).get(ENSEMBLE_MODELS_KEY)
    if clean.get("ensemble") and isinstance(models, list):
        picked = list(dict.fromkeys(str(x).strip() for x in models if str(x).strip()))[:8]
        if picked:
            clean[ENSEMBLE_MODELS_KEY] = picked
    with _db_lock:
        conn = get_connection()
        conn.execute("UPDATE meetings SET processing_json = ? WHERE id = ?", (json.dumps(clean), meeting_id))
        conn.commit()
        conn.close()
    try:  # chosen again by the user: an analysis cancelled earlier in the queue follows what is chosen now
        from app import meeting_guard

        meeting_guard.unskip(meeting_id)
    except Exception:
        traceback.print_exc()


_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
DEFAULT_SPEAKER_COLOR = "#0A84FF"


def _num(value: Any) -> float:
    try:
        x = float(value)
    except (TypeError, ValueError):
        return 0.0
    return x if x == x and abs(x) != float("inf") else 0.0


def _sanitize_display(d: Dict[str, Any]) -> None:
    """What the page puts into markup as is: times and ids are numbers, colours are #rrggbb. A
    database restored from someone else's backup cannot carry markup in them (the app itself only
    ever writes such values)."""
    speakers = d.get("speakers")
    if isinstance(speakers, dict):
        for info in speakers.values():
            if isinstance(info, dict) and not _COLOR_RE.match(str(info.get("color") or "")):
                info["color"] = DEFAULT_SPEAKER_COLOR
    else:
        d["speakers"] = {}
    for seg in d.get("segments") or []:
        seg["start"], seg["end"] = _num(seg.get("start")), _num(seg.get("end"))
        if "id" in seg:
            try:
                seg["id"] = int(seg["id"])
            except (TypeError, ValueError):
                seg["id"] = 0


def _deserialize_meeting(d: Dict[str, Any], conn: sqlite3.Connection) -> Dict[str, Any]:
    d["has_segments_backup"] = bool(d.pop("segments_backup_json", ""))
    d["pending_exports"] = _loads_list(d.pop("pending_exports_json", None))
    d["exports"] = [p for p in _loads_list(d.pop("exports_json", None)) if isinstance(p, str)]
    d["is_video"] = is_video(d)
    d.pop("local_only", None)  # the former «только локально» mark
    legacy = _loads_list(d.pop("segments_json", None))  # not moved yet (see _move_segments_to_table)
    d["segments"] = _read_segments(conn, d["id"]) or legacy
    for key, target in (
        ("speakers_json", "speakers"),
        ("summaries_json", "summaries"),
        ("dubs_json", "dubs"),
    ):
        raw = d.pop(key, None)
        default_val = [] if target == "dubs" else {}
        if raw:
            try:
                d[target] = json.loads(raw)
            except Exception:
                d[target] = default_val
        else:
            d[target] = default_val
    from app.speaker_refs import resolve

    d["summaries"] = resolve(d["summaries"], d["speakers"])  # the speakers named in it, by their current names
    d["dubs"] = [_dub_paths_from_storage(x) for x in d.get("dubs") or [] if isinstance(x, dict)]
    _sanitize_display(d)
    # Translations are matched to the current segments here, so every response carries their state
    from app.translation import resolve_all

    d["translations"] = resolve_all(d["segments"], _loads_dict(d.pop("translations_json", None)))
    d["transcript_versions"] = transcript_versions(conn, d["id"])
    d["processing"] = effective_processing(_loads_dict(d.pop("processing_json", None)))
    d["merged_models"] = _loads_list(d.pop("merged_models_json", None)) if d.get("transcript_model") == "merged" else []
    d["speaker_marks"] = _loads_list(d.pop("speaker_marks_json", None))
    raw_attendees = d.pop("attendees_json", "")
    d["attendees"] = [a for a in _loads_list(raw_attendees) if isinstance(a, str)] if raw_attendees else None
    from app import app_status

    d["asr_now"] = app_status.asr_model(d["id"])  # the model recognizing it right now, if any
    if d.get("status") == "mixing":
        d.update(_mix_fields(d["id"]))
    return d


def _substring_hits(conn: sqlite3.Connection, q_fold: str, max_hits_per_meeting: int) -> List[sqlite3.Row]:
    """Slow path: plain substring search over the stored segment texts (no JSON parsing). Matched
    inside SQLite (Python's casefold: SQLite's lower() folds only Latin letters), and only the first
    lines of each recording come back, not every line of the library to be looked at here."""
    conn.create_function("vx_has", 2, lambda text, q: q in (text or "").casefold(), deterministic=True)
    return conn.execute(
        """
        SELECT meeting_id, segment_id, start, speaker, text FROM (
            SELECT meeting_id, segment_id, start, speaker, text,
                   ROW_NUMBER() OVER (PARTITION BY meeting_id ORDER BY start) AS rn
            FROM segments_fts WHERE vx_has(text, ?)
        ) WHERE rn <= ?
        ORDER BY meeting_id DESC, start
        """,
        (q_fold, max_hits_per_meeting),
    ).fetchall()


# Endings cut off a word of the query so another form of it is found ("сроки" finds "по срокам", "темы" finds
# "вторая тема"): the noun and adjective endings of Russian, the plain endings of English. The stem left is searched as
# a word beginning, so it is never shorter than three letters
_RU_ENDINGS = sorted("""ыми ими ями ами его ого ему ому ая яя ое ее ые ие ый ий ой ую юю ых их ым им ах ях ов ев ей
    ом ем ам ям ть а я о е ы и у ю ь й""".split(), key=len, reverse=True)
def _en_stem(word: str) -> str:
    """English: only the endings that do not eat the word («notes» → «note», not «not»; «cases» → «case»):
    -ing/-ed with at least 4 letters left, -es after s/x/ch/sh, else a plural -s (not -ss)."""
    for end in ("ing", "ed"):
        if word.endswith(end) and len(word) - len(end) >= 4:
            return word[:-len(end)]
    if word.endswith("es") and re.search(r"(ss|x|ch|sh)es$", word) and len(word) >= 5:
        return word[:-2]
    if word.endswith("s") and not word.endswith("ss") and len(word) >= 5:
        return word[:-1]
    return word


def _search_stem(word: str) -> str:
    """The beginning of a word that its other forms share (see _RU_ENDINGS); a short word is kept whole."""
    if len(word) < 4:
        return word
    if not re.search(r"[а-яё]", word):
        return _en_stem(word)
    for end in _RU_ENDINGS:
        if word.endswith(end) and len(word) - len(end) >= 3:
            return word[:-len(end)]
    return word


def _search_terms(query: str) -> List[str]:
    return [_search_stem(t) for t in re.findall(r"\w+", query.casefold())[:12]]


def _fts_match_expression(query: str) -> str:
    """
    Turns free user input into a safe FTS5 query: every word becomes a quoted prefix term of its stem and all
    terms must match ("встреч бюдж" finds "встреча по бюджету", "сроки" finds "по срокам"). Operators typed by the
    user are treated as plain text.
    """
    return " ".join(f'"{t}"*' for t in _search_terms(query))


NEAR_SEC = 60.0  # the words of a query found in the lines around each other: within this many seconds
NEAR_MAX_MEETINGS = 300  # the newest recordings looked at for words in neighbouring lines


def _near_hits(conn: sqlite3.Connection, terms: List[str], skip: set, max_hits_per_meeting: int) -> List[sqlite3.Row]:
    """The words of a query that are not in one line but in lines next to each other ("давайте" in one reply, "тема"
    in the next): every word within NEAR_SEC of the first one's line. The recordings in `skip` matched already."""
    # first the recordings that hold every word somewhere (ids only, no limit: a common word such as «это» fills any
    # fixed number of lines with the oldest recordings, and the newer ones were never looked at), the newest first
    ids: Optional[set] = None
    for term in terms:
        got = {int(r[0]) for r in conn.execute("SELECT DISTINCT meeting_id FROM segments_fts WHERE segments_fts MATCH ?",
                                               (f'"{term}"*',))}
        ids = got if ids is None else ids & got
        if not ids:
            return []
    cand = sorted((ids or set()) - skip, reverse=True)[:NEAR_MAX_MEETINGS]
    if not cand:
        return []
    marks = ",".join("?" * len(cand))
    per_term: List[Dict[int, List[sqlite3.Row]]] = []
    for term in terms:
        found: Dict[int, List[sqlite3.Row]] = {}
        for r in conn.execute("SELECT meeting_id, segment_id, start, speaker, text FROM segments_fts "
                              f"WHERE segments_fts MATCH ? AND meeting_id IN ({marks})", (f'"{term}"*', *cand)):
            found.setdefault(int(r["meeting_id"]), []).append(r)
        if not found:
            return []
        per_term.append(found)
    import bisect

    out: List[sqlite3.Row] = []
    for mid in sorted(set.intersection(*(set(f) for f in per_term)), reverse=True):
        others = []
        for found in per_term[1:]:
            rows = sorted(found[mid], key=lambda r: float(r["start"]))
            others.append((rows, [float(r["start"]) for r in rows]))
        hits: Dict[int, sqlite3.Row] = {}
        for first in sorted(per_term[0][mid], key=lambda r: float(r["start"])):
            at, near = float(first["start"]), []
            for rows, starts in others:
                i = bisect.bisect_left(starts, at)
                cand = [j for j in (i - 1, i) if 0 <= j < len(rows) and abs(starts[j] - at) <= NEAR_SEC]
                if not cand:
                    break
                near.append(rows[min(cand, key=lambda j: abs(starts[j] - at))])
            else:
                for r in [first, *near]:
                    hits.setdefault(int(r["segment_id"]), r)
            if len(hits) >= max_hits_per_meeting:
                break
        out.extend(sorted(hits.values(), key=lambda r: float(r["start"]))[:max_hits_per_meeting])
    return out


def search_all_meetings(query: str, max_hits_per_meeting: int = 4) -> List[Dict[str, Any]]:
    """
    Global search across all recordings: titles (substring, case-insensitive) and transcript
    segments (FTS5 word-prefix search). Returns matching recordings with segment timestamps.
    """
    q = (query or "").strip()
    if not q:
        return []
    match = _fts_match_expression(q)
    q_fold = q.casefold()

    conn = get_connection()
    # Read without the lock that every change waits for (a search of a large library takes most of a
    # second at each keystroke): with WAL a reader sees the last commit and blocks no writer
    with (contextlib.nullcontext() if _wal_on else _db_lock):
        meetings = conn.execute("SELECT id, title, duration, status FROM meetings ORDER BY id DESC").fetchall()
        hit_rows = []
        if match:
            hit_rows = conn.execute(
                """
                SELECT meeting_id, segment_id, start, speaker, text FROM (
                    SELECT meeting_id, segment_id, start, speaker, text,
                           ROW_NUMBER() OVER (PARTITION BY meeting_id ORDER BY start) AS rn
                    FROM segments_fts WHERE segments_fts MATCH ?
                ) WHERE rn <= ?
                ORDER BY meeting_id DESC, start
                """,
                (match, max_hits_per_meeting),
            ).fetchall()
        terms = _search_terms(q)
        if len(terms) > 1 and all(len(t) >= 3 for t in terms):  # «и», «по»: in nearly every line, nothing to narrow
            # the words in lines next to each other, in the recordings where no one line has them all
            hit_rows = list(hit_rows) + _near_hits(conn, terms, {int(r["meeting_id"]) for r in hit_rows}, max_hits_per_meeting)
        if not hit_rows:
            # The index matches whole words and word beginnings only. For fragments from the middle
            # of a word ("рщ с") fall back to a case-insensitive substring scan of the indexed text.
            hit_rows = _substring_hits(conn, q_fold, max_hits_per_meeting)
        hits_by_meeting: Dict[int, List[sqlite3.Row]] = {}
        for r in hit_rows:
            hits_by_meeting.setdefault(int(r["meeting_id"]), []).append(r)
        # the names of the participants, of the recordings with hits only (as the list keeps them,
        # without parsing their voice prints)
        names: Dict[int, Dict[str, Any]] = {}
        found = sorted(hits_by_meeting)
        for i in range(0, len(found), 500):  # SQLite's limit on the number of parameters
            part = found[i:i + 500]
            for r in conn.execute(f"SELECT id, speakers_json FROM meetings WHERE id IN ({','.join('?' * len(part))})", part):
                names[int(r["id"])] = _list_speakers(int(r["id"]), r["speakers_json"] or "{}")
    conn.close()

    results: List[Dict[str, Any]] = []
    for m in meetings:
        mid = int(m["id"])
        rows = hits_by_meeting.get(mid, [])
        if not rows and q_fold not in (m["title"] or "").casefold():
            continue
        speakers = names.get(mid) or {}
        results.append(
            {
                "meeting_id": mid,
                "title": m["title"],
                "duration": m["duration"] or 0.0,
                "status": m["status"] or "completed",
                "hits": [
                    {
                        "segment_id": int(r["segment_id"]),
                        "start": float(r["start"]),
                        "speaker": (speakers.get(r["speaker"]) or {}).get("name") or r["speaker"],
                        "text": r["text"],
                    }
                    for r in rows
                ],
            }
        )
    return results


def merge_segment_with_previous(meeting_id: int, segment_id: int) -> Optional[Dict[str, Any]]:
    """
    Merges the specified segment with the immediately preceding segment,
    combining their text, word timestamps, and end time.
    """
    def merge(m: Dict[str, Any]) -> tuple:
        segments = m.get("segments") or []
        target_idx = next((i for i, seg in enumerate(segments) if int(seg.get("id", -1)) == int(segment_id)), -1)
        if target_idx <= 0:
            return ()
        prev_seg = segments[target_idx - 1]
        curr_seg = segments[target_idx]
        prev_seg["end"] = round(float(curr_seg.get("end", prev_seg.get("end", 0.0))), 2)
        prev_seg["text"] = (
            (prev_seg.get("text") or "").rstrip() + " " + (curr_seg.get("text") or "").lstrip()
        ).strip()
        prev_seg["words"] = list(prev_seg.get("words") or []) + list(curr_seg.get("words") or [])
        segments.pop(target_idx)
        for idx, s in enumerate(segments):
            s["id"] = idx + 1
        m["segments"] = segments
        return ("segments",)

    return edit_meeting(meeting_id, merge)



# --- Library folders ---
def list_folders() -> List[Dict[str, Any]]:
    with _db_lock:
        conn = get_connection()
        rows = conn.execute("SELECT id, name, parent_id, system_key FROM folders ORDER BY id").fetchall()
        conn.close()
    return [dict(r) for r in rows]


def get_folder(folder_id: int) -> Optional[Dict[str, Any]]:
    return next((f for f in list_folders() if f["id"] == folder_id), None)


def system_folder_id(key: str) -> Optional[int]:
    return next((f["id"] for f in list_folders() if f.get("system_key") == key), None)


def dictation_ids() -> set:
    """Ids of the recordings in the «Диктовки» folder (and the folders inside it): a dictation can hold
    anything said, a password too."""
    fid = system_folder_id("dictations")
    if fid is None:
        return set()
    folders = folder_subtree_ids(fid)
    with _db_lock:
        conn = get_connection()
        rows = conn.execute(f"SELECT id FROM meetings WHERE folder_id IN ({','.join('?' * len(folders))})", folders).fetchall()
        conn.close()
    return {int(r["id"]) for r in rows}


def _fix_formerly_local(cur: sqlite3.Cursor) -> None:
    """Once: every recording the user had closed to the agent by a folder marked «только локально» (or a
    folder inside it) gets the mark itself. Told by the folder it was in, the mark opened again when the
    folder was deleted or the recording moved out of it. The «Диктовки» folder had the mark on its own: its
    recordings follow the setting of the agent instead."""
    folders = cur.execute("SELECT id, parent_id, system_key, local_only FROM folders").fetchall()
    children: Dict[int, List[int]] = {}
    for f in folders:
        if f["parent_id"] is not None:
            children.setdefault(int(f["parent_id"]), []).append(int(f["id"]))

    def subtree(fid: int) -> set:
        out, todo = set(), [fid]
        while todo:
            x = todo.pop()
            if x not in out:
                out.add(x)
                todo.extend(children.get(x, []))
        return out

    skip = set()
    for f in folders:
        if f["system_key"] == "dictations":
            skip |= subtree(int(f["id"]))
    closed = set()
    for f in folders:
        if f["local_only"] and int(f["id"]) not in skip:
            closed |= subtree(int(f["id"]))
    closed -= skip
    ids = sorted(closed)
    for i in range(0, len(ids), 500):  # SQLite's limit on the number of parameters
        part = ids[i:i + 500]
        cur.execute(f"UPDATE meetings SET local_only = 1 WHERE folder_id IN ({','.join('?' * len(part))})", part)


def formerly_local_ids() -> set:
    """Ids of the recordings the user had marked «только локально» (themselves, or by a folder and the folders
    inside it: set on the recordings once by _fix_formerly_local) while that mark existed: the agent keeps not
    getting them (the mark is gone with the cloud models, what the user once closed does not open by itself,
    not by a folder deleted or a recording moved either). The «Диктовки» folder had the mark on its own: its
    recordings follow the setting of the agent (dictation_ids)."""
    with _db_lock:
        conn = get_connection()
        try:
            own = {int(r["id"]) for r in conn.execute("SELECT id FROM meetings WHERE local_only = 1").fetchall()}
        finally:
            conn.close()
    return own - dictation_ids() if own else own


def folder_subtree_ids(folder_id: int) -> List[int]:
    """The folder and every folder inside it."""
    folders = list_folders()
    out = [folder_id]
    i = 0
    while i < len(out):
        out.extend(f["id"] for f in folders if f["parent_id"] == out[i] and f["id"] not in out)
        i += 1
    return out


def create_folder(name: str, parent_id: Optional[int] = None) -> Dict[str, Any]:
    name = (name or "").strip()[:120]
    if not name:
        raise ValueError("Название папки не может быть пустым")
    if parent_id is not None and not get_folder(parent_id):
        raise ValueError("Родительская папка не найдена")
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with _db_lock:
        conn = get_connection()
        cur = conn.execute(
            "INSERT INTO folders (name, parent_id, system_key, created_at) VALUES (?, ?, NULL, ?)", (name, parent_id, now)
        )
        folder_id = cur.lastrowid
        conn.commit()
        conn.close()
    events.publish({"type": "list"})
    return get_folder(folder_id) or {}


_UNSET = object()


def update_folder(folder_id: int, name: Optional[str] = None, parent_id: Any = _UNSET) -> Dict[str, Any]:
    folder = get_folder(folder_id)
    if not folder:
        raise LookupError("Папка не найдена")
    fields: Dict[str, Any] = {}
    if name is not None:
        name = name.strip()[:120]
        if not name:
            raise ValueError("Название папки не может быть пустым")
        fields["name"] = name
    if parent_id is not _UNSET:
        if folder.get("system_key") and parent_id is not None:
            raise ValueError("Системную папку нельзя вложить в другую")
        if parent_id is not None:
            if not get_folder(parent_id):
                raise ValueError("Папка назначения не найдена")
            if parent_id in folder_subtree_ids(folder_id):
                raise ValueError("Папку нельзя переместить внутрь неё самой")
        fields["parent_id"] = parent_id
    if fields:
        with _db_lock:
            conn = get_connection()
            conn.execute(
                f"UPDATE folders SET {', '.join(f'{k} = ?' for k in fields)} WHERE id = ?",
                (*fields.values(), folder_id),
            )
            conn.commit()
            conn.close()
        events.publish({"type": "list"})
    return get_folder(folder_id) or {}


def delete_folder(folder_id: int) -> None:
    """Removes a folder; what it contained (recordings and folders) moves up one level."""
    folder = get_folder(folder_id)
    if not folder:
        raise LookupError("Папка не найдена")
    if folder.get("system_key"):
        raise ValueError("Системную папку удалить нельзя")
    with _db_lock:
        conn = get_connection()
        conn.execute("UPDATE folders SET parent_id = ? WHERE parent_id = ?", (folder["parent_id"], folder_id))
        conn.execute("UPDATE meetings SET folder_id = ? WHERE folder_id = ?", (folder["parent_id"], folder_id))
        conn.execute("DELETE FROM folders WHERE id = ?", (folder_id,))
        conn.commit()
        conn.close()
    events.publish({"type": "list"})


def set_meeting_folder(meeting_id: int, folder_id: Optional[int]) -> None:
    if folder_id is not None and not get_folder(folder_id):
        raise ValueError("Папка не найдена")
    update_meeting_fields(meeting_id, folder_id=folder_id)


def meeting_ids_in_folder(folder_id: int) -> List[int]:
    ids = folder_subtree_ids(folder_id)
    with _db_lock:
        conn = get_connection()
        rows = conn.execute(
            f"SELECT id FROM meetings WHERE folder_id IN ({','.join('?' * len(ids))}) ORDER BY id DESC", ids
        ).fetchall()
        conn.close()
    return [int(r[0]) for r in rows]


# --- Exports waiting for a job (a translation, a dub) to finish ---
def get_pending_exports(meeting_id: int) -> List[Dict[str, Any]]:
    with _db_lock:
        conn = get_connection()
        row = conn.execute("SELECT pending_exports_json FROM meetings WHERE id = ?", (meeting_id,)).fetchone()
        conn.close()
    return _loads_list(row[0] if row else None)


def set_pending_exports(meeting_id: int, items: List[Dict[str, Any]]) -> None:
    with _db_lock:
        conn = get_connection()
        conn.execute(
            "UPDATE meetings SET pending_exports_json = ? WHERE id = ?", (json.dumps(items, ensure_ascii=False), meeting_id)
        )
        conn.commit()
        conn.close()
