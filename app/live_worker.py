"""
Separate process that transcribes live-caption windows (see app/live.py).

Live captions run next to other GPU work (a translation model loading in Ollama, a job in the
queue). A native failure there (CUDA out of memory inside CTranslate2 can abort the process) must
not take the whole app down, so the Whisper model for captions lives in this worker.

Protocol (binary stdin, text stdout):
  request:  one JSON line {"lang": "ru" | null, "known": "ru" | null, "bytes": N}, then N bytes of 16 kHz mono PCM16
            ("known": the language of the speech from the windows before, when "lang" is not set)
  response: one JSON line {"ok": true, "segments": [[start, end, text], ...], "language": "ru", "prob": 0.98}
The first line written is {"ok": true, "event": "ready", "device": "cuda"}.
"""

import json
import os
import sys
import traceback


def main() -> None:
    # Libraries print to stdout; the protocol gets its own copy of the stream
    proto = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr

    from app.cpu_priority import lower_process

    lower_process()  # only speech recognition here: the call app and the page first (app/cpu_priority.py)

    import numpy as np

    from app.database import get_all_settings
    from app.hardware import get_hardware_info
    from app.live import caption_model
    from app.text_utils import is_silence_phrase, live_noise_reason, quiet_under
    from app.transcriber import _load_whisper_with_fallback

    settings = get_all_settings()
    hw = get_hardware_info()
    device = settings.get("device") or hw["recommended_device"]
    name = caption_model(settings, hw)
    model = _load_whisper_with_fallback(
        name,
        device,
        settings.get("compute_type") or hw["recommended_compute_type"],
    )
    proto.write(json.dumps({"ok": True, "event": "ready", "device": device, "model": name}) + "\n")

    stdin = sys.stdin.buffer
    while True:
        header = stdin.readline()
        if not header:
            return
        try:
            req = json.loads(header)
            data = stdin.read(int(req["bytes"]))
            audio = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0

            def run(lang):
                segments, info = model.transcribe(
                    audio,
                    language=lang,
                    hotwords=req.get("hotwords") or None,  # the dictionary, as for recordings
                    beam_size=1,
                    best_of=1,
                    # a window that comes out as a loop («더욱더 더욱더…» over a melody) is decoded once more a
                    # little less greedily (faster-whisper: compression ratio over 2.4) instead of being lost
                    temperature=[0.0, 0.4],
                    condition_on_previous_text=False,
                    vad_filter=True,
                    vad_parameters={"min_silence_duration_ms": 400},
                )
                # music and noise heard as words are not shown (app/text_utils.live_noise_reason); what is
                # dropped goes back with its reason and the model's own figures, for the log of the app
                out, dropped = [], []
                for s in segments:
                    if not (s.text or "").strip():
                        continue
                    why = live_noise_reason(s.text, s.no_speech_prob, s.avg_logprob, s.compression_ratio)
                    if not why and is_silence_phrase(s.text) and quiet_under(audio, s.start, s.end):
                        why = "silence phrase on silence"  # «Thanks.» after the speech ended, found on a PC
                    if why:
                        dropped.append([s.text.strip(), why, round(s.no_speech_prob, 2), round(s.avg_logprob, 2),
                                        round(s.compression_ratio, 2)])
                    else:
                        out.append([round(s.start, 2), round(s.end, 2), s.text])
                return out, dropped, info

            lang = req.get("lang") or None
            out, dropped, info = run(lang)
            language = getattr(info, "language", None)
            prob = float(getattr(info, "language_probability", 0.0) or 0.0)
            known, relang = req.get("known") or None, None
            # Over music the language of a window can be heard wrong (Korean over a Russian speaker, found by
            # the user): the whole window is then lost. With the language of the speech known from the windows
            # before, an unsure guess of another language is heard again in it
            if not lang and known and language and language != known and (prob < 0.9 or dropped):
                relang = [language, round(prob, 2)]
                out, dropped2, _ = run(known)
                dropped += dropped2
                language, prob = known, 0.0
            proto.write(json.dumps({
                "ok": True, "segments": out, "dropped": dropped, "relang": relang,
                "language": language, "prob": prob,
            }, ensure_ascii=False) + "\n")
        except Exception as e:  # a bad window must not end the worker
            traceback.print_exc()
            proto.write(json.dumps({"ok": False, "error": str(e)[:300]}, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
