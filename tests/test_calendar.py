import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import time
import unittest
from datetime import datetime, timedelta
from unittest import mock

from app import calendar_ics

ICS = """BEGIN:VCALENDAR
BEGIN:VEVENT
UID:a
SUMMARY:Планёрка команды
DTSTART:20261019T100000
DTEND:20261019T103000
RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6
EXDATE:20261021T100000
ATTENDEE;CN="Анна Петрова";ROLE=REQ-PARTICIPANT:mailto:anna@example.com
ATTENDEE:mailto:bob@example.com
END:VEVENT
BEGIN:VEVENT
UID:b
SUMMARY:Отменено
DTSTART:20261020T120000
STATUS:CANCELLED
END:VEVENT
BEGIN:VEVENT
UID:c
SUMMARY:Длинное
 название
DTSTART;VALUE=DATE:20261022
END:VEVENT
END:VCALENDAR
"""


class CalendarParseTest(unittest.TestCase):
    def test_parse(self):
        evs = calendar_ics.parse(ICS)
        self.assertEqual([e["uid"] for e in evs], ["a", "c"])  # cancelled skipped
        self.assertEqual(evs[0]["attendees"], ["Анна Петрова", "bob@example.com"])
        self.assertEqual(evs[1]["title"], "Длинноеназвание")  # folded line
        self.assertTrue(evs[1]["all_day"])

    def test_weekly_byday_count_exdate(self):
        ev = calendar_ics.parse(ICS)[0]
        occ = calendar_ics.occurrences(ev, datetime(2026, 10, 1), datetime(2026, 12, 1))
        days = [o["start"].strftime("%m-%d") for o in occ]
        self.assertEqual(days, ["10-19", "10-26", "10-28", "11-02", "11-04"])  # 6 by COUNT, 10-21 excluded
        self.assertEqual(occ[0]["end"] - occ[0]["start"], timedelta(minutes=30))

    def test_utc_time(self):
        ev = calendar_ics.parse("BEGIN:VEVENT\nSUMMARY:X\nDTSTART:20261019T100000Z\nEND:VEVENT")[0]
        from datetime import timezone

        expected = datetime(2026, 10, 19, 10, tzinfo=timezone.utc).astimezone().replace(tzinfo=None)
        self.assertEqual(ev["start"], expected)

    def test_daily_until(self):
        ev = calendar_ics.parse("BEGIN:VEVENT\nSUMMARY:X\nDTSTART:20261019T090000\nRRULE:FREQ=DAILY;UNTIL=20261021T090000\nEND:VEVENT")[0]
        self.assertEqual(len(calendar_ics.occurrences(ev, datetime(2026, 10, 1), datetime(2026, 11, 1))), 3)


def _event(rule, start="20100104T090000", end="20100104T091500", extra=""):
    return f"BEGIN:VEVENT\nUID:{rule}\nSUMMARY:x\nDTSTART:{start}\nDTEND:{end}\nRRULE:{rule}\n{extra}END:VEVENT\n"


class CalendarRobustnessTest(unittest.TestCase):
    """A calendar someone else publishes: one odd event must not stop the whole calendar."""

    def _window(self, text, start, days=7):
        evs = calendar_ics.parse("BEGIN:VCALENDAR\n" + text + "END:VCALENDAR\n")
        with mock.patch.object(calendar_ics, "events", return_value=evs):
            return calendar_ics.window(start, start + timedelta(days=days))

    def test_repeated_days_and_many_exceptions_stay_cheap(self):
        """A published calendar with «MO» repeated thousands of times in one rule (found in the audit: as many
        meetings each Monday, memory running out), and thousands of exceptions and moved meetings."""
        import time

        ev = calendar_ics.parse("BEGIN:VEVENT\nUID:s\nSUMMARY:X\nDTSTART:20260105T100000\nDTEND:20260105T103000\n"
                                "RRULE:FREQ=WEEKLY;BYDAY=" + ",".join(["MO"] * 10000) + "\nEND:VEVENT")[0]
        occ = calendar_ics.occurrences(ev, datetime(2026, 10, 1), datetime(2026, 11, 1))
        self.assertEqual(len(occ), 4)  # the Mondays of October, once each
        month = calendar_ics.parse("BEGIN:VEVENT\nUID:m\nSUMMARY:X\nDTSTART:20260105T100000\nDTEND:20260105T103000\n"
                                   "RRULE:FREQ=MONTHLY;BYDAY=" + ",".join(["1MO"] * 10000) + "\nEND:VEVENT")[0]
        self.assertEqual(len(calendar_ics.occurrences(month, datetime(2026, 10, 1), datetime(2026, 11, 1))), 1)
        moved = "".join(f"BEGIN:VEVENT\nUID:d\nSUMMARY:X\nRECURRENCE-ID:2026{1 + k // 28:02d}{1 + k % 28:02d}T090000\n"
                        f"DTSTART:2026{1 + k // 28:02d}{1 + k % 28:02d}T150000\nEND:VEVENT\n" for k in range(300))
        text = ("BEGIN:VEVENT\nUID:d\nSUMMARY:X\nDTSTART:20260101T090000\nDTEND:20260101T093000\nRRULE:FREQ=DAILY\n"
                + "".join(f"EXDATE:2025{1 + k // 28 % 12:02d}{1 + k % 28:02d}T{k % 24:02d}0000\n" for k in range(3000))
                + "END:VEVENT\n" + moved)
        t0 = time.perf_counter()
        daily = next(e for e in calendar_ics.parse(text) if e["rrule"])
        occ = calendar_ics.occurrences(daily, datetime(2026, 1, 1), datetime(2026, 12, 31))
        self.assertLess(time.perf_counter() - t0, 5)
        self.assertEqual(len(occ), 364 - 300)  # the moved ones are no longer at their usual time

    def test_odd_rules_do_not_break_the_calendar(self):
        good = _event("FREQ=WEEKLY;BYDAY=MO", start="20261019T100000", end="20261019T103000")
        for rule in ("FREQ=DAILY;INTERVAL=abc", "FREQ=DAILY;INTERVAL=99999999999", "FREQ=MONTHLY;INTERVAL=100000",
                     "FREQ=YEARLY;COUNT=99999", "FREQ=DAILY;UNTIL=99991231T235959Z"):
            got = self._window(_event(rule, start="20261019T090000", end="20261019T091500") + good, datetime(2026, 10, 18))
            self.assertIn(datetime(2026, 10, 19, 10, 0), [e["start"] for e in got], rule)
        # dates a calendar cannot have
        evs = calendar_ics.parse("BEGIN:VCALENDAR\nBEGIN:VEVENT\nSUMMARY:y\nDTSTART:99991231T235900Z\nEND:VEVENT\n"
                                 "BEGIN:VEVENT\nSUMMARY:z\nDTSTART:99991231T235900\nEND:VEVENT\nEND:VCALENDAR\n")
        self.assertLessEqual(len(evs), 1)

    def test_old_series_reach_today(self):
        """A daily or weekly meeting started years ago is still there (the walk starts near the window)."""
        start = datetime(2026, 10, 19)
        got = self._window(_event("FREQ=DAILY") + _event("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", start="20100104T120000",
                                                          end="20100104T123000"), start)
        daily = [e["start"] for e in got if e["start"].hour == 9]
        self.assertEqual(daily, [datetime(2026, 10, 19 + i, 9, 0) for i in range(7)])
        weekly = [e["start"] for e in got if e["start"].hour == 12]
        first = datetime(2010, 1, 4, 12, 0)  # a Monday; every second week, on Monday and Thursday
        want = [d for d in (start.replace(hour=12) + timedelta(days=i) for i in range(7))
                if d.weekday() in (0, 3) and ((d - first).days // 7) % 2 == 0]
        self.assertEqual(weekly, want)

    def test_many_events_are_fast(self):
        import time

        text = "".join(_event("FREQ=DAILY", start=f"2000{1 + i % 12:02d}{1 + i % 28:02d}T09{i % 60:02d}00",
                              end=f"2000{1 + i % 12:02d}{1 + i % 28:02d}T10{i % 60:02d}00").replace(f"UID:FREQ=DAILY", f"UID:{i}")
                       for i in range(2000))
        t = time.time()
        got = self._window(text, datetime(2026, 10, 19), days=1)
        self.assertLess(time.time() - t, 3.0)
        self.assertEqual(len(got), 2000)


class CalendarApplyTest(unittest.TestCase):
    def test_recording_gets_title_and_participants(self):
        from app.database import create_meeting, get_meeting, init_db

        init_db()
        m = create_meeting(title="Запись 10-05", filename="a.m4a", media_path="a.m4a", language="ru",
                           model_name="x", num_speakers_hint=0, source="recording", title_is_default=True)
        evs = calendar_ics.parse(ICS)
        with mock.patch.object(calendar_ics, "_source", return_value="cal.ics"), \
             mock.patch.object(calendar_ics, "events", return_value=evs):
            self.assertTrue(calendar_ics.apply_to_recording(m["id"], datetime(2026, 10, 26, 10, 5)))
            self.assertFalse(calendar_ics.apply_to_recording(m["id"], datetime(2026, 10, 26, 10, 5)))  # nothing new
        got = get_meeting(m["id"])
        self.assertEqual(got["title"], "Планёрка команды")
        self.assertIn("Анна Петрова", got["user_notes"])

    def test_no_meeting_no_change(self):
        with mock.patch.object(calendar_ics, "_source", return_value="cal.ics"), \
             mock.patch.object(calendar_ics, "events", return_value=calendar_ics.parse(ICS)):
            self.assertIsNone(calendar_ics.current_meeting(datetime(2026, 10, 21, 10, 5)))  # the excluded day


class OutlookCalendarTest(unittest.TestCase):
    def test_parse_powershell_json(self):
        from app import calendar_outlook

        one = '{"uid":"A1","title":"Планёрка","start":"2026-10-26T10:00:00","end":"2026-10-26T10:30:00","location":"Teams","attendees":"Анна Петрова"}'
        evs = calendar_outlook.parse(one)  # PowerShell 5 gives a single object, not a list
        self.assertEqual(evs[0]["title"], "Планёрка")
        self.assertEqual(evs[0]["attendees"], ["Анна Петрова"])
        self.assertEqual(evs[0]["end"] - evs[0]["start"], timedelta(minutes=30))
        many = '[' + one + ',{"uid":"B","title":"X","start":"bad","end":"bad","attendees":[]}]'
        self.assertEqual(len(calendar_outlook.parse(many)), 1)
        self.assertEqual(calendar_outlook.parse(""), [])
        # the user's answer to the invitation (Outlook's ResponseStatus): not answered is not declined
        got = [calendar_outlook.parse(one.replace('}', f',"response":{n}}}'))[0]["response"] for n in (0, 1, 2, 3, 4, 5)]
        self.assertEqual(got, ["", "accepted", "tentative", "accepted", "declined", ""])

    def test_a_meeting_cancelled_by_its_title_is_left_out(self):
        """Found by the user: Outlook kept «Canceled: …» in the calendar as an ordinary meeting, shown as going on with
        «Записать»; the word before the title says it was cancelled (Outlook, Exchange, in several languages)."""
        from app import calendar_outlook

        item = '{{"uid":"{u}","title":"{t}","start":"2026-10-26T15:00:00","end":"2026-10-26T16:00:00","attendees":[]}}'
        titles = ["Canceled: Sync of the team", "Cancelled: Sync", "Отменено: Планёрка", "Планёрка", "Why canceled: a talk"]
        text = "[" + ",".join(item.format(u=i, t=t) for i, t in enumerate(titles)) + "]"
        self.assertEqual([e["title"] for e in calendar_outlook.parse(text)], ["Планёрка", "Why canceled: a talk"])
        ics = ("BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:a\nSUMMARY:Canceled: Sync\nDTSTART:20261026T150000\nDTEND:20261026T160000\n"
               "END:VEVENT\nBEGIN:VEVENT\nUID:b\nSUMMARY:Sync\nDTSTART:20261026T150000\nDTEND:20261026T160000\nEND:VEVENT\n"
               "END:VCALENDAR\n")
        self.assertEqual([e["title"] for e in calendar_ics.parse(ics)], ["Sync"])

    def test_outlook_source_feeds_the_calendar(self):
        from app import calendar_outlook

        ev = {"uid": "A", "title": "Созвон", "start": datetime(2026, 10, 26, 10), "end": datetime(2026, 10, 26, 11),
              "attendees": ["Борис"], "rrule": "", "exdates": [], "all_day": False, "status": ""}
        calendar_ics._cache.update(source="", at=0.0, events=[], error="")
        with mock.patch.object(calendar_ics, "_source", return_value="outlook"), \
             mock.patch.object(calendar_outlook, "fetch", return_value=[ev]) as fetch:
            self.assertEqual(calendar_ics.current_meeting(datetime(2026, 10, 26, 10, 20))["title"], "Созвон")
            calendar_ics.events()  # cached: Outlook is not asked again
        fetch.assert_called_once()

    def test_a_failed_outlook_read_is_said_for_a_recent_span(self):
        """Found in a review: a span from yesterday is taken from the calendar read already; a read that failed
        a moment ago answered «no meetings» for every recording instead of the error."""
        from app import calendar_outlook

        calendar_ics._cache.update(source="outlook", at=time.time(), events=[], error="Outlook не отвечает")
        try:
            with mock.patch.object(calendar_ics, "_source", return_value="outlook"), \
                 mock.patch.object(calendar_outlook, "fetch", side_effect=RuntimeError("Outlook не отвечает")):
                now = datetime.now()
                with self.assertRaises(RuntimeError):
                    calendar_ics.events_between(now - timedelta(days=1), now)
        finally:
            calendar_ics._cache.update(source="", at=0.0, events=[], error="")

    def test_a_failing_new_link_does_not_show_the_previous_calendar(self):
        ev = {"uid": "A", "title": "Старый", "start": datetime(2026, 10, 26, 10), "end": datetime(2026, 10, 26, 11),
              "attendees": [], "rrule": "", "exdates": [], "all_day": False, "status": ""}
        calendar_ics._cache.update(source="https://a.example/cal.ics", at=0.0, events=[ev], error="")
        with mock.patch.object(calendar_ics, "_source", return_value="https://b.example/cal.ics"), \
             mock.patch.object(calendar_ics, "_load_text", side_effect=OSError("нет связи")):
            self.assertEqual(calendar_ics.events(force=True), [])
        self.assertEqual(calendar_ics.status()["count"], 0)
        # the same link failing for a while keeps what it showed
        calendar_ics._cache.update(source="https://b.example/cal.ics", at=0.0, events=[ev], error="")
        with mock.patch.object(calendar_ics, "_source", return_value="https://b.example/cal.ics"), \
             mock.patch.object(calendar_ics, "_load_text", side_effect=OSError("нет связи")):
            self.assertEqual(len(calendar_ics.events(force=True)), 1)
        calendar_ics._cache.update(source="", at=0.0, events=[], error="")


if __name__ == "__main__":
    unittest.main()


class OutlookNotSetUpTest(unittest.TestCase):
    """Classic Outlook without a mail profile opens its first-run wizard: it is not started at all,
    and an Outlook read that failed is not tried again at every 15-minute read."""

    def setUp(self):
        calendar_ics._cache.update(source="", at=0.0, events=[], error="")

    def test_no_profile_does_not_start_outlook(self):
        from app import calendar_outlook

        with mock.patch.object(calendar_outlook, "supported", return_value=True), \
             mock.patch.object(calendar_outlook, "has_profile", return_value=False), \
             mock.patch.object(calendar_outlook.subprocess, "run") as run:
            with self.assertRaises(RuntimeError) as e:
                calendar_outlook.fetch()
        run.assert_not_called()
        self.assertEqual(str(e.exception), calendar_outlook.NO_PROFILE)

    def test_a_timeout_ends_only_a_new_hidden_outlook_without_force(self):
        from app import calendar_outlook

        kills = []

        def run(args, **kw):
            if args[0].lower().endswith(("powershell", "powershell.exe")):  # by its full path on Windows
                raise calendar_outlook.subprocess.TimeoutExpired(args, 90)
            if args[0] == "taskkill":
                kills.append(args)
            return mock.Mock(returncode=0, stdout="", stderr="")

        pids = iter([{100}, {100, 200, 300}])
        with mock.patch.object(calendar_outlook, "supported", return_value=True), \
             mock.patch.object(calendar_outlook, "has_profile", return_value=True), \
             mock.patch.object(calendar_outlook, "_outlook_pids", side_effect=lambda: next(pids)), \
             mock.patch.object(calendar_outlook, "_has_visible_window", side_effect=lambda pid: pid == 300), \
             mock.patch.object(calendar_outlook.subprocess, "run", side_effect=run):
            with self.assertRaises(RuntimeError):
                calendar_outlook.fetch()
        # 100 was there before (the user's), 300 shows a window (a password typed in): only 200 is asked to close
        self.assertEqual(kills, [["taskkill", "/PID", "200"]])

    def test_a_timeout_ends_nothing_when_the_running_outlook_is_not_known(self):
        from app import calendar_outlook

        with mock.patch.object(calendar_outlook, "_outlook_pids", return_value={5}), \
             mock.patch.object(calendar_outlook.subprocess, "run") as run:
            calendar_outlook._close_started_outlook(None)
        run.assert_not_called()

    def test_outlook_pids_read_from_tasklist(self):
        from app import calendar_outlook

        out = '"OUTLOOK.EXE","4321","Console","1","200,000 K"\n"OUTLOOK.EXE","99","Console","1","1 K"\n'
        with mock.patch.object(calendar_outlook.subprocess, "run", return_value=mock.Mock(stdout=out)):
            self.assertEqual(calendar_outlook._outlook_pids(), {4321, 99})
        with mock.patch.object(calendar_outlook.subprocess, "run",
                               return_value=mock.Mock(stdout="INFO: No tasks are running which match the specified criteria.")):
            self.assertEqual(calendar_outlook._outlook_pids(), set())

    def test_a_failed_outlook_read_is_not_repeated(self):
        from app import calendar_outlook

        calls = []

        def fail():
            calls.append(1)
            raise RuntimeError("Outlook не ответил за 90 секунд")

        with mock.patch.object(calendar_ics, "_source", return_value="outlook"), \
             mock.patch.object(calendar_outlook, "fetch", side_effect=fail), \
             mock.patch.object(calendar_ics.time, "time", side_effect=[1000.0] * 4 + [1000.0 + 20 * 60] * 4):
            calendar_ics.events()
            calendar_ics.events(force=True)  # 20 minutes later, even forced: no new start
        self.assertEqual(len(calls), 1)

    def test_the_user_asking_tries_a_failed_outlook_again(self):
        """Found in the review: the 6-hour pause also ignored «Проверить» the user pressed. A forced read
        (a page refresh) waits after a timeout, not after another error."""
        from app import calendar_outlook

        calls, errors = [], ["Outlook не ответил за 90 секунд", "Outlook не ответил за 90 секунд", "Outlook: ошибка"]

        def fail():
            calls.append(1)
            raise RuntimeError(errors[len(calls) - 1])

        with mock.patch.object(calendar_ics, "_source", return_value="outlook"), \
             mock.patch.object(calendar_outlook, "fetch", side_effect=fail):
            calendar_ics.events()
            calendar_ics.events(force=True)  # a page refresh after a timeout: not started again
            self.assertEqual(len(calls), 1)
            calendar_ics.events(user=True)  # the user asked
            self.assertEqual(len(calls), 2)
            calendar_ics.events(user=True)
            self.assertEqual(len(calls), 3)  # another error now
            calendar_ics.events(force=True)  # forced, after an error other than the timeout
            self.assertEqual(len(calls), 4)
            calendar_ics.events()  # not forced: the pause holds
            self.assertEqual(len(calls), 4)

    def test_the_settings_check_counts_as_the_user_asking(self):
        from fastapi.testclient import TestClient

        from app import main

        c = TestClient(main.app, base_url="http://127.0.0.1:8790")
        c.cookies.set("vs_session_8790", main.SESSION_TOKEN)
        with mock.patch.object(calendar_ics, "events", return_value=[]) as ev:
            self.assertEqual(c.get("/api/calendar/upcoming", params={"refresh": "true"}).status_code, 200)
        self.assertTrue(any(call.kwargs.get("user") for call in ev.call_args_list))

    def test_no_profile_is_checked_again(self):
        """Without a profile nothing is started: the check is repeated, so setting Outlook up is seen."""
        from app import calendar_outlook

        calls = []

        def fail():
            calls.append(1)
            raise RuntimeError(calendar_outlook.NO_PROFILE)

        with mock.patch.object(calendar_ics, "_source", return_value="outlook"), \
             mock.patch.object(calendar_outlook, "fetch", side_effect=fail):
            calendar_ics.events()
            calendar_ics.events(force=True)
        self.assertEqual(len(calls), 2)
