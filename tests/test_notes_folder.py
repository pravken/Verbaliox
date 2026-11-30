"""One folder for the notes (asked by the user: «почему дважды выбирается папка?»): the vault and the folder inside
it became one setting; the notes stay where they were."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app import database
from app.database import get_all_settings, init_db

try:
    from app import obsidian
except ImportError:  # the release CI runs without the app's packages
    obsidian = None


def _former(vault: str, sub: str) -> None:
    """The settings of a version with «Папка внутри хранилища»."""
    with database._db_lock:
        conn = database.get_connection()
        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('obsidian_vault', ?)", (vault,))
        conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('obsidian_subfolder', ?)", (sub,))
        conn.commit()
        conn.close()
    database.forget_settings()  # written past update_settings: the cached settings are read anew (Windows CI saw the old ones)


@unittest.skipIf(obsidian is None, "app dependencies not installed")
class NotesFolderTest(unittest.TestCase):
    def tearDown(self):
        _former("", "")

    def test_the_vault_and_its_folder_become_one_folder(self):
        init_db()
        with tempfile.TemporaryDirectory() as d:
            _former(d, "Verbaliox/Встречи")
            before = obsidian.vault_dir(get_all_settings())
            with mock.patch.object(obsidian, "relayout") as relayout:
                init_db()
                init_db()  # once: nothing more to join
            s = get_all_settings()
            self.assertEqual(s["obsidian_subfolder"], "")
            self.assertEqual(Path(s["obsidian_vault"]), Path(d) / "Verbaliox" / "Встречи")
            self.assertEqual(obsidian.vault_dir(s), before)  # the notes do not move
            relayout.assert_not_called()

    def test_without_a_vault_the_former_folder_is_dropped(self):
        init_db()
        _former("", "Verbaliox")
        init_db()
        s = get_all_settings()
        self.assertEqual((s["obsidian_vault"], s["obsidian_subfolder"]), ("", ""))

    def test_a_new_install_has_one_folder(self):
        init_db()
        self.assertEqual(get_all_settings()["obsidian_subfolder"], "")


if __name__ == "__main__":
    unittest.main()
