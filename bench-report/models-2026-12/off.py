import json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import bench_asr as B
import numpy as np, soundfile as sf
import onnx_asr
root = Path("root")
V3, V4, ML = "istupakov--gigaam-v3-onnx", "istupakov--gigaam-v4-onnx", "istupakov--gigaam-multilingual-v2-onnx"
M = {
 "v3-e2e-rnnt-int8": ("gigaam-v3-e2e-rnnt", V3, "int8", None),
 "v3-e2e-rnnt": ("gigaam-v3-e2e-rnnt", V3, None, None),
 "v3-e2e-ctc-int8": ("gigaam-v3-e2e-ctc", V3, "int8", None),
 "v4-e2e-rnnt-int8": ("gigaam-v4-e2e-rnnt", V4, "int8", None),
 "v4-e2e-rnnt": ("gigaam-v4-e2e-rnnt", V4, None, None),
 "v4-e2e-ctc-int8": ("gigaam-v4-e2e-ctc", V4, "int8", None),
 "v4-e2e-ctc": ("gigaam-v4-e2e-ctc", V4, None, None),
 "ml2-e2e-rnnt-int8": ("gigaam-multilingual-v2-e2e-rnnt", ML, "int8", "lang"),
 "ml2-e2e-rnnt": ("gigaam-multilingual-v2-e2e-rnnt", ML, None, "lang"),
 "ml2-e2e-rnnt-int8-auto": ("gigaam-multilingual-v2-e2e-rnnt", ML, "int8", "auto"),
}
keys = sys.argv[1].split(","); langs = sys.argv[2].split(","); n = int(sys.argv[3]) if len(sys.argv) > 3 else 100
out = Path("results"); out.mkdir(exist_ok=True)
for key in keys:
    name, d, q, lm = M[key]
    t0 = time.perf_counter()
    asr = onnx_asr.load_model(name, root / "models/hf" / d, quantization=q, sess_options=B.ort_options(4, False))
    load = time.perf_counter() - t0
    res = {"model": key, "load_sec": round(load, 1), "langs": {}}
    for lang in langs:
        dd = root / "data/fleurs" / lang
        if not (dd / "phrases.json").exists(): continue
        ph = json.loads((dd / "phrases.json").read_text())[:n]
        arrs = [B.level(sf.read(dd / p["file"], dtype="float32")[0]) for p in ph]
        kw = {"language": lang} if lm == "lang" else ({"language": "auto"} if lm == "auto" else {})
        asr.recognize(arrs[0], sample_rate=B.SR, **kw)
        hyps, ts = [], []
        for a in arrs:
            t = time.perf_counter(); hyps.append(str(asr.recognize(a, sample_rate=B.SR, **kw) or "")); ts.append(time.perf_counter() - t)
        refs = [p["text"] for p in ph]
        w, c = B.wer_cer(refs, hyps); audio = sum(len(a) for a in arrs) / B.SR
        res["langs"][lang] = {"wer": round(w, 2), "cer": round(c, 2), "rtfx": round(audio / sum(ts), 1), "n": len(ph),
                              "hyps": [{"ref": r, "hyp": h} for r, h in zip(refs, hyps)]}
        print(f"{key} {lang}: WER {w:.2f} CER {c:.2f} RTFx {audio/sum(ts):.1f} load {load:.1f}s", flush=True)
    (out / f"off-{key}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1))
    del asr
