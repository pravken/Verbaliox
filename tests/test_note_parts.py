"""What the Markdown note holds (app/obsidian.PARTS): one switch per part, the former «Остальной анализ» moved over."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest

from app import database
from app.database import init_db
from app.settings_schema import BOOLS

try:
    from app import obsidian
except ImportError:  # the release CI runs without the app's packages
    obsidian = None
needs_deps = unittest.skipIf(obsidian is None, "app dependencies not installed")

SEGMENTS = [
    {"id": 1, "start": 0.0, "end": 4.0, "speaker": "SPEAKER_00", "text": "Обсудим релиз на следующей неделе."},
    {"id": 2, "start": 65.0, "end": 70.0, "speaker": "SPEAKER_01", "text": "Тестирование до пятницы."},
]
SPEAKERS = {"SPEAKER_00": {"name": "Анна"}, "SPEAKER_01": {"name": "Борис"}}


def _meeting(**kw):
    m = {"id": 7, "title": "Планёрка", "language": "ru", "duration": 70.0, "recorded_at": "2024-05-17 10:00:00",
         "segments": SEGMENTS, "speakers": SPEAKERS, "features": [], "user_notes": "Свои заметки",
         "summaries": {"tldr": "- Коротко", "protocol": "- Обзор", "tasks": "- Сделать отчёт", "chapters": "00:00 Начало",
                       "decisions": "- Решили", "followup": "Письмо", "notes": "Конспект встречи", "since_last": "Сдвиги",
                       "custom": "Ответ", "tpl:1": "Риски нет"}}
    m.update(kw)
    return m


@needs_deps
class NotePartsTest(unittest.TestCase):
    def setUp(self):
        init_db()

    def test_every_part_on_by_default(self):
        note = obsidian.build_note(_meeting(), {})
        for h in ("## Заметки со встречи", "## Кратко", "## Итоги", "## Задачи", "## Главы", "## Решения",
                  "## Письмо после встречи", "## Конспект", "## С прошлой встречи", "## Ответ на вопрос", "## Расшифровка"):
            self.assertIn(h, note)
        self.assertTrue(note.startswith("---\n"))
        self.assertIn("- [ ] Сделать отчёт", note)
        self.assertIn("**Участники:** Анна, Борис", note)
        self.assertIn("**Содержание:**", note)
        self.assertIn("**Анна** `00:00` Обсудим", note)

    def test_parts_switched_off_leave_the_note(self):
        off = {k: "false" for k in ("obsidian_decisions", "obsidian_followup", "obsidian_synopsis", "obsidian_since_last",
                                    "obsidian_answers", "obsidian_templates", "obsidian_notes", "obsidian_chapters",
                                    "obsidian_participants_line", "obsidian_contents", "obsidian_tasks_checklist")}
        note = obsidian.build_note(_meeting(), off)
        for h in ("## Заметки со встречи", "## Главы", "## Решения", "## Письмо после встречи", "## Конспект",
                  "## С прошлой встречи", "## Ответ на вопрос", "Риски нет", "**Участники:**", "**Содержание:**", "- [ ]"):
            self.assertNotIn(h, note)
        for h in ("## Итоги", "## Задачи", "- Сделать отчёт", "## Расшифровка"):
            self.assertIn(h, note)

    def test_templates_have_their_own_switch(self):
        note = obsidian.build_note(_meeting(), {"obsidian_answers": "false"})
        self.assertIn("Риски нет", note)
        self.assertNotIn("## Ответ на вопрос", note)

    def test_transcript_without_times_or_names(self):
        note = obsidian.build_note(_meeting(), {"obsidian_transcript_times": "false"})
        self.assertIn("**Анна** Обсудим релиз", note)
        self.assertNotIn("`00:00` Обсудим", note)
        note = obsidian.build_note(_meeting(), {"obsidian_transcript_speakers": "false"})
        self.assertIn("\n`00:00` Обсудим релиз", note)
        self.assertNotIn("**Анна** `00:00`", note)

    def test_without_properties_the_note_is_still_known(self):
        note = obsidian.build_note(_meeting(), {"obsidian_props": "false"})
        self.assertFalse(note.startswith("---"))
        self.assertNotIn("verbaliox_id: 7\n", note)
        self.assertNotIn("sections:", note)
        self.assertTrue(note.startswith("<!-- verbaliox_id: 7 -->"))
        self.assertIn("# Планёрка", note)
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "n.md"
            p.write_text(note, encoding="utf-8")
            self.assertTrue(obsidian._is_ours(p, 7))
            self.assertFalse(obsidian._is_ours(p, 8))

    def test_missing_parts_follow_the_switches(self):
        bare = {"duration": 900.0, "summaries": {}}
        self.assertEqual(obsidian.missing_parts(bare, {}), ["protocol", "tasks", "chapters"])
        self.assertEqual(obsidian.missing_parts(bare, {"obsidian_summary": "false", "obsidian_chapters": "false"}), ["tasks"])
        self.assertEqual(obsidian.missing_parts(bare, {"obsidian_summary": "false", "obsidian_tasks": "false",
                                                      "obsidian_chapters": "false"}), [])

    def test_every_part_is_a_checked_switch_with_a_default(self):
        settings = database.get_all_settings()
        for k in obsidian.PARTS:
            self.assertIn(k, BOOLS, k)
            self.assertEqual(settings.get(k), "true", k)
        self.assertNotIn("obsidian_more", settings)


def _former_more(value):
    """A database of a version before the parts: «Остальной анализ» set, the parts not moved over yet."""
    with database._db_lock:
        conn = database.get_connection()
        conn.execute("DELETE FROM settings WHERE key = 'obsidian_parts_v1'")
        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('obsidian_more', ?)", (value,))
        conn.commit()
        conn.close()
    database.forget_settings()  # written past update_settings: read anew


class FormerMoreTest(unittest.TestCase):
    def test_more_off_turns_its_parts_off_once(self):
        init_db()
        _former_more("false")
        init_db()
        s = database.get_all_settings()
        for k in ("obsidian_decisions", "obsidian_since_last", "obsidian_followup", "obsidian_synopsis",
                  "obsidian_templates", "obsidian_answers"):
            self.assertEqual(s[k], "false", k)
        for k in ("obsidian_summary", "obsidian_tasks", "obsidian_transcript", "obsidian_stats", "obsidian_props"):
            self.assertEqual(s[k], "true", k)
        self.assertNotIn("obsidian_more", s)
        # once: a part turned on again stays on
        database.update_settings({"obsidian_decisions": "true"})
        init_db()
        self.assertEqual(database.get_all_settings()["obsidian_decisions"], "true")
        for k in ("obsidian_decisions", "obsidian_since_last", "obsidian_followup", "obsidian_synopsis",
                  "obsidian_templates", "obsidian_answers"):
            database.update_settings({k: "true"})

    def test_more_on_keeps_everything_on(self):
        init_db()
        _former_more("true")
        init_db()
        self.assertEqual(database.get_all_settings()["obsidian_followup"], "true")


class SchemaTest(unittest.TestCase):
    def test_part_switch_takes_only_true_or_false(self):
        from app.settings_schema import clean_all

        self.assertEqual(clean_all({"obsidian_transcript_times": "false"})["obsidian_transcript_times"], "false")
        with self.assertRaises(ValueError):
            clean_all({"obsidian_props": "maybe"})



@needs_deps
class PrepareLanguageTest(unittest.TestCase):
    """The overview a note makes keeps the language it was made in: a «Язык» chip changed while it was being
    made marked the old overview with the new language (an outside review)."""

    def setUp(self):
        init_db()
        m = database.create_meeting("Планёрка", "a.m4a", "/tmp/a.m4a")
        self.mid = m["id"]
        self.addCleanup(database.delete_meeting, self.mid)
        database.save_meeting_results(self.mid, speakers=SPEAKERS, segments=SEGMENTS)
        database.update_meeting_fields(self.mid, analysis_lang="en")

    def test_the_language_asked_at_the_start_is_kept(self):
        from unittest import mock

        def made(**kw):
            self.assertEqual(kw.get("answer_lang"), "en")
            database.update_meeting_fields(self.mid, analysis_lang="de")  # the chip changed meanwhile
            return "## Summary\nRelease next week."

        with mock.patch("app.ollama_client.generate_meeting_summary", side_effect=made), \
                mock.patch("app.grounding.maybe_ground", side_effect=lambda md, k, m: md):
            obsidian._prepare(self.mid, True, {"obsidian_summary": "true", "obsidian_tasks": "false"})
        m = database.get_meeting(self.mid)
        self.assertEqual(m["summaries"]["protocol"], "## Summary\nRelease next week.")
        self.assertEqual(m["summary_lang"], "en")

if __name__ == "__main__":
    unittest.main()
