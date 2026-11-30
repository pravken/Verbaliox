"""«Хранить звук записей»: one choice (Всегда / До расшифровки / 7, 30, 90 дней / 1 год) held in the two settings
of before, «Удалять звук после расшифровки» (delete_media_after) and the days (media_retention_days)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest

from app import database
from app.settings_schema import AUDIO_KEEP, audio_keep_choice, audio_keep_settings, one_audio_decision


class AudioKeepMappingTest(unittest.TestCase):
    def test_each_choice_comes_back_from_its_settings(self):
        for choice in AUDIO_KEEP:
            self.assertEqual(audio_keep_choice(audio_keep_settings(choice)), choice, choice)

    def test_the_settings_of_a_choice(self):
        self.assertEqual(audio_keep_settings("transcribed"), {"delete_media_after": "true", "media_retention_days": "0"})
        self.assertEqual(audio_keep_settings("0"), {"delete_media_after": "false", "media_retention_days": "0"})
        self.assertEqual(audio_keep_settings("30"), {"delete_media_after": "false", "media_retention_days": "30"})
        with self.assertRaises(ValueError):
            audio_keep_settings("5")

    def test_the_choice_of_the_settings_of_before(self):
        self.assertEqual(audio_keep_choice({}), "0")
        self.assertEqual(audio_keep_choice({"delete_media_after": "false", "media_retention_days": "90"}), "90")
        # deleting once transcribed made the days do nothing
        self.assertEqual(audio_keep_choice({"delete_media_after": "true", "media_retention_days": "30"}), "transcribed")
        # days not in the list: never sooner than before
        self.assertEqual(audio_keep_choice({"media_retention_days": "14"}), "30")
        self.assertEqual(audio_keep_choice({"media_retention_days": "3650"}), "0")
        self.assertEqual(audio_keep_choice({"media_retention_days": "abc"}), "0")

    def test_a_save_of_one_setting_sets_the_other(self):
        v = {"delete_media_after": "true", "media_retention_days": "30"}
        one_audio_decision(v)
        self.assertEqual(v, {"delete_media_after": "true", "media_retention_days": "0"})
        v = {"media_retention_days": "7"}
        one_audio_decision(v)
        self.assertEqual(v, {"delete_media_after": "false", "media_retention_days": "7"})
        v = {"quiet_mode": "true"}
        one_audio_decision(v)
        self.assertEqual(v, {"quiet_mode": "true"})


class AudioKeepMigrationTest(unittest.TestCase):
    def _put(self, delete: str, days: str) -> None:
        conn = database.get_connection()
        try:
            conn.execute("UPDATE settings SET value = ? WHERE key = 'delete_media_after'", (delete,))
            conn.execute("UPDATE settings SET value = ? WHERE key = 'media_retention_days'", (days,))
            conn.execute("DELETE FROM settings WHERE key = 'audio_keep_v1'")
            conn.commit()
        finally:
            conn.close()

    def _stored(self):
        s = database.get_all_settings()
        return s["delete_media_after"], s["media_retention_days"]

    def setUp(self):
        database.init_db()

    def tearDown(self):
        self._put("false", "0")
        database.init_db()

    def test_combinations_of_before_keep_their_behaviour(self):
        for before, after in [(("true", "30"), ("true", "0")), (("true", "0"), ("true", "0")),
                              (("false", "90"), ("false", "90")), (("false", "0"), ("false", "0")),
                              (("false", "14"), ("false", "30"))]:
            self._put(*before)
            database.init_db()
            self.assertEqual(self._stored(), after, before)

    def test_once(self):
        self._put("true", "30")
        database.init_db()
        conn = database.get_connection()
        conn.execute("UPDATE settings SET value = '30' WHERE key = 'media_retention_days'")  # set again by hand
        conn.commit()
        conn.close()
        database.init_db()
        self.assertEqual(self._stored(), ("true", "30"))


if __name__ == "__main__":
    unittest.main()
