// The audiobook maker in Google Cloud: the same API the phone used with the desktop hub (desktop/server.ts), with
// no computer of the reader's involved. Gemini finds the cast and who says what and how; Fish Audio designs each
// character's voice from their description and speaks every line in it.
//
// One image, two ways to run:
//   node cloud/hub.ts serve      Cloud Run service: the phone's API (cast, voices, progress, clips). Quick calls only.
//   node cloud/hub.ts job <id>   Cloud Run job: makes one book's audio, start to end, then exits.
// Everything lives under DATA (a Cloud Storage bucket mounted there in Cloud Run; a folder when run locally).
// Keys come from the environment (Secret Manager in Cloud Run): GEMINI_API_KEY, FISH_API_KEY, TOKEN.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { encode as msgpack } from "@msgpack/msgpack";
import { attribute, findSpeech, knownSpeakers, ServiceStopped, speakerStretches, writesSpeechUnquoted, type Quote } from "../desktop/speakers.ts";
import { DIRECTOR, directionRequest, parseDirections, cutIntoStretches, findCharacter, type Character, type Stretch } from "../src/direction.ts";

/* ---------- settings ---------- */
const env = (k: string, d = "") => process.env[k]?.trim() || d;
const DATA = env("DATA", "/data");
const TOKEN = env("TOKEN");
const ORIGINS = env("ORIGINS", "https://tylerpedraja.github.io,http://localhost:5180,http://localhost:5173").split(",");
const FFMPEG = env("FFMPEG", "ffmpeg");
const PORT = Number(env("PORT", "8080"));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(5, 19), ...a);
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const BOOKS = path.join(DATA, "books");
fs.mkdirSync(BOOKS, { recursive: true });

/* ---------- books: control in book.json, text in chunks.json, work in the other files ---------- */
interface Chunk { text: string; pause: number }
interface Book {
  id: string;
  title: string;
  startAt: number;
  running: boolean;
  version: number;
  stamp?: string;
  error?: string;
  note?: string;
  sample?: number;
  speechUsd?: number;        // Gemini, for this book
  voiceUsd?: number;         // Fish, for this book
  castFound?: boolean;
  castLines?: Record<string, number>;
  castAbout?: Record<string, string>;
  setting?: string;
  narratorIs?: string;       // the character who tells the story (first person), whose voice reads the narration
  castVersion?: number;
  castStages?: Record<string, { name: string; from: number }[]>;
  jobAt?: number;            // when a job was last started for it
}
const RENDER_STAMP = "fish-s3pro|director-gemini|speech-gemini";
const dirOf = (id: string) => path.join(BOOKS, id.replace(/[^\w.-]/g, "_"));
const readJson = <T>(f: string, fallback: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return fallback; } };
const writeJson = (f: string, v: unknown) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); };
const bookFile = (id: string) => path.join(dirOf(id), "book.json");
const loadBook = (id: string) => readJson<Book | null>(bookFile(id), null);
const saveBook = (b: Book) => writeJson(bookFile(b.id), b);
/** Change a book as it is now on disk (the service and the job both write it). */
function updateBook(id: string, fn: (b: Book) => void) {
  const b = loadBook(id);
  if (!b) return undefined;
  fn(b);
  saveBook(b);
  return b;
}
const chunksCache = new Map<string, { at: number; chunks: Chunk[] }>();
function chunksOf(id: string): Chunk[] {
  const f = path.join(dirOf(id), "chunks.json");
  const at = fs.statSync(f, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const c = chunksCache.get(id);
  if (c && c.at === at) return c.chunks;
  const chunks = readJson<Chunk[]>(f, []);
  chunksCache.set(id, { at, chunks });
  return chunks;
}
const castFile = (id: string) => path.join(dirOf(id), "cast.json");
const directionsFile = (id: string) => path.join(dirOf(id), "directions.json");
const clipsDir = (id: string) => path.join(dirOf(id), "clips");
const clipFile = (id: string, i: number) => path.join(clipsDir(id), `${i}.m4a`);
/** The paragraphs made so far (one listing, not a look per paragraph: the bucket is slow to ask one by one). */
function doneSet(id: string) {
  try { return new Set(fs.readdirSync(clipsDir(id)).filter((f) => f.endsWith(".m4a")).map((f) => Number(f.slice(0, -4)))); }
  catch { return new Set<number>(); }
}
const order = (b: Book, n: number) => [...Array(n).keys()].map((k) => (k + b.startAt) % n);
const SAMPLE_CHARS = 9000;
function wanted(b: Book, chunks: Chunk[]) {
  const all = order(b, chunks.length);
  if (!b.sample) return all;
  let chars = 0, n = 0;
  while (n < all.length && chars < b.sample) chars += chunks[all[n++]].text.length;
  return all.slice(0, n);
}

/* What the job is doing (written by the job, read by the service for the phone's progress bar). */
interface Stage { step: "cast" | "gpu" | "direct" | "voice"; done: number; total: number; since: number; cpm?: number; at?: number }
const stageFile = (id: string) => path.join(dirOf(id), "stage.json");
const LISTEN_CPM = 900, BUFFER_CHARS = 2 * LISTEN_CPM;
/** A job that has said nothing for this long is gone. */
const JOB_SILENT_MS = 4 * 60e3;
function progress(b: Book) {
  const chunks = chunksOf(b.id), done = doneSet(b.id);
  let ahead = 0, aheadChars = 0;
  for (const i of order(b, chunks.length)) { if (!done.has(i)) break; ahead++; aheadChars += chunks[i].text.length; }
  const totalChars = Math.max(1, chunks.reduce((n, c) => n + c.text.length, 0));
  const made = chunks.reduce((n, c, i) => n + (done.has(i) ? c.text.length : 0), 0);
  const st = readJson<Stage | null>(stageFile(b.id), null);
  const live = st && Date.now() - (st.at ?? 0) < JOB_SILENT_MS ? st : undefined;
  const rate = live?.cpm;
  let need: number | undefined;
  if (made >= totalChars) need = 0;
  else if (rate) need = BUFFER_CHARS + (rate >= LISTEN_CPM ? 0 : (totalChars - made) * (1 - rate / LISTEN_CPM));
  const listen = need === undefined ? undefined : {
    ready: aheadChars >= need,
    at: Math.min(1, (made + Math.max(0, need - aheadChars)) / totalChars),
    inMin: rate && aheadChars < need ? Math.ceil((need - aheadChars) / rate) : 0,
  };
  const cost = (b.speechUsd ?? 0) + (b.voiceUsd ?? 0);
  return { id: b.id, title: b.title, stamp: RENDER_STAMP, total: chunks.length, done: done.size, made: made / totalChars, listen,
    readyFrom: b.startAt, readyTo: (b.startAt + ahead) % Math.max(1, chunks.length), aheadCount: ahead, running: b.running, error: b.error,
    note: b.note ?? (cost > 0.005 ? `Spent so far: about $${cost.toFixed(2)}` : undefined), sample: !!b.sample,
    stage: b.running ? live : undefined };
}

/* ---------- Gemini: the cast, who says what, how each line is played ---------- */
const GEMINI_KEY = env("GEMINI_API_KEY");
const SPEECH_MODEL = "gemini-3.8-flash";
const SPEECH_PRICE = { input: 0.75, output: 3.75 };
/** A Gemini chat whose cost is added to the book (saved by whoever saves the book next). */
function speechChat(cost: { usd: number }) {
  return async (system: string, user: string, _maxTokens: number, schema: object) => {
    if (!GEMINI_KEY) throw new ServiceStopped("no Gemini key in the cloud (GEMINI_API_KEY)");
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${SPEECH_MODEL}:generateContent`, {
        method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": GEMINI_KEY },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0.2, thinkingConfig: { thinkingLevel: "low" } } }),
      }).catch((e) => ({ ok: false, status: 599, json: async () => ({ error: { message: String(e) } }) }) as unknown as Response);
      const j = (await r.json().catch(() => ({}))) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: Record<string, number>; error?: { message?: string } };
      if ((r.status === 429 || r.status >= 500) && attempt < 4) { await sleep(5000 * 2 ** attempt); continue; }
      if (r.status >= 400 && r.status < 500) throw new ServiceStopped(`Gemini: ${j.error?.message ?? r.status}`);
      if (!r.ok) throw new Error(`Gemini: ${j.error?.message ?? r.status}`);
      const u = j.usageMetadata ?? {};
      cost.usd += ((u.promptTokenCount ?? 0) * SPEECH_PRICE.input + ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * SPEECH_PRICE.output) / 1e6;
      return j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    }
  };
}

const MARKS_SCHEMA = { type: "object", required: ["cast", "p"], properties: {
  cast: { type: "array", items: { type: "object", required: ["name", "voice"], properties: { name: { type: "string" }, voice: { type: "string" } } } },
  p: { type: "array", items: { type: "array", items: { type: "object", required: ["at", "speaker", "style", "level", "pace", "pause_after"], properties: {
    at: { type: "string" }, speaker: { type: "string" }, style: { type: "string" }, level: { type: "integer", minimum: 1, maximum: 5 },
    pace: { enum: ["slow", "normal", "fast"] }, pause_after: { enum: ["none", "beat", "long"] } } } } } } };
const VOICE_WORDS = "25 to 45 words fixing how they always sound. Always start with sex, a specific age true to the book (a mother of grown children is not young) and where they are from with their accent. Where they're from is what the book says; if it doesn't say, they're from where the story is set (a family in a story set in Ohio is American; never make someone British, or anything else, without the book saying so). In this form: \"Female, about forty-five, from Ohio, warm Midwestern American accent.\" (or \"Male, about thirty, from Glasgow, working-class Glaswegian accent.\"); then their pitch, texture, temperament and how they talk";
const CLOUD_DIRECTOR = (() => {
  const s = DIRECTOR.replace("8 to 15 words fixing how they always sound: gender, age, pitch, pace, accent, texture", VOICE_WORDS)
    .replace("Every passage's first change starts", `- "pace": "slow", "normal" or "fast". Fast for eager chatter and rising action; slow for weight, sleepiness, a line that must land.
- "pause_after": "none", "beat" (a short dramatic pause after this stretch) or "long" (let it sink in). Use beats sparingly, where a good reader would hold.
Catch irony, understatement and subtext: a dry line is played dry, not flat. <before> is the text just before these passages, for context only; don't mark it.
Every passage's first change starts`)
    .replace(`"style":"…","level":1}`, `"style":"…","level":1,"pace":"normal","pause_after":"none"}`);
  if (s === DIRECTOR || !s.includes(VOICE_WORDS) || !s.includes('"pause_after":"none"}')) throw new Error("the director's instructions changed shape; update CLOUD_DIRECTOR");
  return s;
})();
const CASTING = `You cast an audiobook. Some people speak in the book but have no voice yet. For each name: if it is another name for someone already in the cast (a nickname, a surname, a title), give "same_as" with that cast name. Otherwise give "voice": ${VOICE_WORDS}. Base it on the passages; keep it believable. Reply with JSON only: {"people":[{"name":"…","same_as":"…"} or {"name":"…","voice":"…"}]}`;
const CASTING_SCHEMA = { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, same_as: { type: "string" }, voice: { type: "string" } } } } } };

interface Cast { people: Character[]; aliases: Record<string, string> }
const NARRATOR = "Narrator";
const STAGE_WORDS = `"stages": only for someone whose voice must change partway through the book because they change (a child who grows up, someone who ages decades, a voice ruined by illness); everyone else gets []. For each later stage give "label" (one or two words for it, e.g. "grown", "old"), "from" (8 to 15 words copied exactly from the book, from the paragraph where they first speak at that stage), "lines" (roughly how many times they speak at that stage), "about" (6 to 12 words, giving away as little as possible, e.g. "Pip, older") and "voice" (as above, true to that stage). Their own "voice" and "about" are for how they are when first met`;
const CAST_ALL = `You cast an audiobook. First work out from the whole book where and when it takes place and how its people talk, and give that as "setting" (e.g. "A small town in Ohio, today; American"). Then say who tells the story: "narrator_is" is the name of the character telling it if it is told in the first person ("I"), else "". "narrator_voice" is how the narration should sound: for a first-person book, that character as they tell it; otherwise a reader suited to the book; ${VOICE_WORDS}. Then list every character who says words out loud at least once (the first-person narrator too, if they also speak). For each give "name" (what the book calls them most), "about" (6 to 12 words: who they are when the reader first meets them, giving away nothing that happens later, e.g. "The lighthouse keeper at Gull Point"), "aliases" (every other name the book uses for them: nicknames, surnames, titles, "Mom"), "lines" (roughly how many times they speak), "voice": ${VOICE_WORDS}, and ${STAGE_WORDS}. Most lines first. Reply with JSON only.`;
const CAST_ALL_SCHEMA = { type: "object", required: ["setting", "narrator_is", "narrator_voice", "people"], properties: { setting: { type: "string" }, narrator_is: { type: "string" }, narrator_voice: { type: "string" },
  people: { type: "array", items: { type: "object", required: ["name", "about", "aliases", "lines", "voice", "stages"],
  properties: { name: { type: "string" }, about: { type: "string" }, aliases: { type: "array", items: { type: "string" } }, lines: { type: "integer" }, voice: { type: "string" },
    stages: { type: "array", items: { type: "object", required: ["label", "from", "lines", "about", "voice"],
      properties: { label: { type: "string" }, from: { type: "string" }, lines: { type: "integer" }, about: { type: "string" }, voice: { type: "string" } } } } } } } } };
const CAST_VERSION = 5; // 5: who narrates, and how the narration sounds
function paragraphOf(chunks: Chunk[], words: string) {
  const norm = (t: string) => t.toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
  const w = norm(words);
  for (const n of [w, w.slice(0, 40), w.slice(-40)]) {
    if (n.length < 12) continue;
    const i = chunks.findIndex((c) => norm(c.text).includes(n));
    if (i >= 0) return i;
  }
  return -1;
}
function stageBases(b: Book) {
  const m = new Map<string, string>();
  for (const [base, list] of Object.entries(b.castStages ?? {})) for (const st of list) m.set(st.name, base);
  return m;
}
function staged(b: Book, speaker: string, i: number, bases = stageBases(b)) {
  const base = bases.get(speaker) ?? speaker;
  let name = base;
  for (const st of b.castStages?.[base] ?? []) if (st.from <= i) name = st.name;
  return name;
}
function who(cast: Cast, name: string) {
  const real = cast.aliases[name.toLowerCase()] ?? name;
  return findCharacter(cast.people, real);
}
/** The whole book's speaking cast, read once by Gemini, so voices can be picked before anything is made. */
const castFinding = new Map<string, Promise<void>>();
function castBook(id: string) {
  let p = castFinding.get(id);
  if (!p) { p = readForCast(id).finally(() => castFinding.delete(id)); castFinding.set(id, p); }
  return p;
}
async function readForCast(id: string) {
  const b0 = loadBook(id);
  if (!b0 || (b0.castFound && (b0.castVersion ?? 1) >= CAST_VERSION)) return;
  const chunks = chunksOf(id);
  const text = chunks.map((c) => c.text).join("\n\n").slice(0, 3_500_000);
  log(`${b0.title}: reading the whole book for its cast`);
  const cost = { usd: 0 };
  const reply = await speechChat(cost)(CAST_ALL, `Book: ${b0.title}\n\n<book>\n${text}\n</book>`, 16000, CAST_ALL_SCHEMA);
  const j = JSON.parse(reply) as { setting?: string; narrator_is?: string; narrator_voice?: string;
    people?: { name: string; about?: string; aliases?: string[]; lines?: number; voice?: string;
      stages?: { label?: string; from?: string; lines?: number; about?: string; voice?: string }[] }[] };
  const cast = readJson<Cast>(castFile(id), { people: [], aliases: {} });
  const named = (name: string) => (j.people ?? []).some((p) => p.name?.trim().toLowerCase() === name.toLowerCase());
  const same = (name: string) => cast.people.find((c) => c.name.toLowerCase() === name.toLowerCase()) ?? (cast.aliases[name.toLowerCase()] && !named(name) ? who(cast, name) : undefined);
  const castLines: Record<string, number> = {}, castAbout: Record<string, string> = {}, castStages: Record<string, { name: string; from: number }[]> = {};
  for (const p of j.people ?? []) {
    const name = p.name?.trim().slice(0, 60);
    if (!name || /^narrat/i.test(name)) continue;
    let c = same(name);
    if (!c && p.voice) { c = { name, voice: p.voice.trim().slice(0, 400) }; cast.people.push(c); }
    if (!c) continue;
    for (const a of p.aliases ?? []) if (a.trim() && !named(a.trim()) && !same(a.trim())) cast.aliases[a.trim().toLowerCase()] = c.name;
    castLines[c.name] = Math.max(castLines[c.name] ?? 0, Number(p.lines) || 1);
    if (p.about?.trim()) castAbout[c.name] = p.about.trim().slice(0, 120);
    const stages: { name: string; from: number }[] = [];
    for (const st of p.stages ?? []) {
      const label = st.label?.trim().replace(/[()]/g, "").slice(0, 20), from = st.from ? paragraphOf(chunks, st.from) : -1;
      if (!label || !st.voice?.trim() || from <= 0) continue;
      const sname = `${c.name} (${label})`;
      let sc = findCharacter(cast.people, sname);
      if (!sc) { sc = { name: sname, voice: st.voice.trim().slice(0, 400) }; cast.people.push(sc); }
      castLines[sname] = Math.max(1, Number(st.lines) || 1);
      if (st.about?.trim()) castAbout[sname] = st.about.trim().slice(0, 120);
      stages.push({ name: sname, from });
    }
    if (stages.length) castStages[c.name] = stages.sort((x, y) => x.from - y.from);
  }
  // the narration's voice: the first-person teller's own, or a reader of its own
  const teller = j.narrator_is?.trim() ? same(j.narrator_is.trim()) : undefined;
  if (!teller) {
    const voice = (j.narrator_voice?.trim() || "Male, about fifty, neutral American accent; warm, low, resonant; a measured, unhurried audiobook narrator.").slice(0, 400);
    const n = findCharacter(cast.people, NARRATOR);
    if (n) n.voice = voice; else cast.people.push({ name: NARRATOR, voice });
    castLines[NARRATOR] = 1e6;
    castAbout[NARRATOR] = "Reads everything that isn't said aloud";
  }
  writeJson(castFile(id), cast);
  updateBook(id, (b) => {
    if (j.setting?.trim()) b.setting = j.setting.trim().slice(0, 200);
    b.narratorIs = teller?.name;
    b.castLines = { ...b.castLines, ...castLines };
    b.castAbout = { ...b.castAbout, ...castAbout };
    b.castStages = { ...b.castStages, ...castStages };
    b.castFound = true;
    b.castVersion = CAST_VERSION;
    b.speechUsd = (b.speechUsd ?? 0) + cost.usd;
  });
  log(`${b0.title}: ${Object.keys(castLines).length} speaking characters found; narrated by ${teller?.name ?? "a narrator"}`);
}

/** Direct paragraphs [list] that aren't directed yet (the job only). */
const unquotedBooks = new Map<string, boolean>();
async function direct(id: string, list: number[], stop: () => boolean, onDone: (n: number) => void = () => {}) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(id), {});
  const cast = readJson<Cast>(castFile(id), { people: [], aliases: {} });
  const todo = list.filter((i) => !dirs[i]);
  if (!todo.length) return;
  const b = loadBook(id)!;
  const chunks = chunksOf(id);
  const bases = stageBases(b);
  const people = () => cast.people.filter((c) => !bases.has(c.name) && c.name !== NARRATOR);
  const cost = { usd: 0 };
  const chat = speechChat(cost);
  const paras = chunks.map((c) => c.text);
  const unquoted = unquotedBooks.get(id) ?? (unquotedBooks.set(id, writesSpeechUnquoted(paras)), unquotedBooks.get(id)!);
  try {
    for (let k = 0; k < todo.length && !stop();) {
      onDone(k);
      const batch: number[] = [];
      let chars = 0;
      while (k < todo.length && (batch.length === 0 || chars + chunks[todo[k]].text.length <= 1200) && (batch.length === 0 || todo[k] === batch[batch.length - 1] + 1)) {
        chars += chunks[todo[k]].text.length; batch.push(todo[k++]);
      }
      const passages = batch.map((i) => chunks[i].text);
      const req = directionRequest(b.setting ? `${b.title} (set in: ${b.setting})` : b.title, "", passages, people());
      let before = "";
      for (let i = batch[0] - 1; i >= 0 && before.length < 2500; i--) before = chunks[i].text + "\n\n" + before;
      const text = before ? req.text.replace(/\n\n<passage n="1">/, `\n\n<before>\n${before.trim().slice(-2500)}\n</before>\n\n<passage n="1">`) : req.text;
      const [directed, speech] = await Promise.all([
        chat(CLOUD_DIRECTOR, text, 0, MARKS_SCHEMA).then((r) => parseDirections(r, passages)).catch((e) => {
          if (e instanceof ServiceStopped) throw e;
          log("director failed, reading plainly:", e); return { marks: passages.map(() => []), newCast: [] as Character[] };
        }),
        unquoted
          ? findSpeech(chat, { title: b.title, paras, from: batch[0], to: batch[batch.length - 1] + 1, cast: people(), log })
          : attribute(chat, { title: b.title, paras, from: batch[0], to: batch[batch.length - 1] + 1, cast: people(), known: knownSpeakers(paras, dirs, batch[0] - 40, batch[0]), log })
            .then((said) => ({ said, spans: undefined as Map<number, Quote[]> | undefined })),
      ]);
      const { marks, newCast } = directed;
      const { said, spans } = speech;
      for (const c of newCast) if (!who(cast, c.name) && !/^narrat/i.test(c.name)) cast.people.push(c);
      const unknown = [...new Set([...said.values(), ...marks.flat().map((m) => m.speaker ?? "")].filter((s) => s && !/^narrat/i.test(s) && !who(cast, s)))];
      if (unknown.length) {
        try {
          const castText = cast.people.map((c) => `- ${c.name}: ${c.voice}`).join("\n") || "(nobody yet)";
          const j = JSON.parse(await chat(CASTING, `Book: ${b.title}${b.setting ? `\nSetting: ${b.setting}` : ""}\n\n<cast>\n${castText}\n</cast>\n\nNeed voices: ${unknown.join(", ")}\n\n${passages.join("\n\n")}`, 900, CASTING_SCHEMA)) as { people: { name: string; same_as?: string; voice?: string }[] };
          for (const p of j.people ?? []) {
            const s = p.same_as && who(cast, p.same_as);
            if (s) cast.aliases[p.name.toLowerCase()] = s.name;
            else if (p.voice && !who(cast, p.name)) cast.people.push({ name: p.name.trim().slice(0, 60), voice: p.voice.trim().slice(0, 400) });
          }
        } catch (e) { if (e instanceof ServiceStopped) throw e; log("casting failed:", e); }
      }
      batch.forEach((i, n) => {
        const named = marks[n].map((m) => ({ ...m, speaker: m.speaker && !/^narrat/i.test(m.speaker) ? who(cast, m.speaker)?.name ?? "narrator" : "narrator" }));
        const d = cutIntoStretches(chunks[i].text, named, cast.people);
        dirs[i] = speakerStretches(chunks[i].text, i, d, new Map([...said].map(([q, v]) => [q, v === "narrator" ? v : who(cast, v)?.name ?? v])),
          (_q, s) => (s.speaker !== "narrator" ? s.speaker : "narrator"), spans ? spans.get(i) ?? [] : undefined);
        for (const x of dirs[i]) if (x.speaker !== "narrator") x.speaker = staged(b, x.speaker, i, bases);
      });
      writeJson(directionsFile(id), dirs);
      writeJson(castFile(id), cast);
    }
  } finally {
    if (cost.usd) updateBook(id, (x) => { x.speechUsd = (x.speechUsd ?? 0) + cost.usd; });
  }
}

/* ---------- voices: three from Fish Audio's library that fit each character's description (Gemini picks them from
   the most used English voices); the picked one speaks every line. Library voices come from long, real recordings,
   so they carry expression; a voice designed from a description (the fallback) copies one flat sample. ---------- */
const FISH_KEY = env("FISH_API_KEY");
const FISH_MODEL = env("FISH_MODEL", "s3-pro");
const FISH_USD_PER_BYTE = FISH_MODEL === "s3-pro-free" ? 0 : 15 / 1e6;
// what a designed voice says in its sample (Fish allows 150 characters)
const SAMPLE_TEXT = "Well, I suppose we shall have to see what happens. Is anyone else coming with us this afternoon, or is it only us?";
const voicesDir = (id: string) => path.join(dirOf(id), "voices");
const slug = (name: string) => name.replace(/[^\w.-]+/g, "_").toLowerCase();
const choicesDir = (id: string, name: string) => path.join(voicesDir(id), "choices", slug(name));
/** A character's choices: their samples (files, relative to DATA) and, for library voices, the Fish voice id of each ("" for a designed one). */
interface Choices { files: string[]; ids?: string[]; picked: number }
const choicesFile = (id: string) => path.join(voicesDir(id), "choices.json");

async function fishFetch(url: string, init: RequestInit, what: string) {
  if (!FISH_KEY) throw new ServiceStopped("no Fish Audio key in the cloud (FISH_API_KEY)");
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${FISH_KEY}` } })
      .catch((e) => ({ ok: false, status: 599, text: async () => String(e) }) as unknown as Response);
    if (r.ok) return r;
    const msg = (await r.text().catch(() => "")).slice(0, 300);
    if (r.status === 402) throw new ServiceStopped("Fish Audio's balance is used up. Top it up at fish.audio (Developers → Billing)");
    if (r.status === 401 || r.status === 403) throw new ServiceStopped(`Fish Audio refused the key: ${msg}`);
    if ((r.status === 429 || r.status >= 500) && attempt < 5) { await sleep(3000 * 2 ** attempt); continue; }
    throw new Error(`Fish ${what}: ${r.status} ${msg}`);
  }
}

/** The library voices to choose from: the most used English ones with a sample, fetched once a week. */
interface LibVoice { id: string; title: string; about: string; tags: string[]; sample: string }
const POOL_FILE = path.join(DATA, "library.json");
const POOL_PAGES = 15;
const NOT_NATURAL = `You check a voice library for an audiobook. Give the ids of every voice that is NOT a plain, natural voice: one named after or imitating a real person (an actor, singer, politician, streamer, YouTuber; "Kevin Costner", "Siri" counts too), a known fictional character (cartoon, anime, game, film: "Pomni", "Mario"), a meme, or a novelty (screaming, singing, robotic, ASMR, a character impression). Judge by the title first, then the description. Reply with JSON only.`;
async function libraryPool(): Promise<LibVoice[]> {
  const saved = readJson<{ at: number; voices: LibVoice[] } | null>(POOL_FILE, null);
  if (saved && Date.now() - saved.at < 7 * 864e5 && saved.voices.length) return saved.voices;
  const voices: LibVoice[] = [];
  for (let p = 1; p <= POOL_PAGES; p++) {
    const r = await fishFetch(`https://api.fish.audio/model?page_size=100&page_number=${p}&language=en&sort_by=task_count`, {}, "library");
    const j = (await r.json()) as { items?: { _id: string; title: string; description?: string; tags?: string[]; samples?: { audio?: string }[]; dmca_taken_down?: boolean; state?: string; type?: string }[] };
    for (const m of j.items ?? []) {
      const sample = m.samples?.find((x) => x.audio)?.audio;
      if (!sample || m.dmca_taken_down || m.state !== "trained" || m.type !== "tts" || !m.description?.trim()) continue;
      voices.push({ id: m._id, title: m.title.trim().slice(0, 40), about: m.description.trim().replace(/\s+/g, " ").slice(0, 220), tags: (m.tags ?? []).slice(0, 8), sample });
    }
  }
  // celebrities, characters and novelties out (by title and description), a few hundred at a time
  const drop = new Set<string>();
  const cost = { usd: 0 };
  for (let k = 0; k < voices.length; k += 400) {
    const list = voices.slice(k, k + 400).map((v) => `${v.id} | ${v.title} | ${v.about.slice(0, 120)}`).join("\n");
    const j = JSON.parse(await speechChat(cost)(NOT_NATURAL, list, 8000, { type: "object", required: ["ids"], properties: { ids: { type: "array", items: { type: "string" } } } })) as { ids?: string[] };
    for (const x of j.ids ?? []) drop.add(x);
  }
  const kept = voices.filter((v) => !drop.has(v.id));
  writeJson(POOL_FILE, { at: Date.now(), voices: kept });
  log(`voice library: ${kept.length} natural voices of ${voices.length} (checking them cost $${cost.usd.toFixed(3)})`);
  return kept;
}
const PICK_LIBRARY = `You cast an audiobook from a library of recorded voices. For each character, choose the voices from the library that best fit how they should sound: first their sex and age, then accent and where they're from, then pitch, texture and manner. Natural storytelling voices only: never a famous person or a known character (a celebrity, a cartoon, a game character), never screaming, singing, whispering ASMR, robotic or novelty voices. Children need young voices. Characters in the same book should sound clearly different from each other, so give them different voices where you can. Use only ids from the library; never one listed as excluded for that character. Best fit first. Reply with JSON only.`;
const PICK_SCHEMA = { type: "object", required: ["picks"], properties: { picks: { type: "array", items: { type: "object", required: ["name", "ids"], properties: { name: { type: "string" }, ids: { type: "array", items: { type: "string" } } } } } } };
/** [count] library voices for each of [people] (their voice descriptions), none they've been offered already. */
async function pickLibrary(id: string, people: { name: string; voice: string; exclude: Set<string> }[], count: number) {
  const pool = await libraryPool();
  const sexOf = (t: string) => (/^\W*female\b/i.test(t) ? "female" : /^\W*male\b/i.test(t) ? "male" : "");
  const sexes = new Set(people.map((p) => sexOf(p.voice)));
  // only voices that could fit someone here (the library's tags say male or female)
  const fits = pool.filter((v) => sexes.has("") || [...sexes].some((s) => v.tags.includes(s) || new RegExp(`\\b${s}\\b`, "i").test(v.about)));
  const library = fits.map((v) => `${v.id} | ${v.title} | ${v.tags.join(", ")} | ${v.about}`).join("\n");
  const who = people.map((p) => `- ${p.name}: ${p.voice}${p.exclude.size ? `\n  excluded: ${[...p.exclude].join(", ")}` : ""}`).join("\n");
  const cost = { usd: 0 };
  const reply = await speechChat(cost)(PICK_LIBRARY, `Choose ${count} voices for each character.\n\n<characters>\n${who}\n</characters>\n\n<library>\n${library}\n</library>`, 4000, PICK_SCHEMA);
  updateBook(id, (b) => { b.speechUsd = (b.speechUsd ?? 0) + cost.usd; });
  const byId = new Map(pool.map((v) => [v.id, v]));
  const j = JSON.parse(reply) as { picks?: { name: string; ids: string[] }[] };
  const out = new Map<string, LibVoice[]>();
  for (const p of people) {
    const ids = j.picks?.find((x) => x.name.trim().toLowerCase() === p.name.toLowerCase())?.ids ?? [];
    out.set(p.name, [...new Set(ids)].map((v) => byId.get(v)).filter((v): v is LibVoice => !!v && !p.exclude.has(v.id)).slice(0, count));
  }
  return out;
}
/** A library voice's sample saved beside the character's other choices. Returns the file, relative to DATA. */
async function saveSample(dir: string, v: LibVoice) {
  fs.mkdirSync(dir, { recursive: true });
  const n = fs.readdirSync(dir).filter((f) => /^\d+\.(wav|mp3)$/.test(f)).length + 1;
  const r = await fetch(v.sample);
  if (!r.ok) throw new Error(`sample of ${v.title}: ${r.status}`);
  const f = path.join(dir, `${n}.mp3`);
  fs.writeFileSync(f, Buffer.from(await r.arrayBuffer()));
  return path.relative(DATA, f).replace(/\\/g, "/");
}
/** [count] voices designed from a description (the fallback), saved after any already there. Files relative to DATA. */
async function designVoices(desc: string, dir: string, count = 3): Promise<string[]> {
  fs.mkdirSync(dir, { recursive: true });
  const have = fs.readdirSync(dir).filter((f) => /^\d+\.(wav|mp3)$/.test(f)).length;
  const r = await fishFetch("https://api.fish.audio/v1/voice-design", {
    method: "POST", headers: { "Content-Type": "application/json", model: "voice-design-1" },
    body: JSON.stringify({ instruction: `${desc.replace(/\.?\s*$/, "")}. Clean, close studio audiobook recording.`.slice(0, 2000), reference_text: SAMPLE_TEXT, language: "en", n: count, seed: crypto.randomInt(1, 2 ** 31 - 1) }),
  }, "voice design");
  const j = (await r.json()) as { candidates?: { audio_base64: string }[] };
  const out: string[] = [];
  (j.candidates ?? []).forEach((c, k) => {
    const f = path.join(dir, `${have + k + 1}.wav`);
    fs.writeFileSync(f, Buffer.from(c.audio_base64, "base64"));
    out.push(path.relative(DATA, f).replace(/\\/g, "/"));
  });
  if (!out.length) throw new Error("Fish made no voice");
  return out;
}
function pickVoice(id: string, name: string, n: number) {
  const all = readJson<Record<string, Choices>>(choicesFile(id), {});
  const ch = all[name];
  if (!ch || !(n >= 0 && n < ch.files.length)) throw new Error("no such voice");
  ch.picked = n;
  writeJson(choicesFile(id), all);
}
/** More choices for [people] ([count] each): library voices not offered to them yet (others' picks last), else designed ones. */
async function addVoices(id: string, people: Character[], count = 3) {
  if (!people.length) return;
  const all = readJson<Record<string, Choices>>(choicesFile(id), {});
  const picked = new Set(Object.values(all).map((v) => v.ids?.[v.picked]).filter((x): x is string => !!x));
  let found = new Map<string, LibVoice[]>();
  try {
    found = await pickLibrary(id, people.map((c) => ({ name: c.name, voice: c.voice, exclude: new Set([...(all[c.name]?.ids ?? []), ...picked].filter(Boolean)) })), count);
  } catch (e) { if (e instanceof ServiceStopped) throw e; log("library pick failed:", e instanceof Error ? e.message : e); }
  const add = async (c: Character) => {
    const files: string[] = [], ids: string[] = [];
    for (const v of found.get(c.name) ?? []) {
      try { files.push(await saveSample(choicesDir(id, c.name), v)); ids.push(v.id); } catch (e) { log(e instanceof Error ? e.message : e); }
    }
    if (!files.length) { files.push(...await designVoices(c.voice, choicesDir(id, c.name), count)); ids.push(...files.map(() => "")); updateBook(id, (b) => { b.voiceUsd = (b.voiceUsd ?? 0) + 0.01; }); }
    const now = readJson<Record<string, Choices>>(choicesFile(id), {});
    const ch = now[c.name] ?? { files: [], ids: [], picked: -1 };
    ch.ids = [...(ch.ids ?? ch.files.map(() => "")), ...ids];
    ch.files.push(...files);
    if (ch.picked < 0) ch.picked = 0;
    now[c.name] = ch;
    writeJson(choicesFile(id), now);
  };
  for (let k = 0; k < people.length; k += 4) await Promise.all(people.slice(k, k + 4).map((c) => add(c).catch((e) => {
    log(`voices for ${c.name}:`, e instanceof Error ? e.message : e); if (e instanceof ServiceStopped) throw e;
  })));
}
const moreVoices = (id: string, c: Character, count = 3) => addVoices(id, [c], count);
/** A first voice for each of [people] (three offered, the first picked): one casting for them all, so they differ. */
const firstVoices = (id: string, people: Character[]) => addVoices(id, people);
/** Whose voice reads a stretch: the speaker's; narration the narrator's (the first-person teller's, if the book has one). */
function voiceName(b: Book, cast: Cast, s: Stretch) {
  if (s.speaker === "narrator") return b.narratorIs ?? NARRATOR;
  return who(cast, s.speaker)?.name ?? (b.narratorIs ?? NARRATOR);
}
/** The voice a character speaks in: a library voice's id, or a designed voice's sample. */
type Voice = { id?: string; wav?: Buffer };
function voiceOf(id: string, name: string): Voice | undefined {
  const ch = readJson<Record<string, Choices>>(choicesFile(id), {})[name];
  if (!ch || ch.picked < 0 || !ch.files[ch.picked]) return undefined;
  const vid = ch.ids?.[ch.picked];
  if (vid) return { id: vid };
  const f = path.join(DATA, ch.files[ch.picked]);
  return fs.existsSync(f) ? { wav: fs.readFileSync(f) } : undefined;
}

/** One stretch spoken in a voice. WAV, 44.1 kHz mono. */
async function say(text: string, voice: Voice | undefined) {
  const body: Record<string, unknown> = { text, format: "wav", sample_rate: 44100, normalize: true };
  if (voice?.id) body.reference_id = voice.id;
  else if (voice?.wav) body.references = [{ audio: new Uint8Array(voice.wav), text: SAMPLE_TEXT }];
  const r = await fishFetch("https://api.fish.audio/v1/tts", {
    method: "POST", headers: { "Content-Type": "application/msgpack", model: FISH_MODEL }, body: msgpack(body),
  }, "speech");
  return Buffer.from(await r.arrayBuffer());
}
/** How a stretch is played, as Fish's bracket tag ("" for plain narration). */
function tagFor(s: Stretch) {
  const style = (s.style || s.mood || "").replace(/[[\]]/g, "").trim();
  if (!style || (s.speaker === "narrator" && /^(calm|neutral|even|plain)\b/i.test(style) && (s.level ?? 1) <= 1)) return "";
  return `[${style.slice(0, 60)}] `;
}

const TEMPO = { slow: 0.94, normal: 1, fast: 1.06 } as const;
const PAUSE = { none: 0, beat: 500, long: 1100 } as const;
const TURN_MS = 120, ASIDE_MS = 350, PARAGRAPH_MS = 650;
function pauseBefore(chunks: Chunk[], dirs: Record<number, Stretch[]>, i: number) {
  const base = chunks[i].pause;
  if (base > PARAGRAPH_MS || !dirs[i - 1]) return base;
  const spoken = (k: number) => dirs[k].some((s) => s.said);
  const a = spoken(i - 1), c = spoken(i);
  return a && c ? Math.min(base, TURN_MS) : a || c ? Math.min(base, ASIDE_MS) : base;
}

function loudness(file: string): Promise<number | undefined> {
  return new Promise((ok) => {
    const p = spawn(FFMPEG, ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=framelog=quiet", "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    p.on("exit", () => { const m = /I:\s+(-?[\d.]+) LUFS/.exec(err.slice(err.lastIndexOf("Summary"))); ok(m && Number(m[1]) > -70 ? Number(m[1]) : undefined); });
    p.on("error", () => ok(undefined));
  });
}
const TARGET_LUFS = -18;
/** A paragraph's stretches joined: edges trimmed, one loudness, a breath between, the pause before it in front; AAC. */
async function joinAndEncode(parts: { file: string; tempo: number; pauseAfter: number }[], pauseMs: number, out: string): Promise<void> {
  const inputs = parts.flatMap((p) => ["-i", p.file]);
  const gains = await Promise.all(parts.map(async (p) => { const l = await loudness(p.file); return l === undefined ? 0 : Math.max(-12, Math.min(12, TARGET_LUFS - l)); }));
  const trim = "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.04,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.12,areverse";
  const chains = parts.map((p, n) => `[${n}:a]aresample=44100,${trim},volume=${gains[n].toFixed(1)}dB${p.tempo !== 1 ? `,atempo=${p.tempo}` : ""}${n ? `,adelay=${150 + parts[n - 1].pauseAfter}` : ""}[p${n}]`);
  const filter = `${chains.join(";")};${parts.map((_, n) => `[p${n}]`).join("")}concat=n=${parts.length}:v=0:a=1,alimiter=limit=0.84:level=false,adelay=${Math.max(0, Math.round(pauseMs))}[a]`;
  const tmp = path.join(path.dirname(parts[0].file), `${path.basename(out)}.tmp.m4a`);
  await new Promise<void>((ok, fail) => {
    const p = spawn(FFMPEG, ["-y", "-loglevel", "error", ...inputs, "-filter_complex", filter, "-map", "[a]", "-c:a", "aac", "-b:a", "64k", "-ac", "1", tmp], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    p.on("exit", (code) => (code === 0 ? ok() : fail(new Error(`ffmpeg: ${err}`))));
  });
  // made in local scratch space, then copied whole into the bucket
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.copyFileSync(tmp, out);
  fs.rmSync(tmp, { force: true });
}

/* ---------- the job: one book, directed and voiced a stretch at a time, until it's done or paused ---------- */
const SCRATCH = env("SCRATCH", path.join(process.env.TMPDIR ?? process.env.TEMP ?? "/tmp", "book-work"));
const FISH_PARALLEL = Number(env("FISH_PARALLEL", "4"));
async function runJob(id: string) {
  const first = loadBook(id);
  if (!first) throw new Error(`no book ${id}`);
  const v0 = first.version;
  let current = first;
  const stop = () => !current.running || current.version !== v0;
  let lastRead = 0;
  const refresh = () => { if (Date.now() - lastRead > 15e3) { current = loadBook(id) ?? current; lastRead = Date.now(); } return current; };
  const stopNow = () => stop() || (refresh(), stop());
  // progress for the phone
  const made: { t: number; chars: number }[] = [];
  let stage: Stage = { step: "direct", done: 0, total: 0, since: Date.now() };
  const writeStage = () => {
    const last = made.at(-1), firstM = made.find((x) => last && last.t - x.t < 20 * 60e3);
    const cpm = last && firstM && last.t - firstM.t > 60e3 ? (last.chars - firstM.chars) / ((last.t - firstM.t) / 60e3) : undefined;
    writeJson(stageFile(id), { ...stage, cpm, at: Date.now() });
  };
  const beat = setInterval(writeStage, 60e3);
  const voiceUsd = { usd: 0 };
  const flushCost = () => { if (voiceUsd.usd) { const u = voiceUsd.usd; voiceUsd.usd = 0; updateBook(id, (b) => { b.voiceUsd = (b.voiceUsd ?? 0) + u; }); } };
  fs.mkdirSync(SCRATCH, { recursive: true });
  let failures = 0;
  try {
    await castBook(id);
    for (;;) {
      const b = refresh();
      if (stopNow()) break;
      const chunks = chunksOf(id);
      const done = doneSet(id);
      const pending = wanted(b, chunks).filter((i) => !done.has(i));
      if (!pending.length) {
        if (b.sample) updateBook(id, (x) => { x.running = false; x.note = "Sample made: listen from here, then Generate the rest."; });
        break;
      }
      // a short first stretch so listening starts soon, then bigger ones
      const madeCount = chunks.length - pending.length;
      const size = madeCount < 20 ? 3000 : madeCount < 120 ? 12_000 : 30_000;
      const part: number[] = [];
      let chars = 0;
      for (const i of pending) { part.push(i); chars += chunks[i].text.length; if (chars >= size) break; }
      try {
        stage = { step: "direct", done: 0, total: part.length, since: Date.now() }; writeStage();
        await direct(id, part, stopNow, (n) => { stage.done = n; });
        if (stopNow()) break;
        await voice(id, part, stopNow, (n) => { stage.done = n; }, (s) => { stage = s; writeStage(); }, voiceUsd);
        made.push({ t: Date.now(), chars: chunks.reduce((n, c, i) => n + (doneSet(id).has(i) ? c.text.length : 0), 0) });
        flushCost();
        failures = 0;
        if (b.error) updateBook(id, (x) => { x.error = undefined; });
      } catch (e) {
        flushCost();
        log("work failed:", e);
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof ServiceStopped) { updateBook(id, (x) => { x.running = false; x.error = `Stopped. ${msg}. Fix it, then tap Resume.`; }); break; }
        if (++failures >= 3) { updateBook(id, (x) => { x.running = false; x.error = `Stopped after ${failures} failures in a row: ${msg}`; }); break; }
        updateBook(id, (x) => { x.error = msg; });
        await sleep(30_000);
      }
    }
  } finally {
    clearInterval(beat);
    flushCost();
    fs.rmSync(stageFile(id), { force: true });
  }
}

/** Voice paragraphs [list] (directed already): a few at a time, each paragraph's stretches then joined. */
async function voice(id: string, list: number[], stop: () => boolean, onDone: (n: number) => void, setStage: (s: Stage) => void, cost: { usd: number }) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(id), {});
  const done = doneSet(id);
  const todo = list.filter((i) => !done.has(i) && dirs[i]);
  if (!todo.length) return;
  const b = loadBook(id)!;
  const chunks = chunksOf(id);
  const cast = readJson<Cast>(castFile(id), { people: [], aliases: {} });
  // anyone speaking here with no voice yet gets one first (three offered on the phone, the first used)
  const choices = readJson<Record<string, Choices>>(choicesFile(id), {});
  const need = new Set(todo.flatMap((i) => dirs[i].map((s) => voiceName(b, cast, s))));
  const people = [...need].map((n) => findCharacter(cast.people, n)).filter((c): c is Character => !!c && !choices[c.name]?.files.length);
  if (people.length) await firstVoices(id, people);
  const refs = new Map<string, Voice | undefined>();
  const refOf = (name: string): Voice | undefined => {
    if (!refs.has(name)) refs.set(name, voiceOf(id, name));
    return refs.get(name) ?? (name !== NARRATOR && !b.narratorIs ? refOf(NARRATOR) : undefined);
  };

  setStage({ step: "voice", done: 0, total: todo.length, since: Date.now() });
  let next = 0, finished = 0;
  const work = async () => {
    while (next < todo.length && !stop()) {
      const i = todo[next++];
      const parts: { file: string; tempo: number; pauseAfter: number }[] = [];
      for (const [n, s] of dirs[i].entries()) {
        if (!/\w/.test(s.text)) continue;
        const text = tagFor(s) + s.text;
        const wav = await say(text, refOf(voiceName(b, cast, s)));
        cost.usd += Buffer.byteLength(text) * FISH_USD_PER_BYTE;
        const f = path.join(SCRATCH, `${id.replace(/[^\w.-]/g, "_")}-${i}-${n}.wav`);
        fs.writeFileSync(f, wav);
        parts.push({ file: f, tempo: TEMPO[s.pace ?? "normal"], pauseAfter: PAUSE[s.pause ?? "none"] });
      }
      if (stop()) { parts.forEach((p) => fs.rmSync(p.file, { force: true })); return; }
      if (!parts.length) continue;
      const prev = dirs[i - 1]?.[dirs[i - 1].length - 1];
      await joinAndEncode(parts, pauseBefore(chunks, dirs, i) + PAUSE[prev?.pause ?? "none"], clipFile(id, i));
      parts.forEach((p) => fs.rmSync(p.file, { force: true }));
      onDone(++finished);
    }
  };
  await Promise.all(Array.from({ length: FISH_PARALLEL }, work));
  log(`${b.title}: ${finished} paragraphs voiced`);
}

/* ---------- starting a job: a Cloud Run job execution (or, locally, this process) ---------- */
const PROJECT = env("GOOGLE_CLOUD_PROJECT"), REGION = env("REGION", "us-east1"), JOB = env("JOB_NAME", "book-reader-maker");
async function startJob(id: string) {
  const b = loadBook(id);
  if (!b) return;
  // one at a time: a job that spoke lately is still at it
  const st = readJson<Stage | null>(stageFile(id), null);
  if (st && Date.now() - (st.at ?? 0) < JOB_SILENT_MS) return;
  if (b.jobAt && Date.now() - b.jobAt < 3 * 60e3) return; // just started; it hasn't spoken yet
  if (!PROJECT) {
    updateBook(id, (x) => { x.jobAt = Date.now(); }); log(`(local) making ${b.title} here`); void runJob(id).catch((e) => log("job failed:", e)); return; }
  const tok = (await (await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token", { headers: { "Metadata-Flavor": "Google" } })).json()) as { access_token: string };
  const r = await fetch(`https://run.googleapis.com/v2/projects/${PROJECT}/locations/${REGION}/jobs/${JOB}:run`, {
    method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ overrides: { containerOverrides: [{ args: ["cloud/hub.ts", "job", id] }] } }),
  });
  if (!r.ok) { const t = await r.text(); log("couldn't start the job:", r.status, t.slice(0, 300)); throw new Error(`couldn't start making it (${r.status})`); }
  updateBook(id, (x) => { x.jobAt = Date.now(); });
  log(`${b.title}: job started`);
}

/* ---------- HTTP: the phone's API ---------- */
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
const sameToken = (t: string) => !!TOKEN && t.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
const allBooks = () => fs.readdirSync(BOOKS).map((d) => readJson<Book | null>(path.join(BOOKS, d, "book.json"), null)).filter((b): b is Book => !!b);

function serve() {
  if (!TOKEN) throw new Error("set TOKEN");
  http.createServer(async (req, res) => {
    const origin = req.headers.origin ?? "";
    const cors: Record<string, string> = ORIGINS.includes(origin)
      ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, x-desktop-token", "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS", vary: "origin" }
      : {};
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    if (!sameToken(String(req.headers["x-desktop-token"] ?? ""))) return json(res, 401, { error: "wrong code" }, cors);
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] === "status") return json(res, 200, { ok: true, stamp: RENDER_STAMP, books: allBooks().map(progress) }, cors);
      if (parts[0] === "log" && req.method === "POST") {
        const j = JSON.parse(await body(req, 1e6)) as { build?: string; entries?: { t: number; level: string; msg: string }[] };
        for (const e of (j.entries ?? []).slice(-100)) log(`phone ${String(j.build ?? "").slice(0, 20)} ${String(e.level).slice(0, 5)}: ${String(e.msg).slice(0, 1000)}`);
        return json(res, 200, { ok: true }, cors);
      }
      if (parts[0] !== "books" || !parts[1]) return json(res, 404, { error: "not found" }, cors);
      const id = decodeURIComponent(parts[1]);
      let b = loadBook(id);
      if (req.method === "PUT" && parts.length === 2) {
        const j = JSON.parse(await body(req)) as { title: string; chunks: Chunk[]; startAt?: number; run?: boolean };
        if (!Array.isArray(j.chunks) || !j.chunks.length) return json(res, 400, { error: "no paragraphs" }, cors);
        const chunks = j.chunks.map((c) => ({ text: String(c.text), pause: Number(c.pause) || 0 }));
        const old = b ? chunksOf(id) : [];
        const sameText = b && JSON.stringify(old.map((c) => c.text)) === JSON.stringify(chunks.map((c) => c.text));
        if (b && sameText) {
          if (JSON.stringify(old) !== JSON.stringify(chunks)) writeJson(path.join(dirOf(id), "chunks.json"), chunks);
        } else {
          // the book's text changed: start over, keeping the characters' voices
          if (b) for (const f of fs.readdirSync(dirOf(id))) if (f !== "voices") fs.rmSync(path.join(dirOf(id), f), { recursive: true, force: true });
          writeJson(path.join(dirOf(id), "chunks.json"), chunks);
          b = { id, title: String(j.title ?? ""), startAt: 0, running: false, version: (b?.version ?? 0) + 1, stamp: RENDER_STAMP };
        }
        b.startAt = Math.min(chunks.length - 1, Math.max(0, Number(j.startAt) || 0));
        if (j.run !== undefined) { b.running = !!j.run; b.error = undefined; }
        saveBook(b);
        if (b.running) await startJob(id);
        return json(res, 200, progress(b), cors);
      }
      if (!b) return json(res, 404, { error: "this book isn't on the desktop" }, cors);
      if (req.method === "GET" && parts.length === 2) return json(res, 200, progress(b), cors);
      if (req.method === "POST" && (parts[2] === "start" || parts[2] === "pause")) {
        b = updateBook(id, (x) => {
          x.running = parts[2] === "start"; x.error = undefined;
          if (x.running) { x.sample = url.searchParams.get("sample") ? SAMPLE_CHARS : undefined; if (!x.sample) x.note = undefined; }
        })!;
        if (b.running) await startJob(id);
        return json(res, 200, progress(b), cors);
      }
      if (req.method === "DELETE" && parts.length === 2) {
        updateBook(id, (x) => { x.running = false; x.version++; });
        fs.rmSync(dirOf(id), { recursive: true, force: true });
        return json(res, 200, { ok: true }, cors);
      }
      if (parts[2] === "cast") {
        let cast = readJson<Cast>(castFile(id), { people: [], aliases: {} });
        const lines = new Map<string, number>();
        for (const st of Object.values(readJson<Record<number, Stretch[]>>(directionsFile(id), {})))
          for (const s of st) if (s.said && s.speaker !== "narrator") lines.set(s.speaker, (lines.get(s.speaker) ?? 0) + 1);
        let all = readJson<Record<string, Choices>>(choicesFile(id), {});
        const person = (c: Character) => {
          const ch = all[c.name];
          return { name: c.name, about: b!.castAbout?.[c.name], voice: c.voice, lines: lines.get(c.name) || b!.castLines?.[c.name] || 0,
            choices: ch?.files.length ?? 0, picked: ch?.picked ?? -1 };
        };
        const list = () => cast.people.filter((c) => lines.has(c.name) || all[c.name] || b!.castLines?.[c.name]).map(person).sort((x, y) => y.lines - x.lines);
        if ((req.method === "GET" && parts.length === 3) || (req.method === "POST" && parts[3] === "find" && parts.length === 4)) {
          if (req.method === "POST") { await castBook(id); cast = readJson<Cast>(castFile(id), cast); b = loadBook(id)!; }
          return json(res, 200, { people: list() }, cors);
        }
        if (req.method === "POST" && parts[3] === "voices" && parts.length === 4) {
          const todo = cast.people.filter((c) => (lines.has(c.name) || b!.castLines?.[c.name]) && !all[c.name]?.files.length);
          await firstVoices(id, todo);
          all = readJson<Record<string, Choices>>(choicesFile(id), {});
          b = loadBook(id)!;
          return json(res, 200, { people: list() }, cors);
        }
        const c = parts[3] ? who(cast, decodeURIComponent(parts[3])) : undefined;
        if (!c) return json(res, 404, { error: "nobody by that name" }, cors);
        if (req.method === "GET" && parts[4] !== undefined) {
          const f = all[c.name]?.files[Number(parts[4])];
          if (!f || !fs.existsSync(path.join(DATA, f))) return json(res, 404, { error: "no such voice" }, cors);
          const data = fs.readFileSync(path.join(DATA, f));
          res.writeHead(200, { ...cors, "content-type": f.endsWith(".mp3") ? "audio/mpeg" : "audio/wav", "content-length": String(data.length) });
          return res.end(data);
        }
        if (req.method === "POST" && parts[4] === "more") {
          await moreVoices(id, c, Math.min(4, Math.max(1, Number(url.searchParams.get("n")) || 3)));
          all = readJson<Record<string, Choices>>(choicesFile(id), {});
          return json(res, 200, { person: person(c) }, cors);
        }
        if (req.method === "POST" && parts[4] === "pick" && parts[5] !== undefined) {
          pickVoice(id, c.name, Number(parts[5]));
          all = readJson<Record<string, Choices>>(choicesFile(id), {});
          // their lines already made are made again in the new voice
          const dirs = readJson<Record<number, Stretch[]>>(directionsFile(id), {});
          const done = doneSet(id);
          let redo = 0;
          for (const [i, st] of Object.entries(dirs)) {
            if (!done.has(Number(i))) continue;
            if (st.some((s) => voiceName(b!, cast, s) === c.name)) { fs.rmSync(clipFile(id, Number(i)), { force: true }); redo++; }
          }
          log(`${b.title}: ${c.name} now has voice ${Number(parts[5]) + 1}; ${redo} paragraphs to make again`);
          if (redo) { b = updateBook(id, (x) => { x.version++; x.running = true; x.error = undefined; })!; await startJob(id); }
          return json(res, 200, { person: person(c), redo }, cors);
        }
        return json(res, 404, { error: "not found" }, cors);
      }
      if (req.method === "GET" && parts[2] === "clip" && parts[3]) {
        const i = Number(parts[3]);
        const f = clipFile(id, i);
        if (!fs.existsSync(f)) {
          // asked for audio that isn't made and nothing is making it: start a job (a phone resuming after a stop)
          if (b.running) await startJob(id).catch(() => {});
          return json(res, 202, { ready: false, ...progress(b) }, cors);
        }
        const data = fs.readFileSync(f);
        res.writeHead(200, { ...cors, "content-type": "audio/mp4", "content-length": String(data.length), "x-render": RENDER_STAMP });
        return res.end(data);
      }
      return json(res, 404, { error: "not found" }, cors);
    } catch (e) {
      log("request failed:", e);
      return json(res, e instanceof ServiceStopped ? 503 : 500, { error: e instanceof Error ? e.message : String(e) }, cors);
    }
  }).listen(PORT, () => log(`book-reader cloud on :${PORT}`));
}

const [mode, arg] = process.argv.slice(2);
if (mode === "job") {
  runJob(arg).then(() => { log("job done"); process.exit(0); }, (e) => { log("job failed:", e); process.exit(1); });
} else serve();
