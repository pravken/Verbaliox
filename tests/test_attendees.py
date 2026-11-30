"""«Кто был на встрече»: the names listed while a recording is recognized (asked by the user: the speakers could
not be renamed then), and «Сопоставить голоса» after it — the voices left unnamed get a name picked by the user."""
import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

try:
    from fastapi.testclient import TestClient

    from app import database, main
except ImportError:  # app dependencies are not installed (e.g. in the release CI job)
    main = None


def _spk(name, color="#0A84FF"):
    return {"name": name, "color": color, "sample_start": 0.0, "sample_end": 4.0, "embedding": [0.1, 0.2, 0.3]}


@unittest.skipIf(main is None, "fastapi and app dependencies not installed")
class AttendeesTest(unittest.TestCase):
    def setUp(self):
        database.init_db()
        self.mid = database.create_meeting("Планёрка отдела", "p.wav", "p.wav")["id"]
        self.addCleanup(database.delete_meeting, self.mid)
        # the partial text of the first recognition: every line is «Участник 1»
        database.save_meeting_results(self.mid, speakers={"SPEAKER_00": _spk("Участник 1")},
                                      segments=[{"id": 0, "start": 0.0, "end": 2.0, "speaker": "SPEAKER_00", "text": "Начнём"}],
                                      language="ru", transcript_model="large-v3-turbo")
        self.c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        self.c.get(f"/?token={main.SESSION_TOKEN}")

    def _finish(self, speakers):
        """The recognition ends: diarization split the voices (a known one named by its profile)."""
        database.save_meeting_results(self.mid, speakers=speakers, segments=[
            {"id": i, "start": float(i * 3), "end": float(i * 3 + 2), "speaker": k, "text": "Реплика"}
            for i, k in enumerate(speakers)], language="ru", transcript_model="large-v3-turbo")

    def test_the_list_is_saved_while_the_recording_is_recognized(self):
        with mock.patch("app.transcriber.is_transcribing", return_value=True):
            # a rename is still refused (the voices are split only at the end)...
            r = self.c.patch(f"/api/meetings/{self.mid}/speakers", json={"speaker_id": "SPEAKER_00", "name": "Вера Лосева"})
            self.assertEqual(r.status_code, 409)
            # ...the list of names is not
            r = self.c.put(f"/api/meetings/{self.mid}/attendees",
                           json={"names": ["  Вера   Лосева ", "Глеб Орлов", "вера лосева", "", "Дана Ким"]})
            self.assertEqual(r.status_code, 200, r.text)
            data = r.json()
            self.assertEqual(data["attendees"], ["Вера Лосева", "Глеб Орлов", "Дана Ким"])
            self.assertTrue(data["attendees_saved"])
            self.assertTrue(data["transcribing"])
            self.assertTrue(self.c.get(f"/api/meetings/{self.mid}").json()["transcribing"])
        # kept in the database: read again after a restart as well
        self.assertEqual(database.get_meeting(self.mid)["attendees"], ["Вера Лосева", "Глеб Орлов", "Дана Ким"])
        self.assertFalse(self.c.get(f"/api/meetings/{self.mid}").json()["transcribing"])

    def test_after_the_recognition_the_voices_left_wait_for_a_name_and_none_is_guessed(self):
        self.c.put(f"/api/meetings/{self.mid}/attendees", json={"names": ["Вера Лосева", "Глеб Орлов", "Дана Ким"]})
        # the job's result replaces the speakers, not the list; a known voice is named by its profile
        known = {**_spk("Глеб Орлов"), "voice_profile": {"id": 1, "score": 0.9}}
        self._finish({"SPEAKER_00": known, "SPEAKER_01": _spk("Участник 2"), "SPEAKER_02": _spk("Участник 3")})
        data = self.c.get(f"/api/meetings/{self.mid}/people").json()
        self.assertFalse(data["transcribing"])
        self.assertEqual(data["attendees"], ["Вера Лосева", "Глеб Орлов", "Дана Ким"])
        self.assertEqual(data["matching"], {"unnamed": ["SPEAKER_01", "SPEAKER_02"], "left": ["Вера Лосева", "Дана Ким"]})
        m = database.get_meeting(self.mid)
        # two names for two voices: still nothing is assigned by itself
        self.assertEqual([m["speakers"][k]["name"] for k in ("SPEAKER_01", "SPEAKER_02")], ["Участник 2", "Участник 3"])

    def test_a_name_picked_for_a_voice_goes_through_the_rename_of_a_speaker(self):
        self.c.put(f"/api/meetings/{self.mid}/attendees", json={"names": ["Вера Лосева", "Дана Ким"]})
        self._finish({"SPEAKER_00": _spk("Участник 1"), "SPEAKER_01": _spk("Участник 2")})
        with mock.patch("app.voice_profiles.learn") as learn:
            r = self.c.patch(f"/api/meetings/{self.mid}/speakers", json={"speaker_id": "SPEAKER_01", "name": "Дана Ким"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["speakers"]["SPEAKER_01"]["name"], "Дана Ким")
        learn.assert_called_once()  # the voice teaches its profile, as any rename
        self.assertEqual(learn.call_args[0][0], "Дана Ким")
        data = self.c.get(f"/api/meetings/{self.mid}/people").json()
        self.assertEqual(data["matching"], {"unnamed": ["SPEAKER_00"], "left": ["Вера Лосева"]})

    def test_the_invitees_of_the_linked_calendar_meeting_fill_the_list_until_it_is_changed(self):
        database.update_meeting_fields(self.mid, user_notes="Участники по календарю: Вера Лосева <vera@example.com>, Глеб Орлов\nПовестка")
        data = self.c.get(f"/api/meetings/{self.mid}/people").json()
        self.assertEqual(data["attendees"], ["Вера Лосева", "Глеб Орлов"])
        self.assertFalse(data["attendees_saved"])
        # removed one: the user's list from then on, the calendar no longer fills it
        r = self.c.put(f"/api/meetings/{self.mid}/attendees", json={"names": ["Глеб Орлов"]})
        self.assertEqual(r.json()["attendees"], ["Глеб Орлов"])
        r = self.c.put(f"/api/meetings/{self.mid}/attendees", json={"names": []})
        self.assertEqual((r.json()["attendees"], r.json()["attendees_saved"]), ([], True))

    def test_a_variant_of_a_name_merged_in_the_directory_counts_as_used(self):
        from app import people

        with mock.patch("app.people._rows", return_value=[{"name": "Вера Лосева", "aliases": ["Вера"]}]):
            got = people.voice_matching({"speakers": {"A": {"name": "Вера"}, "B": {"name": "Участник 2"}}},
                                        ["Вера Лосева", "Дана Ким"])
        self.assertEqual(got, {"unnamed": ["B"], "left": ["Дана Ким"]})

    def test_a_missing_recording(self):
        self.assertEqual(self.c.put("/api/meetings/999999/attendees", json={"names": ["Вера"]}).status_code, 404)


if __name__ == "__main__":
    unittest.main()
