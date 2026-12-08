// The audiobook maker's hub. The phone sends a book's paragraphs; this rents a RunPod GPU pod
// (pod.ts) and works through them there: the director (llama.cpp), who says each line (speakers.ts)
// and the voice (Chatterbox, in voice_worker.py). Nothing heavy runs on this computer. The phone
// streams the finished paragraphs back as they're made. A new character's description goes to
// ElevenLabs Voice Design once, to get their voice sample (key in the ELEVENLABS_API_KEY user
// variable; without it, or if refused, the narrator reads that character's lines).
//
// Run: node desktop/server.ts   (Node 24+; settings in %USERPROFILE%\book-reader-local\config.json)
// It listens on 127.0.0.1 only; `tailscale serve` puts it on your private network over HTTPS.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { PodRunner } from "./pod.ts";
import { attribute, findSpeech, knownSpeakers, speakerStretches, writesSpeechUnquoted, type Quote } from "./speakers.ts";
import { DIRECTOR, directionRequest, parseDirections, cutIntoStretches, findCharacter, type Character, type Stretch } from "../src/direction.ts";

/* ---------- settings ---------- */
const HOME = process.env.BOOK_READER_HOME ?? path.join(os.homedir(), "book-reader-local");
const CONFIG = path.join(HOME, "config.json");
interface Config {
  port: number;
  token: string;             // the phone sends this with every request
  origins: string[];         // pages allowed to call this server
  narratorVoice: string;     // the narrator's voice sample (wav), copied for every line he reads
  runpodctl: string;        // RunPod's command line (its key lives in %USERPROFILE%\.runpod\config.toml)
  podSshKey: string;
  podGpus: string[];         // tried in order
  podImage: string;
  podMaxHours: number;       // a pod deletes itself after this long whatever happens
  ffmpeg: string;
  narrator: string;          // how the narrator always sounds
}
function loadConfig(): Config {
  const defaults: Config = {
    port: 8790,
    token: crypto.randomBytes(24).toString("base64url"),
    origins: ["https://tylerpedraja.github.io", "http://localhost:5180", "http://localhost:5173"],
    narratorVoice: path.join(HOME, "voices", "narrator.wav"),
    runpodctl: "runpodctl",
    podSshKey: path.join(os.homedir(), ".runpod", "ssh", "runpodctl-ssh-key"),
    podGpus: ["NVIDIA GeForce RTX 4090", "NVIDIA RTX A6000", "NVIDIA GeForce RTX 3090", "NVIDIA L40", "NVIDIA GeForce RTX 5090"],
    podImage: "ghcr.io/tylerpedraja/book-reader-pod:latest", // built from desktop/pod/Dockerfile; cuts pod setup to a few minutes
    podMaxHours: 12,
    ffmpeg: "ffmpeg",
    narrator: "Man in his fifties; warm, low, resonant voice; measured, unhurried audiobook narrator; neutral American accent",
  };
  let saved: Partial<Config> = {};
  try { saved = JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch { /* first run */ }
  const c = { ...defaults, ...saved };
  fs.mkdirSync(HOME, { recursive: true });
  if (JSON.stringify(saved) !== JSON.stringify(c)) fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2));
  return c;
}
const cfg = loadConfig();
const BOOKS = path.join(HOME, "books");
fs.mkdirSync(BOOKS, { recursive: true });
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(5, 19), ...a);

/* ---------- books ---------- */
/** One paragraph (or piece of one), as the phone cut it; `pause` is the quiet before it, in ms. */
interface Chunk { text: string; pause: number }
interface Book {
  id: string;
  title: string;
  chunks: Chunk[];
  startAt: number;           // where the reader is: made first, then on to the end, then the beginning
  running: boolean;
  version: number;           // bumped when the chunks change; old work is thrown away
  stamp?: string;            // how its audio was made (RENDER_STAMP)
  error?: string;
  note?: string;             // something worth knowing that isn't an error (e.g. how voices were made)
  podUsd?: number;           // what RunPod pods have cost for this book, roughly
  speechUsd?: number;        // what Gemini has cost for finding who says what
}
// stamp on everything made, so a later change of model or method never mixes into a book
// (v4: a speaker pass decides who says each quote; text tidied and dials calmed so statements end like statements)
// (v5: speech found without quote marks in books that write it that way; the hub sets the pause between turns)
const RENDER_STAMP = "chatterbox|director-v5|speech-gemini|turn-pauses";

const dirOf = (id: string) => path.join(BOOKS, id.replace(/[^\w.-]/g, "_"));
const readJson = <T>(f: string, fallback: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return fallback; } };
const writeJson = (f: string, v: unknown) => { fs.writeFileSync(f + ".tmp", JSON.stringify(v)); fs.renameSync(f + ".tmp", f); };

const books = new Map<string, Book>();
for (const d of fs.readdirSync(BOOKS)) {
  const b = readJson<Book | null>(path.join(BOOKS, d, "book.json"), null);
  if (!b) continue;
  // made a different way before: direct and voice it again (character voice samples are kept)
  if (b.stamp !== RENDER_STAMP) {
    for (const sub of ["clips", "refs", "work", "directions.json", "cast.json"]) fs.rmSync(path.join(BOOKS, d, sub), { recursive: true, force: true });
    b.stamp = RENDER_STAMP;
    writeJson(path.join(BOOKS, d, "book.json"), b);
  }
  books.set(b.id, b);
}
const saveBook = (b: Book) => { fs.mkdirSync(dirOf(b.id), { recursive: true }); writeJson(path.join(dirOf(b.id), "book.json"), b); };
const clipFile = (b: Book, i: number) => path.join(dirOf(b.id), "clips", `${i}.m4a`);
const isDone = (b: Book, i: number) => fs.existsSync(clipFile(b, i));
/** The order paragraphs are made in: from the reader's place to the end, then the start. */
const order = (b: Book) => [...Array(b.chunks.length).keys()].map((k) => (k + b.startAt) % b.chunks.length);
function progress(b: Book) {
  const done = b.chunks.reduce((n, _, i) => n + (isDone(b, i) ? 1 : 0), 0);
  // how far it has made, without a gap, from where the reader is
  let ahead = 0;
  for (const i of order(b)) { if (!isDone(b, i)) break; ahead++; }
  return { id: b.id, title: b.title, stamp: RENDER_STAMP, total: b.chunks.length, done, readyFrom: b.startAt, readyTo: (b.startAt + ahead) % Math.max(1, b.chunks.length), aheadCount: ahead, running: b.running, error: b.error, note: b.note };
}

/* ---------- where the GPU work runs: a rented RunPod pod, started and deleted per run ---------- */
const pod = new PodRunner(
  { runpodctl: cfg.runpodctl, sshKey: cfg.podSshKey, gpus: cfg.podGpus, image: cfg.podImage, idleMinutes: 20, maxHours: cfg.podMaxHours },
  path.join(HOME, "pod.json"), log);
const POD_SETUP = path.join(import.meta.dirname, "pod_setup.sh");
const WORKER = path.join(import.meta.dirname, "voice_worker.py");
let podReady = false;
async function ensurePod() {
  if (podReady && pod.pod) return;
  await pod.ensure(LLAMA_PORT, fs.readFileSync(POD_SETUP, "utf8"), WORKER);
  podReady = true;
}

/* ---------- the director (llama-server on the pod, reached through the ssh tunnel) ---------- */
const LLAMA_PORT = cfg.port + 1;
async function startLlama() {
  // llama-server stays up beside the voice on the pod; here it's only the tunnel to check
  await ensurePod();
  for (let i = 0; i < 30; i++) {
    try { if ((await fetch(`http://127.0.0.1:${LLAMA_PORT}/health`)).ok) return; } catch { /* not yet */ }
    await sleep(2000);
  }
  podReady = false;
  throw new Error("can't reach the director on the pod");
}
async function chat(system: string, user: string, maxTokens: number, schema: object): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: maxTokens, temperature: 0.2, chat_template_kwargs: { enable_thinking: false },
      response_format: { type: "json_object", schema },
    }),
  });
  if (!r.ok) throw new Error(`director: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { choices: { message: { content: string } }[] }).choices[0].message.content;
}
/* ---------- who says what: Gemini reads that closely (the pod's model got 85-89% on a hand-checked
   stretch, Gemini 3.8 Flash 100%), about $2 a book. The key stays in this computer's environment. ---------- */
const SPEECH_MODEL = "gemini-3.8-flash";
const SPEECH_PRICE = { input: 0.75, output: 3.75 }; // $ per million tokens (src/cost.ts)
let geminiKey: string | undefined | null = null;
function geminiApiKey() {
  if (geminiKey !== null) return geminiKey;
  geminiKey = process.env.GEMINI_API_KEY?.trim() || undefined;
  if (!geminiKey && process.platform === "win32") {
    try { geminiKey = execFileSync("powershell", ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('GEMINI_API_KEY','User')"], { encoding: "utf8" }).trim() || undefined; } catch { /* none */ }
  }
  return geminiKey;
}
/** The chat the speech passes use: Gemini if there's a key (its cost noted on the book), else the pod's director. */
function speechChat(b: Book) {
  const key = geminiApiKey();
  if (!key) return chat;
  return async (system: string, user: string, _maxTokens: number, schema: object) => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${SPEECH_MODEL}:generateContent`, {
        method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0.2, thinkingConfig: { thinkingLevel: "low" } } }),
      });
      const j = (await r.json().catch(() => ({}))) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: Record<string, number>; error?: { message?: string } };
      if ((r.status === 429 || r.status >= 500) && attempt < 4) { await sleep(5000 * 2 ** attempt); continue; }
      if (!r.ok) throw new Error(`Gemini: ${j.error?.message ?? r.status}`);
      const u = j.usageMetadata ?? {};
      b.speechUsd = (b.speechUsd ?? 0) + ((u.promptTokenCount ?? 0) * SPEECH_PRICE.input + ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * SPEECH_PRICE.output) / 1e6;
      return j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    }
  };
}

const MARKS_SCHEMA = { type: "object", required: ["cast", "p"], properties: {
  cast: { type: "array", items: { type: "object", required: ["name", "voice"], properties: { name: { type: "string" }, voice: { type: "string" } } } },
  p: { type: "array", items: { type: "array", items: { type: "object", required: ["at", "speaker", "style", "level", "pace", "pause_after"], properties: {
    at: { type: "string" }, speaker: { type: "string" }, style: { type: "string" }, level: { type: "integer", minimum: 1, maximum: 5 },
    pace: { enum: ["slow", "normal", "fast"] }, pause_after: { enum: ["none", "beat", "long"] } } } } } } };
// How a character is described: rich enough for a voice designer (ElevenLabs) to get their age, accent and manner right
const VOICE_WORDS = "25 to 45 words fixing how they always sound. Always start with sex, a specific age true to the book (a mother of grown children is not young) and where they are from with their accent, in this form: \"Female, about forty-five, from southern England, refined English gentry accent.\" (or \"Male, about thirty, from Glasgow, working-class Glaswegian accent.\"); then their pitch, texture, temperament and how they talk";
// The shared director, plus what the desktop voice can also do: pace and pauses
const DESKTOP_DIRECTOR = (() => {
  const s = DIRECTOR.replace("8 to 15 words fixing how they always sound: gender, age, pitch, pace, accent, texture", VOICE_WORDS)
    .replace("Every passage's first change starts", `- "pace": "slow", "normal" or "fast". Fast for eager chatter and rising action; slow for weight, sleepiness, a line that must land.
- "pause_after": "none", "beat" (a short dramatic pause after this stretch) or "long" (let it sink in). Use beats sparingly, where a good reader would hold.
Catch irony, understatement and subtext: a dry line is played dry, not flat. <before> is the text just before these passages, for context only; don't mark it.
Every passage's first change starts`)
    .replace(`"style":"…","level":1}`, `"style":"…","level":1,"pace":"normal","pause_after":"none"}`);
  if (s === DIRECTOR || !s.includes(VOICE_WORDS) || !s.includes('"pause_after":"none"}')) throw new Error("the director's instructions changed shape; update DESKTOP_DIRECTOR");
  return s;
})();
const CASTING = `You cast an audiobook. Some people speak in the book but have no voice yet. For each name: if it is another name for someone already in the cast (a nickname, a surname, a title), give "same_as" with that cast name. Otherwise give "voice": ${VOICE_WORDS}. Base it on the passages; keep it believable. Reply with JSON only: {"people":[{"name":"…","same_as":"…"} or {"name":"…","voice":"…"}]}`;
const CASTING_SCHEMA = { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, same_as: { type: "string" }, voice: { type: "string" } } } } } };

interface Cast { people: Character[]; aliases: Record<string, string> }
const castFile = (b: Book) => path.join(dirOf(b.id), "cast.json");
const directionsFile = (b: Book) => path.join(dirOf(b.id), "directions.json");
/** A speaker's cast entry, through nicknames the casting call found. */
function who(cast: Cast, name: string) {
  const real = cast.aliases[name.toLowerCase()] ?? name;
  return findCharacter(cast.people, real);
}

const unquoted = new Map<string, boolean>(); // per book: speech written without quote marks
/** Direct paragraphs [from the list] that aren't directed yet; returns when all of them are. */
async function direct(b: Book, list: number[], stop: () => boolean) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
  const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
  const todo = list.filter((i) => !dirs[i]);
  if (!todo.length) return;
  await startLlama();
  for (let k = 0; k < todo.length && !stop();) {
    const batch: number[] = [];
    let chars = 0;
    while (k < todo.length && (batch.length === 0 || chars + b.chunks[todo[k]].text.length <= 1200) && (batch.length === 0 || todo[k] === batch[batch.length - 1] + 1)) {
      chars += b.chunks[todo[k]].text.length; batch.push(todo[k++]);
    }
    const passages = batch.map((i) => b.chunks[i].text);
    const req = directionRequest(b.title, "", passages, cast.people);
    // the paragraphs just before, so a scene's mood and who's talking carry over
    let before = "";
    for (let i = batch[0] - 1; i >= 0 && before.length < 2500; i--) before = b.chunks[i].text + "\n\n" + before;
    const text = before ? `${req.text.replace(/\n\n<passage n="1">/, `\n\n<before>\n${before.trim().slice(-2500)}\n</before>\n\n<passage n="1">`)}` : req.text;
    let marks, newCast: Character[];
    try {
      ({ marks, newCast } = parseDirections(await chat(DESKTOP_DIRECTOR, text, Math.round(req.maxTokens * 1.4) + 200, MARKS_SCHEMA), passages));
    } catch (e) { log("director failed, reading plainly:", e); marks = passages.map(() => []); newCast = []; }
    for (const c of newCast) if (!who(cast, c.name)) cast.people.push(c);
    // who says each line: asked quote by quote, with the conversation around it (the director often gets this wrong).
    // A book without quote marks has its spoken words found first, with who says them.
    const paras = b.chunks.map((c) => c.text);
    let said = new Map<string, string>();
    let spans: Map<number, Quote[]> | undefined;
    if (unquoted.get(b.id) ?? (unquoted.set(b.id, writesSpeechUnquoted(paras)), unquoted.get(b.id))) {
      spans = new Map();
      try { ({ spans, said } = await findSpeech(speechChat(b), { title: b.title, paras, from: batch[0], to: batch[batch.length - 1] + 1, cast: cast.people, log })); }
      catch (e) { log("speech finder failed, reading it as narration:", e); }
    } else {
      try {
        said = await attribute(speechChat(b), { title: b.title, paras, from: batch[0], to: batch[batch.length - 1] + 1, cast: cast.people,
          known: knownSpeakers(paras, dirs, batch[0] - 40, batch[0]), log });
      } catch (e) { log("speakers failed, keeping the director's:", e); }
    }
    // anyone who speaks without a voice gets one (or is matched to someone already cast) before a word is voiced
    const unknown = [...new Set([...said.values(), ...marks.flat().map((m) => m.speaker ?? "")].filter((s) => s && !/^narrat/i.test(s) && !who(cast, s)))];
    if (unknown.length) {
      try {
        const castText = cast.people.map((c) => `- ${c.name}: ${c.voice}`).join("\n") || "(nobody yet)";
        const j = JSON.parse(await chat(CASTING, `Book: ${b.title}\n\n<cast>\n${castText}\n</cast>\n\nNeed voices: ${unknown.join(", ")}\n\n${passages.join("\n\n")}`, 900, CASTING_SCHEMA)) as { people: { name: string; same_as?: string; voice?: string }[] };
        for (const p of j.people ?? []) {
          const same = p.same_as && who(cast, p.same_as);
          if (same) cast.aliases[p.name.toLowerCase()] = same.name;
          else if (p.voice && !who(cast, p.name)) cast.people.push({ name: p.name.trim().slice(0, 60), voice: p.voice.trim().slice(0, 400) });
        }
      } catch (e) { log("casting failed:", e); }
    }
    batch.forEach((i, n) => {
      const named = marks[n].map((m) => ({ ...m, speaker: m.speaker && !/^narrat/i.test(m.speaker) ? who(cast, m.speaker)?.name ?? "narrator" : "narrator" }));
      const directed = cutIntoStretches(b.chunks[i].text, named, cast.people);
      // narration is the narrator's and each quote its speaker's; if the speaker pass couldn't tell, the director's guess
      dirs[i] = speakerStretches(b.chunks[i].text, i, directed, new Map([...said].map(([k, v]) => [k, v === "narrator" ? v : who(cast, v)?.name ?? v])),
        (q, d) => (d.speaker !== "narrator" ? d.speaker : (log(`nobody found for ${q.text.slice(0, 50)}`), "narrator")),
        spans ? spans.get(i) ?? [] : undefined);
    });
    writeJson(directionsFile(b), dirs);
    writeJson(castFile(b), cast);
  }
}

/* ---------- the voice (voice_worker.py on the pod, talked to over ssh) ---------- */
let worker: { p: ChildProcess; next: number; waiting: Map<number, (r: WorkerReply) => void>; buf: string } | undefined;
interface WorkerReply { id: number; ok: boolean; error?: string; [k: string]: unknown }
async function startWorker() {
  if (worker) return;
  log("voice: loading");
  await ensurePod();
  const p = pod.spawnRemote("cd /workspace/br && { [ -d /opt/hf ] && export HF_HOME=/opt/hf; true; } && ALIVE_FILE=/workspace/br/alive PYTHONUNBUFFERED=1 python3 voice_worker.py");
  uploaded.clear();
  const w = { p, next: 1, waiting: new Map<number, (r: WorkerReply) => void>(), buf: "" };
  worker = w;
  p.stdout!.on("data", (d) => {
    w.buf += d;
    let i;
    while ((i = w.buf.indexOf("\n")) >= 0) {
      const line = w.buf.slice(0, i); w.buf = w.buf.slice(i + 1);
      if (!line.startsWith("{")) continue;
      const r = JSON.parse(line) as WorkerReply;
      w.waiting.get(r.id)?.(r); w.waiting.delete(r.id);
    }
  });
  p.on("exit", (code) => {
    if (worker === w) worker = undefined;
    for (const f of w.waiting.values()) f({ id: 0, ok: false, error: `the voice stopped (${code})` });
  });
  const r = await ask({ op: "ping" });
  if (!r.ok) throw new Error(r.error);
}
async function stopWorker() {
  if (!worker) return;
  const p = worker.p; worker = undefined;
  p.kill();
  await new Promise((ok) => (p.exitCode !== null ? ok(0) : p.once("exit", ok)));
  await sleep(1500);
}
const uploaded = new Set<string>(); // voice samples the pod's worker already has
function ask(msg: object): Promise<WorkerReply> {
  const w = worker;
  if (!w) return Promise.resolve({ id: 0, ok: false, error: "the voice isn't running" });
  const id = w.next++;
  return new Promise((ok) => { w.waiting.set(id, ok); w.p.stdin!.write(JSON.stringify({ ...msg, id }) + "\n"); });
}

/* ---------- character voices: a sample each, made once per book and kept ---------- */
const voicesDir = (b: Book) => path.join(dirOf(b.id), "voices");
const voiceFile = (b: Book, name: string) => path.join(voicesDir(b), `${name.replace(/[^\w.-]+/g, "_").toLowerCase()}.wav`);

let elevenKey: string | undefined | null = null; // null: not looked up yet
function elevenLabsKey() {
  if (elevenKey !== null) return elevenKey;
  elevenKey = process.env.ELEVENLABS_API_KEY?.trim() || undefined;
  // set as a Windows user variable after this window opened: read it from there (never logged)
  if (!elevenKey && process.platform === "win32") {
    try { elevenKey = execFileSync("powershell", ["-NoProfile", "-Command", "[Environment]::GetEnvironmentVariable('ELEVENLABS_API_KEY','User')"], { encoding: "utf8" }).trim() || undefined; } catch { /* none */ }
  }
  return elevenKey;
}
let elevenRefused = ""; // why ElevenLabs said no (e.g. needs a paid plan); then the narrator reads new characters for the rest of this run

const RECORDING = "Recorded close to a good studio microphone for an audiobook: clean, dry, full and natural sound, no reverb, no music, no radio, phone or vintage effect.";
// what every designed voice says in its sample: the same plain lines for everyone, so the choices can be
// compared side by side and nothing from the book is given away
const SAMPLE_TEXT = "Well, I suppose we shall have to see what happens. I can't say I mind very much either way, though I would rather know sooner than later. Is anyone else coming with us this afternoon, or is it only the two of us after all?";
class Blocked extends Error {}
let elevenBusyUntil = 0; // after "too many requests", ElevenLabs is left alone for a while (the book carries on)
/** ElevenLabs Voice Design: three takes on a description, saved as [dir]/<n>.mp3 after any already there.
 *  Returns the files (relative to HOME). Throws Blocked if it won't design this person (e.g. a child). */
async function designVoices(voice: string, dir: string): Promise<string[]> {
  const key = elevenLabsKey();
  if (!key) throw new Error("no ElevenLabs key");
  if (elevenRefused) throw new Error(`ElevenLabs: ${elevenRefused}`);
  if (Date.now() < elevenBusyUntil) throw new Error("ElevenLabs is busy (too many requests); try again in a few minutes");
  // Naming the book gets the prompt blocked ("doesn't follow our safety guidelines"), so the description goes alone
  // ...and every voice asks for the same recording, so the cast sounds like one studio
  const desc = `${voice.replace(/\.?\s*$/, "")}. ${RECORDING}`.slice(0, 1000);
  type Reply = { previews?: { audio_base_64: string }[]; detail?: { message?: string; status?: string; code?: string } | string };
  let r: Response | undefined, j: Reply = {};
  // "too many requests": wait and ask again (ElevenLabs allows only a few designs at once)
  // (kept under a minute in all: the phone's picker waits on this)
  for (let attempt = 0; attempt < 4; attempt++) {
    r = await fetch("https://api.elevenlabs.io/v1/text-to-voice/design", {
      method: "POST", headers: { "xi-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ voice_description: desc, text: SAMPLE_TEXT, model_id: "eleven_multilingual_ttv_v2" }),
    });
    j = (await r.json().catch(() => ({}))) as Reply;
    if (r.status !== 429 || attempt === 3) break;
    const d = typeof j.detail === "object" ? j.detail : undefined;
    log(`ElevenLabs: too many requests (${d?.status ?? ""}: ${d?.message ?? j.detail ?? ""}), trying again in ${5 * 2 ** attempt} s`);
    await sleep(5000 * 2 ** attempt);
  }
  if (r!.status === 429) { elevenBusyUntil = Date.now() + 10 * 60e3; throw new Error("ElevenLabs is busy (too many requests); try again in a few minutes"); }
  if (!r!.ok || !j.previews?.length) {
    const d = typeof j.detail === "object" ? j.detail : undefined;
    const why = typeof j.detail === "string" ? j.detail : d?.message ?? `HTTP ${r!.status}`;
    // the account can't do it (no key, no paid plan, out of credits): stop asking for the rest of this run
    if (r!.status === 401 || r!.status === 402 || (r!.status === 403 && d?.status !== "blocked_generation")) elevenRefused = why;
    throw d?.status === "blocked_generation" ? new Blocked(`ElevenLabs: ${why}`) : new Error(`ElevenLabs: ${why}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  let n = fs.readdirSync(dir).filter((f) => /^\d+\.mp3$/.test(f)).length;
  return j.previews.map((p) => {
    const f = path.join(dir, `${++n}.mp3`);
    fs.writeFileSync(f, Buffer.from(p.audio_base_64, "base64"));
    return path.relative(HOME, f).replace(/\\/g, "/");
  });
}

/** Stock voices: a few general young-adult voices, made once and shared by every book, for characters
 *  ElevenLabs won't design. Not based on any character; offered by sex. */
const STOCK: Record<"female" | "male", string[]> = {
  female: [
    "Female, about twenty, from southern England, educated English accent. Light, bright and youthful voice, quick and lively.",
    "Female, about twenty, from the English Midlands, soft regional accent. Gentle, slightly breathy young voice, a little shy.",
    "Female, about twenty, from London, clear modern English accent. Bold, energetic young voice, laughs easily.",
  ],
  male: [
    "Male, about twenty, from southern England, educated English accent. Light, clear young voice, earnest and quick.",
    "Male, about twenty, from northern England, warm regional accent. Friendly, easygoing young voice.",
    "Male, about twenty, from London, clear modern English accent. Lively, cheeky young voice, quick to joke.",
  ],
};
/** The stock voices for a character's sex (made on first use), relative to HOME. */
async function stockVoices(c: Character) {
  const sex = /^\W*male\b/i.test(c.voice) ? "male" : "female";
  const dir = path.join(HOME, "voices", "stock");
  fs.mkdirSync(dir, { recursive: true });
  const out: string[] = [];
  for (let n = 0; n < STOCK[sex].length; n++) {
    const wav = path.join(dir, `${sex}-${n + 1}.wav`);
    if (!fs.existsSync(wav)) {
      if (out.length && Date.now() < elevenBusyUntil) continue; // can't make more now: offer the ones there are
      const tmp = path.join(dir, `tmp-${sex}-${n + 1}`);
      let first: string;
      try { [first] = await designVoices(STOCK[sex][n], tmp); }
      catch (e) { if (out.length) { log(`stock voice ${sex}-${n + 1}:`, e instanceof Error ? e.message : e); continue; } throw e; }
      await run(cfg.ffmpeg, ["-y", "-loglevel", "error", "-i", path.join(HOME, first), "-ar", "24000", "-ac", "1", wav]);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    out.push(path.relative(HOME, wav).replace(/\\/g, "/"));
  }
  return out;
}

/* Each character's choices of voice (what the phone's cast picker shows) and which one is theirs. */
interface Choices { files: string[]; picked: number }
const choicesFile = (b: Book) => path.join(voicesDir(b), "choices.json");
const slug = (name: string) => name.replace(/[^\w.-]+/g, "_").toLowerCase();
const choicesDir = (b: Book, name: string) => path.join(voicesDir(b), "choices", slug(name));
/** Make choice [n] the character's voice: the sample the voice copies, and the record of it. */
async function pickVoice(b: Book, name: string, n: number) {
  const all = readJson<Record<string, Choices>>(choicesFile(b), {});
  const ch = all[name];
  if (!ch || !(n >= 0 && n < ch.files.length)) throw new Error("no such voice");
  const src = path.join(HOME, ch.files[n]), out = voiceFile(b, name);
  fs.mkdirSync(voicesDir(b), { recursive: true });
  if (src.endsWith(".mp3")) await run(cfg.ffmpeg, ["-y", "-loglevel", "error", "-i", src, "-ar", "24000", "-ac", "1", out]);
  else fs.copyFileSync(src, out);
  uploaded.delete(`voices/${b.id.replace(/[^\w.-]/g, "_")}/${path.basename(out)}`); // the pod's copy is stale
  ch.picked = n;
  writeJson(choicesFile(b), all);
}
/** Three more choices for a character: designed, or (if ElevenLabs won't, as for children) the stock voices. */
async function moreVoices(b: Book, c: Character): Promise<string | undefined> {
  const all = readJson<Record<string, Choices>>(choicesFile(b), {});
  const ch = all[c.name] ?? { files: [], picked: -1 };
  let note: string | undefined;
  try { ch.files.push(...await designVoices(c.voice, choicesDir(b, c.name))); }
  catch (e) {
    if (!(e instanceof Blocked)) throw e;
    const stock = (await stockVoices(c)).filter((f) => !ch.files.includes(f));
    if (!stock.length) throw new Error("ElevenLabs won't design this voice (it refuses anyone under 18), and every stock voice is already here");
    ch.files.push(...stock);
    note = "ElevenLabs won't design this voice (it refuses anyone under 18), so these are stock voices";
  }
  all[c.name] = ch;
  writeJson(choicesFile(b), all);
  return note;
}

/** Make sure everyone who speaks in [stretches] has a voice: three designed, the first picked (the phone can change it). */
const voiceTried = new Map<string, number>(); // book:character -> when a voice was last asked for
async function ensureVoices(b: Book, cast: Cast, stretches: Stretch[]) {
  fs.mkdirSync(voicesDir(b), { recursive: true });
  const names = [...new Set(stretches.map((s) => s.speaker).filter((s) => s !== "narrator"))];
  for (const name of names) {
    const c = who(cast, name);
    if (!c || fs.existsSync(voiceFile(b, c.name))) continue;
    if (Date.now() - (voiceTried.get(`${b.id}:${c.name}`) ?? 0) < 30 * 60e3) continue;
    voiceTried.set(`${b.id}:${c.name}`, Date.now());
    try {
      await moreVoices(b, c);
      // stock voices: one no other character in this book has yet
      const all = readJson<Record<string, Choices>>(choicesFile(b), {});
      const taken = new Set(Object.entries(all).filter(([k]) => k !== c.name).map(([, v]) => v.files[v.picked]));
      const n = Math.max(0, all[c.name].files.findIndex((f) => !taken.has(f)));
      await pickVoice(b, c.name, n);
      log(`voice for ${c.name}: ${all[c.name].files[n]}`);
      // lines of theirs already made while they had no voice (the narrator read them): made again
      const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
      let redo = 0;
      for (const [i, st] of Object.entries(dirs)) if (st.some((x) => x.speaker === c.name) && isDone(b, Number(i))) { fs.rmSync(clipFile(b, Number(i)), { force: true }); redo++; }
      if (redo) log(`${b.title}: ${redo} paragraphs with ${c.name} to make again in their voice`);
      continue;
    } catch (e) { log(`voice for ${c.name}:`, e instanceof Error ? e.message : e); }
    // no sample: the narrator reads their lines (better than stopping the book)
    b.note = `Some characters have no voice of their own${elevenRefused ? ` (ElevenLabs: ${elevenRefused})` : ""}; the narrator reads their lines`;
    log(`voice for ${c.name}: none; the narrator reads them`);
  }
}

/** How strongly a stretch is performed: the director's level (1 to 5) turns Chatterbox's dials.
 *  Kept a little calm: higher settings sent statements up at the end, like questions (picked by ear). */
const DIALS: Record<number, { exaggeration: number; cfg: number }> = {
  1: { exaggeration: 0.5, cfg: 0.5 }, 2: { exaggeration: 0.5, cfg: 0.47 }, 3: { exaggeration: 0.55, cfg: 0.45 },
  4: { exaggeration: 0.65, cfg: 0.4 }, 5: { exaggeration: 0.7, cfg: 0.35 }, // past 0.8 it crackles
};
const TEMPO = { slow: 0.92, normal: 1, fast: 1.08 } as const;
const PAUSE = { none: 0, beat: 500, long: 1100 } as const;

/** The quiet before paragraph [i]. A new paragraph in a conversation is a change of speaker, not of
 *  subject: a turn gets a short gap and a line beside narration a little more. Headings, scene and
 *  chapter breaks keep the phone's longer pauses. (The phone can only tell speech by quote marks.) */
const TURN_MS = 120, ASIDE_MS = 350, PARAGRAPH_MS = 650;
function pauseBefore(b: Book, dirs: Record<number, Stretch[]>, i: number) {
  const base = b.chunks[i].pause;
  if (base > PARAGRAPH_MS || !dirs[i - 1]) return base;
  const spoken = (k: number) => dirs[k].some((s) => s.said);
  const a = spoken(i - 1), c = spoken(i);
  return a && c ? Math.min(base, TURN_MS) : a || c ? Math.min(base, ASIDE_MS) : base;
}

/** Voice paragraphs [list] (already directed), a few at a time, in order. */
async function voice(b: Book, list: number[], stop: () => boolean) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
  const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
  const todo = list.filter((i) => !isDone(b, i) && dirs[i]);
  if (!todo.length) return;
  await startWorker();
  await ensureVoices(b, cast, todo.flatMap((i) => dirs[i]));
  fs.mkdirSync(path.join(dirOf(b.id), "clips"), { recursive: true });
  const refOf = (s: Stretch) => {
    const c = s.speaker === "narrator" ? undefined : who(cast, s.speaker);
    const f = c && voiceFile(b, c.name);
    return f && fs.existsSync(f) ? f : cfg.narratorVoice;
  };
  for (let k = 0; k < todo.length && !stop();) {
    const group: number[] = [];
    let stretches = 0;
    while (k < todo.length && (group.length === 0 || stretches + dirs[todo[k]].length <= 14)) { stretches += dirs[todo[k]].length; group.push(todo[k++]); }
    const out = path.join(dirOf(b.id), "work");
    fs.mkdirSync(out, { recursive: true });
    const items = group.flatMap((i) => dirs[i].map((s, n) => ({
      text: s.text, ref: refOf(s), ...DIALS[Math.min(5, Math.max(1, s.level ?? 1))], out: path.join(out, `${i}-${n}.wav`),
    })));
    // the pod has its own copy of each voice sample; lines come back inside the reply
    for (const ref of new Set(items.map((x) => x.ref))) {
      const remote = `voices/${b.id.replace(/[^\w.-]/g, "_")}/${path.basename(ref)}`;
      if (!uploaded.has(remote)) {
        const u = await ask({ op: "put", path: remote, data: fs.readFileSync(ref).toString("base64") });
        if (!u.ok) throw new Error(u.error);
        uploaded.add(remote);
      }
    }
    const r = await ask({ op: "lines", items: items.map((x, k) => ({ ...x, ref: `voices/${b.id.replace(/[^\w.-]/g, "_")}/${path.basename(x.ref)}`, out: `work/${k}.wav` })) });
    if (!r.ok) throw new Error(r.error);
    if (stop()) return; // a voice was changed meanwhile (or paused): these lines are made again
    (r.audio as string[]).forEach((a, k) => fs.writeFileSync(items[k].out, Buffer.from(a, "base64")));
    for (const i of group) {
      const parts = dirs[i].map((s, n) => ({ file: path.join(out, `${i}-${n}.wav`), tempo: TEMPO[s.pace ?? "normal"], pauseAfter: PAUSE[s.pause ?? "none"] }));
      // a pause the director asked for after a paragraph's last stretch goes before the next paragraph
      const prev = dirs[i - 1]?.[dirs[i - 1].length - 1];
      await joinAndEncode(parts, pauseBefore(b, dirs, i) + PAUSE[prev?.pause ?? "none"], clipFile(b, i));
      parts.forEach((p) => fs.rmSync(p.file, { force: true }));
    }
    const p = progress(b);
    log(`${b.title}: paragraphs ${group[0]}–${group[group.length - 1]} ready (${p.done} of ${p.total})`);
  }
}

const run = (cmd: string, args: string[]) => new Promise<void>((ok, fail) => {
  const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr!.on("data", (d) => (err += d));
  p.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`${path.basename(cmd)}: ${err}`))));
});

/** One paragraph's stretches joined (a breath between, plus any pause the director asked for), each at
 *  its pace, the pause before the paragraph added, as AAC. */
/** A stretch's loudness (integrated LUFS), so every voice can be brought to the same level. */
function loudness(file: string): Promise<number | undefined> {
  return new Promise((ok) => {
    const p = spawn(cfg.ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=framelog=quiet", "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    p.on("exit", () => { const m = /I:\s+(-?[\d.]+) LUFS/.exec(err.slice(err.lastIndexOf("Summary"))); ok(m && Number(m[1]) > -70 ? Number(m[1]) : undefined); });
    p.on("error", () => ok(undefined));
  });
}
const TARGET_LUFS = -18;

async function joinAndEncode(parts: { file: string; tempo: number; pauseAfter: number }[], pauseMs: number, out: string): Promise<void> {
  // edges trimmed of the voice's own loose quiet; each stretch brought to one loudness (voices differ by several dB);
  // then our pause in front and a breath between stretches, and a limiter so nothing clips
  const inputs = parts.flatMap((p) => ["-i", p.file]);
  const gains = await Promise.all(parts.map(async (p) => { const l = await loudness(p.file); return l === undefined ? 0 : Math.max(-12, Math.min(12, TARGET_LUFS - l)); }));
  const trim = "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.04,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.12,areverse";
  const chains = parts.map((p, n) => `[${n}:a]aresample=24000,${trim},volume=${gains[n].toFixed(1)}dB${p.tempo !== 1 ? `,atempo=${p.tempo}` : ""}${n ? `,adelay=${150 + parts[n - 1].pauseAfter}` : ""}[p${n}]`);
  const filter = `${chains.join(";")};${parts.map((_, n) => `[p${n}]`).join("")}concat=n=${parts.length}:v=0:a=1,alimiter=limit=0.84:level=false,adelay=${Math.max(0, Math.round(pauseMs))}[a]`;
  return new Promise((ok, fail) => {
    const tmp = out + ".tmp.m4a";
    const p = spawn(cfg.ffmpeg, ["-y", "-loglevel", "error", ...inputs, "-filter_complex", filter, "-map", "[a]", "-c:a", "aac", "-b:a", "64k", "-ac", "1", tmp], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    p.on("exit", (code) => (code === 0 ? (fs.renameSync(tmp, out), ok()) : fail(new Error(`ffmpeg: ${err}`))));
  });
}

/* ---------- the work loop: one book at a time, director then voice, a stretch of the book at a time ---------- */
let busy = false;
async function work() {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      const b = [...books.values()].find((x) => x.running && order(x).some((i) => !isDone(x, i)));
      if (!b) break;
      const v = b.version;
      const stop = () => !b.running || b.version !== v;
      lastPodBook = b;
      try {
        // the first stretch is short, so listening can start soon; after that, about an hour of reading at a go
        const pending = order(b).filter((i) => !isDone(b, i));
        const firstRun = pending.length === b.chunks.length;
        let chars = 0;
        const window: number[] = [];
        for (const i of pending) { window.push(i); chars += b.chunks[i].text.length; if (chars >= (firstRun ? 4000 : 50_000)) break; }
        log(`${b.title}: directing paragraphs ${window[0]}–${window[window.length - 1]} (${window.length})`);
        await direct(b, window, stop);
        if (stop()) continue;
        log(`${b.title}: voicing them`);
        await voice(b, window, stop);
        b.error = undefined;
        failures.delete(b.id);
      } catch (e) {
        log("work failed:", e);
        b.error = e instanceof Error ? e.message : String(e);
        await stopWorker();
        await releasePod(b);
        // keeps failing: stop, so a broken setup can't rent pod after pod
        const n = (failures.get(b.id) ?? 0) + 1;
        failures.set(b.id, n);
        if (n >= 3) { b.running = false; b.error = `Stopped after ${n} failures in a row: ${b.error}`; failures.delete(b.id); }
        saveBook(b);
        await sleep(30_000); // a hiccup: wait, then carry on where it stopped
      }
    }
  } finally {
    await stopWorker();
    await releasePod(lastPodBook);
    busy = false;
  }
}
const failures = new Map<string, number>();
let lastPodBook: Book | undefined;
/** Delete the pod and note what it cost against the book it worked on. */
async function releasePod(b?: Book) {
  podReady = false;
  const usd = await pod.release();
  if (b && usd > 0) { b.podUsd = (b.podUsd ?? 0) + usd; b.note = `RunPod so far: about $${b.podUsd.toFixed(2)}${b.speechUsd ? `, Gemini about $${b.speechUsd.toFixed(2)}` : ""}`; saveBook(b); }
}
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/* ---------- HTTP ---------- */
const json = (res: http.ServerResponse, status: number, v: unknown, h: Record<string, string> = {}) => {
  res.writeHead(status, { ...h, "content-type": "application/json" }); res.end(JSON.stringify(v));
};
function body(req: http.IncomingMessage, limit = 50e6): Promise<string> {
  return new Promise((ok, fail) => {
    let s = "";
    req.on("data", (c) => { s += c; if (s.length > limit) { fail(new Error("too big")); req.destroy(); } });
    req.on("end", () => ok(s));
  });
}
const sameToken = (t: string) => t.length === cfg.token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(cfg.token));

http.createServer(async (req, res) => {
  const origin = req.headers.origin ?? "";
  const cors: Record<string, string> = cfg.origins.includes(origin)
    ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, x-desktop-token", "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS", vary: "origin" }
    : {};
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  // Pairing page: open this server's address on the phone to copy the address and code into the app.
  // Only reachable on your own Tailscale network (and this computer); other sites can't read it.
  if (req.method === "GET" && (req.url === "/" || req.url === "/pair")) {
    const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
    const addr = host.endsWith(".ts.net") ? `https://${host}` : `http://${host}`;
    const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
    const row = (label: string, v: string) => `<p>${label}</p><div class="v">${esc(v)}</div><button onclick="navigator.clipboard.writeText('${esc(v)}').then(()=>this.textContent='Copied')">Copy</button>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" });
    return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Book Reader desktop</title>
<style>body{font:17px -apple-system,system-ui,sans-serif;margin:24px;max-width:520px}.v{font:15px ui-monospace,monospace;word-break:break-all;background:#f2f0ea;padding:10px;border-radius:8px}button{margin:8px 0 18px;padding:10px 16px;font-size:16px;border-radius:8px;border:1px solid #bbb;background:#fff}p{margin:14px 0 6px;color:#555}</style>
<h2>Book Reader desktop</h2><p>In the app: Settings → Desktop audiobooks. Paste these, then Save.</p>
${row("Desktop address", addr)}${row("Desktop code", cfg.token)}`);
  }
  if (!sameToken(String(req.headers["x-desktop-token"] ?? ""))) return json(res, 401, { error: "wrong desktop code" }, cors);
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "status") return json(res, 200, { ok: true, stamp: RENDER_STAMP, books: [...books.values()].map(progress) }, cors);
    // the phone's own log, kept here beside server.log so problems can be read in one place
    if (parts[0] === "log" && req.method === "POST") {
      const j = JSON.parse(await body(req, 1e6)) as { build?: string; entries?: { t: number; level: string; msg: string }[] };
      const lines = (j.entries ?? []).slice(-300).map((e) => `${new Date(e.t).toISOString().slice(5, 19)} phone ${String(j.build ?? "").slice(0, 20)} ${String(e.level).slice(0, 5)}: ${String(e.msg).slice(0, 2000).replace(/\n/g, "\n    ")}`);
      if (lines.length) fs.appendFileSync(path.join(HOME, "phone.log"), lines.join("\n") + "\n");
      return json(res, 200, { ok: true }, cors);
    }
    if (parts[0] !== "books" || !parts[1]) return json(res, 404, { error: "not found" }, cors);
    const id = decodeURIComponent(parts[1]);
    let b = books.get(id);
    if (req.method === "PUT" && parts.length === 2) {
      const j = JSON.parse(await body(req)) as { title: string; chunks: Chunk[]; startAt?: number; run?: boolean };
      if (!Array.isArray(j.chunks) || !j.chunks.length) return json(res, 400, { error: "no paragraphs" }, cors);
      const chunks = j.chunks.map((c) => ({ text: String(c.text), pause: Number(c.pause) || 0 }));
      const sameText = b && JSON.stringify(b.chunks.map((c) => c.text)) === JSON.stringify(chunks.map((c) => c.text));
      if (b && sameText && JSON.stringify(b.chunks) !== JSON.stringify(chunks)) {
        // only the pauses changed (a newer phone): keep the work, use its pauses from here on
        b.chunks = chunks;
      } else if (!b || !sameText) {
        // the book's text changed: start over, but keep the characters' voices (they cost ElevenLabs designs)
        if (b) for (const f of fs.readdirSync(dirOf(id))) if (f !== "voices") fs.rmSync(path.join(dirOf(id), f), { recursive: true, force: true });
        b = { id, title: String(j.title ?? ""), chunks, startAt: 0, running: false, version: (b?.version ?? 0) + 1, stamp: RENDER_STAMP };
        books.set(id, b);
      }
      b.startAt = Math.min(b.chunks.length - 1, Math.max(0, Number(j.startAt) || 0));
      if (j.run !== undefined) { b.running = !!j.run; b.error = undefined; }
      saveBook(b);
      void work();
      return json(res, 200, progress(b), cors);
    }
    if (!b) return json(res, 404, { error: "this book isn't on the desktop" }, cors);
    if (req.method === "GET" && parts.length === 2) return json(res, 200, progress(b), cors);
    if (req.method === "POST" && (parts[2] === "start" || parts[2] === "pause")) {
      b.running = parts[2] === "start"; b.error = undefined; saveBook(b); void work();
      return json(res, 200, progress(b), cors);
    }
    if (req.method === "DELETE" && parts.length === 2) {
      b.running = false; b.version++; books.delete(id);
      fs.rmSync(dirOf(id), { recursive: true, force: true });
      return json(res, 200, { ok: true }, cors);
    }
    // the cast picker: every character who speaks, their choices of voice, and which is theirs
    if (parts[2] === "cast") {
      const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
      const lines = new Map<string, number>();
      for (const st of Object.values(readJson<Record<number, Stretch[]>>(directionsFile(b), {})))
        for (const s of st) if (s.said && s.speaker !== "narrator") lines.set(s.speaker, (lines.get(s.speaker) ?? 0) + 1);
      const all = readJson<Record<string, Choices>>(choicesFile(b), {});
      const person = (c: Character) => {
        // a voice made before choices were kept: it is their only choice so far
        if (!all[c.name] && fs.existsSync(voiceFile(b, c.name))) {
          const kept = path.join(choicesDir(b, c.name), "0.wav");
          fs.mkdirSync(path.dirname(kept), { recursive: true });
          fs.copyFileSync(voiceFile(b, c.name), kept);
          all[c.name] = { files: [path.relative(HOME, kept).replace(/\\/g, "/")], picked: 0 };
          writeJson(choicesFile(b), all);
        }
        const ch = all[c.name];
        return { name: c.name, lines: lines.get(c.name) ?? 0, choices: ch?.files.length ?? 0, picked: ch?.picked ?? -1 };
      };
      if (req.method === "GET" && parts.length === 3) {
        const people = cast.people.filter((c) => lines.has(c.name) || all[c.name]).map(person).sort((x, y) => y.lines - x.lines);
        return json(res, 200, { people }, cors);
      }
      const c = parts[3] ? who(cast, decodeURIComponent(parts[3])) : undefined;
      if (!c) return json(res, 404, { error: "nobody by that name" }, cors);
      if (req.method === "GET" && parts[4] !== undefined) {
        const f = all[c.name]?.files[Number(parts[4])];
        if (!f || !fs.existsSync(path.join(HOME, f))) return json(res, 404, { error: "no such voice" }, cors);
        const data = fs.readFileSync(path.join(HOME, f));
        res.writeHead(200, { ...cors, "content-type": f.endsWith(".mp3") ? "audio/mpeg" : "audio/wav", "content-length": String(data.length) });
        return res.end(data);
      }
      if (req.method === "POST" && parts[4] === "more") {
        const note = await moreVoices(b, c);
        return json(res, 200, { person: person(c), note }, cors);
      }
      if (req.method === "POST" && parts[4] === "pick" && parts[5] !== undefined) {
        await pickVoice(b, c.name, Number(parts[5]));
        // their lines are made again in the new voice (work under way is dropped and picked up again)
        const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
        let redo = 0;
        for (const [i, st] of Object.entries(dirs)) if (st.some((s) => s.speaker === c.name) && isDone(b, Number(i))) { fs.rmSync(clipFile(b, Number(i)), { force: true }); redo++; }
        log(`${b.title}: ${c.name} now has voice ${Number(parts[5]) + 1}; ${redo} paragraphs to make again`);
        if (redo) { b.version++; b.running = true; b.error = undefined; saveBook(b); void work(); }
        return json(res, 200, { person: person(c), redo }, cors);
      }
      return json(res, 404, { error: "not found" }, cors);
    }
    if (req.method === "GET" && parts[2] === "clip" && parts[3]) {
      const i = Number(parts[3]);
      if (!(i >= 0 && i < b.chunks.length)) return json(res, 404, { error: "no such paragraph" }, cors);
      if (!isDone(b, i)) return json(res, 202, { ready: false, ...progress(b) }, cors);
      const data = fs.readFileSync(clipFile(b, i));
      res.writeHead(200, { ...cors, "content-type": "audio/mp4", "content-length": String(data.length), "x-render": RENDER_STAMP });
      return res.end(data);
    }
    return json(res, 404, { error: "not found" }, cors);
  } catch (e) {
    return json(res, 500, { error: e instanceof Error ? e.message : String(e) }, cors);
  }
}).listen(cfg.port, "127.0.0.1", () => {
  log(`book-reader desktop on http://127.0.0.1:${cfg.port}`);
  log(`desktop code for the phone's Settings is in ${CONFIG} ("token")`);
  log("GPU work runs on RunPod");
  // a pod left running by a server that stopped mid-book is deleted before anything new starts
  void pod.cleanUpLeftover().then(() => work());
});
