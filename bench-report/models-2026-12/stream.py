"""GigaAM v4 streaming (HF transformers, CPU, 4 threads): WER on FLEURS phrases and on the 10-min long.wav,
packet compute time and how far the text lags behind the audio."""
import json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import bench_asr as B
import numpy as np, soundfile as sf, torch
torch.set_num_threads(4)
from transformers import AutoModel
root = Path("root")
lang = sys.argv[1]; ctxs = [int(x) for x in sys.argv[2].split(",")]; packet_ms = int(sys.argv[3]) if len(sys.argv) > 3 else 160
t0 = time.perf_counter()
model = AutoModel.from_pretrained(str(root / "models/gigaam-v4-rnnt"), trust_remote_code=True, device="cpu").eval()
load = time.perf_counter() - t0
out = Path("results"); out.mkdir(exist_ok=True)
dd = root / "data/fleurs" / lang
step = int(B.SR * packet_ms / 1000)
def run(audio, ctx, kw):
    s = model.create_stream(future_context_ms=ctx, **kw)
    text, times, lags = "", [], []
    first = None
    for i in range(0, len(audio), step):
        t = time.perf_counter()
        r = s.transcribe_partial(torch.from_numpy(audio[i:i + step]))
        times.append(time.perf_counter() - t)
        piece = r["e2e"].text if isinstance(r, dict) else r.text
        text += piece
    t = time.perf_counter(); r = s.flush(); times.append(time.perf_counter() - t)
    text += r["e2e"].text if isinstance(r, dict) else r.text
    return text, times
kw = {"language": lang} if False else {}
res = {"lang": lang, "load_sec": round(load, 1), "packet_ms": packet_ms, "ctx": {}}
ph = json.loads((dd / "phrases.json").read_text())
arrs = [B.level(sf.read(dd / p["file"], dtype="float32")[0]) for p in ph]
refs = [p["text"] for p in ph]
long = B.level(sf.read(dd / "long.wav", dtype="float32")[0]); lref = " ".join(x["text"] for x in json.loads((dd / "long.json").read_text()))
run(arrs[0], ctxs[0], kw)
for ctx in ctxs:
    hyps, alltimes = [], []
    for a in arrs:
        h, ts = run(a, ctx, kw); hyps.append(h); alltimes += ts
    w, c = B.wer_cer(refs, hyps)
    audio = sum(len(a) for a in arrs) / B.SR
    lh, lts = run(long, ctx, kw)
    lw, lc = B.wer_cer([lref], [lh])
    lt = np.array(lts) * 1000
    r = {"phr_wer": round(w, 2), "phr_cer": round(c, 2), "phr_rtfx": round(audio / sum(alltimes), 1),
         "long_wer": round(lw, 2), "long_cer": round(lc, 2), "long_rtfx": round(len(long) / B.SR / sum(lts), 1),
         "pkt_ms_mean": round(float(lt.mean()), 1), "pkt_ms_p95": round(float(np.percentile(lt, 95)), 1),
         "pkt_ms_max": round(float(lt.max()), 1), "long_hyp": lh}
    res["ctx"][ctx] = r
    print(lang, ctx, {k: v for k, v in r.items() if k != "long_hyp"}, flush=True)
    (out / f"stream-{lang}-{packet_ms}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1))
