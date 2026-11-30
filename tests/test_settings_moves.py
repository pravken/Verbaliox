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


if __name__ == "__main__":
    unittest.main()
