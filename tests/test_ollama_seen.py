"""Ollama stopped or busy: the models it listed last still count as downloaded. Its models folder may be one the
program does not know (chosen in Ollama's own settings), and the studio said «Hy-MT3 1.8B не скачана» and that
«Быстро» took the analysis model while the 1.8B was there."""
import json
import tempfile
import unittest
from unittest import mock

from app import live_translate, ollama_client
from app.database import get_all_settings, init_db, update_settings

LOCAL_1_8B = "hy-mt3-1.8b:latest"


class SeenModelsTest(unittest.TestCase):
    def setUp(self):
        init_db()
        self.addCleanup(update_settings, {ollama_client.SEEN_MODELS_KEY: "[]"})
        update_settings({ollama_client.SEEN_MODELS_KEY: "[]", "ollama_model": "gemma4:e4b"})
        self.empty = tempfile.mkdtemp()  # the folder the program reads holds none of them

    def test_the_list_ollama_gave_is_kept_once(self):
        with mock.patch.object(ollama_client, "update_settings", wraps=ollama_client.update_settings) as save:
            ollama_client.remember_models(["gemma4:e4b", LOCAL_1_8B, ""])
            ollama_client.remember_models([LOCAL_1_8B, "gemma4:e4b"])
        self.assertEqual(save.call_count, 1)
        self.assertEqual(json.loads(get_all_settings()[ollama_client.SEEN_MODELS_KEY]), ["gemma4:e4b", LOCAL_1_8B])

    def test_stopped_ollama_status_counts_the_models_it_listed(self):
        ollama_client.remember_models(["gemma4:e4b", LOCAL_1_8B])
        with mock.patch.object(ollama_client, "_is_ollama_port_open", return_value=False), \
                mock.patch.object(ollama_client, "ollama_models_dir", return_value=self.empty):
            st = ollama_client.get_ollama_status()
        tr = {m["id"]: m for m in st["translate_catalog"]}
        self.assertTrue(tr[ollama_client.HYMT_1_8B]["installed"])
        self.assertEqual(tr[ollama_client.HYMT_1_8B]["installed_as"], LOCAL_1_8B)
        self.assertTrue(next(x for x in st["catalog"] if x["id"] == "gemma4:e4b")["installed"])

    def test_the_folder_and_the_list_together_once(self):
        ollama_client.remember_models(["Gemma4:E4B", LOCAL_1_8B])
        with mock.patch.object(ollama_client, "models_on_disk", return_value=["gemma4:e4b", "bge-m3:latest"]):
            self.assertEqual(ollama_client.models_known(), ["gemma4:e4b", "bge-m3:latest", LOCAL_1_8B])

    def test_the_studio_choice_of_fast_with_ollama_not_answering(self):
        # the tests refuse Ollama's port (tests/__init__.py): as on a PC where it is stopped
        ollama_client.remember_models(["gemma4:e4b", LOCAL_1_8B])
        with mock.patch.object(ollama_client, "ollama_models_dir", return_value=self.empty):
            shown = live_translate.model_choices(known=True)
            used = live_translate.model_choices()
        self.assertEqual(shown["auto"]["fast"], LOCAL_1_8B)
        self.assertIn(LOCAL_1_8B, shown["installed"])
        # the captions wait for Ollama's own list (LiveTranslator._resolve_model)
        self.assertEqual(used["installed"], [])

    def test_the_studio_reads_the_known_models(self):
        from fastapi.testclient import TestClient

        from app import main

        c = TestClient(main.app, base_url="http://127.0.0.1:8790")  # without "with": no start-up loops
        c.get(f"/?token={main.SESSION_TOKEN}")
        ollama_client.remember_models([LOCAL_1_8B])
        with mock.patch.object(ollama_client, "ollama_models_dir", return_value=self.empty):
            d = c.get("/api/live/models").json()
        self.assertEqual(d.get("auto", {}).get("fast"), LOCAL_1_8B, d)


if __name__ == "__main__":
    unittest.main()
