"""The analysis in steps (app/analysis_chain.py): the protocol's result sections are the lists of the
decisions and the tasks word for word, and a task found later is added to its «Следующие шаги»."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

try:
    from app import analysis_chain, commitments
    from app.database import create_meeting, get_meeting, init_db, merge_summaries, save_meeting_results
    from app.meeting_context import protocol_points
except ImportError:  # app dependencies are not installed
    analysis_chain = None

PROTOCOL = ("## Краткое содержание\nОбсудили рекламу.\n\n## Решения\n- Провести обход [01:00]\n\n"
            "## Открытые вопросы\nОткрытых вопросов нет\n\n## Следующие шаги\n- Ольга: позвонить в агентство\n\n"
            "## Обсуждение по темам\n### Реклама\n- говорили о баннерах [02:00]")


@unittest.skipIf(analysis_chain is None, "app dependencies not installed")
class ReplaceSectionTest(unittest.TestCase):
    def test_a_section_gets_exactly_these_points_and_the_rest_stays(self):
        md = analysis_chain.replace_section(PROTOCOL, "next", ["Ольга: позвонить в агентство", "Игорь: заказать баннеры"])
        self.assertEqual(protocol_points(md)["next"], ["Ольга: позвонить в агентство", "Игорь: заказать баннеры"])
        self.assertIn("### Реклама\n- говорили о баннерах [02:00]", md)
        self.assertEqual(protocol_points(md)["decisions"], ["Провести обход [01:00]"])
        md = analysis_chain.replace_section(md, "open", ["Кто платит"])
        self.assertEqual(protocol_points(md)["open"], ["Кто платит"])
        self.assertNotIn("Открытых вопросов нет", md)

    def test_nothing_found_says_so_and_a_missing_section_is_added_before_the_topics(self):
        md = analysis_chain.replace_section(PROTOCOL, "decisions", [])
        self.assertIn("## Решения\nРешений не принималось\n", md)
        md = analysis_chain.replace_section("## Краткое содержание\nТекст\n\n## Обсуждение по темам\n- x", "next", ["Ольга: позвонить"])
        self.assertLess(md.index("## Следующие шаги"), md.index("## Обсуждение по темам"))


@unittest.skipIf(analysis_chain is None, "app dependencies not installed")
class AuditCasesTest(unittest.TestCase):
    def test_a_topic_named_like_a_section_is_not_taken_for_it(self):
        md = "## Обсуждение по темам\n### Решение проблемы с кэшем\n- текст\n### Бюджет\n- про бюджет"
        out = analysis_chain.replace_section(md, "decisions", ["Перейти на новый кэш"])
        self.assertIn("### Решение проблемы с кэшем\n- текст\n### Бюджет\n- про бюджет", out)
        self.assertLess(out.index("## Решения"), out.index("## Обсуждение по темам"))

    def test_the_title_is_not_taken_for_the_decisions(self):
        md = "# Протокол: решение по договору\nВступление.\n\n## Решения\n- Старое\n\n## Обсуждение по темам\n- x"
        out = analysis_chain.replace_section(md, "decisions", ["Новое"])
        self.assertIn("# Протокол: решение по договору\nВступление.", out)
        self.assertIn("## Решения\n- Новое\n", out)

    def test_step_one_points_under_sub_headings_are_read(self):
        md = "## Решения\n**Бюджет**\n- Утвердили бюджет\n### Сроки\n- Сдвинули релиз\n  - на неделю\n## Открытые вопросы\n- Кто платит"
        self.assertEqual(analysis_chain.section_points(md, "decisions"), ["Утвердили бюджет", "Сдвинули релиз"])

    def test_an_english_protocol_gets_english_words(self):
        out = analysis_chain.replace_section("## Summary\nx\n\n## Discussion\n- y", "open", [], "en")
        self.assertIn("## Open questions\nNo open questions", out)

    def test_a_protocol_without_the_section_is_left_as_it_is(self):
        md = "## Entscheidungen\n- A\n\n## Nächste Schritte\n- B"
        self.assertEqual(analysis_chain.append_to_section(md, "next", ["C"]), md)

    def test_appending_keeps_what_the_section_had(self):
        md = "## Следующие шаги\nДоговорились так:\n- Ольга: позвонить\n  - уточнить цену\n\n## Обсуждение по темам\n- x"
        out = analysis_chain.append_to_section(md, "next", ["Игорь: заказать баннеры"])
        self.assertIn("Договорились так:\n- Ольга: позвонить\n  - уточнить цену\n- Игорь: заказать баннеры\n\n## Обсуждение", out)
        none = analysis_chain.append_to_section("## Следующие шаги\nСледующие шаги не назывались\n", "next", ["Игорь: x"])
        self.assertNotIn("не назывались", none)
        self.assertIn("- Игорь: x", none)


@unittest.skipIf(analysis_chain is None, "app dependencies not installed")
class ChainTest(unittest.TestCase):
    def setUp(self):
        init_db()
        m = create_meeting("Совещание", "a.m4a", "/tmp/a.m4a")
        save_meeting_results(m["id"], speakers={"S1": {"name": "Ольга"}}, segments=[
            {"id": 0, "start": 0, "end": 5, "speaker": "S1", "text": "Решили провести обход, я позвоню в агентство"}])
        self.mid = m["id"]

    def test_the_task_found_later_joins_the_next_steps(self):
        merge_summaries(self.mid, {"protocol": PROTOCOL})
        commitments.create("позвонить в агентство", "Ольга", "part", "", self.mid)
        self.assertEqual(analysis_chain.sync_next_steps(self.mid), 0)  # already there
        commitments.create("заказать баннеры", "Игорь", "part", "2026-12-01", self.mid)
        self.assertEqual(analysis_chain.sync_next_steps(self.mid), 1)
        steps = protocol_points(get_meeting(self.mid)["summaries"]["protocol"])["next"]
        self.assertEqual(steps, ["Ольга: позвонить в агентство", "Игорь: заказать баннеры (срок: 2026-12-01)"])

    def test_a_task_without_a_person_but_with_a_due_date_is_added_once(self):
        # «(срок: …)» has a colon: the task was cut there, never found, and added again on every sync
        merge_summaries(self.mid, {"protocol": PROTOCOL})
        commitments.create("доложить о ситуации", "", "", "2026-11-16", self.mid)
        self.assertEqual(analysis_chain.sync_next_steps(self.mid), 1)
        self.assertEqual(analysis_chain.sync_next_steps(self.mid), 0)
        steps = protocol_points(get_meeting(self.mid)["summaries"]["protocol"])["next"]
        self.assertEqual(steps.count("доложить о ситуации (срок: 2026-11-16)"), 1)

    def test_a_step_retold_in_other_words_is_the_same_task(self):
        self.assertTrue(analysis_chain._listed("встретиться с рабочей группой по проекту",
                                               ["Ольга встретится с рабочей группой по проекту [10:08]"]))
        self.assertFalse(analysis_chain._listed("заказать баннеры", ["Ольга: позвонить в агентство"]))

    def test_steps_grouped_by_person_are_not_added_again(self):
        merge_summaries(self.mid, {"protocol": "## Следующие шаги\n### Ольга\n- позвонить в агентство\n\n## Обсуждение по темам\n- x"})
        commitments.create("позвонить в агентство", "Ольга", "part", "", self.mid)
        self.assertEqual(analysis_chain.sync_next_steps(self.mid), 0)
        self.assertIn("### Ольга\n- позвонить в агентство", get_meeting(self.mid)["summaries"]["protocol"])

    def test_another_language_keeps_the_models_sections(self):
        from app.database import update_meeting_fields

        update_meeting_fields(self.mid, language="de")
        german = "## Entscheidungen\n- A\n\n## Nächste Schritte\n- B\n\n## Diskussion\n- C"

        def fake_summary(template_key, **_):
            return "## Entscheidungen\n- A" if template_key == "decisions" else german

        with mock.patch("app.ollama_client.generate_meeting_summary", side_effect=fake_summary), \
                mock.patch("app.commitments.extract", return_value=[]), \
                mock.patch("app.grounding.maybe_ground", side_effect=lambda md, k, m: md):
            self.assertEqual(analysis_chain.run(self.mid), german)

    def test_several_languages_or_one_without_headings_keep_the_models_sections(self):
        """A recording in several languages or in Polish: no Russian sections in its protocol (an outside review)."""
        self.assertEqual(analysis_chain._lang("mixed"), None)
        self.assertEqual(analysis_chain._lang("pl"), None)
        self.assertEqual(analysis_chain._lang("en-US"), "en")
        self.assertEqual(analysis_chain._lang(None), "ru")
        polish = "## Podsumowanie\n- A\n\n## Następne kroki\n- B"

        def fake_summary(template_key, **_):
            return "## Decyzje\n- A" if template_key == "decisions" else polish

        for lang in ("mixed", "pl", "tr"):
            with mock.patch("app.ollama_client.generate_meeting_summary", side_effect=fake_summary), \
                    mock.patch("app.commitments.extract", return_value=[]), \
                    mock.patch("app.grounding.maybe_ground", side_effect=lambda md, k, m: md):
                self.assertEqual(analysis_chain.run(self.mid, answer_lang=lang), polish, lang)

    def test_several_languages_take_the_language_the_model_wrote_its_headings_in(self):
        english = "## Summary\nx\n\n## Decisions\n- Something else\n\n## Open questions\n- Other\n\n## Discussion\n- y"

        def fake_summary(template_key, **_):
            return "## Decisions\n- Run the survey\n\n## Open questions\nNo open questions" if template_key == "decisions" else english

        with mock.patch("app.ollama_client.generate_meeting_summary", side_effect=fake_summary), \
                mock.patch("app.commitments.extract", return_value=[]), \
                mock.patch("app.grounding.maybe_ground", side_effect=lambda md, k, m: md):
            out = analysis_chain.run(self.mid, answer_lang="mixed", find_tasks=False)
        self.assertIn("## Decisions\n- Run the survey\n", out)
        self.assertIn("## Open questions\nNo open questions", out)
        self.assertNotRegex(out, "[а-яё]")

    def test_a_task_found_later_is_written_in_the_protocols_language(self):
        """The due date of a task added to an English protocol of a Russian recording: «due», not «срок»."""
        from app.database import update_meeting_fields

        update_meeting_fields(self.mid, language="ru")
        merge_summaries(self.mid, {"protocol": "## Next steps\n- Olga: call the agency\n\n## Discussion\n- x"}, lang="en")
        commitments.create("order the banners", "Igor", "part", "2026-12-01", self.mid)
        self.assertEqual(analysis_chain.sync_next_steps(self.mid), 1)
        steps = protocol_points(get_meeting(self.mid)["summaries"]["protocol"])["next"]
        self.assertEqual(steps[-1], "Igor: order the banners (due: 2026-12-01)")

    def test_the_steps_run_in_order_and_the_protocol_holds_their_lists(self):
        calls = []
        decisions = "## Решения\n- Провести обход [00:01]\n\n## Открытые вопросы\n- Кто платит за баннеры"

        def fake_summary(template_key, context_note="", **_):
            calls.append(template_key)
            if template_key == "decisions":
                return decisions
            self.assertIn("Провести обход", context_note)
            self.assertIn("Ольга: позвонить в агентство", context_note)
            # the model wrote its own lists: the program puts the found ones in their place
            return ("## Краткое содержание\nОбход.\n\n## Решения\n- Что-то другое\n\n## Открытые вопросы\n- Иное\n\n"
                    "## Следующие шаги\n- Выдуманный шаг\n\n## Обсуждение по темам\n- обход [00:01]")

        def fake_extract(meeting_id, model_name=None, hints=None):
            calls.append("tasks")
            self.assertIsNone(hints)  # the whole transcript: the decisions as hints narrowed the search
            commitments.create("позвонить в агентство", "Ольга", "part", "", meeting_id)
            return []

        checked = []

        def fake_ground(md, key, m):  # marks the protocol's points: only the model's own text may keep a mark
            checked.append("protocol" if "Обсуждение" in md else "decisions")
            return md.replace("\n- ", "\n- [?] ") if "Обсуждение" in md else md

        with mock.patch("app.ollama_client.generate_meeting_summary", side_effect=fake_summary), \
                mock.patch("app.commitments.extract", side_effect=fake_extract), \
                mock.patch("app.grounding.maybe_ground", side_effect=fake_ground):
            md = analysis_chain.run(self.mid)
        self.assertEqual(checked, ["decisions", "protocol"])  # step 1's points are checked too
        self.assertIn("- [?] обход [00:01]", md)  # the model's topics are checked
        self.assertEqual(calls, ["decisions", "tasks", "protocol"])
        p = protocol_points(md)
        self.assertEqual(p["decisions"], ["Провести обход [00:01]"])
        self.assertEqual(p["open"], ["Кто платит за баннеры"])
        self.assertEqual(p["next"], ["Ольга: позвонить в агентство"])
        self.assertIn("## Обсуждение по темам\n- [?] обход [00:01]", md)

    def test_without_the_task_search_the_models_steps_and_decisions_stay(self):
        def fake_summary(template_key, context_note="", **_):
            if template_key == "decisions":
                return "Решили провести обход."  # no headings, no points: nothing to put in place
            return ("## Решения\n- Провести обход [00:01]\n\n## Следующие шаги\n- Ольга: позвонить в агентство\n\n"
                    "## Обсуждение по темам\n- обход [00:01]")

        with mock.patch("app.ollama_client.generate_meeting_summary", side_effect=fake_summary), \
                mock.patch("app.grounding.maybe_ground", side_effect=lambda md, k, m: md):
            md = analysis_chain.run(self.mid, find_tasks=False)
        p = protocol_points(md)
        self.assertEqual(p["decisions"], ["Провести обход [00:01]"])
        self.assertEqual(p["next"], ["Ольга: позвонить в агентство"])
        self.assertNotIn("не назывались", md)

    def test_on_by_default(self):
        self.assertTrue(analysis_chain.enabled({}))
        self.assertFalse(analysis_chain.enabled({"analysis_chain": "false"}))


if __name__ == "__main__":
    unittest.main()
