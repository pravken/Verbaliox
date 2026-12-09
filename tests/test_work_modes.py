import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import json
import time
import unittest
from datetime import datetime, timedelta
from unittest import mock

from app import call_watch, screen_capture, work_modes
from app.database import _db_lock, forget_settings, get_all_settings, get_connection, init_db, update_settings

# What a new install holds for the settings a mode decides (app/database.py)
FRESH = {"meet_auto_all": "false", "call_auto_record": "false", "record_default_preset": "call", "call_preset": "call",
         "record_screen": "none", "live_captions_auto": "false", "live_translate_to": "", "analysis_after_meetings": "true",
         "record_transcribe": "background", "auto_summary": "true", "auto_summary_extra": "", "obsidian_auto": "false",
         **{f"obsidian_{p}": "true" for p in work_modes.PARTS}}


def _reset(**values):
    """No modes yet, the settings as given (an update to the version with modes)."""
    with _db_lock:
        conn = get_connection()
        conn.execute(f"DELETE FROM settings WHERE key IN ({','.join('?' * len(work_modes.STORE_KEYS))})",
                     work_modes.STORE_KEYS)
        conn.commit()
        conn.close()
    forget_settings()
    update_settings({**FRESH, **values})
    work_modes._state.update(last=None, eff=None, kept=None, kept_ids=set())


def _meeting(title, start, minutes=60, attendees=()):
    return {"title": title, "start": start, "end": start + timedelta(minutes=minutes), "attendees": list(attendees)}


class WorkModesTest(unittest.TestCase):
    """Asked by the user: a mode is a saved scenario — when to record, what runs during a meeting, what after."""

    def setUp(self):
        init_db()
        _reset()
        self.no_calendar = mock.patch.object(work_modes, "_calendar_meetings", return_value=[])
        self.no_calendar.start()
        self.addCleanup(self.no_calendar.stop)
        # the loop of a server started by another test looks on the clock of now: not between this test's looks on its
        # own clock (it dropped the meeting's mode kept for its processing, CI on Windows once)
        self.no_loop = mock.patch.object(work_modes, "_tick")
        self.no_loop.start()
        self.addCleanup(self.no_loop.stop)

    def tearDown(self):
        _reset()

    # --- the modes made ---
    def test_four_built_in_modes_and_nothing_changes_by_the_update(self):
        work_modes.ensure()
        s = get_all_settings()
        modes = work_modes.load(s)
        self.assertEqual([m["id"] for m in modes], ["off", "rec", "sum", "sub", "mine"])
        self.assertEqual([work_modes.display_name(m, "ru") for m in modes],
                         ["Без записи", "Только запись", "Запись и итоги", "Субтитры и перевод", "Мои настройки"])
        # a new install: «Без записи» leaves the transcription to the user (as the mockup), a new install's settings
        # transcribe in the background, so they become «Мои настройки» and nothing changes by itself
        self.assertEqual(s["work_mode"], "mine")
        self.assertEqual(work_modes.apply(work_modes.by_id(modes, "mine")), {})
        self.assertTrue(all(m["screen"] == "none" for m in modes))  # «Без экрана» in every built-in mode
        for k, v in FRESH.items():
            self.assertEqual(s[k], v, k)

    def test_settings_no_mode_holds_become_a_mode_of_the_users(self):
        _reset(meet_auto_all="true", auto_summary="false", obsidian_auto="true", live_captions_auto="true")
        work_modes.ensure()
        s = get_all_settings()
        self.assertEqual(s["work_mode"], "mine")
        mine = work_modes.by_id(work_modes.load(s), "mine")
        self.assertEqual(mine["name"], "Мои настройки")
        self.assertEqual((mine["record"], mine["summary"], mine["note"], mine["captions"]), ("calendar", "", True, True))
        self.assertEqual(work_modes.apply(mine), {})  # applying it changes nothing

    def test_the_users_mode_is_named_in_the_language_of_the_interface(self):
        _reset(meet_auto_all="true")
        with mock.patch("app.ui_lang.current", return_value="en"):
            work_modes.ensure()
            modes = work_modes.load()
            self.assertEqual(work_modes.by_id(modes, "mine")["name"], "My settings")
            self.assertEqual(work_modes._normalize({"id": "m1", "name": ""}, get_all_settings())["name"], "My mode")
        # found on a PC: made while the page was Russian, the English page still said «Мои настройки»
        with mock.patch("app.ui_lang.current", return_value="ru"):
            self.assertEqual(work_modes.by_id(work_modes.load(), "mine")["name"], "Мои настройки")
            self.assertEqual(work_modes.tray_label("en"), "Mode: My settings")
        # a name the user typed stays as typed
        modes = json.loads(get_all_settings()["work_modes"])
        next(m for m in modes if m["id"] == "mine")["name"] = "Мой режим"
        update_settings({"work_modes": json.dumps(modes, ensure_ascii=False)})
        with mock.patch("app.ui_lang.current", return_value="en"):
            self.assertEqual(work_modes.by_id(work_modes.load(), "mine")["name"], "Мой режим")

    def test_a_tray_pick_before_the_modes_are_made_keeps_the_users_settings(self):
        # the tray is up before the server makes the modes (run.py): its menu and a pick made then come first
        _reset(meet_auto_all="true", call_auto_record="true", auto_summary="true", record_transcribe="now")
        items = work_modes.tray_items("ru")
        self.assertIn(("Мои настройки", "mode:mine", 0x8), items)
        _reset(meet_auto_all="true", call_auto_record="true", auto_summary="true", record_transcribe="now")
        self.assertEqual(work_modes.tray_label("ru"), "Режим: Мои настройки")
        _reset(meet_auto_all="true", call_auto_record="true", auto_summary="true", record_transcribe="now")
        work_modes.pick("off")
        work_modes.ensure()
        s = get_all_settings()
        self.assertEqual((s["work_mode"], s["meet_auto_all"]), ("off", "false"))
        mine = work_modes.by_id(work_modes.load(s), "mine")
        self.assertIsNotNone(mine, "the user's settings were lost")
        self.assertEqual((mine["record"], mine["transcribe"]), ("calendar_calls", "now"))
        work_modes.pick("mine")
        self.assertEqual(get_all_settings()["meet_auto_all"], "true")

    def test_a_built_in_mode_takes_the_users_note_parts_and_presets(self):
        _reset(obsidian_stats="false", record_default_preset="note")
        work_modes.ensure()
        sub = work_modes.by_id(work_modes.load(), "sub")
        self.assertFalse(sub["parts"]["stats"])
        self.assertEqual(sub["preset"], "note")

    # --- validation ---
    def test_validation(self):
        base = work_modes.builtin("rec", FRESH)
        for bad in ({"record": "always"}, {"transcribe": "later"}, {"screen": "tab"}, {"translate": "xx"},
                    {"summary": "poem"}, {"rules": {"schedule": [{"days": [], "from": "09:00", "to": "10:00"}]}},
                    {"rules": {"schedule": [{"days": [1], "from": "9", "to": "10:00"}]}},
                    {"rules": {"schedule": [{"days": [1], "from": "10:00", "to": "10:00"}]}},
                    {"rules": {"title": [f"w{i}" for i in range(30)]}},
                    # found in the audit: an error 500, a raw message of Python, times the page cannot show
                    {"rules": {"schedule": 123}}, {"rules": {"schedule": [{"days": 1, "from": "09:00", "to": "10:00"}]}},
                    {"rules": {"schedule": [{"days": ["²"], "from": "09:00", "to": "10:00"}]}},
                    {"rules": {"schedule": [{"days": [True], "from": "09:00", "to": "10:00"}]}},
                    {"rules": {"schedule": [{"days": [1], "from": "-0:05", "to": "10:00"}]}},
                    {"rules": {"schedule": [{"days": [1], "from": "09: 5", "to": "10:00"}]}}):
            with self.assertRaises(ValueError, msg=bad):
                work_modes.clean(bad, base)
        ok = work_modes.clean({"rules": {"schedule": [{"days": [1, 1, 9], "from": "9:00", "to": "15:00"}],
                                         "title": "Демо, демо; Ретро", "people": ["@example.com"]},
                               "parts": {"stats": False}, "summary": "tpl:12", "translate": "en"}, base)
        self.assertEqual(ok["rules"], {"schedule": [{"days": [1], "from": "09:00", "to": "15:00"}],
                                       "title": ["Демо", "Ретро"], "people": ["@example.com"]})
        self.assertFalse(ok["parts"]["stats"])
        self.assertTrue(ok["parts"]["transcript"])
        with self.assertRaises(ValueError):
            work_modes.clean({"name": "  "}, {**base, "builtin": False})

    # --- applying ---
    def test_applying_a_mode_writes_its_settings(self):
        work_modes.ensure()
        work_modes.pick("sum")
        s = get_all_settings()
        self.assertEqual((s["meet_auto_all"], s["call_auto_record"], s["analysis_after_meetings"], s["record_transcribe"],
                          s["auto_summary"], s["obsidian_auto"], s["work_mode"], s["work_mode_applied"]),
                         ("true", "true", "false", "now", "true", "true", "sum", "sum"))
        work_modes.pick("sub")
        s = get_all_settings()
        self.assertEqual((s["meet_auto_all"], s["call_auto_record"], s["live_captions_auto"], s["live_translate_to"],
                          s["auto_summary_extra"]), ("true", "false", "true", "ru", "tldr"))
        work_modes.update("sub", {"screen": "window", "parts": {"transcript": False}})  # the editor, saved at once
        s = get_all_settings()
        self.assertEqual((s["record_screen"], s["obsidian_transcript"]), ("window", "false"))
        work_modes.update("rec", {"screen": "desktop"})  # not the mode in force: its settings wait
        self.assertEqual(get_all_settings()["record_screen"], "window")

    def test_a_setting_changed_elsewhere_goes_into_the_mode_in_force(self):
        work_modes.ensure()
        work_modes.pick("rec")
        update_settings({"live_captions_auto": "true", "obsidian_stats": "false", "meet_auto_all": "false",
                         "call_preset": "system"})
        rec = work_modes.by_id(work_modes.load(), "rec")
        self.assertEqual((rec["captions"], rec["parts"]["stats"], rec["record"], rec["call_preset"]),
                         (True, False, "manual", "system"))
        self.assertFalse(work_modes.by_id(work_modes.load(), "sub")["parts"]["stats"] is False)  # the others keep theirs
        update_settings({"auto_summary": "false"})
        self.assertEqual(work_modes.by_id(work_modes.load(), "rec")["summary"], "")
        # «Без записи» stays itself when the settings say «nothing by itself» again
        work_modes.pick("off")
        update_settings({"meet_auto_all": "false"})
        self.assertEqual(work_modes.by_id(work_modes.load(), "off")["record"], "none")

    # --- the rules ---
    def _rules(self):
        work_modes.ensure()
        work_modes.update("rec", {"rules": {"schedule": [{"days": [1], "from": "13:00", "to": "15:00"}]}})  # Tuesday
        work_modes.update("sub", {"rules": {"title": ["Lisbon"], "people": ["@partner.example"]}})
        # picked at a time outside every rule: picked now, on a Tuesday between 13:00 and 15:00, the schedule above was in
        # force and the pick held until 15:00 today, after the test's own Tuesday (failed on such a Tuesday)
        work_modes.pick("sum", now=datetime(2026, 11, 30, 9).timestamp())  # a Monday morning

    def test_meeting_rule_beats_schedule_beats_hand(self):
        self._rules()
        tue = datetime(2026, 12, 1)  # a Tuesday
        s = get_all_settings()
        at = lambda h, m=0: (tue + timedelta(hours=h, minutes=m)).timestamp()  # noqa: E731
        self.assertEqual(work_modes.effective(at(10), s, [])["id"], "sum")  # by hand
        eff = work_modes.effective(at(13, 30), s, [])
        self.assertEqual((eff["id"], eff["reason"]), ("rec", "schedule"))
        self.assertEqual(eff["until"], at(15))
        call = _meeting("Созвон с партнёрами", tue + timedelta(hours=14), attendees=["anna@partner.example"])
        eff = work_modes.effective(at(13, 58), s, [call])  # its pre-roll: before the start
        self.assertEqual((eff["id"], eff["reason"], eff["title"]), ("sub", "meeting", "Созвон с партнёрами"))
        self.assertEqual(work_modes.effective(at(13, 50), s, [call])["id"], "rec")  # before the pre-roll
        self.assertEqual(work_modes.effective(at(15, 30), s, [_meeting("Lisbon sync", tue + timedelta(hours=15))])["id"], "sub")
        self.assertEqual(work_modes.reason_text(work_modes.effective(at(13, 30), s, []), "ru"), "включён по расписанию")
        self.assertEqual(work_modes.reason_text(eff, "ru"), "для встречи «Созвон с партнёрами»")
        self.assertEqual(work_modes.meeting_mode(work_modes.load(s), "Daily", ["x@partner.example"])["id"], "sub")

    def test_schedule_past_midnight(self):
        rule = {"days": [0], "from": "22:00", "to": "06:00"}
        mon = datetime(2026, 11, 30)  # a Monday
        self.assertIsNotNone(work_modes.schedule_window(rule, mon + timedelta(hours=23)))
        self.assertIsNotNone(work_modes.schedule_window(rule, mon + timedelta(days=1, hours=5)))  # Tuesday morning
        self.assertIsNone(work_modes.schedule_window(rule, mon + timedelta(days=1, hours=7)))
        self.assertIsNone(work_modes.schedule_window(rule, mon + timedelta(hours=5)))  # Sunday's night is not its

    def test_a_hand_pick_holds_until_the_rule_window_ends(self):
        self._rules()
        tue = datetime(2026, 12, 1)
        at = lambda h, m=0: (tue + timedelta(hours=h, minutes=m)).timestamp()  # noqa: E731
        self.assertEqual(work_modes.refresh(at(13, 30), [])["id"], "rec")  # the schedule applies «Только запись»
        self.assertEqual(get_all_settings()["work_mode_applied"], "rec")
        work_modes.pick("off", now=at(13, 40))  # by hand while the schedule is in force
        eff = work_modes.refresh(at(14), [])
        self.assertEqual((eff["id"], eff["reason"], eff["until"]), ("off", "held", at(15)))
        self.assertEqual(get_all_settings()["call_auto_record"], "false")
        # a meeting rule inside the held window does not take it back
        call = _meeting("Lisbon", tue + timedelta(hours=14, minutes=30))
        self.assertEqual(work_modes.refresh(at(14, 30), [call])["id"], "off")
        # the window is over: the rules go on (the meeting still runs), then the hand's mode
        self.assertEqual(work_modes.refresh(at(15, 1), [call])["id"], "sub")
        self.assertEqual(get_all_settings()["work_mode_hold"], "")
        self.assertEqual(work_modes.refresh(at(16), [])["id"], "off")
        self.assertEqual(get_all_settings()["work_mode_applied"], "off")

    def test_a_meetings_mode_stays_while_its_recording_goes_on(self):
        # found in the audit: the automatic recording stops after the meeting's end, its mix and transcription read
        # the settings of the mode after it («Без записи»: never transcribed)
        from app import app_status

        work_modes.ensure()
        work_modes.update("sum", {"rules": {"title": ["Демо"]}})
        work_modes.pick("off")
        tue = datetime(2026, 12, 1)
        at = lambda h, m=0: (tue + timedelta(hours=h, minutes=m)).timestamp()  # noqa: E731
        demo = _meeting("Демо", tue + timedelta(hours=14))
        ui = dict(app_status._ui)
        self.addCleanup(lambda: (app_status._ui.clear(), app_status._ui.update(ui), app_status.mixing.discard(42)))
        self.assertEqual(work_modes.refresh(at(14, 30), [demo])["id"], "sum")
        app_status._ui.update(recording=True, meeting=True, since=at(13, 58))
        eff = work_modes.refresh(at(15, 1), [demo])  # the meeting is over, its recording is not
        self.assertEqual((eff["id"], eff["reason"]), ("sum", "meeting"))
        self.assertEqual(work_modes.effective(at(15, 1), meetings=[demo])["id"], "sum")  # the page and the tray say so
        app_status._ui.update(recording=False, since=0.0)
        app_status.mixing.add(42)  # stopped: its tracks are mixed, then «Расшифровка: сразу»
        self.assertEqual(work_modes.refresh(at(15, 3), [demo])["id"], "sum")
        self.assertEqual(get_all_settings()["record_transcribe"], "now")
        app_status.mixing.discard(42)
        with mock.patch("app.database.get_meeting", return_value={"status": "transcribing"}):
            self.assertEqual(work_modes.refresh(at(15, 10), [demo])["id"], "sum")
        with mock.patch("app.database.get_meeting", return_value={"status": "completed"}):
            self.assertEqual(work_modes.refresh(at(15, 30), [demo])["id"], "off")  # done: the mode by hand
        self.assertEqual(get_all_settings()["record_transcribe"], "manual")
        # no recording at the end of the meeting: its mode ends with it
        self.assertEqual(work_modes.refresh(at(16, 30), [_meeting("Демо", tue + timedelta(hours=16))])["id"], "sum")
        self.assertEqual(work_modes.refresh(at(17, 1), [])["id"], "off")
        # a mode picked by hand ends the keep
        self.assertEqual(work_modes.refresh(at(18, 30), [_meeting("Демо", tue + timedelta(hours=18))])["id"], "sum")
        app_status._ui.update(recording=True, meeting=True, since=at(18))
        self.assertEqual(work_modes.refresh(at(19, 1), [])["id"], "sum")
        self.assertEqual(work_modes.pick("rec", now=at(19, 2))["id"], "rec")
        self.assertEqual(work_modes.refresh(at(19, 3), [])["id"], "rec")

    def test_a_call_ended_before_its_slot_keeps_the_meetings_mode_for_its_processing(self):
        """Found in a review: the call ended 14:40, its mix was done 14:45, the transcription ran past 15:00; at the
        end of the slot nothing was recording or mixing, and the summary took the settings of the mode after it."""
        from app import app_status
        from app.database import create_meeting, update_meeting_progress

        work_modes.ensure()
        work_modes.update("sum", {"rules": {"title": ["Демо"]}})
        work_modes.pick("off")
        tue = datetime(2026, 12, 1)
        at = lambda h, m=0: (tue + timedelta(hours=h, minutes=m)).timestamp()  # noqa: E731
        demo = _meeting("Демо", tue + timedelta(hours=14))
        ui = dict(app_status._ui)
        self.addCleanup(lambda: (app_status._ui.clear(), app_status._ui.update(ui)))
        app_status._ui.update(recording=False, since=0.0)
        self.assertEqual(work_modes.refresh(at(14, 10), [demo])["id"], "sum")
        mid = create_meeting("Демо", "d.wav", "", source="recording",
                             recorded_at=(tue + timedelta(hours=14, minutes=5)).strftime("%Y-%m-%d %H:%M:%S"))["id"]
        update_meeting_progress(mid, status="transcribing")
        self.addCleanup(update_meeting_progress, mid, status="completed")
        self.assertEqual(work_modes.refresh(at(15, 1), [demo])["id"], "sum")  # its transcription goes on
        update_meeting_progress(mid, status="completed")
        self.assertEqual(work_modes.refresh(at(15, 20), [demo])["id"], "off")

    def test_picking_a_mode_tells_the_page(self):
        work_modes.ensure()
        with mock.patch("app.events.publish") as pub:
            work_modes.pick("sum")
        self.assertIn({"type": "work_mode"}, [c.args[0] for c in pub.call_args_list])

    # --- «Без записи»: the calls the program notices pass silently ---
    def test_no_recording_keeps_the_call_watcher_silent(self):
        work_modes.ensure()
        work_modes.pick("off")
        seen = []
        w = call_watch.CallWatcher(publish=seen.append)
        with mock.patch.object(call_watch, "apps_using_microphone", return_value=["zoom.exe"]) as mic:
            for t in range(0, 60, 2):
                call_watch.step(w, now=1000.0 + t)
        self.assertEqual(seen, [])
        mic.assert_not_called()  # not even looked at

    def test_a_mode_change_mid_call_does_not_cut_the_recording(self):
        work_modes.ensure()
        work_modes.pick("sum")  # calls are recorded
        seen = []
        w = call_watch.CallWatcher(publish=seen.append)
        with mock.patch.object(call_watch, "apps_using_microphone", return_value=["zoom.exe"]):
            for t in range(0, 12, 2):
                call_watch.step(w, now=1000.0 + t)
            self.assertEqual([e["state"] for e in seen], ["started"])
            work_modes.pick("off")
            for t in range(12, 80, 2):
                call_watch.step(w, now=1000.0 + t)
        self.assertEqual([e["state"] for e in seen], ["started"])  # still recording while the call goes on
        with mock.patch.object(call_watch, "apps_using_microphone", return_value=[]):
            for t in range(80, 120, 2):
                call_watch.step(w, now=1000.0 + t)
        self.assertEqual([e["state"] for e in seen], ["started", "ended"])  # the call's end stops it
        self.assertIsNone(w.active)

    # --- the user's modes ---
    def test_new_duplicate_and_delete(self):
        work_modes.ensure()
        made = work_modes.create("sub")
        self.assertEqual((made["record"], made["captions"], made["builtin"], made["name"]),
                         ("calendar", True, False, "Субтитры и перевод (копия)"))
        work_modes.update(made["id"], {"name": "Партнёры"})
        work_modes.pick(made["id"])
        work_modes.delete(made["id"])
        s = get_all_settings()
        self.assertIsNone(work_modes.by_id(work_modes.load(s), made["id"]))
        self.assertEqual((s["work_mode"], s["work_mode_applied"]), ("off", "off"))
        with self.assertRaises(ValueError):
            work_modes.delete("sum")

    # --- the tray ---
    def test_tray_menu(self):
        import run

        work_modes.ensure()
        work_modes.pick("rec")
        items = work_modes.tray_items("ru")
        self.assertEqual(items, [("Без записи", "mode:off", 0), ("Только запись", "mode:rec", 0x8),
                                 ("Запись и итоги", "mode:sum", 0), ("Субтитры и перевод", "mode:sub", 0),
                                 ("Мои настройки", "mode:mine", 0)])
        tc = run.TrayController.__new__(run.TrayController)
        tc._status = {"state": "idle", "text": "", "recording": False}
        tc._mf_default, tc._mf_grayed = 0x1000, 0x1
        tc._hotkey_spec, tc._dictation_spec = "", ""
        with mock.patch("app.ui_lang.current", return_value="ru"):
            menu = tc.menu_items()
            mode = next(x for x in menu if x[0] and x[0].startswith("Режим"))
            self.assertEqual(mode[0], "Режим: Только запись")
            tc.on_command("mode:sum")  # the same way as the page
        self.assertEqual(get_all_settings()["work_mode_applied"], "sum")
        # in force by a schedule: said why, above the modes. Worked out at noon, not at the clock's time: run at
        # 23:59 the window «00:00–23:59» was over (found in the audit)
        noon = datetime.now().replace(hour=12, minute=0, second=0, microsecond=0).timestamp()
        real = work_modes.effective
        with mock.patch.object(work_modes, "effective", lambda now=None, settings=None, meetings=None: real(noon, settings, meetings)):
            work_modes.update("rec", {"rules": {"schedule": [{"days": list(range(7)), "from": "00:00", "to": "23:59"}]}})
            items = work_modes.tray_items("en")
            self.assertEqual(items[0], ("On by schedule", None, 0x1))
            self.assertIn(("Recording only", "mode:rec", 0x8), items)
            self.assertEqual(work_modes.tray_label("en"), "Mode: Recording only · on by schedule")


    def test_the_tray_shows_ampersands_and_tabs_as_text(self):
        # found in the audit: Windows takes «&» for the underlined key («R&D» showed «RD»), a tab for the shortcut column
        work_modes.ensure()
        made = work_modes.create(name="R&D")
        work_modes.update(made["id"], {"rules": {"title": ["Sales"]}})
        work_modes.pick(made["id"])
        self.assertIn(("R&&D", f"mode:{made['id']}", 0x8), work_modes.tray_items("en"))
        self.assertEqual(work_modes.tray_label("en"), "Mode: R&&D")
        meeting = _meeting("Sales &\tMarketing", datetime.now() - timedelta(minutes=10))
        with mock.patch.object(work_modes, "_calendar_meetings", return_value=[meeting]):
            self.assertEqual(work_modes.tray_label("en"), "Mode: R&&D · for the meeting “Sales && Marketing”")
            self.assertEqual(work_modes.tray_items("en")[0], ("For the meeting “Sales && Marketing”", None, 0x1))


class ScreenTest(unittest.TestCase):
    """Added by the user: a mode records the screen with the meeting, or the call's window, or sound only."""

    def test_the_call_window_among_the_windows(self):
        teams = [(1, "Чат | Анна | Microsoft Teams"), (2, "Планёрка | Microsoft Teams")]
        self.assertEqual(screen_capture.meeting_window_title(teams, []), "Планёрка | Microsoft Teams")
        self.assertEqual(screen_capture.meeting_window_title([(1, "Календарь | Microsoft Teams")], ["Zoom Workplace", "Zoom Meeting"]),
                         "Zoom Meeting")
        self.assertEqual(screen_capture.meeting_window_title([], ["Zoom Workplace"]), "")

    def test_the_screen_is_a_setting_of_the_mode(self):
        init_db()
        _reset()
        with mock.patch.object(work_modes, "_calendar_meetings", return_value=[]):
            work_modes.ensure()
            work_modes.update("rec", {"screen": "desktop"})
            work_modes.pick("rec")
            self.assertEqual(get_all_settings()["record_screen"], "desktop")
            work_modes.pick("off")
            self.assertEqual(get_all_settings()["record_screen"], "none")
        _reset()


class ApiTest(unittest.TestCase):
    def test_routes(self):
        from fastapi.testclient import TestClient

        from app import main

        init_db()
        _reset()
        c = TestClient(main.app, base_url="http://127.0.0.1:8790")  # without "with": no start-up loops
        c.get(f"/?token={main.SESSION_TOKEN}")
        with mock.patch.object(work_modes, "_calendar_meetings", return_value=[]):
            st = c.get("/api/work-modes").json()
            self.assertEqual([m["id"] for m in st["modes"]], ["off", "rec", "sum", "sub", "mine"])
            st = c.post("/api/work-modes/select", json={"id": "sum"}).json()
            self.assertEqual((st["effective"]["id"], st["governed"]["meet_auto_all"]), ("sum", "true"))
            self.assertEqual(c.post("/api/work-modes/select", json={"id": "nope"}).status_code, 404)
            r = c.put("/api/work-modes/sum", json={"fields": {"transcribe": "later"}})
            self.assertEqual((r.status_code, r.json()["detail"]), (400, "Режим: недопустимое значение"))
            r = c.put("/api/work-modes/sum", json={"fields": {"rules": {"schedule": 123}}})
            self.assertEqual((r.status_code, r.json()["detail"]), (400, "Режим: недопустимое значение"))
            r = c.put("/api/work-modes/sum", json={"fields": {"rules": {"schedule": [{"days": ["²"], "from": "09:00", "to": "10:00"}]}}})
            self.assertEqual((r.status_code, r.json()["detail"]), (400, "Режим: выберите дни расписания"))
            made = c.post("/api/work-modes", json={"source": None}).json()["made"]
            self.assertEqual(c.delete(f"/api/work-modes/{made}").status_code, 200)
            # the page cannot write the modes as plain settings
            c.post("/api/settings", json={"settings": {"work_mode": "sub"}})
            self.assertEqual(get_all_settings()["work_mode"], "sum")
        _reset()


if __name__ == "__main__":
    unittest.main()
