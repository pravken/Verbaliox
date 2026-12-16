import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import threading
import time
import unittest

import numpy as np

from app.translation import build_cues, cues_to_srt, cues_to_vtt


def _words(text, start, step=0.5):
    return [{"word": " " + w, "start": start + i * step, "end": start + i * step + 0.4} for i, w in enumerate(text.split())]


class SubtitleCueTest(unittest.TestCase):
    def setUp(self):
        text = ("Сегодня мы обсуждаем релиз. Его нужно выпустить до пятницы, иначе клиенты будут недовольны, "
                "а мы потеряем ещё одну неделю на согласования с отделом качества.")
        self.seg = {"id": 1, "start": 10.0, "end": 30.0, "speaker": "S1", "text": text, "words": _words(text, 10.0)}

    def test_original_is_cut_by_word_timings(self):
        cues = build_cues([self.seg], None, variant="original", speakers={"S1": {"name": "Анна"}}, with_speaker=True)
        self.assertGreater(len(cues), 1)
        self.assertTrue(cues[0]["text"].startswith("[Анна] Сегодня"))
        self.assertEqual(cues[0]["start"], 10.0)
        # The second piece starts exactly when its first word is spoken
        first_word = cues[1]["text"].split()[0]
        w = next(w for w in self.seg["words"] if w["word"].strip() == first_word)
        self.assertEqual(cues[1]["start"], w["start"])
        self.assertTrue(all(len(line) <= 50 for c in cues for line in c["text"].split("\n")))

    def test_edited_text_falls_back_to_proportional_split(self):
        seg = {**self.seg, "text": "Совсем другой текст после правки."}
        cues = build_cues([seg], None, variant="original")
        self.assertEqual(cues[0]["start"], 10.0)
        self.assertEqual(cues[-1]["end"], 30.0)

    def test_vtt_and_srt(self):
        cues = [{"start": 1.5, "end": 3.25, "text": "Привет"}]
        vtt = cues_to_vtt(cues)
        self.assertTrue(vtt.startswith("WEBVTT\n\n00:00:01.500 --> 00:00:03.250\nПривет"))
        self.assertIn("1\n00:00:01,500 --> 00:00:03,250\nПривет", cues_to_srt(cues))


class HotkeyTest(unittest.TestCase):
    def test_parse(self):
        from app.hotkey import MOD_ALT, MOD_CONTROL, MOD_SHIFT, parse_hotkey

        self.assertEqual(parse_hotkey("Ctrl+Alt+R"), (MOD_CONTROL | MOD_ALT, ord("R")))
        self.assertEqual(parse_hotkey("ctrl + shift + f9"), (MOD_CONTROL | MOD_SHIFT, 0x78))
        self.assertEqual(parse_hotkey("Alt+5"), (MOD_ALT, ord("5")))
        for bad in ("", "R", "Shift+R", "Ctrl+Alt", "Ctrl+Я", "Hyper+R", "Ctrl+F25"):
            self.assertIsNone(parse_hotkey(bad), bad)

    def test_altgr_letters_are_not_taken(self):
        from app.hotkey import altgr_clash

        polish = {ord("A"): "ą", ord("E"): "ę"}  # AltGr = Ctrl+Alt on Windows
        typed = lambda mods, vk: polish.get(vk, "")
        self.assertEqual(altgr_clash("Ctrl+Alt+A", typed), "ą")
        self.assertEqual(altgr_clash("Ctrl+Alt+R", typed), "")
        self.assertEqual(altgr_clash("Ctrl+Shift+A", typed), "")  # no Alt: AltGr is not involved
        self.assertEqual(altgr_clash("Ctrl+Alt+Win+A", typed), "")
        self.assertEqual(altgr_clash("Ctrl+Alt+A", lambda m, v: 1 / 0), "")  # a failing check allows the key

    def test_record_notice_follows_what_really_happened(self):
        import time
        from types import SimpleNamespace

        import run

        notes = []
        where = []  # what a click on each notice opens
        tc = SimpleNamespace(_hotkey_spec="Ctrl+Alt+R",
                             _notify=lambda title, text, warning=False, target="": (notes.append((title, warning)), where.append(target)))
        check = lambda st: run.TrayController._check_hotkey_result(tc, st)
        tc._hotkey_wait = (False, time.time())
        check({"recording": False})
        self.assertEqual(notes, [])  # not started yet: nothing said
        check({"recording": True})
        self.assertEqual(notes, [("Запись начата", False)])
        tc._hotkey_wait = (False, time.time() - 11)
        check({"recording": False})
        self.assertEqual(notes[-1], ("Запись не началась", True))
        self.assertIsNone(tc._hotkey_wait)
        self.assertEqual(where, ["studio", "studio"])
        tc._hotkey_wait = (True, time.time())
        check({"recording": False})
        self.assertEqual((notes[-1][0], where[-1]), ("Запись остановлена", "last"))  # the recording saved


class CallWatchTest(unittest.TestCase):
    def test_matching(self):
        from app.call_watch import matching_app

        self.assertEqual(matching_app(["msedgewebview2.exe", "zoom.exe"], ["teams", "zoom"]), "zoom")
        self.assertEqual(matching_app(["msteams_8wekyb3d8bbwe"], ["zoom", "teams"]), "teams")
        self.assertEqual(matching_app(["telegrammessengerllp.telegramdesktop_t4vj0pshhgkwm"], ["telegram"]), "telegram")
        self.assertIsNone(matching_app(["zoom.exe"], ["teams"]))  # not watched

    def test_the_app_a_calendar_meeting_runs_in(self):
        # a meeting over early: the calendar's recording stops once its app lets go of the microphone
        from app.call_watch import meeting_app

        self.assertEqual(meeting_app(["msedgewebview2.exe", "ms-teams.exe"]), "teams")  # any call app, chosen or not
        self.assertEqual(meeting_app(["chrome.exe"]), "chrome.exe")  # Google Meet in a browser
        self.assertIsNone(meeting_app(["msedgewebview2.exe"]))  # the program's own window is not a meeting

    def test_start_after_delay_stop_after_grace(self):
        from app.call_watch import START_DELAY_SEC, STOP_GRACE_SEC, CallWatcher

        sent = []
        w = CallWatcher(publish=sent.append)
        w.tick("telegram", 0)
        w.tick(None, 2)  # a short voice message: no call
        w.tick("zoom", 10)
        w.tick("zoom", 10 + START_DELAY_SEC - 1)
        self.assertEqual(sent, [])
        w.tick("zoom", 10 + START_DELAY_SEC)
        self.assertEqual([(e["state"], e["app"]) for e in sent], [("started", "zoom")])
        t = 20.0
        w.tick(None, t)                          # muted or switching devices for a moment
        w.tick("zoom", t + STOP_GRACE_SEC - 1)   # back: the call goes on
        w.tick(None, t + STOP_GRACE_SEC)
        w.tick(None, t + 2 * STOP_GRACE_SEC - 0.5)
        self.assertEqual(len(sent), 1)
        w.tick(None, t + 2 * STOP_GRACE_SEC + 1)
        self.assertEqual([(e["state"], e["app"]) for e in sent], [("started", "zoom"), ("ended", "zoom")])
        self.assertIsNone(w.active)


class DigestTest(unittest.TestCase):
    def setUp(self):
        try:
            from app import digest  # noqa: F401
        except ImportError:
            self.skipTest("app dependencies not installed")
        from app import database as db

        self.db = db
        db.init_db()
        self.folder = db.create_folder("Дайджест")
        self.ids = []
        for i, (title, when) in enumerate([("Старая", "2001-01-01 10:00:00"), ("Свежая", "2999-01-01 10:00:00")]):
            mid = db.create_meeting(title, "a.wav", "/tmp/a.wav", folder_id=self.folder["id"], recorded_at=when)["id"]
            db.save_meeting_results(mid, segments=[{"id": 1, "start": 0, "end": 2, "speaker": "S", "text": f"текст {title}"}],
                                    summaries={"protocol": f"## Обзор {title}"} if i else None)
            db.update_meeting_progress(mid, status="completed", progress=100)
            self.ids.append(mid)

    def tearDown(self):
        for mid in self.ids:
            self.db.delete_meeting(mid)
        self.db.delete_folder(self.folder["id"])

    def _fake(self):
        from app.llm import Target

        sent = []
        tgt = Target("ollama", "m", 20000, lambda sys_, user: sent.append(user) or "## Главное\n- x [1]")
        return tgt, sent

    def test_folder_digest_uses_overviews_and_links(self):
        from unittest import mock

        from app.digest import make_digest

        tgt, sent = self._fake()
        with mock.patch("app.llm.target", return_value=tgt):
            out = make_digest(folder_id=self.folder["id"])
        self.assertEqual(out["count"], 2)
        self.assertEqual([s["title"] for s in out["sources"]], ["Старая", "Свежая"])  # oldest first
        self.assertIn("Обзор Свежая", sent[0])          # an overview when there is one
        self.assertIn("текст Старая", sent[0])          # otherwise the transcript
        with mock.patch("app.llm.target", return_value=tgt):
            self.assertEqual(make_digest(folder_id=self.folder["id"], days=30)["count"], 1)  # "future" one only


class PeopleTest(unittest.TestCase):
    def setUp(self):
        try:
            from app import voice_profiles as vp
        except ImportError:
            self.skipTest("app dependencies not installed")
        from app import database as db

        self.db, self.vp = db, vp
        db.init_db()
        db.update_settings({"voice_profiles": "true"})
        self.voice = [1.0, 0.0, 0.0, 0.0]
        vp.learn("Иван Тестов", self.voice)
        self.mid = db.create_meeting("Старая встреча", "a.wav", "/tmp/a.wav")["id"]
        db.save_meeting_results(self.mid, speakers={
            "SPEAKER_00": {"name": "Участник 1", "embedding": self.voice},
            "SPEAKER_01": {"name": "Мария Тестова", "embedding": [0.0, 1.0, 0.0, 0.0]},
        }, segments=[
            {"id": 1, "start": 0, "end": 30, "speaker": "SPEAKER_00", "text": "a"},
            {"id": 2, "start": 30, "end": 40, "speaker": "SPEAKER_01", "text": "b"},
        ])
        db.update_meeting_progress(self.mid, status="completed", progress=100)

    def tearDown(self):
        self.db.delete_meeting(self.mid)
        for p in self.vp.list_profiles():
            if p["name"] == "Иван Тестов":
                self.vp.delete_profile(p["id"])

    def test_old_recordings_get_known_voices_and_people_are_listed(self):
        out = self.vp.apply_to_library()
        self.assertGreaterEqual(out["speakers"], 1)
        speakers = self.db.get_meeting(self.mid)["speakers"]
        self.assertEqual(speakers["SPEAKER_00"]["name"], "Иван Тестов")
        self.assertEqual(speakers["SPEAKER_01"]["name"], "Мария Тестова")  # a name given by the user stays
        people = {p["name"]: p for p in self.vp.people()}
        ivan = people["Иван Тестов"]
        self.assertTrue(ivan["profile"])
        rec = next(r for r in ivan["recordings"] if r["meeting_id"] == self.mid)
        self.assertEqual(rec["seconds"], 30.0)
        self.assertFalse(people["Мария Тестова"]["profile"])
        self.assertEqual(self.vp.apply_to_library()["meetings"], 0)  # nothing left to name



class DeleteWithSourceTest(unittest.TestCase):
    def test_source_file_only_on_request(self):
        from app import database as db

        db.init_db()
        for with_source in (False, True):
            src = tests.temp_dir(self) / "talk.mp3"
            src.write_bytes(b"x")
            mid = db.create_meeting("Локальная", "talk.mp3", str(src), source="local")["id"]
            db.delete_meeting(mid, with_source=with_source)
            self.assertEqual(src.exists(), not with_source)


class FileNamingTest(unittest.TestCase):
    def test_recording_renamed_by_template(self):
        from app import database as db
        from app.naming import base_name, rename_recording_file

        db.init_db()
        d = tests.temp_dir(self)
        f = d / "a1b2c3d4_Запись.m4a"
        f.write_bytes(b"x")
        mid = db.create_meeting("Планёрка: релиз?", f.name, str(f), source="recording", owns_media=True,
                                recorded_at="2026-10-20 14:05:00")["id"]
        self.assertEqual(base_name(db.get_meeting(mid), "{date} {time} {title}"), "2026-10-20 14-05 Планёрка релиз")
        db.update_settings({"file_name_template": "{date} {title}"})
        new = rename_recording_file(mid)
        self.assertEqual(new.name, "2026-10-20 Планёрка релиз.m4a")
        self.assertTrue(new.exists() and not f.exists())
        self.assertEqual(db.get_meeting(mid)["media_path"], str(new))
        db.delete_meeting(mid)


class OnnxAsrTest(unittest.TestCase):
    def test_tokens_become_timed_words(self):
        from app.asr_onnx import words_from_tokens

        words = words_from_tokens([" При", "вет", ",", " мир", "▁ok"], [0.0, 0.2, 0.3, 0.6, 1.0], 10.0, 11.5)
        self.assertEqual([w["word"] for w in words], [" Привет,", " мир", " ok"])
        self.assertEqual([w["start"] for w in words], [10.0, 10.6, 11.0])
        self.assertEqual(words[-1]["end"], 11.5)

    def test_transcribe_shapes_segments_like_whisper(self):
        from types import SimpleNamespace
        from unittest import mock

        from app import asr_onnx

        res = [SimpleNamespace(start=1.0, end=3.0, text=" Добрый  день ", tokens=[" Добрый", " день"], timestamps=[0.0, 0.8]),
               SimpleNamespace(start=4.0, end=5.0, text="", tokens=[], timestamps=[])]
        import wave

        wav = tests.temp_dir(self) / "a.wav"
        with wave.open(str(wav), "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b"\0\0" * 16000)
        fake = SimpleNamespace(recognize=lambda audio, sample_rate=16000: iter(res))
        seen = []
        with mock.patch.object(asr_onnx, "_load", return_value=fake):
            segs = asr_onnx.transcribe("gigaam-v4", wav, 10.0, seen.append, lambda: None)
        # a word ends a little after its last token (WORD_TAIL_SEC), the last one with the phrase
        self.assertEqual(segs, [{"start": 1.0, "end": 3.0, "text": "Добрый день",
                                 "words": [{"word": " Добрый", "start": 1.0, "end": 1.25, "prob": 1.0},
                                           {"word": " день", "start": 1.8, "end": 3.0, "prob": 1.0}]}])
        self.assertEqual(seen, [0.3])
        self.assertFalse(asr_onnx.supports_language("gigaam-v4", "en"))
        self.assertTrue(asr_onnx.supports_language("parakeet-v3", "de"))


class ThinkingModelTest(unittest.TestCase):
    def setUp(self):
        from app import llm_text

        llm_text._can_think.clear()
        llm_text._unanswered.clear()
        self.addCleanup(llm_text._can_think.clear)
        self.addCleanup(llm_text._unanswered.clear)

    def test_qwen3_does_not_think_aloud(self):
        from unittest import mock

        from app import llm_text
        from app.llm_text import strip_think, thinking_off

        with mock.patch.object(llm_text, "_ask_ollama", return_value=None):  # Ollama not running
            self.assertEqual(thinking_off("qwen3:8b"), {"think": False})
            self.assertEqual(thinking_off("qwen2.5:7b"), {})
        self.assertEqual(strip_think("<think>hmm, let me see</think>\nОтвет"), "Ответ")
        self.assertEqual(strip_think("<think>cut off in the middle"), "")

    def test_what_ollama_says_decides_and_is_asked_once(self):
        from unittest import mock

        from app import llm_text
        from app.llm_text import thinking_off

        said = {"hf.co/t-tech/T-lite-it-2.1-GGUF:Q4_K_M": True, "my-tuned:latest": True, "qwen3-like:1b": False,
                "gpt-oss:20b": True, "gemma4:e4b": True}
        with mock.patch.object(llm_text, "_ask_ollama", side_effect=lambda m, base=None: said[m]) as ask:
            self.assertEqual(thinking_off("hf.co/t-tech/T-lite-it-2.1-GGUF:Q4_K_M"), {"think": False})
            self.assertEqual(thinking_off("my-tuned:latest"), {"think": False})  # any name that can think
            self.assertEqual(thinking_off("qwen3-like:1b"), {})  # cannot think: nothing is sent
            self.assertEqual(thinking_off("gpt-oss:20b"), {"think": "low"})  # cannot stop, thinks less
            # gemma4 thinks while it analyses a meeting (twice the tasks), not while it translates
            self.assertEqual(thinking_off("gemma4:e4b", analysis=True), {})
            self.assertEqual(thinking_off("gemma4:e4b"), {"think": False})
            thinking_off("my-tuned:latest")
            self.assertEqual(ask.call_count, 5)

    def test_capabilities_are_read_from_api_show(self):
        from unittest import mock

        from app import llm_text

        class Resp:
            status_code = 200

            def __init__(self, caps):
                self._caps = caps

            def json(self):
                return {"capabilities": self._caps}

        with mock.patch("httpx.post", return_value=Resp(["completion", "thinking"])) as post:
            self.assertTrue(llm_text._ask_ollama("qwen3:8b"))
            self.assertEqual(post.call_args.kwargs["json"], {"model": "qwen3:8b"})
            self.assertTrue(post.call_args.args[0].endswith("/api/show"))
        with mock.patch("httpx.post", return_value=Resp(["completion"])):
            self.assertFalse(llm_text._ask_ollama("qwen2.5:7b"))
        with mock.patch("httpx.post", side_effect=OSError("refused")) as post:
            self.assertIsNone(llm_text._ask_ollama("qwen3:8b"))
            self.assertIsNone(llm_text._ask_ollama("qwen3:8b", "http://localhost:11434"))
        post.assert_called_once()  # Ollama not running: not asked again before every line of a translation


class DefaultAnalysisModelTest(unittest.TestCase):
    def test_gemma4_by_the_card(self):
        """bench-report/llm-profiles.md: gemma4:e4b from 8 GB (it reports a little under), gemma4:e2b below and without a GPU"""
        from unittest import mock

        from app import hardware
        from app.ollama_client import RECOMMENDED_LLM_MODELS

        for gpu, model in ((("RTX 3080", 10.0, 9.0), "gemma4:e4b"), (("RTX 4060", 7.6, 7.0), "gemma4:e4b"),
                           (("RTX 3060 Laptop", 6.0, 5.5), "gemma4:e2b"), (("GTX 1650", 4.0, 3.5), "gemma4:e2b"),
                           (None, "gemma4:e2b")):
            with self.subTest(gpu=gpu), mock.patch.object(hardware, "_gpu_probe", return_value=gpu):
                self.assertEqual(hardware.get_hardware_info()["recommended_ollama_model"], model)
        ids = [m["id"] for m in RECOMMENDED_LLM_MODELS]
        # one of the two gemma4 finds more, faster, in less memory: the rest are no longer offered, but
        # still named for those who have them
        self.assertEqual(ids, ["gemma4:e4b", "gemma4:e2b"])
        from app.ollama_client import format_llm_model_name
        for gone, name in (("qwen3:8b", "Qwen3 8B"), ("qwen3:14b", "Qwen3 14B"), ("qwen3.5:4b", "Qwen3.5 4B"),
                           ("qwen2.5:1.5b", "Qwen Lite")):
            self.assertEqual(format_llm_model_name(gone), name)


class OllamaVersionTest(unittest.TestCase):
    def test_gemma4_asks_for_ollama_0_30_9(self):
        from unittest import mock

        from app import ollama_client as oc

        def version(v):
            return mock.patch.object(oc.httpx, "get", return_value=mock.Mock(json=lambda: {"version": v}))

        with version("0.12.3"):
            self.assertEqual(oc.ollama_too_old("gemma4:e4b", "http://127.0.0.1:11434"), ("0.12.3", "0.30.9"))
            self.assertIsNone(oc.ollama_too_old("qwen3:8b", "http://127.0.0.1:11434"))  # asks for nothing
        for v in ("0.30.9", "0.40.8", "1.0.0-rc2"):
            with self.subTest(v=v), version(v):
                self.assertIsNone(oc.ollama_too_old("gemma4:e2b", "http://127.0.0.1:11434"))
        with mock.patch.object(oc.httpx, "get", side_effect=OSError("refused")):
            self.assertIsNone(oc.ollama_too_old("gemma4:e2b", "http://127.0.0.1:11434"))  # not known: Ollama says


class AnalyticsTest(unittest.TestCase):
    def test_talk_time_turns_interruptions(self):
        from app.analytics import conversation_analytics

        seg = lambda s, e, spk, text: {"start": s, "end": e, "speaker": spk, "text": text}
        m = {"duration": 100, "speakers": {"A": {"name": "Анна"}, "B": {"name": "Борис"}},
             "segments": [seg(0, 30, "A", "Начнём. Всё готово?"), seg(31, 40, "A", "Да."), seg(39, 50, "B", "Нет, подожди"),
                          seg(60, 70, "A", "Ладно")]}
        a = conversation_analytics(m)
        anna, boris = a["speakers"]
        self.assertEqual((anna["name"], anna["seconds"], anna["turns"], anna["questions"]), ("Анна", 49.0, 2, 1))
        self.assertEqual((boris["interruptions"], boris["turns"]), (1, 1))
        self.assertEqual(a["turns"], 3)
        self.assertEqual(anna["longest"], 40.0)  # 0-40: one turn across a 1 s pause
        self.assertEqual(a["silence_share"], 40.0)


class WatchFolderTest(unittest.TestCase):
    def test_only_new_files_once_they_stop_growing(self):
        from app import database as db
        from app import watch_folder as wf

        try:
            import app.main  # noqa: F401 (SUPPORTED_EXTENSIONS)
        except ImportError:
            self.skipTest("app dependencies not installed")
        db.init_db()
        d = tests.temp_dir(self)
        (d / "old.mp3").write_bytes(b"x" * 10)
        db.update_settings({"watch_folder": str(d), "watch_folder_baseline": ""})
        added = []
        self.assertEqual(wf.scan_once(added.append, now=0), 0)  # first look: what is there is the baseline
        new = d / "new.m4a"
        new.write_bytes(b"x" * 10)
        (d / "notes.txt").write_text("no")
        self.assertEqual(wf.scan_once(added.append, now=100), 0)  # just appeared: wait until it stops growing
        new.write_bytes(b"x" * 20)
        self.assertEqual(wf.scan_once(added.append, now=110), 0)  # still growing
        self.assertEqual(wf.scan_once(added.append, now=110 + wf.STABLE_SEC), 1)
        self.assertEqual([p.name for p in added], ["new.m4a"])
        self.assertEqual(wf.scan_once(added.append, now=1000), 0)  # never twice
        # a recording of the library itself lands there (the recordings folder is watched): not imported
        own = d / "2026-11-12 Созвон.m4a"
        own.write_bytes(b"x" * 10)
        m = db.create_meeting(title="Созвон", filename=own.name, media_path=str(own))
        self.assertEqual(wf.scan_once(added.append, now=2000), 0)
        self.assertEqual(wf.scan_once(added.append, now=2000 + wf.STABLE_SEC), 0)
        self.assertEqual([p.name for p in added], ["new.m4a"])
        db.delete_meeting(m["id"])
        db.update_settings({"watch_folder": "", "watch_folder_baseline": ""})


class MediaCutTest(unittest.TestCase):
    def test_speech_intervals_shorten_pauses(self):
        from app.media_cut import PAD_SEC, speech_intervals

        w = lambda t, a, b: {"word": " " + t, "start": a, "end": b}
        segs = [{"text": "раз два", "words": [w("раз", 1.0, 1.4), w("два", 1.6, 2.0)]}, {"text": "три", "words": [w("три", 10.0, 10.5)]}]
        self.assertEqual(speech_intervals(segs, 20.0), [(1.0 - PAD_SEC, 2.0 + PAD_SEC), (10.0 - PAD_SEC, 10.5 + PAD_SEC)])

    def test_parse_moments(self):
        from app.media_cut import parse_moments

        got = parse_moments("1. 01:05-01:40 | Решили перенести релиз\n- 1:02:00 - 1:02:03 | Задача\nмусор", 4000)
        self.assertEqual(got[0], {"start": 65.0, "end": 100.0, "title": "Решили перенести релиз"})
        self.assertEqual((got[1]["start"], got[1]["end"]), (3720.0, 3728.0))  # stretched to the minimum length

    @unittest.skipUnless(__import__("shutil").which("ffmpeg"), "no ffmpeg on PATH")
    def test_cut_joins_the_kept_parts(self):
        import subprocess

        from app.media_cut import run_cut

        d = tests.temp_dir(self)
        src = d / "talk.wav"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "10", str(src)], check=True)
        seen = []
        out = run_cut("ffmpeg", src, [(1.0, 3.0), (6.0, 7.5)], False, d / "out.m4a", seen.append, lambda: None)
        dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(out)],
                                   capture_output=True, text=True).stdout)
        self.assertAlmostEqual(dur, 3.5, delta=0.15)


class LiveAskTest(unittest.TestCase):
    def test_question_answered_from_live_captions(self):
        from unittest import mock

        try:
            from fastapi.testclient import TestClient

            from app import live, main
            from app.llm import Target
        except ImportError:
            self.skipTest("fastapi not installed")
        s = live.LiveSession("ru", None)
        s.lines = [{"id": 1, "start": 65.0, "end": 70.0, "text": "Переносим релиз на пятницу", "translation": None}]
        with live._sessions_lock:
            live._sessions[s.id] = s
        sent = []
        tgt = Target("ollama", "m", 20000, lambda system, user: sent.append(user) or "На пятницу [01:05]")
        with mock.patch.object(main, "enqueue_meeting_job"), mock.patch("app.llm.target", return_value=tgt), \
                TestClient(main.app, base_url="http://127.0.0.1:8794") as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            r = c.post(f"/api/live/{s.id}/ask", json={"question": "Когда релиз?"})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json()["answer"], "На пятницу [01:05]")
            self.assertIn("[01:05] Переносим релиз на пятницу", sent[0])
            # Captions switched off and on: the page gives the lines before, the session's own are shifted
            r = c.post(f"/api/live/{s.id}/ask", json={"question": "Что было?", "offset": 600,
                                                      "earlier": [{"at": 30, "text": "Начало встречи"}]})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertIn("[00:30] Начало встречи", sent[1])
            self.assertIn("[11:05] Переносим релиз на пятницу", sent[1])
            self.assertLess(sent[1].index("Начало встречи"), sent[1].index("Переносим"))
            self.assertEqual(c.post("/api/live/nope/ask", json={"question": "x"}).status_code, 404)
        live.stop_session(s.id)


class SideJobStatusTest(unittest.TestCase):
    """A job on a finished recording gives back its status: a cancelled one must not become completed."""

    def test_status_is_returned(self):
        from app import transcriber
        from app.database import create_meeting, init_db, meeting_status, update_meeting_progress

        init_db()
        for status in ("cancelled", "failed", "completed"):
            m = create_meeting(title=f"Задание после {status}", filename="a.wav", media_path="/nonexistent/a.wav")
            update_meeting_progress(m["id"], status=status)
            # a cut of a missing file fails: whatever the outcome, the status is the one before
            self.assertTrue(transcriber.enqueue_cut_job(m["id"], "denoise", [(0.0, 1.0)], False, "/nonexistent/out.wav"))
            transcriber._executor.submit(lambda: None).result(timeout=30)
            self.assertEqual(meeting_status(m["id"]), status)


class LiveCaptionFailureTest(unittest.TestCase):
    """Captions whose recognizer fails: the buffer stays small and the worker is not restarted every second."""

    def test_buffer_stays_bounded(self):
        from unittest import mock

        from app import live
        from app.database import init_db

        init_db()

        class Broken:
            calls = 0

            def transcribe(self, audio, lang, known=None):
                Broken.calls += 1
                raise RuntimeError("Субтитры остановлены: нет модели")

        s = live.LiveSession("ru", None)
        s.onnx_model = None
        second = (np.zeros(live.SR, dtype="<i2")).tobytes()
        with mock.patch.object(live, "_caption_worker", lambda: Broken()):
            for _ in range(600):  # ten minutes, a second at a time, as the page sends it
                s.add_pcm16(second)
                s.step()
        self.assertLessEqual(s.audio.size, 2 * live.LIVE_WINDOW_SEC * live.SR)
        self.assertIn("нет модели", s.error)
        self.assertAlmostEqual(s.offset + s.audio.size / live.SR, 600.0, places=3)  # times stay right

    def test_music_heard_as_words_is_not_a_caption(self):
        """Over a melody the caption model wrote «Ла-ла-ла…» and «Thank you.» (found by the user): only the speech is
        a line (the Whisper worker drops what it doubted by its probabilities; the window drops loops and known lines)."""
        import contextlib
        import io
        from unittest import mock

        from app import live
        from app.database import init_db

        init_db()

        class Heard:
            def transcribe(self, audio, lang, known=None):
                return [live._Seg(0.0, 1.5, "Что-что-что слышно?"),
                        live._Seg(1.6, 4.0, "Ла-ла-ла-ла-ла-ла-ла-ла-ла-ла-ла-ла-ла-"),
                        live._Seg(4.1, 4.6, "Продолжение следует..."),
                        live._Seg(4.7, 5.5, "Обсудим бюджет.")], "ru", 0.99

        s = live.LiveSession("ru", None)
        s.onnx_model = None
        out = io.StringIO()
        with mock.patch.object(live, "_caption_worker", lambda: Heard()), contextlib.redirect_stdout(out):
            s.add_pcm16((np.zeros(9 * live.SR, dtype="<i2")).tobytes())
            s.step()
        texts = [x["text"] for x in s.lines]
        self.assertEqual(texts, ["Что-что-что слышно?", "Обсудим бюджет."])
        # what is not shown is in the log with its reason: a missing line is told from one not heard
        self.assertIn("[live] not shown (loop)", out.getvalue())
        self.assertIn("[live] not shown (credits)", out.getvalue())

    def test_a_silence_phrase_the_worker_kept_is_shown(self):
        """Found in a review: the worker keeps «Thank you.» when Whisper is sure it is speech; judged again without
        the probabilities it was taken for a line of silence and never shown."""
        from unittest import mock

        from app import live
        from app.database import init_db

        init_db()

        class Heard:
            def transcribe(self, audio, lang, known=None):
                return [live._Seg(0.0, 1.0, "Thank you."), live._Seg(1.2, 3.0, "Let us start.")], "en", 0.99

        s = live.LiveSession("en", None)
        s.onnx_model = None
        with mock.patch.object(live, "_caption_worker", lambda: Heard()):
            s.add_pcm16((np.zeros(9 * live.SR, dtype="<i2")).tobytes())
            s.step()
        self.assertEqual([x["text"] for x in s.lines], ["Thank you.", "Let us start."])

    def test_the_tail_of_a_word_heard_again_at_the_seam_is_not_shown(self):
        """Found on a PC: the next window starts where the line before ended, and Whisper heard the tail of its
        last word once more («…tasks» → «Thanks.»): a line of it alone is not shown, a longer one loses the word;
        a window starting well after the line keeps its first word."""
        from unittest import mock

        from app import live
        from app.database import init_db

        init_db()
        windows = iter([
            [live._Seg(0.0, 2.0, "Let us review the tasks.")],
            [live._Seg(0.1, 0.5, "Thanks."), live._Seg(0.8, 2.5, "Then the budget.")],
            [live._Seg(3.0, 4.0, "Thanks, everyone.")],
            [live._Seg(0.0, 0.4, "Thanks?"), live._Seg(0.6, 2.0, "Everyone, thanks.")],
            [live._Seg(0.0, 1.8, "Thanks a lot, really.")],
        ])

        class Heard:
            def transcribe(self, audio, lang, known=None):
                return next(windows), "en", 0.99

        s = live.LiveSession("en", None)
        s.onnx_model = None
        with mock.patch.object(live, "_caption_worker", lambda: Heard()):
            for _ in range(5):
                s.add_pcm16((np.zeros(9 * live.SR, dtype="<i2")).tobytes())
                s.step()
        # the fourth window: «Thanks?» (one short word like «everyone.») is not a repeat; the fifth: a line of several
        # words keeps its first one even when it repeats the last word before (real speech: «так. Так, …»)
        self.assertEqual([x["text"] for x in s.lines], ["Let us review the tasks.", "Then the budget.", "Thanks, everyone.",
                                                        "Thanks?", "Everyone, thanks.", "Thanks a lot, really."])

    def test_the_language_heard_for_sure_goes_with_the_next_windows(self):
        """With «auto» a window over music can be heard in another language (Korean over a Russian speaker,
        found by the user): the worker gets the language heard for sure before, to hear an unsure window again."""
        from unittest import mock

        from app import live
        from app.database import init_db

        init_db()
        calls = []

        class Heard:
            def transcribe(self, audio, lang, known=None):
                calls.append((lang, known))
                return [live._Seg(0.0, 1.5, "Обсудим бюджет.")], "ru", 0.97

        s = live.LiveSession("auto", None)
        s.onnx_model = None
        with mock.patch.object(live, "_caption_worker", lambda: Heard()):
            for _ in range(2):
                s.add_pcm16((np.zeros(9 * live.SR, dtype="<i2")).tobytes())
                s.step()
        self.assertEqual(calls, [(None, None), (None, "ru")])

    def test_worker_start_backs_off(self):
        from unittest import mock

        from app import live

        w = live._CaptionWorker.__new__(live._CaptionWorker)  # without the reaper thread
        w.proc, w.lock, w.last_used, w.stderr_tail, w.model_name = None, threading.Lock(), 0.0, [], ""
        w.failures, w.retry_at, w.last_error = 0, 0.0, ""
        starts = []

        def popen(*a, **k):
            starts.append(1)
            raise OSError("нет такого файла")

        with mock.patch.object(live.subprocess, "Popen", popen):
            for _ in range(50):
                with self.assertRaises(RuntimeError):
                    w.transcribe(np.zeros(16000, dtype=np.float32), "ru")
        self.assertEqual(len(starts), 1)  # the next try waits WORKER_RETRY_SEC
        self.assertGreater(w.retry_at, 0)


    def test_the_reaper_spares_a_worker_used_while_it_waited(self):
        """Found in a review: the reaper saw the worker idle, waited for its lock held by a dictation, and killed the
        worker the dictation had just used."""
        from unittest import mock

        from app import live

        w = live._CaptionWorker.__new__(live._CaptionWorker)  # without the reaper thread
        w.proc, w.lock, w.last_used = mock.Mock(), threading.Lock(), 0.0
        w.lock.acquire()  # a dictation transcribing
        with mock.patch.object(live, "has_sessions", return_value=False):
            t = threading.Thread(target=w._reap)
            t.start()
            threading.Event().wait(0.2)
            w.last_used = live.time.time()  # it used the worker and lets go
            w.lock.release()
            t.join(5)
        self.assertIsNotNone(w.proc)
        w.last_used = 0.0  # idle for long: reaped
        with mock.patch.object(live, "has_sessions", return_value=False):
            w._reap()
        self.assertIsNone(w.proc)

    def test_one_bad_window_does_not_restart_the_worker(self):
        import io
        import json as _json
        from unittest import mock

        from app import live

        w = live._CaptionWorker.__new__(live._CaptionWorker)
        w.proc = mock.Mock(stdin=io.BytesIO(), poll=lambda: None)
        w.lock, w.last_used, w.stderr_tail, w.model_name = threading.Lock(), 0.0, [], ""
        w.failures, w.retry_at, w.last_error, w.bad_windows = 0, 0.0, "", 0
        bad = _json.dumps({"ok": False, "error": "bad window"})
        with mock.patch.object(w, "_readline", return_value=bad), mock.patch.object(w, "_kill") as kill:
            self.assertEqual(w.transcribe(np.zeros(16000, dtype=np.float32), "ru"), ([], None, 0.0))
            kill.assert_not_called()  # skipped, the worker goes on
            w.transcribe(np.zeros(16000, dtype=np.float32), "ru")
            w.retry_at = time.time() + 60  # no second start in this test
            with self.assertRaises(RuntimeError):  # several in a row: started again
                w.transcribe(np.zeros(16000, dtype=np.float32), "ru")
            kill.assert_called()


class CutStderrTest(unittest.TestCase):
    def test_a_talkative_ffmpeg_does_not_hang_the_cut(self):
        """FFmpeg writing a lot of errors (a damaged source) must not block on a full pipe."""
        import subprocess
        import sys

        from app import media_cut

        script = ("import sys\nfor i in range(20000): sys.stderr.write('decode error %d\\n' % i)\n"
                  "print('out_time_us=1000000', flush=True)\nsys.exit(1)\n")
        proc = subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8")
        out = tests.temp_dir(self) / "cut.mp4"
        with self.assertRaises(RuntimeError) as err:
            media_cut._follow(proc, 1.0, out, lambda _f: None, lambda: None)
        self.assertIn("decode error 19999", str(err.exception))


class UrlImportLimitsTest(unittest.TestCase):
    def _run(self, info, hook_downloads=(), cancel_meanwhile=False):
        import sys
        import types
        from unittest import mock

        from app import url_import
        from app.database import create_meeting, get_meeting, init_db

        init_db()
        m = create_meeting(title="Ссылка", filename="", media_path="", source="import")

        class YDL:
            def __init__(self, opts):
                self.opts = opts

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def extract_info(self, url, download):
                return dict(info)

            def process_ie_result(self, i, download):
                if cancel_meanwhile:  # the user presses Cancel while it downloads
                    for ev in list(url_import._cancel.values()):
                        ev.set()
                for d in hook_downloads:
                    for h in self.opts["progress_hooks"]:
                        h(d)
                raise AssertionError("should have stopped")

        fake = types.SimpleNamespace(YoutubeDL=YDL)
        with mock.patch.dict(sys.modules, {"yt_dlp": fake}), mock.patch.object(url_import, "ensure_package"), \
             mock.patch("app.transcriber.enqueue_meeting_job"):
            url_import._download(m["id"], "https://example.com/v")
        return get_meeting(m["id"])

    def test_live_streams_and_huge_files_are_refused(self):
        m = self._run({"is_live": True, "title": "Эфир"})
        self.assertEqual(m["status"], "failed")
        self.assertIn("трансляция", m["error_message"])
        m = self._run({"title": "Огромный", "filesize_approx": 20 * 2**30})
        self.assertIn("ГБ", m["error_message"])
        m = self._run({"title": "Растёт"}, hook_downloads=[{"status": "downloading", "downloaded_bytes": 9 * 2**30}])
        self.assertEqual(m["status"], "failed")

    def test_cancel_stops_the_download(self):
        from app import url_import

        m = self._run({"title": "Отмена"}, hook_downloads=[{"status": "downloading", "downloaded_bytes": 1}],
                      cancel_meanwhile=True)
        self.assertEqual(m["status"], "cancelled")
        self.assertEqual(m["error_message"], "")
        self.assertFalse(url_import.cancel(m["id"]))  # nothing runs any more


class DubMemoryTest(unittest.TestCase):
    def test_estimate(self):
        from app.dubbing import dub_memory_gb

        self.assertLess(dub_memory_gb(3600), 7)          # an hour fits 16 GB
        self.assertGreater(dub_memory_gb(3 * 3600), 14)  # three hours do not

    def test_the_model_ollama_has_when_the_settings_name_another(self):
        from unittest import mock

        from app import dubbing

        status = {"running": True, "models": ["qwen3:8b"], "chat_models": ["qwen3:8b"]}
        with mock.patch.object(dubbing, "get_ollama_status", return_value=status):
            self.assertEqual(dubbing._ollama_model("http://127.0.0.1:11434", "qwen3.5:4b"), "qwen3:8b")
            self.assertEqual(dubbing._ollama_model("http://127.0.0.1:11434", "qwen3:8b"), "qwen3:8b")
        with mock.patch.object(dubbing, "get_ollama_status", return_value={"running": False, "models": []}):
            with self.assertRaises(RuntimeError):
                dubbing._ollama_model("http://127.0.0.1:11434", "qwen3.5:4b")


class WorkAudioTest(unittest.TestCase):
    def test_wav_goes_waveform_stays(self):
        import soundfile as sf
        from fastapi.testclient import TestClient

        from app import main, transcriber
        from app.audio_utils import peaks_file
        from app.database import create_meeting, get_meeting, init_db, update_meeting_progress
        from app.paths import AUDIO_DIR

        init_db()
        media = tests.temp_dir(self) / "rec.m4a"
        media.write_bytes(b"sound")
        m = create_meeting(title="Своя запись", filename="rec.m4a", media_path=str(media), owns_media=True)
        wav = AUDIO_DIR / f"meeting_{m['id']}.wav"
        t = np.linspace(0, 10, 160000, dtype=np.float32)
        sf.write(str(wav), (np.sin(t * 2000) * (t > 5)).astype(np.float32), 16000)  # silence, then sound
        update_meeting_progress(m["id"], audio_path=str(wav))
        with TestClient(main.app, base_url="http://127.0.0.1:8790") as c:
            c.get(f"/?token={main.SESSION_TOKEN}")
            before = c.get(f"/api/meetings/{m['id']}/peaks", params={"bars": 40}).json()["peaks"]
            transcriber._drop_work_audio(m["id"], wav)
            after = c.get(f"/api/meetings/{m['id']}/peaks", params={"bars": 40}).json()["peaks"]
        self.assertFalse(wav.exists())
        self.assertTrue(peaks_file(m["id"]).exists())
        self.assertEqual(get_meeting(m["id"])["audio_path"], "")
        self.assertEqual(len(after), 40)
        self.assertLess(max(after[:15]), 0.1)
        self.assertGreater(min(after[25:]), 0.5)
        self.assertEqual(len(before), 40)
        # a file used in place keeps its WAV: its owner may move the file away
        m2 = create_meeting(title="По месту", filename="rec.m4a", media_path=str(media), source="local")
        wav2 = AUDIO_DIR / f"meeting_{m2['id']}.wav"
        sf.write(str(wav2), np.zeros(16000, dtype=np.float32), 16000)
        transcriber._drop_work_audio(m2["id"], wav2)
        self.assertTrue(wav2.exists())


class IdleUnloadTest(unittest.TestCase):
    def test_unload_frees_our_models_and_leaves_the_users_ollama_models(self):
        from unittest import mock

        from app import asr_onnx, diarizer, idle_unload, transcriber, vram
        from app.database import init_db

        init_db()
        posted = []
        client = mock.MagicMock()
        client.__enter__.return_value.post.side_effect = lambda url, json: posted.append(json["model"])
        with mock.patch.object(transcriber, "whisper_cache_key", return_value="large-v3-turbo"), \
                mock.patch.object(transcriber, "release_whisper_model") as rel_whisper, \
                mock.patch.object(diarizer, "ecapa_loaded_on", return_value=None), \
                mock.patch.object(asr_onnx, "loaded_models", return_value=["gigaam-v4"]), \
                mock.patch.object(asr_onnx, "release") as rel_onnx, \
                mock.patch.object(vram, "ollama_loaded", return_value=[{"name": "qwen3.5:4b"}, {"name": "users-own:7b"}]), \
                mock.patch.object(idle_unload, "_ollama_used", {"qwen3.5:4b"}), \
                mock.patch.object(idle_unload.httpx, "Client", return_value=client):
            out = idle_unload.unload_now()
        rel_whisper.assert_called_once()
        rel_onnx.assert_called_once()
        self.assertEqual(posted, ["qwen3.5:4b"])  # a model the user loaded in Ollama is not ours to unload
        self.assertEqual(out["released"][:2], ["whisper", "onnx"])
        self.assertIn("qwen3.5:4b", out["released"])
        self.assertNotIn("speakers", out["released"])


if __name__ == "__main__":
    unittest.main()
