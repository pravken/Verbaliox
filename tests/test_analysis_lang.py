"""The language of a recording's analysis (app/analysis_lang.py): one order — the recording's choice, the setting
«Язык анализа», the transcript's language, Russian — for the automatic analysis and the one made from the page.
An English recording got its overview in English after the transcription and in Russian when made again from the
page, which sent the language of its interface (found by the user)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import re
import unittest
from pathlib import Path
from unittest import mock

try:
    from fastapi.testclient import TestClient

    from app import analysis_lang, main, transcriber
    from app.database import create_meeting, get_all_settings, get_meeting, init_db, save_meeting_results, update_settings
    from app.ollama_client import _LANG_PHRASES
    from app.settings_schema import clean
except ImportError:  # app dependencies are not installed
    analysis_lang = None

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipIf(analysis_lang is None, "app dependencies not installed")
class ResolveTest(unittest.TestCase):
    def test_the_order(self):
        auto, fixed = {"analysis_lang": "auto"}, {"analysis_lang": "de"}
        self.assertEqual(analysis_lang.resolve({"analysis_lang": "en", "language": "ru"}, fixed), "en")  # its own choice
        self.assertEqual(analysis_lang.resolve({"analysis_lang": "", "language": "ru"}, fixed), "de")  # the setting
        self.assertEqual(analysis_lang.resolve({"language": "en"}, auto), "en")  # as in the recording
        self.assertEqual(analysis_lang.resolve({"language": ""}, auto), "ru")  # nothing known
        self.assertEqual(analysis_lang.resolve(None, {}), "ru")

    def test_a_recording_in_several_languages_is_analysed_in_its_language(self):
        """Asked by the user: «Как в записи» for a recording in several languages tells the model to write in the
        language of the recording, as the automatic analysis did before the one order, not in Russian."""
        from app.ollama_client import _lang_phrase

        auto = {"analysis_lang": "auto"}
        self.assertEqual(analysis_lang.resolve({"language": "mixed"}, auto), analysis_lang.MIXED)
        self.assertEqual(analysis_lang.resolve({"language": "auto"}, auto), analysis_lang.MIXED)
        self.assertEqual(analysis_lang.resolve({"language": "ru"}, auto, transcript_lang="mixed"), analysis_lang.MIXED)
        # recognized as «Несколько языков»: its language is the most frequent one, the analysis keeps the mix
        several = {"language": "ru", "transcript_made_with": '{"language": "mixed", "speakers": 0}'}
        self.assertEqual(analysis_lang.resolve(several, auto, transcript_lang="ru"), analysis_lang.MIXED)
        self.assertEqual(_lang_phrase(analysis_lang.resolve(several, auto)), "на том же языке, на котором ведётся запись")
        # a language chosen for the recording or in the setting still decides
        self.assertEqual(analysis_lang.resolve({**several, "analysis_lang": "en"}, auto), "en")
        self.assertEqual(analysis_lang.resolve(several, {"analysis_lang": "de"}), "de")
        self.assertEqual(analysis_lang.resolve({"language": "ru", "transcript_made_with": "{}"}, auto), "ru")

    def test_the_language_just_heard_comes_before_the_stored_one(self):
        self.assertEqual(analysis_lang.resolve({"language": "ru"}, {"analysis_lang": "auto"}, transcript_lang="en"), "en")

    def test_a_language_the_prompts_do_not_name_is_kept_as_heard_but_never_chosen(self):
        self.assertEqual(analysis_lang.resolve({"language": "pl"}, {}), "pl")
        self.assertEqual(analysis_lang.resolve({"analysis_lang": "pl", "language": "en"}, {"analysis_lang": "xx"}), "en")
        self.assertEqual(analysis_lang.chosen("EN-us"), "en")

    def test_the_page_offers_the_languages_the_prompts_name(self):
        js = (ROOT / "static/js/workspace.js").read_text(encoding="utf-8")
        listed = re.search(r"const ANALYSIS_LANGS = \[([^\]]*)\]", js).group(1)
        self.assertEqual(re.findall(r"'([a-z]+)'", listed), list(_LANG_PHRASES))
        self.assertEqual(analysis_lang.supported(), tuple(_LANG_PHRASES))


@unittest.skipIf(analysis_lang is None, "app dependencies not installed")
class SettingTest(unittest.TestCase):
    def test_auto_or_a_supported_language(self):
        self.assertEqual(clean("analysis_lang", "auto"), "auto")
        self.assertEqual(clean("analysis_lang", " en "), "en")
        for bad in ("", "english", "pl", "ru;drop"):
            with self.assertRaises(ValueError):
                clean("analysis_lang", bad)

    def test_the_default_is_as_in_the_recording(self):
        init_db()
        from app.database import get_all_settings

        self.assertEqual(get_all_settings().get("analysis_lang"), "auto")


@unittest.skipIf(analysis_lang is None, "app dependencies not installed")
class SameLanguageTest(unittest.TestCase):
    """The automatic analysis and «Пересоздать анализ» of the page ask the model in the same language."""

    def setUp(self):
        init_db()
        update_settings({"analysis_lang": "auto", "analysis_chain": "false", "auto_commitments": "false",
                         "summary_grounding": "false", "auto_chapters": "false"})
        m = create_meeting("Weekly sync", "a.m4a", "/tmp/a.m4a", language="en")
        self.segments = [{"id": 0, "start": 0, "end": 5, "speaker": "S1", "text": "We agreed to ship on Friday"}]
        save_meeting_results(m["id"], speakers={"S1": {"name": "Speaker 1"}}, segments=self.segments, language="en")
        self.mid = m["id"]
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        self.c.cookies.set("vs_session_8790", main.SESSION_TOKEN)

    def tearDown(self):
        update_settings({"analysis_lang": "auto", "analysis_chain": "true", "auto_commitments": "true",
                         "summary_grounding": "true", "auto_chapters": "true"})

    def _auto(self):
        asked = []
        with mock.patch("app.llm.available", return_value=True), \
                mock.patch.object(transcriber, "_release_speech_models"), \
                mock.patch.object(transcriber, "generate_meeting_summary",
                                  side_effect=lambda **kw: asked.append(kw["answer_lang"]) or "## Summary\nShip on Friday"):
            transcriber._auto_analysis(self.mid, get_all_settings(),
                                       self.segments, {"S1": {"name": "Speaker 1"}}, "en")
        return asked

    def _page(self, **body):
        asked = []
        with mock.patch("app.api.analysis.generate_meeting_summary",
                        side_effect=lambda **kw: asked.append(kw["answer_lang"]) or "## Summary\nShip on Friday"), \
                mock.patch("app.diarizer.unload_diarizer"), mock.patch("app.hardware.clear_vram"):
            r = self.c.post(f"/api/meetings/{self.mid}/summary", json={"template": "protocol", **body})
        self.assertEqual(r.status_code, 200, r.text)
        return asked, r.json()

    def test_an_english_recording_gets_english_both_ways(self):
        self.assertEqual(self._auto(), ["en"])
        self.assertEqual(get_meeting(self.mid)["summary_lang"], "en")
        asked, data = self._page()  # the page sends no language of its own
        self.assertEqual(asked, ["en"])
        self.assertEqual((data["summary_lang"], data["analysis_lang"]), ("en", ""))

    def test_a_language_chosen_is_kept_and_used_by_the_next_automatic_analysis(self):
        asked, data = self._page(lang="ru")
        self.assertEqual(asked, ["ru"])
        m = get_meeting(self.mid)
        self.assertEqual((m["analysis_lang"], m["summary_lang"]), ("ru", "ru"))
        self.assertEqual(self._auto(), ["ru"])
        self.assertEqual(self._page()[0], ["ru"])  # the next one from the page without a language: the choice

    def test_the_chip_route_sets_and_clears_the_choice(self):
        r = self.c.put(f"/api/meetings/{self.mid}/analysis-lang", json={"lang": "de"})
        self.assertEqual(r.json(), {"analysis_lang": "de", "analysis_lang_next": "de", "summary_lang": ""})
        r = self.c.put(f"/api/meetings/{self.mid}/analysis-lang", json={"lang": ""})
        self.assertEqual(r.json()["analysis_lang_next"], "en")
        self.assertEqual(self.c.get(f"/api/meetings/{self.mid}").json()["analysis_lang_next"], "en")
        self.assertEqual(self.c.put(f"/api/meetings/{self.mid}/analysis-lang", json={"lang": "xx"}).status_code, 400)
        self.assertEqual(self.c.post(f"/api/meetings/{self.mid}/summary", json={"lang": "xx"}).status_code, 400)

    def test_the_setting_decides_for_a_recording_without_a_choice(self):
        update_settings({"analysis_lang": "ru"})
        self.assertEqual(self._auto(), ["ru"])
        self.assertEqual(self._page()[0], ["ru"])


if __name__ == "__main__":
    unittest.main()
