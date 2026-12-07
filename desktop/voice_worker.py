# The desktop's voice: Chatterbox, copying each speaker's fixed voice sample (the narrator's, or a
# character's made once by ElevenLabs), so everyone sounds the same all book. The director's mood
# turns Chatterbox's expression dial. Qwen3-TTS VoiceDesign only makes a character's sample when
# ElevenLabs can't.
#
# Talks to server.ts over stdin/stdout, one JSON object per line.
#   {"id":1,"op":"ping"}
#   {"id":2,"op":"lines","items":[{"text","ref":"…/voices/x.wav","exaggeration","cfg","out":"…/x.wav"}]}
#   {"id":3,"op":"design","voice":"how they sound","text":"a line to say","out":"…/voices/x.wav"}
import sys, os, re, io, json, base64, traceback
import numpy as np, soundfile as sf, torch, librosa

# Windows reads pipes in its old code page, which garbles curly quotes: the server writes UTF-8
sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")
DESIGN_MODEL = sys.argv[1]  # Qwen3-TTS VoiceDesign folder (fallback voice maker)

def say(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()

# On a rented pod the worker runs over ssh and files travel inside the messages: "put" brings a
# voice sample, "inline" sends the lines' audio back. Touching ALIVE tells the pod's watchdog
# that work is still going (it deletes the pod when this goes quiet).
ALIVE = os.environ.get("ALIVE_FILE")
def alive():
    if ALIVE: open(ALIVE, "a").close(); os.utime(ALIVE)
def put(path, data):
    path = os.path.normpath(path)
    if os.path.isabs(path) or path.startswith(".."): raise ValueError("put: relative paths only")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as f: f.write(base64.b64decode(data))
    return {}
def take(path):
    """A made line as 16-bit wav, base64, and the file removed."""
    w, sr = sf.read(path); os.remove(path)
    b = io.BytesIO(); sf.write(b, w, sr, format="WAV", subtype="PCM_16")
    return base64.b64encode(b.getvalue()).decode()

from chatterbox.tts import ChatterboxTTS
tts = ChatterboxTTS.from_pretrained(device="cuda")
SR = tts.sr

def pieces(text, most=280):
    """Chatterbox says about 40 s at a time: a long stretch goes in runs of whole sentences."""
    sents = re.findall(r'[^.!?;]+(?:[.!?;]+["”’)]*|$)\s*', text) or [text]
    out = [""]
    for s in sents:
        if out[-1] and len(out[-1]) + len(s) > most: out.append("")
        out[-1] += s
    return [p.strip() for p in out if p.strip()]

def lines(items):
    for it in items:
        alive()
        parts = []
        for k, text in enumerate(pieces(it["text"])):
            torch.manual_seed(1234)
            w = tts.generate(text, audio_prompt_path=it["ref"], exaggeration=float(it["exaggeration"]), cfg_weight=float(it["cfg"]))
            w = w.squeeze(0).cpu().numpy().astype(np.float32)
            if parts: parts.append(np.zeros(int(SR * 0.15), np.float32))
            parts.append(w)
        os.makedirs(os.path.dirname(it["out"]) or ".", exist_ok=True)
        sf.write(it["out"], np.concatenate(parts), SR)
    return {}

def design(voice, text, out):
    """A character's sample from a description, when ElevenLabs can't make one."""
    from qwen_tts import Qwen3TTSModel
    vd = Qwen3TTSModel.from_pretrained(DESIGN_MODEL, device_map="cuda:0", dtype=torch.float16, attn_implementation="sdpa")
    try:
        wavs, sr = vd.generate_voice_design(text=[text], instruct=[voice], language=["English"])
        sf.write(out, np.asarray(wavs[0], dtype=np.float32), sr)
    finally:
        del vd; torch.cuda.empty_cache()
    return {}

for line in sys.stdin:
    try:
        m = json.loads(line)
    except Exception:
        continue
    try:
        alive()
        if m["op"] == "ping": say({"id": m["id"], "ok": True})
        elif m["op"] == "put": say({"id": m["id"], "ok": True, **put(m["path"], m["data"])})
        elif m["op"] == "lines":
            r = lines(m["items"])
            if m.get("inline"): r["audio"] = [take(it["out"]) for it in m["items"]]
            say({"id": m["id"], "ok": True, **r})
        elif m["op"] == "design": say({"id": m["id"], "ok": True, **design(m["voice"], m["text"], m["out"])})
        else: say({"id": m["id"], "ok": False, "error": "unknown op"})
    except Exception as e:
        traceback.print_exc(file=sys.stderr)
        say({"id": m.get("id", 0), "ok": False, "error": str(e)})
        if any(k in str(e) for k in ("CUDA", "HIP", "hip", "miopen", "MIOpen")): sys.exit(3)  # the GPU is in a bad state: let the server restart us
