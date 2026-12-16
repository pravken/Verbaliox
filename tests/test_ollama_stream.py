"""The analysis model's answer read word by word (app/ollama_client._ollama_chat): a slow answer is not broken
off, only a model that writes nothing (a colleague's laptop without a video card: every step of the analysis of a
34-minute meeting ended at the 10-minute limit of a whole answer, though the model was writing)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import json
import unittest
from unittest import mock

try:
    from app import ollama_client
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    ollama_client = None


def _lines(*parts):
    return "\n".join(json.dumps(p, ensure_ascii=False) for p in parts) + "\n"


class _Client:
    """httpx.Client giving the answers in `answers` one per request, and keeping what it was asked."""
    answers = []
    asked = []
    timeouts = []

    def __init__(self, *a, timeout=None, **k):
        _Client.timeouts.append(timeout)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def post(self, url, json=None):
        _Client.asked.append(dict(json or {}, options=dict((json or {}).get("options") or {})))
        answer = _Client.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return mock.Mock(status_code=200, text=answer)


@unittest.skipIf(ollama_client is None, "app dependencies not installed")
class OllamaStreamTest(unittest.TestCase):
    def setUp(self):
        from app.database import init_db

        init_db()
        _Client.asked, _Client.timeouts = [], []
        patches = [
            mock.patch.object(ollama_client.httpx, "Client", _Client),
            mock.patch("app.vram.ollama_release_others", return_value=[]),
            mock.patch("app.vram.release_idle_speech_models", return_value=[]),
            mock.patch("app.vram.ollama_unload", return_value=[]),
            mock.patch("app.llm_text.thinking_off", return_value={}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def _chat(self):
        return ollama_client._ollama_chat("http://127.0.0.1:1", "gemma4:e4b", "s", "u")

    def test_the_words_of_a_streamed_answer_are_put_together(self):
        _Client.answers = [_lines(
            {"message": {"role": "assistant", "content": "## Итоги\n"}, "done": False},
            {"message": {"role": "assistant", "content": "Решили "}, "done": False},
            {"message": {"role": "assistant", "content": "начать."}, "done": False},
            {"message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "stop"},
        )]
        self.assertEqual(self._chat(), "## Итоги\nРешили начать.")
        self.assertTrue(_Client.asked[0]["stream"])
        # the limit is on silence, not on the whole answer: a slow processor's answer of 20 minutes goes through
        t = _Client.timeouts[0]
        self.assertEqual((t.read, t.connect), (ollama_client.ANSWER_SILENCE_SEC, 10.0))
        self.assertGreater(ollama_client.ANSWER_SILENCE_SEC, 600)

    def test_a_cut_streamed_answer_is_asked_again_with_more_room(self):
        _Client.answers = [
            _lines({"message": {"content": "начало"}, "done": False}, {"message": {"content": ""}, "done": True, "done_reason": "length"}),
            _lines({"message": {"content": "весь "}, "done": False}, {"message": {"content": "ответ"}, "done": True, "done_reason": "stop"}),
        ]
        self.assertEqual(self._chat(), "весь ответ")
        self.assertEqual(_Client.asked[1]["options"]["num_predict"], ollama_client.LLM_RETRY_ANSWER_TOKENS)

    def test_an_error_in_the_stream_is_an_error(self):
        _Client.answers = [_lines({"message": {"content": "нач"}, "done": False}, {"error": "model runner has unexpectedly stopped"})]
        with self.assertRaisesRegex(RuntimeError, "unexpectedly stopped"):
            self._chat()

    def test_an_error_that_is_the_whole_answer_is_an_error(self):
        # the runner stopped before the first word: one line, the error; was read as an empty answer (a review)
        _Client.answers = [_lines({"error": "model runner has unexpectedly stopped"})]
        with self.assertRaisesRegex(RuntimeError, "unexpectedly stopped"):
            self._chat()

    def test_an_answer_cut_with_no_words_is_an_error_not_an_empty_text(self):
        # all of the room spent on reasoning, twice: an empty summary was saved as done (a review)
        cut = _lines({"message": {"content": "", "thinking": "думаю"}, "done": False},
                     {"message": {"content": ""}, "done": True, "done_reason": "length"})
        _Client.answers = [cut, cut]
        with self.assertRaisesRegex(RuntimeError, "не успела ответить"):
            self._chat()

    def test_an_answer_cut_with_words_is_kept(self):
        cut = _lines({"message": {"content": "## Итоги"}, "done": False}, {"message": {"content": ""}, "done": True, "done_reason": "length"})
        _Client.answers = [cut, cut]
        self.assertEqual(self._chat(), "## Итоги")

    def test_a_model_writing_nothing_is_told_in_plain_words(self):
        _Client.answers = [ollama_client.httpx.ReadTimeout("timed out")]
        with self.assertRaisesRegex(RuntimeError, "не написала ни слова за 15 мин"):
            self._chat()


if __name__ == "__main__":
    unittest.main()
