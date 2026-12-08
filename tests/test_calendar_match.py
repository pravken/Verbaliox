import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import json
import unittest
from datetime import datetime, timedelta
from unittest import mock

from app.database import create_meeting, get_connection, get_meeting, init_db, update_meeting_fields, update_meeting_progress, update_settings

try:
    from app import calendar_ics, calendar_match
except ImportError:  # the release CI runs without the app's packages
    calendar_ics = calendar_match = None

EVENT = {"title": "Синк по релизу", "attendees": ["Анна Смирнова", "boris.petrov@example.com", "Я Сам"],
         "online": True, "all_day": False}



def _set(mid, **cols):
    conn = get_connection()
    try:
        conn.execute(f"UPDATE meetings SET {', '.join(k + ' = ?' for k in cols)} WHERE id = ?", (*cols.values(), mid))
        conn.commit()
    finally:
        conn.close()


@unittest.skipIf(calendar_match is None, "app dependencies not installed")
class CalendarMatchTest(unittest.TestCase):
    """Reported by the user: a person called them directly during a meeting in the calendar, and the
    recording got the meeting's name. The people heard and the title must agree with the event."""

    def setUp(self):
        init_db()
        update_settings({"my_name": "Я Сам"})

    def tearDown(self):
        update_settings({"my_name": ""})

    def test_the_verdict(self):
        v = calendar_match.verdict
        self.assertEqual(v(EVENT, names=["Борис Петров"]), "yes")  # an invitee heard (Latin e-mail, Cyrillic name)
        self.assertEqual(v(EVENT, names=["Smirnova Anna"]), "yes")
        self.assertEqual(v(EVENT, names=["Олег Кузнецов", "Я Сам"]), "no")  # someone else called
        self.assertEqual(v(EVENT, title="Синк по релизу"), "yes")  # the Teams meeting window
        self.assertEqual(v(EVENT, title="Олег Кузнецов"), "unknown")  # a typed name: the voices decide
        self.assertEqual(v(EVENT, title="Совещание в Microsoft Teams"), "unknown")
        self.assertEqual(v(EVENT, names=["Анна Иванова"]), "no")  # the same first name is not the same person
        logins = {**EVENT, "attendees": ["bpetrov@example.com", "asmirnova@example.com"]}
        self.assertEqual(v(logins, names=["Борис Петров"]), "yes")  # a login holds the surname
        self.assertEqual(v(logins, names=["Олег Кузнецов"]), "unknown")  # logins only: not sure it is not them
        self.assertEqual(v(EVENT, call_app="telegram"), "no")  # a meeting with a link is not a Telegram call
        self.assertEqual(v(EVENT, title="Запись"), "unknown")  # nothing to tell by yet
        self.assertEqual(calendar_match.call_title(["Олег Кузнецов", "Я Сам", "Участник 2"]), "Звонок: Олег Кузнецов")

    def _recording(self):
        return create_meeting(title="Запись", filename="a.wav", media_path="", title_is_default=True)["id"]

    def test_a_call_meanwhile_keeps_out_of_the_meeting(self):
        mid = self._recording()
        with mock.patch.object(calendar_ics, "_source", return_value="x"), \
                mock.patch.object(calendar_ics, "current_meetings", return_value=[EVENT]):
            calendar_ics.apply_to_recording(mid, datetime.now(), title="Запись", names=["Олег Кузнецов"], call_app="telegram")
        m = get_meeting(mid)
        self.assertEqual(m["title"], "Звонок: Олег Кузнецов")
        self.assertNotIn("Участники по календарю", m.get("user_notes") or "")

    def test_unknown_at_first_then_the_voices_decide(self):
        for names, kept in ((["Анна Смирнова"], True), (["Олег Кузнецов"], False)):
            mid = self._recording()
            with mock.patch.object(calendar_ics, "_source", return_value="x"), \
                    mock.patch.object(calendar_ics, "current_meetings", return_value=[EVENT]):
                calendar_ics.apply_to_recording(mid, datetime.now(), title="Запись")
            m = get_meeting(mid)
            self.assertEqual(m["title"], "Синк по релизу")  # for now
            self.assertIn("Участники по календарю", m["user_notes"])
            calendar_match.recheck(mid, {"S0": {"name": names[0]}, "S1": {"name": "Участник 2"}})
            m = get_meeting(mid)
            self.assertEqual(m["title"] == "Синк по релизу", kept)
            self.assertEqual("Участники по календарю" in (m.get("user_notes") or ""), kept)
            self.assertTrue(json.loads(m["calendar_json"])["sure"])
            if not kept:
                self.assertEqual(m["title"], "Звонок: Олег Кузнецов")

    def _apply(self, mid, found, **kw):
        with mock.patch.object(calendar_ics, "_source", return_value="x"), \
                mock.patch.object(calendar_ics, "current_meetings", return_value=found):
            calendar_ics.apply_to_recording(mid, datetime.now(), **kw)
        return get_meeting(mid)

    def test_the_calendar_title_replaces_an_ai_one_not_a_typed_one(self):
        """Reported by the user: meetings named in English with feature tags got a Russian title made by the
        model (it was ready before the calendar was read). A title the user typed stays."""
        ev = {**EVENT, "title": "[FEAT-12] Release sync"}
        mid = self._recording()
        update_meeting_fields(mid, title="Обсуждение релиза", title_is_default=0, title_source="ai")
        self.assertEqual(self._apply(mid, [ev], title="Запись")["title"], "[FEAT-12] Release sync")
        self.assertEqual(get_meeting(mid)["title_source"], "calendar")
        mid = self._recording()
        update_meeting_fields(mid, title="Мой созвон", title_is_default=0, title_source="user")
        self.assertEqual(self._apply(mid, [ev], title="Запись")["title"], "Мой созвон")
        update_settings({"calendar_title": "false"})
        try:
            mid = self._recording()
            update_meeting_fields(mid, title="Обсуждение релиза", title_is_default=0, title_source="ai")
            self.assertEqual(self._apply(mid, [ev], title="Запись")["title"], "Обсуждение релиза")
        finally:
            update_settings({"calendar_title": "true"})

    def test_of_meetings_at_once_the_one_whose_people_are_heard(self):
        """Reported by the user: invitations come often and are not all accepted, so meetings overlap."""
        other = {**EVENT, "title": "Weekly demo", "attendees": ["Олег Кузнецов", "Я Сам"]}
        m = self._apply(self._recording(), [EVENT, other], title="Запись", names=["Олег Кузнецов"])
        self.assertEqual(m["title"], "Weekly demo")
        self.assertEqual(json.loads(m["calendar_json"])["title"], "Weekly demo")

    def test_accepted_meetings_come_first(self):
        base = datetime(2026, 10, 26, 10, 0)
        mk = lambda title, minutes, response: {**EVENT, "title": title, "uid": title, "start": base,  # noqa: E731
                                                "end": base + timedelta(minutes=minutes), "response": response}
        evs = [mk("Short invite", 15, ""), mk("Declined", 10, "declined"), mk("Accepted", 60, "accepted")]
        with mock.patch.object(calendar_ics, "window", return_value=evs):
            got = calendar_ics.current_meetings(base + timedelta(minutes=5))
        self.assertEqual([e["title"] for e in got], ["Accepted", "Short invite", "Declined"])

    def test_name_from_calendar_on_request(self):
        mid = self._recording()
        update_meeting_fields(mid, title="Мой созвон", title_is_default=0, title_source="user",
                              calendar_json=json.dumps({"title": "[FEAT-7] Planning"}))
        self.assertEqual(calendar_ics.title_from_calendar(mid), "[FEAT-7] Planning")  # asked: even over a typed one
        self.assertEqual(get_meeting(mid)["title"], "[FEAT-7] Planning")
        mid = self._recording()
        with mock.patch.object(calendar_ics, "_source", return_value="x"), \
                mock.patch.object(calendar_ics, "current_meeting", return_value=None):
            self.assertEqual(calendar_ics.title_from_calendar(mid), "")
        self.assertEqual(get_meeting(mid)["title"], "Запись")

    def test_the_route(self):
        from fastapi.testclient import TestClient

        from app import main

        c = TestClient(main.app, base_url="http://127.0.0.1:8790")  # without "with": no start-up loops
        c.get(f"/?token={main.SESSION_TOKEN}")
        mid = self._recording()
        update_meeting_fields(mid, calendar_json=json.dumps({"title": "[FEAT-3] Retro"}))
        update_meeting_progress(mid, status="completed")
        with mock.patch("app.naming.rename_recording_file") as renamed:
            r = c.post(f"/api/meetings/{mid}/title/calendar")
        self.assertEqual((r.status_code, r.json()["title"]), (200, "[FEAT-3] Retro"))
        renamed.assert_called_once_with(mid)
        mid = self._recording()
        with mock.patch.object(calendar_ics, "_source", return_value=""):
            r = c.post(f"/api/meetings/{mid}/title/calendar")
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "Встреча в календаре не найдена"))
        self.assertEqual(c.post("/api/meetings/999999/title/calendar").status_code, 404)

    def test_old_recordings_named_at_once(self):
        """Asked by the user: recordings named before are renamed after their calendar meetings, many at once;
        Outlook is read once for their span (it is read a day back otherwise)."""
        from fastapi.testclient import TestClient

        from app import calendar_outlook, main

        c = TestClient(main.app, base_url="http://127.0.0.1:8790")  # without "with": no start-up loops
        c.get(f"/?token={main.SESSION_TOKEN}")
        old = datetime.now().replace(microsecond=0) - timedelta(days=40)
        mk = lambda title, people: {**EVENT, "title": title, "uid": title, "start": old - timedelta(minutes=5),  # noqa: E731
                                    "end": old + timedelta(minutes=55), "attendees": people, "rrule": "", "exdates": [],
                                    "response": ""}
        evs = [mk("[FEAT-1] Design review", ["Анна Смирнова"]), mk("[FEAT-2] Budget", ["Олег Кузнецов"])]
        ids = []
        for title, voice in (("Обзор дизайна", "Олег Кузнецов"), ("Мой созвон", "Анна Смирнова")):
            mid = self._recording()
            update_meeting_fields(mid, title=title, title_is_default=0, title_source="user")
            _set(mid, recorded_at=old.strftime("%Y-%m-%d %H:%M:%S"), speakers_json=json.dumps({"S0": {"name": voice}}))
            ids.append(mid)
        far = self._recording()
        _set(far, recorded_at=(old - timedelta(days=3)).strftime("%Y-%m-%d %H:%M:%S"))
        # not renamed at once: a dictation, a file of an unknown date, a call the voices told from the meeting
        dictation = create_meeting(title="Диктовка", filename="d.wav", media_path="", source="dictation")["id"]
        undated = self._recording()
        call = self._recording()
        update_meeting_fields(call, title="Звонок: Олег Кузнецов", title_is_default=0,
                              calendar_json=json.dumps({"title": "[FEAT-2] Budget", "match": False, "online": True,
                                                        "call_app": "telegram"}))
        for i in (dictation, call):
            _set(i, recorded_at=old.strftime("%Y-%m-%d %H:%M:%S"))
        _set(undated, recorded_at="", created_at=old.strftime("%Y-%m-%d %H:%M:%S"))
        rest = [far, dictation, undated, call]
        with mock.patch.object(calendar_ics, "_source", return_value="outlook"), \
                mock.patch.object(calendar_outlook, "fetch", return_value=evs) as read:
            r = c.post("/api/meetings/title/calendar", json={"ids": ids + rest})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {"named": ids, "missing": rest,
                                    "reasons": {"none": 1, "dictation": 1, "no_date": 1, "voices": 1}})
        self.assertEqual(get_meeting(call)["title"], "Звонок: Олег Кузнецов")
        read.assert_called_once()
        self.assertGreaterEqual(read.call_args.kwargs["days_back"], 43)
        # of the two meetings at once, the one whose people are heard
        self.assertEqual([get_meeting(i)["title"] for i in ids], ["[FEAT-2] Budget", "[FEAT-1] Design review"])
        with mock.patch.object(calendar_ics, "_source", return_value=""):
            r = c.post("/api/meetings/title/calendar", json={"ids": [far]})
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "Календарь не подключён"))

    def test_own_voice_is_no_stranger_to_an_outlook_meeting(self):
        """Reported by a user: «Названо по календарю: 0» for meetings that were in Outlook. Outlook leaves the
        calendar's owner out of the invitees, and without «Это я» the user's own named voice counted as a stranger:
        the meeting was judged another call. The owner's name, read with the calendar, is the user's own."""
        from app import calendar_outlook

        update_settings({"my_name": "", "calendar_me": ""})
        self.addCleanup(update_settings, {"calendar_me": ""})
        out = json.dumps({"me": "Пётр Орлов", "items": [{"uid": "A", "title": "Ретро команды", "start": "2026-10-26T10:00:00",
                                                         "end": "2026-10-26T11:00:00", "attendees": ["Анна Смирнова", "Олег Кузнецов"]}]})
        ev = {**calendar_outlook.parse(out)[0], "online": True}
        self.assertEqual(ev["attendees"], ["Анна Смирнова", "Олег Кузнецов"])
        self.assertEqual(calendar_match.verdict(ev, names=["Пётр Орлов", "Участник 2"]), "no")  # the bug
        calendar_outlook._remember_me(calendar_outlook.owner(out))
        self.assertEqual(calendar_match.verdict(ev, names=["Пётр Орлов", "Участник 2"]), "unknown")
        self.assertEqual(calendar_match.verdict(ev, names=["Пётр Орлов", "Анна Смирнова"]), "yes")
        self.assertEqual(calendar_match.verdict(ev, names=["Пётр Орлов", "Игорь Белов"]), "no")
        # the list alone (before the owner's name was read) is read as before
        self.assertEqual(calendar_outlook.owner(json.dumps([])), "")
        self.assertEqual(calendar_outlook.parse(json.dumps({"me": "X", "items": []})), [])

    def test_a_stored_verdict_is_judged_again_with_the_owner_known(self):
        """A recording judged another call when recorded (the user's own voice taken for a stranger) is named by
        the calendar at once once the owner's name is known."""
        update_settings({"my_name": "", "calendar_me": "Пётр Орлов"})
        self.addCleanup(update_settings, {"calendar_me": ""})
        mid = self._recording()
        update_meeting_fields(mid, title="Звонок: Пётр Орлов", title_is_default=0, calendar_json=json.dumps(
            {"title": "Ретро команды", "attendees": ["Анна Смирнова", "Олег Кузнецов"], "online": True,
             "call_app": "teams", "sure": True, "match": False}))
        _set(mid, recorded_at="2026-10-26 10:02:00", speakers_json=json.dumps({"S0": {"name": "Пётр Орлов"}, "S1": {"name": "Участник 2"}}))
        why = []
        self.assertEqual(calendar_ics.title_from_calendar(mid, evs=[], many=True, why=why), "Ретро команды")
        self.assertEqual(why, [])
        _set(mid, speakers_json=json.dumps({"S0": {"name": "Игорь Белов"}}))  # a stranger indeed
        self.assertEqual(calendar_ics.title_from_calendar(mid, evs=[], many=True, why=why), "")
        self.assertEqual(why, ["voices"])


if __name__ == "__main__":
    unittest.main()
