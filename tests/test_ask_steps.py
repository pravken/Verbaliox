"""The stages of an assistant's answer (app/library_qa.AskSteps): published as they go for the page, and listed
with their times in the answer."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

from app.database import create_folder, init_db, meeting_ids_in_folder, set_meeting_folder

try:
    from app import library_qa
    from app.ollama_client import _ollama_chat  # noqa: F401 - needs httpx
except ImportError:  # the release CI runs the tests without the app's packages
    library_qa = None
needs_deps = unittest.skipIf(library_qa is None, "app dependencies not installed")


def _ollama(reply):
    return [mock.patch("app.ollama_client.ensure_ollama_running"),
            mock.patch("app.ollama_client.get_ollama_status", return_value={"running": True, "models": ["qwen2.5:7b"]}),
            mock.patch("app.ollama_client._ollama_chat", **({"side_effect": reply} if isinstance(reply, list) else {"return_value": reply}))]


@needs_deps
class AskStepsTest(unittest.TestCase):
    def setUp(self):
        init_db()
        from tests.test_library_features import _done_meeting

        self.folder = create_folder("Stages")
        set_meeting_folder(_done_meeting()["id"], self.folder["id"])
        self.ids = meeting_ids_in_folder(self.folder["id"])

    def _ask(self, question, reply, ask_id="a1", ids=None):
        sent = []
        patches = _ollama(reply) + [mock.patch("app.events.publish", side_effect=lambda ev, key=None: sent.append((ev, key)))]
        for p in patches:
            p.start()
        try:
            res = library_qa.ask_library(question, meeting_ids=self.ids if ids is None else ids, ask_id=ask_id)
        finally:
            for p in reversed(patches):
                p.stop()
        return res, sent

    def test_an_answer_from_the_recordings_goes_through_three_stages(self):
        res, sent = self._ask("о чём это?", "О релизе [1].")
        self.assertEqual([s["stage"] for s in res["steps"]], ["search", "read", "write"])
        self.assertTrue(all(isinstance(s["ms"], int) and s["ms"] >= 0 for s in res["steps"]))
        self.assertGreaterEqual(res["ms"], sum(s["ms"] for s in res["steps"]))
        search, read, write = res["steps"]
        self.assertEqual(search["records"], 1)
        self.assertEqual((read["done"], read["total"]), (read["total"], read["total"]))
        self.assertGreater(read["total"], 0)
        self.assertEqual(write["cited"], 1)
        # every event is of this answer, keyed so the bus keeps only its newest, the whole list in each
        self.assertTrue(sent)
        self.assertTrue(all(ev["type"] == "ask_stage" and ev["ask_id"] == "a1" and key == "ask:a1" for ev, key in sent))
        self.assertTrue(all(ev["plan"] == ["search", "read", "write"] for ev, _ in sent))
        order = [ev["steps"][-1]["stage"] for ev, _ in sent]
        self.assertEqual([x for i, x in enumerate(order) if i == 0 or order[i - 1] != x], ["search", "read", "write"])
        # the stage under way has no time yet; the ones before it have theirs
        for ev, _ in sent:
            self.assertNotIn("ms", ev["steps"][-1])
            self.assertTrue(all("ms" in s for s in ev["steps"][:-1]))
        # the fragments are counted as they are read: 1 of N before N of N
        reads = [ev["steps"][-1]["done"] for ev, _ in sent if ev["steps"][-1]["stage"] == "read"]
        self.assertEqual(reads[0], 0)
        self.assertEqual(reads, sorted(reads))
        self.assertEqual(reads[-1], read["total"])

    def test_a_scope_too_long_with_its_headers_is_searched_not_cut(self):
        """Found in a review: the scope was sized on its text alone; with times, names and headers its fragments ran
        over the limit, the last were dropped silently and the model was told it had the whole transcripts."""
        frag = lambda i: {"meeting_id": self.ids[0], "title": "Планёрка", "date": "2026-12-01", "start": i * 30.0,  # noqa: E731
                          "end": i * 30.0 + 30, "speaker": "Анна", "text": "обсудили сроки", "context": "Анна: обсудили сроки релиза. " * 40}
        long = [frag(i) for i in range(40)]  # about 46 000 characters as the model reads them
        found = [frag(0), frag(1)]
        with mock.patch.object(library_qa, "full_fragments", return_value=long), \
                mock.patch.object(library_qa, "retrieve", return_value=found) as search:
            res, _ = self._ask("о чём это?", "О релизе [1].")
        self.assertEqual(res["mode"], "search")
        search.assert_called_once()

    def test_a_general_question_has_only_the_writing(self):
        res, sent = self._ask("Объясни, что такое RICE", ["нет", "Это метод оценки проектов."])
        self.assertEqual(res["mode"], "general")
        self.assertEqual([s["stage"] for s in res["steps"]], ["write"])
        self.assertEqual(sent[-1][0]["plan"], ["write"])
        self.assertEqual([s["stage"] for s in sent[-1][0]["steps"]], ["write"])

    def test_a_greeting_has_only_the_writing(self):
        res, _ = self._ask("Привет!", "Здравствуйте!")
        self.assertEqual([s["stage"] for s in res["steps"]], ["write"])

    def test_nothing_found_ends_at_the_search(self):
        with mock.patch.object(library_qa, "FULL_MODE_MAX_CHARS", 10), mock.patch.object(library_qa, "retrieve", return_value=[]), \
                mock.patch.object(library_qa, "summary_fragments", return_value=[]):
            res, _ = self._ask("что решили по бюджету?", "да")
        self.assertFalse(res["found"])
        self.assertEqual([(s["stage"], s["records"]) for s in res["steps"]], [("search", 0)])

    def test_without_an_id_nothing_is_published(self):
        res, sent = self._ask("о чём это?", "О релизе [1].", ask_id=None)
        self.assertEqual(sent, [])
        self.assertEqual(len(res["steps"]), 3)

    def test_the_page_gets_the_stages_over_the_event_bus(self):
        import asyncio
        from app import events

        loop = asyncio.new_event_loop()
        try:
            sub = events.subscribe(loop)
            try:
                running, status, chat = _ollama("О релизе [1].")
                with running, status, chat:
                    library_qa.ask_library("о чём это?", meeting_ids=self.ids, ask_id="page-7")
                batch = loop.run_until_complete(sub.next_batch(1.0))
            finally:
                events.unsubscribe(sub)
        finally:
            loop.close()
        mine = [ev for ev in batch if ev.get("ask_id") == "page-7"]
        self.assertEqual(len(mine), 1)  # coalesced: the newest only
        self.assertEqual([s["stage"] for s in mine[0]["steps"]], ["search", "read", "write"])

    def test_the_endpoint_passes_the_id(self):
        try:
            from fastapi.testclient import TestClient
            from app import main
        except ImportError:
            self.skipTest("fastapi not installed")
        with mock.patch("app.library_qa.ask_library", return_value={"answer": "", "sources": [], "found": False}) as ask:
            c = TestClient(main.app, base_url="http://127.0.0.1:8790")
            c.get(f"/?token={main.SESSION_TOKEN}")
            r = c.post("/api/library/ask", json={"question": "что решили?", "ask_id": "x9"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(ask.call_args.kwargs["ask_id"], "x9")


if __name__ == "__main__":
    unittest.main()
