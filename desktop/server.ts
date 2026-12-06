// The desktop audiobook maker. The phone sends a book's paragraphs; this works through them with a
// local director (llama.cpp) and the local voice (Qwen3-TTS, in voice_worker.py), and the phone
// streams the finished paragraphs back as they're made. Nothing here talks to the internet.
//
// Run: node desktop/server.ts   (Node 24+; settings in %USERPROFILE%\book-reader-local\config.json)
// It listens on 127.0.0.1 only; `tailscale serve` puts it on your private network over HTTPS.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { DIRECTOR, directionRequest, parseDirections, cutIntoStretches, findCharacter, type Character, type Stretch } from "../src/direction.ts";

/* ---------- settings ---------- */
const HOME = process.env.BOOK_READER_HOME ?? path.join(os.homedir(), "book-reader-local");
const CONFIG = path.join(HOME, "config.json");
interface Config {
  port: number;
  token: string;             // the phone sends this with every request
  origins: string[];         // pages allowed to call this server
  llamaServer: string;       // llama-server.exe
  llmModel: string;          // the director's model (gguf)
  python: string;            // python with torch + qwen_tts
  voiceModel: string;        // Qwen3-TTS VoiceDesign folder
  speakerModel: string;      // WavLM speaker-verification folder (keeps voices consistent)
  ffmpeg: string;
  narrator: string;          // how the narrator always sounds
}
function loadConfig(): Config {
  const defaults: Config = {
    port: 8790,
    token: crypto.randomBytes(24).toString("base64url"),
    origins: ["https://tylerpedraja.github.io", "http://localhost:5180", "http://localhost:5173"],
    llamaServer: path.join(HOME, "llama", "llama-server.exe"),
    llmModel: path.join(HOME, "models", "llm", "Qwen3-14B-Q4_K_M.gguf"),
    python: path.join(HOME, "tts-venv", "Scripts", "python.exe"),
    voiceModel: path.join(HOME, "models", "Qwen3-TTS-12Hz-1.7B-VoiceDesign"),
    speakerModel: path.join(HOME, "models", "wavlm-base-plus-sv"),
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
}
// stamp on everything made, so a later change of model or method never mixes into a book
// (v2: one narrator performs every character, like a studio audiobook)
const RENDER_STAMP = "qwen3tts-vd-1.7b|director-v1|one-narrator-v2";

const dirOf = (id: string) => path.join(BOOKS, id.replace(/[^\w.-]/g, "_"));
const readJson = <T>(f: string, fallback: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return fallback; } };
const writeJson = (f: string, v: unknown) => { fs.writeFileSync(f + ".tmp", JSON.stringify(v)); fs.renameSync(f + ".tmp", f); };

const books = new Map<string, Book>();
for (const d of fs.readdirSync(BOOKS)) {
  const b = readJson<Book | null>(path.join(BOOKS, d, "book.json"), null);
  if (!b) continue;
  // made a different way before: keep the directions, make the audio again
  if (b.stamp !== RENDER_STAMP) {
    for (const sub of ["clips", "refs", "work"]) fs.rmSync(path.join(BOOKS, d, sub), { recursive: true, force: true });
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
  return { id: b.id, title: b.title, stamp: RENDER_STAMP, total: b.chunks.length, done, readyFrom: b.startAt, readyTo: (b.startAt + ahead) % Math.max(1, b.chunks.length), aheadCount: ahead, running: b.running, error: b.error };
}

/* ---------- the director (local LLM, on the GPU while it works) ---------- */
let llama: ChildProcess | undefined;
const LLAMA_PORT = cfg.port + 1;
async function startLlama() {
  if (llama) return;
  log("director: loading");
  llama = spawn(cfg.llamaServer, ["-m", cfg.llmModel, "-ngl", "99", "--device", "Vulkan0", "-c", "8192", "--port", String(LLAMA_PORT), "--host", "127.0.0.1"], { stdio: "ignore" });
  llama.on("exit", () => (llama = undefined));
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    try { if ((await fetch(`http://127.0.0.1:${LLAMA_PORT}/health`)).ok) return; } catch { /* not yet */ }
  }
  throw new Error("the director's model didn't start");
}
async function stopLlama() {
  if (!llama) return;
  const p = llama; llama = undefined;
  p.kill();
  await new Promise((ok) => (p.exitCode !== null ? ok(0) : p.once("exit", ok)));
  await sleep(1500); // let the GPU memory go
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
const MARKS_SCHEMA = { type: "object", required: ["cast", "p"], properties: {
  cast: { type: "array", items: { type: "object", required: ["name", "voice"], properties: { name: { type: "string" }, voice: { type: "string" } } } },
  p: { type: "array", items: { type: "array", items: { type: "object", required: ["at", "speaker", "style", "level"], properties: {
    at: { type: "string" }, speaker: { type: "string" }, style: { type: "string" }, level: { type: "integer", minimum: 1, maximum: 5 } } } } } } };
const CASTING = `You cast an audiobook. Some people speak in the book but have no voice yet. For each name: if it is another name for someone already in the cast (a nickname, a surname, a title), give "same_as" with that cast name. Otherwise give "voice": 8 to 15 words fixing how they always sound: gender, age, pitch, pace, accent, texture. Base it on the passages; keep it believable. Reply with JSON only: {"people":[{"name":"…","same_as":"…"} or {"name":"…","voice":"…"}]}`;
const CASTING_SCHEMA = { type: "object", required: ["people"], properties: { people: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, same_as: { type: "string" }, voice: { type: "string" } } } } } };

interface Cast { people: Character[]; aliases: Record<string, string> }
const castFile = (b: Book) => path.join(dirOf(b.id), "cast.json");
const directionsFile = (b: Book) => path.join(dirOf(b.id), "directions.json");
/** A speaker's cast entry, through nicknames the casting call found. */
function who(cast: Cast, name: string) {
  const real = cast.aliases[name.toLowerCase()] ?? name;
  return findCharacter(cast.people, real);
}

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
    let marks, newCast: Character[];
    try {
      ({ marks, newCast } = parseDirections(await chat(DIRECTOR, req.text, req.maxTokens, MARKS_SCHEMA), passages));
    } catch (e) { log("director failed, reading plainly:", e); marks = passages.map(() => []); newCast = []; }
    for (const c of newCast) if (!who(cast, c.name)) cast.people.push(c);
    // anyone who speaks without a voice gets one (or is matched to someone already cast) before a word is voiced
    const unknown = [...new Set(marks.flat().map((m) => m.speaker ?? "").filter((s) => s && !/^narrat/i.test(s) && !who(cast, s)))];
    if (unknown.length) {
      try {
        const castText = cast.people.map((c) => `- ${c.name}: ${c.voice}`).join("\n") || "(nobody yet)";
        const j = JSON.parse(await chat(CASTING, `Book: ${b.title}\n\n<cast>\n${castText}\n</cast>\n\nNeed voices: ${unknown.join(", ")}\n\n${passages.join("\n\n")}`, 600, CASTING_SCHEMA)) as { people: { name: string; same_as?: string; voice?: string }[] };
        for (const p of j.people ?? []) {
          const same = p.same_as && who(cast, p.same_as);
          if (same) cast.aliases[p.name.toLowerCase()] = same.name;
          else if (p.voice && !who(cast, p.name)) cast.people.push({ name: p.name.trim().slice(0, 60), voice: p.voice.trim().slice(0, 160) });
        }
      } catch (e) { log("casting failed:", e); }
    }
    batch.forEach((i, n) => {
      const named = marks[n].map((m) => ({ ...m, speaker: m.speaker && !/^narrat/i.test(m.speaker) ? who(cast, m.speaker)?.name ?? "narrator" : "narrator" }));
      dirs[i] = cutIntoStretches(b.chunks[i].text, named, cast.people);
    });
    writeJson(directionsFile(b), dirs);
    writeJson(castFile(b), cast);
  }
}

/* ---------- the voice (voice_worker.py, on the GPU while it works) ---------- */
let worker: { p: ChildProcess; next: number; waiting: Map<number, (r: WorkerReply) => void>; buf: string } | undefined;
interface WorkerReply { id: number; ok: boolean; error?: string; [k: string]: unknown }
async function startWorker() {
  if (worker) return;
  log("voice: loading");
  const p = spawn(cfg.python, [path.join(import.meta.dirname, "voice_worker.py"), cfg.voiceModel, cfg.speakerModel], {
    env: { ...process.env, MIOPEN_FIND_MODE: "1", PYTHONUNBUFFERED: "1" }, stdio: ["pipe", "pipe", "inherit"],
  });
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
function ask(msg: object): Promise<WorkerReply> {
  const w = worker;
  if (!w) return Promise.resolve({ id: 0, ok: false, error: "the voice isn't running" });
  const id = w.next++;
  return new Promise((ok) => { w.waiting.set(id, ok); w.p.stdin!.write(JSON.stringify({ ...msg, id }) + "\n"); });
}

/** How a stretch is read. One narrator reads everything, as in a studio audiobook: a character's
 *  lines are performed in the narrator's own voice, shaded toward how that character sounds. */
function performance(cast: Cast, speaker: string, mood: string) {
  const c = speaker === "narrator" ? undefined : who(cast, speaker);
  return c ? `voicing ${c.name}'s line, suggesting ${c.voice} through the narrator's own voice (a shading, not an impression): ${mood}` : mood;
}

/** Voice paragraphs [list] (already directed), a few at a time, in order. */
async function voice(b: Book, list: number[], stop: () => boolean) {
  const dirs = readJson<Record<number, Stretch[]>>(directionsFile(b), {});
  const cast = readJson<Cast>(castFile(b), { people: [], aliases: {} });
  const todo = list.filter((i) => !isDone(b, i) && dirs[i]);
  if (!todo.length) return;
  await startWorker();
  fs.mkdirSync(path.join(dirOf(b.id), "clips"), { recursive: true });
  fs.mkdirSync(path.join(dirOf(b.id), "refs"), { recursive: true });
  // about 12 stretches a go: several paragraphs at once is much faster than one at a time
  for (let k = 0; k < todo.length && !stop();) {
    const group: number[] = [];
    let stretches = 0;
    while (k < todo.length && (group.length === 0 || stretches + dirs[todo[k]].length <= 14)) { stretches += dirs[todo[k]].length; group.push(todo[k++]); }
    const items = group.flatMap((i) => dirs[i].map((s, n) => ({
      chunk: i, n, text: s.text, voice: cfg.narrator, mood: performance(cast, s.speaker, s.mood),
      ref: path.join(dirOf(b.id), "refs", "narrator.npy"), // every line is checked against the narrator's voice
    })));
    const out = path.join(dirOf(b.id), "work");
    fs.mkdirSync(out, { recursive: true });
    const r = await ask({ op: "lines", items: items.map((x) => ({ text: x.text, voice: x.voice, mood: x.mood, ref: x.ref, out: path.join(out, `${x.chunk}-${x.n}.wav`) })) });
    if (!r.ok) throw new Error(r.error);
    for (const i of group) {
      const parts = dirs[i].map((_, n) => path.join(out, `${i}-${n}.wav`));
      await joinAndEncode(parts, b.chunks[i].pause, clipFile(b, i));
      parts.forEach((f) => fs.rmSync(f, { force: true }));
    }
  }
}

/** One paragraph's stretches joined (short breath between), the pause before it added, as AAC. */
function joinAndEncode(parts: string[], pauseMs: number, out: string): Promise<void> {
  // edges trimmed of the voice's own loose quiet; then our pause in front and a breath between stretches
  const inputs = parts.flatMap((f) => ["-i", f]);
  const trim = "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.04,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.12,areverse";
  const chains = parts.map((_, n) => `[${n}:a]${trim}${n ? ",adelay=150" : ""}[p${n}]`);
  const filter = `${chains.join(";")};${parts.map((_, n) => `[p${n}]`).join("")}concat=n=${parts.length}:v=0:a=1,adelay=${Math.max(0, Math.round(pauseMs))}[a]`;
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
      try {
        // the first stretch is short, so listening can start soon; after that, about an hour of reading at a go
        const pending = order(b).filter((i) => !isDone(b, i));
        const firstRun = pending.length === b.chunks.length;
        let chars = 0;
        const window: number[] = [];
        for (const i of pending) { window.push(i); chars += b.chunks[i].text.length; if (chars >= (firstRun ? 4000 : 50_000)) break; }
        await stopWorker();
        await direct(b, window, stop);
        await stopLlama();
        if (stop()) continue;
        await voice(b, window, stop);
        b.error = undefined;
      } catch (e) {
        log("work failed:", e);
        b.error = e instanceof Error ? e.message : String(e);
        saveBook(b);
        await stopWorker(); await stopLlama();
        await sleep(30_000); // a GPU hiccup: wait, then carry on where it stopped
      }
    }
  } finally {
    await stopWorker(); await stopLlama();
    busy = false;
  }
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
    if (parts[0] !== "books" || !parts[1]) return json(res, 404, { error: "not found" }, cors);
    const id = decodeURIComponent(parts[1]);
    let b = books.get(id);
    if (req.method === "PUT" && parts.length === 2) {
      const j = JSON.parse(await body(req)) as { title: string; chunks: Chunk[]; startAt?: number; run?: boolean };
      if (!Array.isArray(j.chunks) || !j.chunks.length) return json(res, 400, { error: "no paragraphs" }, cors);
      const chunks = j.chunks.map((c) => ({ text: String(c.text), pause: Number(c.pause) || 0 }));
      const same = b && JSON.stringify(b.chunks) === JSON.stringify(chunks);
      if (!b || !same) {
        if (b) fs.rmSync(dirOf(id), { recursive: true, force: true }); // the book changed: start over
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
  void work();
});
