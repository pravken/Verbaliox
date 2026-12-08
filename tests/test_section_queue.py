"""What the user makes or makes again with the analysis model for one recording is a job of the queue (asked by the
user: «Пересоздать анализ» was not in the queue, and the recording showed no status nor progress anywhere): a section
of the analysis (a question included), the tasks, «С прошлой встречи», the title from the content, the check of the
analysis, the overview a note in Obsidian needs (app/transcriber.run_section_job, app/api.in_queue)."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

try:
    from fastapi.testclient import TestClient

    from app import main, meeting_guard, transcriber
    from app.database import (create_meeting, get_meeting, init_db, save_meeting_results, update_meeting_progress,
                              update_settings)
except ImportError:  # app dependencies are not installed
    transcriber = None


def _until(cond, what, timeout=5.0):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.05)
    raise AssertionError(what)


@unittest.skipIf(transcriber is None, "app dependencies not installed")
class SectionQueueTest(unittest.TestCase):
    def setUp(self):
        init_db()
        update_settings({"analysis_lang": "auto", "analysis_chain": "false", "auto_commitments": "false",
                         "summary_grounding": "false", "auto_chapters": "false"})
        m = create_meeting("Планёрка", "a.m4a", "/tmp/a.m4a", language="ru")
        save_meeting_results(m["id"], speakers={"S1": {"name": "Участник 1"}},
                             segments=[{"id": 0, "start": 0, "end": 5, "speaker": "S1", "text": "Сдаём в пятницу"}],
                             language="ru")
        self.mid = m["id"]
        update_meeting_progress(self.mid, status="completed", progress=100, stage_text="Готово. Участников: 1")
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        self.c.cookies.set("vs_session_8790", main.SESSION_TOKEN)
        self.gate = threading.Event()
        self.made = []

    def tearDown(self):
        self.gate.set()
        transcriber.pause_queue(False)
        _until(lambda: not transcriber.queue_snapshot(), "the queue did not empty")
        update_settings({"analysis_lang": "auto", "analysis_chain": "true", "auto_commitments": "true",
                         "summary_grounding": "true", "auto_chapters": "true"})

    def _model(self, **kw):
        self.gate.wait(5)
        self.made.append(kw.get("template_key"))
        return f"## {kw.get('template_key')}\nСдаём в пятницу"

    def _post(self, out, path, **body):
        out.append(self.c.post(path, json=body))

    def _start(self, path, **body):
        out = []
        th = threading.Thread(target=self._post, args=(out, path), kwargs=body)
        th.start()
        return th, out

    def _patched(self):
        return mock.patch.multiple("app.api.analysis", generate_meeting_summary=mock.DEFAULT), \
            mock.patch("app.diarizer.unload_diarizer"), mock.patch("app.hardware.clear_vram")

    def test_made_again_it_is_in_the_queue_with_its_stage_and_the_recording_shows_it(self):
        p, d, v = self._patched()
        with p as mocks, d, v:
            mocks["generate_meeting_summary"].side_effect = self._model
            th, out = self._start(f"/api/meetings/{self.mid}/summary", template="protocol")
            _until(lambda: transcriber.queue_snapshot(), "the section is not in the queue")
            row = transcriber.queue_snapshot()[0]
            self.assertEqual((row["id"], row["kind"], row["what"], row["state"]), (self.mid, "analysis", "analysis", "running"))
            m = get_meeting(self.mid)
            self.assertEqual(m["status"], "summarizing")
            self.assertTrue(m["stage_text"].startswith("Анализ"))
            self.gate.set()
            th.join(5)
        self.assertEqual(out[0].status_code, 200, out[0].text)
        self.assertIn("Сдаём в пятницу", out[0].json()["summaries"]["protocol"])
        m = get_meeting(self.mid)
        # the recording's own text back (found in a review: «Анализ готов» took the place of «Готово…» or of a failure)
        self.assertEqual((m["status"], m["stage_text"], m["progress"]), ("completed", "Готово. Участников: 1", 100))
        self.assertEqual(transcriber.queue_snapshot(), [])

    def test_cancelled_while_it_waits_the_request_ends_and_the_automatic_analysis_is_left_as_it_was(self):
        # the queue busy with another recording's job: this one waits behind it
        other = create_meeting("Другая", "b.m4a", "/tmp/b.m4a", language="ru")["id"]
        update_meeting_progress(other, status="completed", progress=100)
        ahead = threading.Thread(target=lambda: transcriber.run_section_job(other, lambda stage: self.gate.wait(5)))
        ahead.start()
        _until(lambda: any(q["id"] == other and q.get("started_at") for q in transcriber.queue_snapshot()), "no job ahead")
        th, out = self._start(f"/api/meetings/{self.mid}/summary", template="protocol")
        _until(lambda: any(q["id"] == self.mid for q in transcriber.queue_snapshot()), "the section is not in the queue")
        self.assertEqual(self.c.post(f"/api/queue/{self.mid}/analysis/cancel").status_code, 200)
        th.join(5)
        self.gate.set()
        ahead.join(5)
        self.assertEqual((out[0].status_code, out[0].json()["detail"]), (409, "Анализ отменён"))
        self.assertFalse(meeting_guard.skipped(self.mid))
        self.assertEqual(get_meeting(self.mid)["status"], "completed")

    def test_two_sections_asked_at_once_are_made_one_after_the_other(self):
        p, d, v = self._patched()
        with p as mocks, d, v:
            mocks["generate_meeting_summary"].side_effect = self._model
            a = self._start(f"/api/meetings/{self.mid}/summary", template="protocol")
            _until(lambda: transcriber.queue_snapshot(), "the first section is not in the queue")
            b = self._start(f"/api/meetings/{self.mid}/summary", template="chapters")
            time.sleep(0.4)
            self.assertEqual(len(transcriber.queue_snapshot()), 1)  # the second waits for the first
            self.gate.set()
            a[0].join(5)
            b[0].join(5)
        self.assertEqual([a[1][0].status_code, b[1][0].status_code], [200, 200])
        self.assertEqual(sorted(self.made), ["chapters", "protocol"])

    def test_a_recording_with_another_job_says_so(self):
        with transcriber._jobs_lock:
            transcriber._active_jobs.add(self.mid)
            transcriber._queue_add(self.mid, "translate", "en")
        try:
            r = self.c.post(f"/api/meetings/{self.mid}/summary", json={"template": "protocol"})
            self.assertEqual(r.status_code, 409)
            r = self.c.post(f"/api/meetings/{self.mid}/commitments", json={})
            self.assertEqual(r.json()["detail"], "Запись обрабатывается: задачи обновятся после окончания обработки")
        finally:
            with transcriber._jobs_lock:
                transcriber._queue[:] = [q for q in transcriber._queue if q["id"] != self.mid]
                transcriber._active_jobs.discard(self.mid)

    def test_the_title_the_tasks_and_the_check_are_jobs_of_the_queue_too(self):
        seen = []

        def look(*_a, **_k):
            seen.extend((q["kind"], q["what"]) for q in transcriber.queue_snapshot())
            return "Планёрка по релизу"

        with mock.patch("app.ollama_client.generate_meeting_title", side_effect=look):
            r = self.c.post(f"/api/meetings/{self.mid}/title/generate")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["title"], "Планёрка по релизу")
        with mock.patch("app.commitments.extract", side_effect=lambda *a, **k: look() and []):
            self.assertEqual(self.c.post(f"/api/meetings/{self.mid}/commitments", json={}).status_code, 200)
        with mock.patch("app.analysis_edits.check_with_model", side_effect=lambda m: look() and []):
            self.assertEqual(self.c.post(f"/api/meetings/{self.mid}/analysis/check").json(), {"suggestions": []})
        self.assertEqual(seen, [("analysis", "title"), ("analysis", "tasks"), ("analysis", "check")])
        self.assertEqual(get_meeting(self.mid)["status"], "completed")

    def test_the_overview_a_note_needs_is_made_in_the_queue_then_the_note_is_written(self):
        from app import obsidian

        seen = []

        def prepare(mid, generate, settings):
            seen.append((generate, [(q["kind"], q["what"]) for q in transcriber.queue_snapshot()]))

        with mock.patch.object(obsidian, "_settings", return_value={"obsidian_generate": "true", "obsidian_summary": "true"}), \
                mock.patch.object(obsidian, "vault_dir", return_value=Path("vault")), \
                mock.patch.object(obsidian, "_model_ready", return_value=True), \
                mock.patch.object(obsidian, "_prepare", side_effect=prepare), \
                mock.patch.object(obsidian, "export_meeting", return_value="note.md") as write:
            self.assertEqual(obsidian.export_queued(self.mid), "note.md")
        self.assertEqual(seen, [(True, [("analysis", "analysis")])])
        write.assert_called_once_with(self.mid, generate=False)

    def test_without_a_vault_the_model_is_not_asked(self):
        """Found in a review: the overview was made in the queue for minutes, then the note had nowhere to go."""
        from app import obsidian

        with mock.patch.object(obsidian, "_settings", return_value={"obsidian_generate": "true", "obsidian_summary": "true"}), \
                mock.patch.object(obsidian, "vault_dir", return_value=None), \
                mock.patch.object(transcriber, "run_section_job") as queued:
            with self.assertRaises(ValueError):
                obsidian.export_queued(self.mid)
        queued.assert_not_called()

    def test_without_an_analysis_model_the_note_is_written_at_once(self):
        """Found in a review: the note went through the queue first (waiting behind a long transcription) only to
        find there was no model to make the overview with."""
        from app import obsidian

        with mock.patch.object(obsidian, "_settings", return_value={"obsidian_generate": "true", "obsidian_summary": "true"}), \
                mock.patch.object(obsidian, "vault_dir", return_value=Path("vault")), \
                mock.patch.object(obsidian, "_model_ready", return_value=False), \
                mock.patch.object(transcriber, "run_section_job") as queued, \
                mock.patch.object(obsidian, "export_meeting", return_value="note.md"):
            self.assertEqual(obsidian.export_queued(self.mid), "note.md")
        queued.assert_not_called()

    def test_a_paused_queue_says_so_at_once(self):
        """Found in a review: a section asked while the queue was paused held its request for the whole pause."""
        transcriber.pause_queue(True)
        r = self.c.post(f"/api/meetings/{self.mid}/title/generate")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "Очередь на паузе: продолжите её, чтобы выполнить задачу"))
        transcriber.pause_queue(False)
        with mock.patch("app.economy.on", return_value=True):
            r = self.c.post(f"/api/meetings/{self.mid}/commitments", json={})
        self.assertEqual(r.status_code, 409)
        self.assertIn("Только запись", r.json()["detail"])
        self.assertEqual(get_meeting(self.mid)["status"], "completed")

    def test_a_pause_begun_while_it_waits_answers_the_request(self):
        """Found in a review: the pause checked only when the section was asked; one begun while it waited behind
        another job held the request for the whole pause."""
        other = create_meeting("Другая", "b.m4a", "/tmp/b.m4a", language="ru")["id"]
        update_meeting_progress(other, status="completed", progress=100)
        ahead = threading.Thread(target=lambda: transcriber.run_section_job(other, lambda stage: self.gate.wait(5)))
        ahead.start()
        _until(lambda: any(q["id"] == other and q.get("started_at") for q in transcriber.queue_snapshot()), "no job ahead")
        th, out = self._start(f"/api/meetings/{self.mid}/title/generate")
        _until(lambda: any(q["id"] == self.mid for q in transcriber.queue_snapshot()), "the section is not in the queue")
        transcriber.pause_queue(True)
        th.join(5)
        self.assertFalse(th.is_alive())
        self.assertEqual((out[0].status_code, out[0].json()["detail"]), (409, "Очередь на паузе: продолжите её, чтобы выполнить задачу"))
        self.assertFalse(any(q["id"] == self.mid for q in transcriber.queue_snapshot()))
        m = get_meeting(self.mid)
        self.assertEqual((m["status"], m["stage_text"], m["progress"]), ("completed", "Готово. Участников: 1", 100))
        transcriber.pause_queue(False)
        self.gate.set()
        ahead.join(5)

    def test_a_failed_recording_keeps_its_reason_after_a_task_by_hand(self):
        update_meeting_progress(self.mid, status="failed", progress=40, stage_text="Ошибка: не хватило памяти",
                                error_message="не хватило памяти")
        self.assertEqual(transcriber.run_section_job(self.mid, lambda stage: "ok"), "ok")
        with self.assertRaises(RuntimeError):
            transcriber.run_section_job(self.mid, lambda stage: (_ for _ in ()).throw(RuntimeError("модель недоступна")))
        m = get_meeting(self.mid)
        self.assertEqual((m["status"], m["stage_text"], m["error_message"], m["progress"]),
                         ("failed", "Ошибка: не хватило памяти", "не хватило памяти", 40))

    def test_called_from_a_job_of_the_queue_it_runs_there(self):
        """A job of the queue that needs it (the worker would wait for itself) runs the work in its own turn."""
        got = []
        th = threading.Thread(target=lambda: got.append(transcriber.run_section_job(self.mid, lambda stage: 7)),
                              name="whisper_worker_0")
        th.start()
        th.join(5)
        self.assertEqual(got, [7])


if __name__ == "__main__":
    unittest.main()
