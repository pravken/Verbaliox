"""«Текст встречи» of the export menu: a document holds the summary and the transcript (as before), the summary
only, or the transcript only."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import io
import json
import unittest

try:
    from app.export_build import build_export_bytes, with_options
    from app.database import create_meeting, init_db, save_meeting_results
    from app.exporter import export_json, export_markdown, export_txt
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    build_export_bytes = None

try:
    from docx import Document
except ImportError:
    Document = None

SUMMARY = "## Решения\nПеренести выпуск на пятницу"
PHRASE = "Давайте начнём с отчёта"


def _meeting(**extra):
    m = {
        "id": 7, "title": "Планёрка отдела", "language": "ru", "duration": 12.0, "created_at": "2026-03-02 10:00",
        "speakers": {"S1": {"name": "Ирина Котова"}},
        "summaries": {"protocol": SUMMARY},
        "segments": [{"id": 1, "start": 0.0, "end": 3.0, "speaker": "S1", "text": PHRASE}],
    }
    m.update(extra)
    return m


@unittest.skipIf(build_export_bytes is None, "app dependencies not installed")
class ExportContentTest(unittest.TestCase):
    def setUp(self):
        init_db()  # the file name comes from the template in the settings

    def _text(self, fmt, content=None, m=None):
        opts = {} if content is None else {"content": content}
        data, _type, _name = build_export_bytes(m or _meeting(), fmt, opts=opts)
        return data.decode("utf-8")

    def test_by_default_the_summary_and_the_transcript(self):
        for fmt in ("md", "txt"):
            text = self._text(fmt)
            self.assertIn("Перенести выпуск", text, fmt)
            self.assertIn(PHRASE, text, fmt)
            self.assertEqual(text, self._text(fmt, "all"), fmt)
        data = json.loads(self._text("json"))
        self.assertIn("summaries", data)
        self.assertIn("segments", data)

    def test_summary_only(self):
        for fmt in ("md", "txt"):
            text = self._text(fmt, "summary")
            self.assertIn("Перенести выпуск", text, fmt)
            self.assertNotIn(PHRASE, text, fmt)
            self.assertNotIn("РАСШИФРОВКА", text.upper(), fmt)
            self.assertIn("Планёрка отдела", text, fmt)
        data = json.loads(self._text("json", "summary"))
        self.assertEqual(data["summaries"], {"protocol": SUMMARY})
        self.assertNotIn("segments", data)

    def test_transcript_only(self):
        for fmt in ("md", "txt"):
            text = self._text(fmt, "transcript")
            self.assertNotIn("Перенести выпуск", text, fmt)
            self.assertIn(PHRASE, text, fmt)
        data = json.loads(self._text("json", "transcript"))
        self.assertNotIn("summaries", data)
        self.assertEqual(data["segments"][0]["text"], PHRASE)

    def test_the_short_summary_stands_in_for_a_missing_protocol(self):
        m = _meeting(summaries={"tldr": "Выпуск переносится"})
        for fmt in ("md", "txt"):
            self.assertIn("Выпуск переносится", self._text(fmt, "summary", m), fmt)

    def test_the_date_is_the_one_the_recording_was_made(self):
        """The file name took the date the recording was made, the documents the date it was added (an outside
        review): both now the date it was made, the date added kept as the date processed."""
        m = _meeting(recorded_at="2025-11-20 09:30:00")
        self.assertIn("Дата: 2025-11-20 09:30:00 |", self._text("txt", m=m))
        md = self._text("md", m=m)
        self.assertIn("- **Дата:** 2025-11-20 09:30:00", md)
        self.assertIn("- **Дата обработки:** 2026-03-02 10:00", md)
        self.assertEqual(json.loads(self._text("json", m=m))["recorded_at"], "2025-11-20 09:30:00")
        self.assertIn("Дата: 2026-03-02 10:00 |", self._text("txt"))  # none known: the date it was added
        self.assertNotIn("- **Дата:**", self._text("md"))
        if Document is not None:
            data, _t, _n = build_export_bytes(m, "docx")
            self.assertIn("Дата: 2025-11-20 09:30:00", "\n".join(p.text for p in Document(io.BytesIO(data)).paragraphs))

    def test_an_unknown_content_is_the_whole_document(self):
        self.assertEqual(with_options(_meeting(), {"content": "всё"})["_export"]["content"], "all")
        self.assertEqual(with_options(_meeting(), None)["_export"]["content"], "all")
        self.assertEqual(self._text("md", "всё"), self._text("md"))

    def test_the_exporters_alone_keep_everything(self):
        """Called without the options of the menu: as before."""
        m = _meeting()
        for text in (export_markdown(m), export_txt(m)):
            self.assertIn("Перенести выпуск", text)
            self.assertIn(PHRASE, text)
        self.assertIn("segments", json.loads(export_json(m)))

    def test_subtitles_do_not_depend_on_it(self):
        self.assertEqual(self._text("srt", "summary"), self._text("srt"))

    @unittest.skipIf(Document is None, "python-docx not installed")
    def test_word(self):
        def paras(content):
            data, _t, _n = build_export_bytes(_meeting(), "docx", opts={"content": content})
            return "\n".join(p.text for p in Document(io.BytesIO(data)).paragraphs)

        both, summary, transcript = paras("all"), paras("summary"), paras("transcript")
        self.assertIn("Перенести выпуск", both)
        self.assertIn(PHRASE, both)
        self.assertIn("Перенести выпуск", summary)
        self.assertNotIn(PHRASE, summary)
        self.assertNotIn("Расшифровка", summary)
        self.assertNotIn("Перенести выпуск", transcript)
        self.assertIn(PHRASE, transcript)


@unittest.skipIf(build_export_bytes is None, "app dependencies not installed")
class ExportRequestContentTest(unittest.TestCase):
    def test_the_choice_goes_with_an_export_written_later(self):
        from app.pending_exports import normalize

        item = normalize({"kind": "doc", "fmt": "md", "opts": {"content": "summary", "times": False}})
        self.assertEqual(item["opts"]["content"], "summary")
        self.assertFalse(item["opts"]["times"])
        self.assertEqual(normalize({"kind": "doc", "fmt": "md"})["opts"]["content"], "all")
        self.assertEqual(normalize({"kind": "doc", "fmt": "md", "opts": {"content": 5}})["opts"]["content"], "all")

    def test_the_route_takes_it(self):
        try:
            from fastapi.testclient import TestClient

            from app import main
        except ImportError:
            self.skipTest("fastapi not installed")
        init_db()
        m = create_meeting("Планёрка отдела", "talk.m4a", "talk.m4a")
        save_meeting_results(m["id"], speakers={}, segments=[{"id": 1, "start": 0, "end": 2, "speaker": "S1", "text": PHRASE}],
                             summaries={"protocol": SUMMARY})
        with TestClient(main.app, base_url="http://127.0.0.1:8790") as c:
            c.get(f"/?token={main.SESSION_TOKEN}", follow_redirects=False)
            url = f"/api/meetings/{m['id']}/export/md"
            both, summary, transcript = (c.get(url, params=p).text for p in ({}, {"content": "summary"}, {"content": "transcript"}))
        self.assertIn(PHRASE, both)
        self.assertIn("Перенести выпуск", both)
        self.assertNotIn(PHRASE, summary)
        self.assertIn("Перенести выпуск", summary)
        self.assertIn(PHRASE, transcript)
        self.assertNotIn("Перенести выпуск", transcript)


if __name__ == "__main__":
    unittest.main()
