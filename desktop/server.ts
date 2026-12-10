// The audiobook maker's hub. The phone sends a book's paragraphs; this rents a RunPod GPU pod
// (pod.ts) and works through them there: the director (llama.cpp), who says each line (speakers.ts)
// and the voice (Chatterbox, in voice_worker.py). Nothing heavy runs on this computer. The phone
// streams the finished paragraphs back as they're made. A new character's description goes to
// Gemini once, to get their voice sample (a built-in Gemini voice performing their description; key in the
// GEMINI_API_KEY user variable; without it the narrator reads that character's lines).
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
import { attribute, findSpeech, knownSpeakers, quotesIn, ServiceStopped, speakerStretches, writesSpeechUnquoted, type Quote } from "./speakers.ts";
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
  sample?: number;           // a try first: only this many characters of text from where the reader is, then it pauses
  podUsd?: number;           // what RunPod pods have cost for this book, roughly
  speechUsd?: number;        // what Gemini has cost for finding who says what
  castFound?: boolean;       // the whole book was read for its cast before starting (so voices can be picked first)
  castLines?: Record<string, number>; // roughly how often each of them speaks, from that reading
  castAbout?: Record<string, string>; // who each is when first met, in a few words that give nothing away
  setting?: string;          // where and when the story takes place and how its people talk (so accents follow the book)
  castVersion?: number;      // how it was read for its cast (CAST_VERSION): an older reading is done again
  /** Someone whose voice changes partway (a child who grows up): from paragraph [from] on, their lines are the cast
   *  entry [name] (e.g. "Pip (grown)"), with its own voice. Keyed by their first name in the cast; sorted by [from]. */
  castStages?: Record<string, { name: string; from: number }[]>;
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
/** What's to be made now: the book from where the reader is, or for a sample only its first stretch. */
function wanted(b: Book) {
  const all = order(b);
  if (!b.sample) return all;
  let chars = 0, n = 0;
  while (n < all.length && chars < b.sample) chars += b.chunks[all[n++]].text.length;
  return all.slice(0, n);
}
const SAMPLE_CHARS = 9000; // about 10 minutes heard
/** What the desktop is doing for a book right now, for the phone's progress bar (not saved): reading the book
 *  for its characters, renting a GPU, working out how each line is performed, or making the audio. done/total
 *  count paragraphs in the stretch being worked on; since is when the step began (for the ones with no count). */
interface Stage { step: "cast" | "gpu" | "direct" | "voice"; done: number; total: number; since: number }
const stages = new Map<string, Stage>();
const setStage = (b: Book, step: Stage["step"], total = 0) => stages.set(b.id, { step, done: 0, total, since: Date.now() });
const stageDone = (b: Book, done: number) => { const st = stages.get(b.id); if (st) st.done = done; };
/* When listening can start: how fast audio is being made (characters of text a minute, over the last while) against
 * how fast it's heard (about 150 words, 900 characters, a minute). Faster than listening: a couple of minutes ahead
 * is enough. Slower: enough ahead that listening from here to the end never catches up with it. */
const LISTEN_CPM = 900, BUFFER_CHARS = 2 * LISTEN_CPM;
const madeSamples = new Map<string, { t: number; chars: number }[]>(); // per book: characters made by then
const madeChars = (b: Book) => b.chunks.reduce((n, c, i) => n + (isDone(b, i) ? c.text.length : 0), 0);
setInterval(() => {
  for (const b of books.values()) {
    if (!b.running) { madeSamples.delete(b.id); continue; }
    const list = madeSamples.get(b.id) ?? [];
    list.push({ t: Date.now(), chars: madeChars(b) });
    while (list.length > 2 && Date.now() - list[0].t > 20 * 60e3) list.shift();
    madeSamples.set(b.id, list);
  }
}, 30e3).unref();
/** Characters made a minute lately, once there's a few minutes of it making audio (not renting or setting up). */
function makeRate(b: Book) {
  const list = madeSamples.get(b.id) ?? [];
  // from just before audio started coming (renting and setting up aren't making speed)
  const first = list.find((x, k) => list[k + 1] && list[k + 1].chars > x.chars), last = list.at(-1);
  if (!first || !last || last.t - first.t < 3 * 60e3 || last.chars <= first.chars) return undefined;
  return (last.chars - first.chars) / ((last.t - first.t) / 60e3);
}

function progress(b: Book) {
  const done = b.chunks.reduce((n, _, i) => n + (isDone(b, i) ? 1 : 0), 0);
  // how far it has made, without a gap, from where the reader is
  let ahead = 0, aheadChars = 0;
  for (const i of order(b)) { if (!isDone(b, i)) break; ahead++; aheadChars += b.chunks[i].text.length; }
  const totalChars = Math.max(1, b.chunks.reduce((n, c) => n + c.text.length, 0)), made = madeChars(b);
  const rate = makeRate(b);
  // characters ahead of the reader needed to listen without waiting (undefined: not known yet)
  let need: number | undefined;
  if (made >= totalChars) need = 0;
  else if (rate) need = BUFFER_CHARS + (rate >= LISTEN_CPM ? 0 : (totalChars - made) * (1 - rate / LISTEN_CPM));
  const listen = need === undefined ? undefined : {
    ready: aheadChars >= need,
    at: Math.min(1, (made + Math.max(0, need - aheadChars)) / totalChars), // the book made by when it can start
    inMin: rate && aheadChars < need ? Math.ceil((need - aheadChars) / rate) : 0,
  };
  return { id: b.id, title: b.title, stamp: RENDER_STAMP, total: b.chunks.length, done, made: made / totalChars, listen,
    readyFrom: b.startAt, readyTo: (b.startAt + ahead) % Math.max(1, b.chunks.length), aheadCount: ahead, running: b.running, error: b.error, note: b.note, sample: !!b.sample, stage: b.running || stages.get(b.id)?.step === "cast" ? stages.get(b.id) : undefined };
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
      if (r.status >= 400 && r.status < 500 && r.status !== 429) throw new ServiceStopped(`Gemini on this computer: ${j.error?.message ?? r.status}`);
      if (!r.ok) throw new Error(`Gemini: ${j.error?.message ?? r.status}`);
      const u = j.usageMetadata ?? {};
      b.speechUsd = (b.speechUsd ?? 0) + ((u.promptTokenCount ?? 0) * SPEECH_PRICE.input + ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * SPEECH_PRICE.output) / 1e6;
      return j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    }
  };
}

/** One tiny question to Gemini before a GPU is rented: throws ServiceStopped if it won't answer. Remembered for 10 minutes. */
let speechOkAt = 0;
async function speechReady() {
  if (!geminiApiKey() || Date.now() - speechOkAt < 10 * 60e3) return;
  const probe: Book = { speechUsd: 0 } as Book;
  await speechChat(probe)("Reply with JSON only.", 'Reply {"ok":true}', 20, { type: "object", properties: { ok: { type: "boolean" } } });
  speechOkAt = Date.now();
}

const MARKS_SCHEMA = { type: "object", required: ["cast", "p"], properties: {
  cast: { type: "array", items: { type: "object", required: ["name", "voice"], properties: { name: { type: "string" }, voice: { type: "string" } } } },
  p: { type: "array", items: { type: "array", items: { type: "object", required: ["at", "speaker", "style", "level", "pace", "pause_after"], properties: {
    at: { type: "string" }, speaker: { type: "string" }, style: { type: "string" }, level: { type: "integer", minimum: 1, maximum: 5 },
    pace: { enum: ["slow", "normal", "fast"] }, pause_after: { enum: ["none", "beat", "long"] } } } } } } };
// How a character is described: rich enough for a voice (Gemini) to get their age, accent and manner right
const VOICE_WORDS = "25 to 45 words fixing how they always sound. Always start with sex, a specific age true to the book (a mother of grown children is not young) and where they are from with their accent. Where they're from is what the book says; if it doesn't say, they're from where the story is set (a family in a story set in Ohio is American; never make someone British, or anything else, without the book saying so). In this form: \"Female, about forty-five, from Ohio, warm Midwestern American accent.\" (or \"Male, about thirty, from Glasgow, working-class Glaswegian accent.\"); then their pitch, texture, temperament and how they talk";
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
const STAGE_WORDS = `"stages": only for someone whose voice must change partway through the book because they change (a child who grows up, someone who ages decades, a voice ruined by illness); everyone else gets []. For each later stage give "label" (one or two words for it, e.g. "grown", "old"), "from" (8 to 15 words copied exactly from the book, from the paragraph where they first speak at that stage), "lines" (roughly how many times they speak at that stage), "about" (6 to 12 words, giving away as little as possible, e.g. "Pip, older") and "voice" (as above, true to that stage). Their own "voice" and "about" are for how they are when first met`;
const CAST_ALL = `You cast an audiobook. First work out from the whole book where and when it takes place and how its people talk, and give that as "setting" (e.g. "A small town in Ohio, today; American"). Then list every character who says words out loud at least once. Leave out the narrator who tells the story. For each give "name" (what the book calls them most), "about" (6 to 12 words: who they are when the reader first meets them, giving away nothing that happens later, e.g. "The lighthouse keeper at Gull Point"), "aliases" (every other name the book uses for them: nicknames, surnames, titles, "Mom"), "lines" (roughly how many times they speak), "voice": ${VOICE_WORDS}, and ${STAGE_WORDS}. Most lines first. Reply with JSON only.`;
const CAST_ALL_SCHEMA = { type: "object", required: ["setting", "people"], properties: { setting: { type: "string" }, people: { type: "array", items: { type: "object", required: ["name", "about", "aliases", "lines", "voice", "stages"],
  properties: { name: { type: "string" }, about: { type: "string" }, aliases: { type: "array", items: { type: "string" } }, lines: { type: "integer" }, voice: { type: "string" },
    stages: { type: "array", items: { type: "object", required: ["label", "from", "lines", "about", "voice"],
      properties: { label: { type: "string" }, from: { type: "string" }, lines: { type: "integer" }, about: { type: "string" }, voice: { type: "string" } } } } } } } } };
/** The whole book's speaking cast, read once by Gemini before anything is made, so the phone can have voices
 *  picked first. Added to what's already cast (nobody is renamed or dropped). Without a Gemini key, nothing. */
const castFinding = new Map<string, Promise<void>>(); // a book being read for its cast (asked again meanwhile: the same reading)
function castBook(b: Book) {
  let p = castFinding.get(b.id);
  if (!p) { p = readForCast(b).finally(() => castFinding.delete(b.id)); castFinding.set(b.id, p); }
  return p;
}
// 2: the setting is worked out first and accents follow it (before, Americans came out English)
// 3: someone whose voice changes partway (a child who grows up) gets a voice for each stage
// 4: names kept apart ("Other Mommy" had been taken for "Mommy")
const CAST_VERSION = 4;
/** The paragraph a stage starts at, from words copied out of it (-1: not found). */
function paragraphOf(b: Book, words: string) {
  const norm = (t: string) => t.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
  const w = norm(words);
  for (const n of [w, w.slice(0, 40), w.slice(-40)]) {
    if (n.length < 12) continue;
    const i = b.chunks.findIndex((c) => norm(c.text).includes(n));
    if (i >= 0) return i;
  }
  return -1;
}
/** Everyone's stage entries ("Pip (grown)") → who they are a stage of ("Pip"). */
function stageBases(b: Book) {
  const m = new Map<string, string>();
  for (const [base, list] of Object.entries(b.castStages ?? {})) for (const st of list) m.set(st.name, base);
  return m;
}
/** Who says a line in paragraph [i]: [speaker], at the stage of their life that paragraph is in. */
function staged(b: Book, speaker: string, i: number, bases = stageBases(b)) {
  const base = bases.get(speaker) ?? speaker;
  let name = base;
  for (const st of b.castStages?.[base] ?? []) if (st.from <= i) name = st.name;
  return name;
}
/** Put every directed line at its speaker's stage (after the stages change). */
function restage(b: Book) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
  const bases = stageBases(b);
  let changed = 0;
  for (const [i, st] of Object.entries(dirs)) for (const x of st) {
    if (x.speaker === "narrator") continue;
    const to = staged(b, x.speaker, Number(i), bases);
    if (to !== x.speaker) { x.speaker = to; changed++; }
  }
  if (changed) { writeJson(directionsFile(b), dirs); log(`${b.title}: ${changed} lines moved to the speaker's stage`); }
}
async function readForCast(b: Book) {
  if ((b.castFound && (b.castVersion ?? 1) >= CAST_VERSION) || !geminiApiKey()) return;
  const text = b.chunks.map((c) => c.text).join("\n\n").slice(0, 3_500_000);
  log(`${b.title}: reading the whole book for its cast`);
  setStage(b, "cast");
  let reply: string;
  try { reply = await speechChat(b)(CAST_ALL, `Book: ${b.title}\n\n<book>\n${text}\n</book>`, 16000, CAST_ALL_SCHEMA); }
  finally { if (stages.get(b.id)?.step === "cast") stages.delete(b.id); }
  const j = JSON.parse(reply) as
    { setting?: string; people?: { name: string; about?: string; aliases?: string[]; lines?: number; voice?: string;
      stages?: { label?: string; from?: string; lines?: number; about?: string; voice?: string }[] }[] };
  if (j.setting?.trim()) b.setting = j.setting.trim().slice(0, 200);
  const again = b.castFound; // read before, the older way: its descriptions are replaced
  const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
  // nothing made yet: the cast is made again from this reading (an older one may have merged two people), and who
  // says what is worked out again with it
  const fresh = again && progress(b).done === 0;
  if (fresh) {
    const names = new Set((j.people ?? []).map((p) => p.name?.trim().toLowerCase()));
    cast.aliases = Object.fromEntries(Object.entries(cast.aliases).filter(([a]) => !names.has(a)));
    fs.rmSync(directionsFile(b), { force: true });
  }
  // this reading's names: matched to the cast exactly (or by an alias given now), never loosely
  const same = (name: string) => cast.people.find((c) => c.name.toLowerCase() === name.toLowerCase()) ?? (cast.aliases[name.toLowerCase()] && !named(name) ? who(cast, name) : undefined);
  const named = (name: string) => (j.people ?? []).some((p) => p.name?.trim().toLowerCase() === name.toLowerCase());
  b.castLines ??= {};
  b.castAbout ??= {};
  for (const p of j.people ?? []) {
    const name = p.name?.trim().slice(0, 60);
    if (!name || /^narrat/i.test(name)) continue;
    let c = same(name);
    if (!c && p.voice) { c = { name, voice: p.voice.trim().slice(0, 400) }; cast.people.push(c); }
    if (!c) continue;
    if (again && p.voice?.trim()) {
      const was = c.voice, now = p.voice.trim().slice(0, 400);
      c.voice = now;
      // who they are changed (sex, age, where from): before anything is made, their old voices go and a new one is made
      const first = (t: string) => t.split(/(?<=\.)\s/)[0].toLowerCase();
      if (first(was) !== first(now) && progress(b).done === 0) {
        const all = readJson<Record<string, Choices>>(choicesFile(b), {});
        if (all[c.name]) { delete all[c.name]; writeJson(choicesFile(b), all); }
        fs.rmSync(choicesDir(b, c.name), { recursive: true, force: true });
        fs.rmSync(voiceFile(b, c.name), { force: true });
        log(`${b.title}: ${c.name} recast (${first(was)} → ${first(now)})`);
      }
    }
    // another name for them, unless it is someone else's own name
    for (const a of p.aliases ?? []) if (a.trim() && !named(a.trim()) && !same(a.trim())) cast.aliases[a.trim().toLowerCase()] = c.name;
    b.castLines[c.name] = Math.max(b.castLines[c.name] ?? 0, Number(p.lines) || 1);
    if (p.about?.trim() && (again || !b.castAbout[c.name])) b.castAbout[c.name] = p.about.trim().slice(0, 120);
    // later stages of their life, each its own cast entry (and voice), from the paragraph it starts at
    const stages: { name: string; from: number }[] = [];
    for (const st of p.stages ?? []) {
      const label = st.label?.trim().replace(/[()]/g, "").slice(0, 20), from = st.from ? paragraphOf(b, st.from) : -1;
      if (!label || !st.voice?.trim() || from <= 0) { if (label) log(`${b.title}: ${c.name} (${label}) not placed in the book`); continue; }
      const sname = `${c.name} (${label})`;
      let sc = findCharacter(cast.people, sname);
      if (!sc) { sc = { name: sname, voice: st.voice.trim().slice(0, 400) }; cast.people.push(sc); }
      else sc.voice = st.voice.trim().slice(0, 400);
      b.castLines[sname] = Math.max(1, Number(st.lines) || 1);
      if (st.about?.trim()) b.castAbout[sname] = st.about.trim().slice(0, 120);
      stages.push({ name: sname, from });
    }
    b.castStages ??= {};
    if (stages.length) b.castStages[c.name] = stages.sort((x, y) => x.from - y.from);
    else delete b.castStages[c.name];
  }
  writeJson(castFile(b), cast);
  b.castFound = true;
  b.castVersion = CAST_VERSION;
  saveBook(b);
  restage(b);
  log(`${b.title}: ${Object.keys(b.castLines).length} speaking characters found`);
}
const castFile = (b: Book) => path.join(dirOf(b.id), "cast.json");
const directionsFile = (b: Book) => path.join(dirOf(b.id), "directions.json");
/** A speaker's cast entry, through nicknames the casting call found. */
function who(cast: Cast, name: string) {
  const real = cast.aliases[name.toLowerCase()] ?? name;
  return findCharacter(cast.people, real);
}

const unquoted = new Map<string, boolean>(); // per book: speech written without quote marks
/** Direct paragraphs [from the list] that aren't directed yet; returns when all of them are. */
/** [quiet]: directing ahead while another part is voiced (the progress shown stays the voicing's). */
async function direct(b: Book, list: number[], stop: () => boolean, quiet = false) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
  const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
  const todo = list.filter((i) => !dirs[i]);
  if (!todo.length) return;
  const bases = stageBases(b);
  const people = () => cast.people.filter((c) => !bases.has(c.name)); // stages are worked out from the paragraph, not asked
  if (!podReady && !quiet) setStage(b, "gpu");
  await startLlama();
  if (!quiet) setStage(b, "direct", todo.length);
  for (let k = 0; k < todo.length && !stop();) {
    if (!quiet) stageDone(b, k);
    const batch: number[] = [];
    let chars = 0;
    while (k < todo.length && (batch.length === 0 || chars + b.chunks[todo[k]].text.length <= 1200) && (batch.length === 0 || todo[k] === batch[batch.length - 1] + 1)) {
      chars += b.chunks[todo[k]].text.length; batch.push(todo[k++]);
    }
    const passages = batch.map((i) => b.chunks[i].text);
    const req = directionRequest(b.setting ? `${b.title} (set in: ${b.setting})` : b.title, "", passages, people());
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
    // If it can't be asked, nothing here is saved (the book stops and these are directed again): a guess of
    // "all narration" would have the narrator read everyone's lines, flatly.
    if (unquoted.get(b.id) ?? (unquoted.set(b.id, writesSpeechUnquoted(paras)), unquoted.get(b.id))) {
      ({ spans, said } = await findSpeech(speechChat(b), { title: b.title, paras, from: batch[0], to: batch[batch.length - 1] + 1, cast: people(), log }));
    } else {
      said = await attribute(speechChat(b), { title: b.title, paras, from: batch[0], to: batch[batch.length - 1] + 1, cast: people(),
        known: knownSpeakers(paras, dirs, batch[0] - 40, batch[0]), log });
    }
    // anyone who speaks without a voice gets one (or is matched to someone already cast) before a word is voiced
    const unknown = [...new Set([...said.values(), ...marks.flat().map((m) => m.speaker ?? "")].filter((s) => s && !/^narrat/i.test(s) && !who(cast, s)))];
    if (unknown.length) {
      try {
        const castText = cast.people.map((c) => `- ${c.name}: ${c.voice}`).join("\n") || "(nobody yet)";
        const j = JSON.parse(await chat(CASTING, `Book: ${b.title}${b.setting ? `\nSetting: ${b.setting}` : ""}\n\n<cast>\n${castText}\n</cast>\n\nNeed voices: ${unknown.join(", ")}\n\n${passages.join("\n\n")}`, 900, CASTING_SCHEMA)) as { people: { name: string; same_as?: string; voice?: string }[] };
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
      for (const x of dirs[i]) if (x.speaker !== "narrator") x.speaker = staged(b, x.speaker, i, bases);
    });
    writeJson(directionsFile(b), dirs);
    writeJson(castFile(b), cast);
  }
}

/** Paragraphs made as all narration that may not be (directed while the speech pass couldn't be asked): asked again,
 *  Gemini only, and the ones where someone does speak are directed and voiced again. The rest are kept as made. */
const rechecking = new Set<string>();
async function recheckSpeakers(b: Book) {
  if (rechecking.has(b.id)) return;
  rechecking.add(b.id);
  try {
    const paras = b.chunks.map((c) => c.text);
    const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
    const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
    const flat = Object.keys(dirs).map(Number).filter((i) => dirs[i].every((s) => s.speaker === "narrator") && /\w/.test(paras[i])).sort((x, y) => x - y);
    const redo: number[] = [];
    if (unquoted.get(b.id) ?? (unquoted.set(b.id, writesSpeechUnquoted(paras)), unquoted.get(b.id))) {
      b.note = `Checking who speaks in ${flat.length} paragraphs read as narration…`;
      // runs of neighbouring paragraphs, asked together
      for (let k = 0; k < flat.length;) {
        let e = k;
        while (e + 1 < flat.length && flat[e + 1] === flat[e] + 1 && e - k < 60) e++;
        const { spans } = await findSpeech(speechChat(b), { title: b.title, paras, from: flat[k], to: flat[e] + 1, cast: cast.people, log });
        for (const [p, qs] of spans) if (qs.length) redo.push(p);
        k = e + 1;
        if (k % 200 < 60) log(`${b.title}: checked ${k} of ${flat.length}; ${redo.length} have someone speaking`);
      }
    } else redo.push(...flat.filter((i) => quotesIn(paras[i]).length)); // a quote read by the narrator: certainly wrong
    const now = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
    for (const i of redo) { delete now[i]; fs.rmSync(clipFile(b, i), { force: true }); }
    writeJson(directionsFile(b), now);
    log(`${b.title}: ${redo.length} of ${flat.length} narration-only paragraphs have someone speaking; made again (spent $${(b.speechUsd ?? 0).toFixed(2)} on speech so far)`);
    b.note = undefined;
    if (redo.length) { b.version++; b.running = true; b.error = undefined; }
    saveBook(b);
    void work();
  } catch (e) {
    log("recheck failed:", e);
    b.note = undefined; b.error = `Checking who speaks stopped: ${e instanceof Error ? e.message : e}`; saveBook(b);
  } finally { rechecking.delete(b.id); }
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

// what every voice says in its sample: the same plain lines for everyone, so the choices can be
// compared side by side and nothing from the book is given away
const SAMPLE_TEXT = "Well, I suppose we shall have to see what happens. I can't say I mind very much either way, though I would rather know sooner than later. Is anyone else coming with us this afternoon, or is it only the two of us after all?";
const VOICE_MODEL = "gemini-3.8-flash-tts";
/** Gemini's built-in voices, by sex and how old they sound, in the order they're offered. */
const GEMINI_VOICES = {
  female: { young: ["Leda", "Zephyr", "Achernar", "Laomedeia"], adult: ["Kore", "Aoede", "Despina", "Callirrhoe", "Erinome", "Autonoe"], old: ["Sulafat", "Gacrux", "Vindemiatrix", "Pulcherrima"] },
  male: { young: ["Puck", "Achird", "Zubenelgenubi", "Umbriel"], adult: ["Iapetus", "Orus", "Charon", "Enceladus", "Schedar", "Sadaltager", "Rasalgethi"], old: ["Algenib", "Alnilam", "Sadachbia", "Fenrir"] },
};
const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
/** The age in "Female, about forty-five, ..." (words or digits). */
function ageIn(text: string) {
  const m = /\b(?:about|around|aged|age) (\d+|[a-z]+(?:-[a-z]+)?)/.exec(text);
  if (!m) return undefined;
  if (/^\d+$/.test(m[1])) return Number(m[1]);
  const [a, b] = m[1].split("-");
  const t = TENS.indexOf(a), u = NUMBERS.indexOf(b ?? a);
  return t > 1 ? t * 10 + (b ? Math.max(0, NUMBERS.indexOf(b)) : 0) : u >= 0 ? u : undefined;
}
/** The voices to try for a description, best fit first: its age group, then grown-ups, then the rest. */
function voicesFor(desc: string) {
  const v = GEMINI_VOICES[/^\W*male\b/i.test(desc) ? "male" : "female"];
  const head = desc.slice(0, 80).toLowerCase();
  const age = ageIn(head);
  const young = /\b(child|boy|girl|teen\w*|toddler|baby)\b/.test(head) || (age !== undefined && age < 18);
  const old = /\b(elderly|old (?:wo)?man)\b/.test(head) || (age !== undefined && age >= 60);
  return young ? [...v.young, ...v.adult, ...v.old] : old ? [...v.old, ...v.adult, ...v.young] : [...v.adult, ...v.young, ...v.old];
}
/** How far to shift a reused voice, in semitones: down for a deep or older voice, up for a light or young one,
 *  otherwise by turns; [k] (how often it's used already) pushes it further each time. */
function shiftFor(desc: string, k: number) {
  const head = desc.toLowerCase();
  const age = ageIn(head.slice(0, 80));
  const dir = /\b(deep|low|gravel\w*|rumbl\w*|bass|husky)\b/.test(head) || (age ?? 0) >= 55 ? -1
    : /\b(high|light|bright|thin|piping|girlish|boyish)\b/.test(head) || (age !== undefined && age < 25) ? 1
    : k % 2 ? 1 : -1;
  return dir * (1.5 + 0.75 * Math.floor((k - 1) / 2));
}
/** Pitch and timbre moved by [semitones] (resampled, so the voice's size changes too, not just its note). */
async function shiftVoice(file: string, semitones: number) {
  const r = 2 ** (semitones / 12), tmp = file.replace(/\.wav$/, ".shift.wav");
  await run(cfg.ffmpeg, ["-y", "-loglevel", "error", "-i", file, "-af", `asetrate=24000*${r.toFixed(4)},aresample=24000,atempo=${(1 / r).toFixed(4)}`, "-ac", "1", tmp]);
  fs.renameSync(tmp, file);
}
const claimed = new Map<string, Map<string, number>>(); // per book: Gemini voices being made right now (so takes made side by side differ)
/** Takes on a description, each a different Gemini voice performing it, saved as [dir]/<n>-<voice>.wav after any
 *  already there (so "more" gives voices not offered yet). The cast should sound different: voices nobody in the
 *  book has come first, then ones only offered to others, then ones others picked; one that's used already is
 *  shifted in pitch and size so the two don't sound alike. Returns the files (relative to HOME). */
async function designVoices(desc: string, dir: string, others: { picked: Set<string>; offered: Set<string>; bookId: string }, count = 3): Promise<string[]> {
  const key = geminiApiKey();
  if (!key) throw new Error("no Gemini key (GEMINI_API_KEY)");
  fs.mkdirSync(dir, { recursive: true });
  const have = fs.readdirSync(dir).filter((f) => /^\d+-\w+\.wav$/.test(f));
  const used = new Set(have.map((f) => f.replace(/^\d+-|\.wav$/g, "")));
  const busy = claimed.get(others.bookId) ?? new Map<string, number>();
  claimed.set(others.bookId, busy);
  const fit = voicesFor(desc).filter((v) => !used.has(v));
  const rank = (v: string) => (others.picked.has(v) ? 3 : busy.has(v) ? 2 : others.offered.has(v) ? 1 : 0);
  const next = [...fit].sort((a, b) => rank(a) - rank(b)).slice(0, count);
  if (!next.length) throw new Error("every Gemini voice has been offered for this character");
  // how often each is in use already, counted before claiming them for this one
  const inUse = new Map(next.map((v) => [v, (others.picked.has(v) ? 1 : 0) + (busy.get(v) ?? 0)]));
  for (const v of next) busy.set(v, (busy.get(v) ?? 0) + 1);
  try {
  let n = have.length;
  const out: string[] = [];
  for (const voice of next) {
    let data: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
        method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          model: VOICE_MODEL, store: false,
          input: [{ type: "user_input", content: [{ type: "text", text: SAMPLE_TEXT,
            annotations: [{ type: "speech_metadata", style: `Spoken as this person: ${desc.replace(/\.?\s*$/, "")}. Make them unmistakably themselves: lean fully into their age, accent, pitch, pace and texture and any habit of speech, not a neutral reading voice. Clean, close studio audiobook recording.` }] }] }],
          response_format: { type: "audio" },
          generation_config: { speech_config: [{ voice }] },
        }),
      });
      type Step = { type?: string; content?: { type?: string; data?: string }[] };
      const j = (await r.json().catch(() => ({}))) as { steps?: Step[]; error?: { message?: string } };
      if ((r.status === 429 || r.status >= 500) && attempt < 3) { await sleep(5000 * 2 ** attempt); continue; }
      if (!r.ok) throw new Error(`Gemini voice: ${j.error?.message ?? r.status}`);
      data = (j.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).filter((c) => c.type === "audio" && c.data).pop()?.data;
      break;
    }
    if (!data) { log(`Gemini voice ${voice}: no audio in the reply`); continue; }
    const f = path.join(dir, `${++n}-${voice}.wav`); // 24 kHz mono, what the voice worker wants
    fs.writeFileSync(f, Buffer.from(data, "base64"));
    const k = inUse.get(voice) ?? 0;
    if (k > 0) {
      const st = shiftFor(desc, k);
      try { await shiftVoice(f, st); log(`voice ${voice} is in use already: shifted ${st > 0 ? "+" : ""}${st} semitones`); }
      catch (e) { log(`couldn't shift ${voice}:`, e instanceof Error ? e.message : e); }
    }
    out.push(path.relative(HOME, f).replace(/\\/g, "/"));
  }
  if (!out.length) throw new Error("Gemini made no voice");
  return out;
  } finally { for (const v of next) { const c = (busy.get(v) ?? 1) - 1; if (c > 0) busy.set(v, c); else busy.delete(v); } }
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
/** Three more choices for a character: three Gemini voices not offered to them yet, each performing their description. */
async function moreVoices(b: Book, c: Character, count = 3) {
  const all = readJson<Record<string, Choices>>(choicesFile(b), {});
  const ch = all[c.name] ?? { files: [], picked: -1 };
  // the Gemini voice in each other character's files (".../2-Kore.wav"): the ones they have, and the ones they were offered
  const name = (f: string) => f.replace(/^.*\d+-|\.wav$/g, "");
  const rest = Object.entries(all).filter(([k]) => k !== c.name).map(([, v]) => v);
  const picked = new Set(rest.filter((v) => v.files[v.picked]).map((v) => name(v.files[v.picked])));
  const offered = new Set(rest.flatMap((v) => v.files.map(name)));
  ch.files.push(...await designVoices(c.voice, choicesDir(b, c.name), { picked, offered, bookId: b.id }, count));
  all[c.name] = ch;
  writeJson(choicesFile(b), all);
}

/** A first voice for each of [people], three at a time, each picked as it's made (for the phone's setup). */
const firstVoicing = new Set<string>(); // book:character being given a first voice
async function firstVoices(b: Book, people: Character[]) {
  const todo = people.filter((c) => !firstVoicing.has(`${b.id}:${c.name}`));
  todo.forEach((c) => firstVoicing.add(`${b.id}:${c.name}`));
  const one = async (c: Character) => {
    try {
      await moreVoices(b, c, 1);
      const all = readJson<Record<string, Choices>>(choicesFile(b), {});
      if ((all[c.name]?.picked ?? -1) < 0) await pickVoice(b, c.name, all[c.name].files.length - 1);
    } catch (e) { log(`first voice for ${c.name}:`, e instanceof Error ? e.message : e); }
    finally { firstVoicing.delete(`${b.id}:${c.name}`); }
  };
  for (let k = 0; k < todo.length; k += 3) await Promise.all(todo.slice(k, k + 3).map(one));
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
      // the first one no other character in this book has yet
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
    b.note = "Some characters have no voice of their own yet; the narrator reads their lines";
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
  if (!podReady) setStage(b, "gpu");
  await startWorker();
  await ensureVoices(b, cast, todo.flatMap((i) => dirs[i]));
  setStage(b, "voice", todo.length);
  fs.mkdirSync(path.join(dirOf(b.id), "clips"), { recursive: true });
  const refOf = (s: Stretch) => {
    const c = s.speaker === "narrator" ? undefined : who(cast, s.speaker);
    const f = c && voiceFile(b, c.name);
    return f && fs.existsSync(f) ? f : cfg.narratorVoice;
  };
  for (let k = 0; k < todo.length && !stop();) {
    stageDone(b, k);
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
      // a sample made: it pauses there, for a listen before the rest
      for (const x of books.values()) if (x.running && x.sample && wanted(x).every((i) => isDone(x, i))) {
        x.running = false; x.note = "Sample made: listen from here, then Generate the rest."; saveBook(x); log(`${x.title}: sample made`);
      }
      const b = [...books.values()].find((x) => x.running && wanted(x).some((i) => !isDone(x, i)));
      if (!b) break;
      const v = b.version;
      const stop = () => !b.running || b.version !== v;
      lastPodBook = b;
      try {
        await speechReady(); // before a GPU is rented for nothing
        // parts in listening order: the first short, so listening starts soon, the next a little longer, then about an
        // hour of reading at a go. Each next part is directed while this one is voiced, so the voice never waits on it.
        const pending = wanted(b).filter((i) => !isDone(b, i));
        const made = b.chunks.length - pending.length;
        const cut = (from: number, size: number) => {
          const part: number[] = [];
          let chars = 0;
          for (let k = from; k < pending.length; k++) { part.push(pending[k]); chars += b.chunks[pending[k]].text.length; if (chars >= size) break; }
          return part;
        };
        const sizeAt = (n: number) => (n < 20 ? 4000 : n < 120 ? 15_000 : 50_000); // by paragraphs made (or about to be) before it
        const window = cut(0, sizeAt(made));
        const next = cut(window.length, sizeAt(made + window.length));
        log(`${b.title}: directing paragraphs ${window[0]}–${window[window.length - 1]} (${window.length})`);
        await direct(b, window, stop); // already done if it was directed ahead
        if (stop()) continue;
        log(`${b.title}: voicing them${next.length ? `, directing the next ${next.length} meanwhile` : ""}`);
        const ahead = next.length ? direct(b, next, stop, true).catch((e) => log("directing ahead failed (done again in turn):", e)) : undefined;
        try { await voice(b, window, stop); }
        finally { await ahead; } // never two directings at once
        stages.delete(b.id);
        b.error = undefined;
        failures.delete(b.id);
      } catch (e) {
        log("work failed:", e);
        stages.delete(b.id);
        b.error = e instanceof Error ? e.message : String(e);
        await stopWorker();
        await releasePod(b);
        // the speech service won't answer (credits, key): no use renting pod after pod; stopped until it's fixed
        if (e instanceof ServiceStopped) { b.running = false; b.error = `Stopped. ${b.error}. Fix it, then tap Resume.`; failures.delete(b.id); saveBook(b); continue; }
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
        // the book's text changed: start over, but keep the characters' voices (picked by ear on the phone)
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
      b.running = parts[2] === "start"; b.error = undefined;
      if (b.running) { b.sample = url.searchParams.get("sample") ? SAMPLE_CHARS : undefined; if (!b.sample) b.note = undefined; }
      saveBook(b); void work();
      return json(res, 200, progress(b), cors);
    }
    if (req.method === "POST" && parts[2] === "recheck" && parts.length === 3) {
      if (b.running) return json(res, 409, { error: "pause the book first" }, cors);
      void recheckSpeakers(b);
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
        // who they are, without spoilers; for a book read for its cast before that was asked, how they sound (its first sentence)
        const about = b!.castAbout?.[c.name];
        return { name: c.name, about, voice: c.voice, lines: lines.get(c.name) || b!.castLines?.[c.name] || 0, choices: ch?.files.length ?? 0, picked: ch?.picked ?? -1,
          making: firstVoicing.has(`${b!.id}:${c.name}`) };
      };
      if ((req.method === "GET" && parts.length === 3) || (req.method === "POST" && parts[3] === "find" && parts.length === 4)) {
        // "find": the whole book read for its cast first (once), so voices can be picked before anything is made
        if (req.method === "POST") { await castBook(b); Object.assign(cast, readJson<Cast>(castFile(b), cast)); }
        const people = cast.people.filter((c) => lines.has(c.name) || all[c.name] || b!.castLines?.[c.name]).map(person).sort((x, y) => y.lines - x.lines);
        return json(res, 200, { people }, cors);
      }
      if (req.method === "POST" && parts[3] === "voices" && parts.length === 4) {
        // a first voice for everyone without one, made here (the phone may close meanwhile); the list says who's in hand
        const todo = cast.people.filter((c) => (lines.has(c.name) || b!.castLines?.[c.name]) && !all[c.name]?.files.length);
        void firstVoices(b, todo);
        const people = cast.people.filter((c) => lines.has(c.name) || all[c.name] || b!.castLines?.[c.name]).map(person).sort((x, y) => y.lines - x.lines);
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
        // ?n=1: one more (to try another while others are heard); otherwise three
        await moreVoices(b, c, Math.min(3, Math.max(1, Number(url.searchParams.get("n")) || 3)));
        Object.assign(all, readJson<Record<string, Choices>>(choicesFile(b), {})); // with the new ones
        return json(res, 200, { person: person(c) }, cors);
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
