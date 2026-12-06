# The desktop's voice: Qwen3-TTS VoiceDesign, told each line how the speaker always sounds and the
# mood of the moment. A speaker-verification model (WavLM) keeps each character the same person:
# every speaker gets a reference made once, and a line that drifts too far from it is made again.
#
# Talks to server.ts over stdin/stdout, one JSON object per line.
#   {"id":1,"op":"ping"}
#   {"id":2,"op":"lines","items":[{"text","voice","mood","ref":"…/refs/Maren.npy","out":"…/x.wav"}]}
import sys, os, json, traceback
import numpy as np, soundfile as sf, torch, librosa

# Windows reads pipes in its old code page, which garbles curly quotes: the server writes UTF-8
sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
VOICE_MODEL, SPEAKER_MODEL = sys.argv[1], sys.argv[2]
REF_TEXT = "I've lived here a long time now, and I expect I'll stay a while longer."
SAME_ENOUGH = float(os.environ.get("SAME_ENOUGH", "0.85"))  # likeness to the reference; below this, make it again
TRIES = int(os.environ.get("VOICE_TRIES", "2"))
BATCH = 12

def say(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()

from qwen_tts import Qwen3TTSModel
from transformers import AutoFeatureExtractor, WavLMForXVector
tts = Qwen3TTSModel.from_pretrained(VOICE_MODEL, device_map="cuda:0", dtype=torch.float16, attn_implementation="sdpa")
fe = AutoFeatureExtractor.from_pretrained(SPEAKER_MODEL)
sv = WavLMForXVector.from_pretrained(SPEAKER_MODEL).eval()

def f32(w): return np.asarray(w, dtype=np.float32)
def emb(w, sr):
    x = librosa.resample(f32(w), orig_sr=sr, target_sr=16000)
    with torch.no_grad():
        e = sv(**fe(x, sampling_rate=16000, return_tensors="pt")).embeddings[0]
    return torch.nn.functional.normalize(e, dim=-1).numpy()

def make(texts, instructs):
    wavs, sr = tts.generate_voice_design(text=texts, instruct=instructs, language=["English"] * len(texts))
    return [f32(w) for w in wavs], sr

def reference(path, voice):
    """How this speaker sounds, made once for the book and kept."""
    if os.path.exists(path): return np.load(path)
    wavs, sr = make([REF_TEXT], [f"{voice}; calm, even."])
    e = emb(wavs[0], sr)
    np.save(path, e)
    sf.write(path[:-4] + ".wav", wavs[0], sr)
    return e

def lines(items):
    refs = {it["ref"]: reference(it["ref"], it["voice"]) for it in items}
    order = sorted(range(len(items)), key=lambda i: len(items[i]["text"]))  # similar lengths together: less waiting
    best = {}
    for start in range(0, len(order), BATCH):
        todo = order[start:start + BATCH]
        for _ in range(TRIES):
            wavs, sr = make([items[i]["text"] for i in todo], [f'{items[i]["voice"]}; {items[i]["mood"]}.' for i in todo])
            for i, w in zip(todo, wavs):
                s = float(refs[items[i]["ref"]] @ emb(w, sr))
                if i not in best or s > best[i][0]: best[i] = (s, w, sr)
            todo = [i for i in todo if best[i][0] < SAME_ENOUGH]
            if not todo: break
    for i, it in enumerate(items):
        s, w, sr = best[i]
        sf.write(it["out"], w, sr)
    return {"likeness": [round(best[i][0], 3) for i in range(len(items))]}

for line in sys.stdin:
    try:
        m = json.loads(line)
    except Exception:
        continue
    try:
        if m["op"] == "ping": say({"id": m["id"], "ok": True})
        elif m["op"] == "lines": say({"id": m["id"], "ok": True, **lines(m["items"])})
        else: say({"id": m["id"], "ok": False, "error": "unknown op"})
    except Exception as e:
        traceback.print_exc(file=sys.stderr)
        say({"id": m.get("id", 0), "ok": False, "error": str(e)})
        if "CUDA" in str(e) or "HIP" in str(e): sys.exit(3)  # the GPU is in a bad state: let the server restart us
