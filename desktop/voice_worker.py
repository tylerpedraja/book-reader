# The audiobook's voice, on the rented pod: Chatterbox, copying each speaker's fixed voice sample
# (the narrator's, or a character's made once by ElevenLabs), so everyone sounds the same all book.
# The director's mood turns Chatterbox's expression dial.
#
# Talks to server.ts over ssh (stdin/stdout), one JSON object per line.
#   {"id":1,"op":"ping"}
#   {"id":2,"op":"put","path":"voices/book/x.wav","data":"base64"}
#   {"id":3,"op":"lines","items":[{"text","ref":"voices/book/x.wav","exaggeration","cfg","out":"work/0.wav"}]}
#     → {"audio":["base64 wav", …]}
import sys, os, re, io, json, base64, traceback
import numpy as np, soundfile as sf, torch

sys.stdin.reconfigure(encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8")

def say(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()

# Files travel inside the messages: "put" brings a voice sample, and each line's audio comes back in
# the reply. Touching ALIVE tells the pod's watchdog that work is still going (it deletes the pod
# when this goes quiet).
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

def tidy(text):
    """What Chatterbox reads. Book markup goes (_emphasis_, -- dashes), and a piece that stops at a
    comma, semicolon or dash ends with a full stop instead: read on its own, a trailing comma rises
    like a question ("Ay, so it is," cried her mother)."""
    t = re.sub(r"_([^_]+)_", r"\1", text).replace("--", ", ")
    return re.sub(r"[,;:—–-]+(\s*[”’\"]?)\s*$", r".\1", t.strip())

def pieces(text, most=280):
    """Chatterbox says about 40 s at a time: a long stretch goes in runs of whole sentences."""
    sents = re.findall(r'[^.!?;]+(?:[.!?;]+["”’)]*|$)\s*', text) or [text]
    out = [""]
    for s in sents:
        if out[-1] and len(out[-1]) + len(s) > most: out.append("")
        out[-1] += s
    return [tidy(p) for p in out if p.strip()]

if __name__ == "__main__":
    from chatterbox.tts import ChatterboxTTS
    tts = ChatterboxTTS.from_pretrained(device="cuda")
    SR = tts.sr

    def lines(items):
        for it in items:
            alive()
            parts = []
            for text in pieces(it["text"]):
                torch.manual_seed(1234)
                w = tts.generate(text, audio_prompt_path=it["ref"], exaggeration=float(it["exaggeration"]), cfg_weight=float(it["cfg"]))
                w = w.squeeze(0).cpu().numpy().astype(np.float32)
                if parts: parts.append(np.zeros(int(SR * 0.15), np.float32))
                parts.append(w)
            os.makedirs(os.path.dirname(it["out"]) or ".", exist_ok=True)
            sf.write(it["out"], np.concatenate(parts), SR)
        return {"audio": [take(it["out"]) for it in items]}

    for line in sys.stdin:
        try:
            m = json.loads(line)
        except Exception:
            continue
        try:
            alive()
            if m["op"] == "ping": say({"id": m["id"], "ok": True})
            elif m["op"] == "put": say({"id": m["id"], "ok": True, **put(m["path"], m["data"])})
            elif m["op"] == "lines": say({"id": m["id"], "ok": True, **lines(m["items"])})
            else: say({"id": m["id"], "ok": False, "error": "unknown op"})
        except Exception as e:
            traceback.print_exc(file=sys.stderr)
            say({"id": m.get("id", 0), "ok": False, "error": str(e)})
            if "CUDA" in str(e): sys.exit(3)  # the GPU is in a bad state: let the server restart us
