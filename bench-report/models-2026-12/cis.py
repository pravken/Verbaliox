import json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import bench_asr as B
import soundfile as sf
root = Path("root"); langs = sys.argv[2].split(",")
which = sys.argv[1]
if which == "whisper":
    from huggingface_hub import snapshot_download
    from faster_whisper import WhisperModel
    d = snapshot_download("mobiuslabsgmbh/faster-whisper-large-v3-turbo", local_dir=root / "models/whisper-turbo")
    w = WhisperModel(d, device="cpu", compute_type="int8", cpu_threads=4)
    def rec(a, lang): 
        segs, _ = w.transcribe(a, language=lang, beam_size=5, vad_filter=False, condition_on_previous_text=False)
        return " ".join(s.text.strip() for s in segs)
else:
    import onnx_asr
    q = "int8" if which.endswith("int8") else None
    asr = onnx_asr.load_model("gigaam-multilingual-v2-e2e-rnnt", root / "models/hf/istupakov--gigaam-multilingual-v2-onnx",
                              quantization=q, sess_options=B.ort_options(4, False))
    auto = "auto" in which
    def rec(a, lang): return str(asr.recognize(a, sample_rate=B.SR, language="auto" if auto else lang) or "")
res = {"model": which, "langs": {}}
for lang in langs:
    dd = root / "data/fleurs" / lang
    ph = json.loads((dd / "phrases.json").read_text())
    arrs = [B.level(sf.read(dd / p["file"], dtype="float32")[0]) for p in ph]
    rec(arrs[0], lang)
    hyps, ts = [], []
    for a in arrs:
        t = time.perf_counter(); hyps.append(rec(a, lang)); ts.append(time.perf_counter() - t)
    refs = [p["text"] for p in ph]
    wv, cv = B.wer_cer(refs, hyps); audio = sum(len(a) for a in arrs) / B.SR
    res["langs"][lang] = {"wer": round(wv, 2), "cer": round(cv, 2), "rtfx": round(audio / sum(ts), 1), "n": len(ph),
                          "hyps": [{"ref": r, "hyp": h} for r, h in zip(refs, hyps)]}
    print(which, lang, res["langs"][lang]["wer"], res["langs"][lang]["cer"], res["langs"][lang]["rtfx"], flush=True)
    Path(f"results/cis-{which}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1))
