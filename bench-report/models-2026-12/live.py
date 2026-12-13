"""The program's VAD-phrase captions scheme (bench_asr.live_vad), real time, 5 min of long.wav."""
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import bench_asr as B
for k, name, q in [("v4-ctc-int8", "gigaam-v4-e2e-ctc", "int8"), ("v4-rnnt-int8", "gigaam-v4-e2e-rnnt", "int8")]:
    B.MODELS[k] = {"kind": "onnx", "name": name, "repo": "istupakov/gigaam-v4-onnx", "quant": q, "license": "MIT", "langs": ["ru", "en"]}
B.MODELS["gigaam-ctc-int8"]["langs"] = ["ru", "en"]
root = Path("root")
key, lang = sys.argv[1], sys.argv[2]
job = {"mode": "live", "model": key, "scheme": "vad", "lang": lang, "seconds": 300, "tick": 0.2, "draft_sec": 1.2,
       "threads": 4, "spin": False, "prio": "normal", "device": "cpu"}
res = B.worker_live(root, job)
Path("results").mkdir(exist_ok=True)
Path(f"results/live-{key}-{lang}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1))
print(key, lang, json.dumps({k: v for k, v in res.items() if k != "events"}, ensure_ascii=False), flush=True)
