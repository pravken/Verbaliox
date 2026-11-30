"""Settings that moved or changed their meaning: the stored values follow (app/database.init_db)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest


def _put(key: str, value: str) -> None:
    from app import database

    conn = database.get_connection()
    conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (key, value))
    conn.commit()
    conn.close()
    database.forget_settings()


class RecordSourceTest(unittest.TestCase):
    """«Записывать» decided nothing: a new recording took the source of the default preset (the studio's ★)."""

    def test_the_former_source_setting_is_gone(self):
        from app import database
        from app.settings_schema import clean_all

        database.init_db()
        _put("record_source_mode", "mic")
        database.init_db()
        self.assertNotIn("record_source_mode", database.get_all_settings())
        # the default preset is the setting of the source now: kept as the page writes it
        self.assertEqual(clean_all({"record_default_preset": "note"}), {"record_default_preset": "note"})


class NoteFileNameTest(unittest.TestCase):
    """«Имена и папки файлов» name the recordings, the exports and the notes: a note has a name of its own only
    when it was changed; empty is «Как у файлов записей»."""

    def setUp(self):
        from app import database

        database.init_db()

    def _again(self, note: str, files: str):
        from app import database

        _put("obsidian_filename", note)
        _put("file_name_template", files)
        conn = database.get_connection()
        conn.execute("DELETE FROM settings WHERE key = 'obsidian_filename_v2'")
        conn.commit()
        conn.close()
        database.init_db()
        return database.get_all_settings()["obsidian_filename"]

    def test_the_old_default_follows_the_recordings(self):
        self.assertEqual(self._again("{date} {title}", "{date} {title}"), "")

    def test_a_name_of_its_own_stays(self):
        self.assertEqual(self._again("{date} {feature} — {title}", "{date} {title}"), "{date} {feature} — {title}")
        # the recordings named otherwise: the note kept its name, it does not start to follow them
        self.assertEqual(self._again("{date} {title}", "{title} {date}"), "{date} {title}")

    def test_once(self):
        from app import database

        self._again("{date} {title}", "{date} {title}")
        _put("obsidian_filename", "{date} {title}")  # typed afterwards by the user: kept
        database.init_db()
        self.assertEqual(database.get_all_settings()["obsidian_filename"], "{date} {title}")

    def test_an_empty_name_is_the_recordings_template(self):
        from app.obsidian import note_filename, note_template

        m = {"title": "Планёрка", "recorded_at": "2026-10-21 10:00:00", "language": "ru"}
        self.assertEqual(note_template({"obsidian_filename": "", "file_name_template": "{title} {date}"}), "{title} {date}")
        self.assertEqual(note_template({"obsidian_filename": "{date} {feature}", "file_name_template": "{title}"}), "{date} {feature}")
        self.assertEqual(note_filename(m, note_template({"obsidian_filename": "", "file_name_template": "{title} {date}"})),
                         "Планёрка 2026-10-21.md")
        self.assertEqual(note_filename(m, note_template({})), "2026-10-21 Планёрка.md")


if __name__ == "__main__":
    unittest.main()
