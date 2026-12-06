// Reading aloud with Google Cloud Text-to-Speech (Chirp 3 HD voices).
// Audio is made a paragraph at a time, only just ahead of the listener, and every clip is
// kept on the phone so hearing a passage again costs nothing.
import { db, getSettings, type BookRec } from "./db";
import { recordSpend, spendSince, startOfMonth } from "./cost";

const BASE = (import.meta.env.VITE_TTS_BASE as string | undefined) || "https://texttospeech.googleapis.com";

/** A few Chirp 3 HD voices; any other Chirp 3 HD name works too. */
export const VOICES: [name: string, label: string][] = [
  ["en-US-Chirp3-HD-Charon", "Charon · low, calm"],
  ["en-US-Chirp3-HD-Iapetus", "Iapetus · warm"],
  ["en-US-Chirp3-HD-Orus", "Orus · firm"],
  ["en-US-Chirp3-HD-Kore", "Kore · bright"],
  ["en-US-Chirp3-HD-Aoede", "Aoede · light"],
  ["en-US-Chirp3-HD-Leda", "Leda · young"],
  ["en-GB-Chirp3-HD-Charon", "Charon · British"],
  ["en-GB-Chirp3-HD-Kore", "Kore · British"],
];

// Chirp 3 HD: first million characters each month free, then $30 per million.
export const FREE_CHARS_PER_MONTH = 1_000_000;
export const USD_PER_CHAR = 30 / 1_000_000;

export class NoTtsKeyError extends Error {
  constructor() { super("Add a Google Text-to-Speech key in Settings to read aloud."); this.name = "NoTtsKeyError"; }
}

/** Reading aloud was stopped before this clip was made (for example, over the spending limit). */
export class StoppedError extends Error {
  constructor() { super("Stopped"); this.name = "StoppedError"; }
}

export class TtsError extends Error {
  constructor(public status: number, detail?: string) {
    super(ttsMessage(status, detail));
    this.name = "TtsError";
  }
}

function ttsMessage(status: number, detail = "") {
  if (/API key not valid|API_KEY_INVALID/i.test(detail)) return "Google didn't accept the read-aloud key. Check it in Settings.";
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(detail)) return "Turn on the Cloud Text-to-Speech API for this key's Google Cloud project, then try again.";
  if (/billing/i.test(detail)) return "Google needs billing turned on for this project (the free allowance still applies).";
  if (status === 429) return "Google says too many requests. Try again in a minute.";
  if (status === 0) return "Couldn't reach Google. Check your connection.";
  return `Read aloud failed (${status})${detail ? `: ${detail}` : ""}`;
}

function b64ToBytes(s: string): ArrayBuffer {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** What kind of audio the bytes are (Google sends MP3; the test stand-in sends WAV). */
export function audioType(bytes: ArrayBuffer) {
  const b = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 ? "audio/wav" : "audio/mpeg";
}

export async function synthesize(text: string, voice: string, key: string): Promise<ArrayBuffer> {
  const languageCode = voice.split("-").slice(0, 2).join("-");
  let r: Response;
  try {
    r = await fetch(`${BASE}/v1/text:synthesize`, {
      method: "POST",
      // the key goes in a header, never in the address
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ input: { text }, voice: { languageCode, name: voice }, audioConfig: { audioEncoding: "MP3" } }),
    });
  } catch {
    throw new TtsError(0);
  }
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json()).error?.message ?? ""; } catch { /* not JSON */ }
    throw new TtsError(r.status, detail);
  }
  const j = await r.json() as { audioContent?: string };
  if (!j.audioContent) throw new TtsError(r.status, "no audio in the reply");
  return b64ToBytes(j.audioContent);
}

/** Characters already read aloud this month, and what the next `chars` would cost. */
export async function audioCost(chars: number) {
  const { recs } = await spendSince(startOfMonth());
  const used = recs.filter((r) => r.kind === "audio" && r.model.includes("Chirp")).reduce((a, r) => a + r.inputTokens, 0);
  const free = Math.max(0, FREE_CHARS_PER_MONTH - used);
  return { used, usd: Math.max(0, chars - free) * USD_PER_CHAR };
}

export function hash(s: string) {
  // two independent 32-bit hashes: plenty to tell paragraphs apart
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995); b ^= b >>> 15;
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}${s.length.toString(36)}`;
}

export interface Clip { bytes: ArrayBuffer; type: string; cached: boolean }

// Keyed by the words (and how they're read), not where they are: the same text read twice is made once.
export const clipKey = (bookId: string, voice: string, text: string) => `${bookId}|${voice}|${hash(text)}`;

/** A passage to read: its text, and for expressive reading its sentences with a direction each. */
export interface Speech { text: string; sentences?: string[]; styles?: string[] }

/** The voice as each engine names it: Chirp "en-US-Chirp3-HD-Charon", Gemini "Charon". */
export const geminiVoice = (chirpVoice: string) => chirpVoice.split("-").pop() || "Charon";

/** The clip from the phone if it's been made before, otherwise from Google (and kept). */
export async function clip(book: BookRec, speech: Speech, beforeSpend?: (usd: number) => Promise<boolean>): Promise<Clip> {
  const s = await getSettings();
  const expressive = s.ttsEngine === "gemini" && speech.styles?.length;
  const voice = expressive ? `${s.ttsGeminiModel}/${geminiVoice(s.ttsVoice)}` : s.ttsVoice;
  const key = clipKey(book.id, voice, expressive ? `${speech.text}\u0000${speech.styles!.join("|")}` : speech.text);
  const d = await db();
  const saved = await d.get("audio", key);
  if (saved) return { bytes: saved.bytes, type: saved.type, cached: true };
  if (!s.ttsKey) throw new NoTtsKeyError();

  let bytes: ArrayBuffer, usd: number, inputTokens: number, outputTokens: number;
  if (expressive) {
    const estimate = geminiCost(s.ttsGeminiModel, speech.text.length, speech.text.length / 15);
    if (beforeSpend && !(await beforeSpend(estimate))) throw new StoppedError();
    bytes = await synthesizeGemini(speech.sentences!, speech.styles!, geminiVoice(s.ttsVoice), s.ttsGeminiModel, s.ttsKey);
    const seconds = wavSeconds(bytes);
    inputTokens = Math.ceil((speech.text.length + speech.styles!.join(" ").length) / 4);
    outputTokens = Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND);
    usd = geminiCostTokens(s.ttsGeminiModel, inputTokens, outputTokens);
  } else {
    usd = (await audioCost(speech.text.length)).usd;
    if (beforeSpend && !(await beforeSpend(usd))) throw new StoppedError();
    bytes = await synthesize(speech.text, s.ttsVoice, s.ttsKey);
    inputTokens = speech.text.length;
    outputTokens = 0;
  }
  const type = audioType(bytes);
  await d.put("audio", { key, bookId: book.id, bytes, type, chars: speech.text.length, ts: Date.now() });
  await recordSpend({
    ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "audio", model: voice,
    inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, usd, estimatedPrice: !!expressive,
  });
  void trimSavedAudio();
  return { bytes, type, cached: false };
}

/* ---------- expressive reading: Gemini text-to-speech ---------- */

const GEMINI_BASE = (import.meta.env.VITE_GEMINI_BASE as string | undefined) || "https://generativelanguage.googleapis.com";
export const AUDIO_TOKENS_PER_SECOND = 25;

/** Gemini TTS list prices, USD per million tokens (text in, audio out). Rates double on 1 Jan 2027. */
export const GEMINI_MODELS: [id: string, label: string][] = [
  ["gemini-3.8-flash-lite-tts", "Flash-Lite"],
  ["gemini-3.8-flash-tts", "Flash"],
];
function geminiRates(model: string, now = Date.now()) {
  const later = now >= Date.UTC(2027, 0, 1);
  const lite = model.includes("lite");
  return { input: later ? 1 : 0.5, output: (lite ? 6 : 9) * (later ? 2 : 1) };
}
export function geminiCostTokens(model: string, inTokens: number, outTokens: number) {
  const r = geminiRates(model);
  return (inTokens * r.input + outTokens * r.output) / 1_000_000;
}
/** Rough cost before asking: speech runs at about 15 characters a second. */
export function geminiCost(model: string, chars: number, seconds: number) {
  return geminiCostTokens(model, chars / 4, seconds * AUDIO_TOKENS_PER_SECOND);
}
/** Rough cost of an hour of listening, for the settings screen (including Claude's directions). */
export function geminiHourly(model: string) {
  return geminiCost(model, 54_000, 3600) + 0.01;
}
export const CHIRP_HOURLY = 50_000 * USD_PER_CHAR;

/** Length of a WAV clip (16-bit PCM). */
export function wavSeconds(bytes: ArrayBuffer) {
  if (bytes.byteLength < 44 || audioType(bytes) !== "audio/wav") return bytes.byteLength / 16_000; // MP3 at ~128 kbps
  const v = new DataView(bytes);
  const byteRate = v.getUint32(28, true) || 48_000;
  return (bytes.byteLength - 44) / byteRate;
}

/** One request per passage; each sentence is its own turn with its own delivery direction. */
export async function synthesizeGemini(sentences: string[], styles: string[], voice: string, model: string, key: string): Promise<ArrayBuffer> {
  const body = {
    model,
    input: [{
      type: "user_input",
      content: sentences.map((text, i) => ({
        type: "text",
        text,
        annotations: [{ type: "speech_metadata", style: styles[i] || "calm, even narration" }],
      })),
    }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice }] },
  };
  let r: Response;
  try {
    r = await fetch(`${GEMINI_BASE}/v1beta/interactions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
    });
  } catch {
    throw new TtsError(0);
  }
  if (!r.ok) {
    let detail = "";
    try { detail = (await r.json()).error?.message ?? ""; } catch { /* not JSON */ }
    if (/Generative Language API has not been used|generativelanguage.*disabled|SERVICE_DISABLED/i.test(detail))
      throw new TtsError(r.status, "Turn on the Generative Language API for this key's Google Cloud project (and allow it in the key's API restrictions).");
    throw new TtsError(r.status, detail);
  }
  type Step = { type?: string; content?: { type?: string; data?: string }[] };
  const j = await r.json() as { steps?: Step[] };
  const audio = (j.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).filter((c) => c.type === "audio" && c.data);
  const data = audio[audio.length - 1]?.data;
  if (!data) throw new TtsError(r.status, "no audio in the reply");
  return b64ToBytes(data);
}

/* ---------- silence, for pauses between chapters and scenes ---------- */

const silences = new Map<number, ArrayBuffer>();
export function silence(ms: number): ArrayBuffer {
  let b = silences.get(ms);
  if (!b) {
    const rate = 8000, n = Math.round((rate * ms) / 1000);
    b = new ArrayBuffer(44 + n * 2);
    const v = new DataView(b);
    const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
    silences.set(ms, b);
  }
  return b;
}

/* ---------- keeping saved audio to a sensible size ---------- */

const MAX_SAVED_BYTES = 1.5e9; // Gemini audio is uncompressed (about 170 MB an hour)
let trimming = false;
async function trimSavedAudio() {
  if (trimming) return;
  trimming = true;
  try {
    const d = await db();
    let total = 0;
    const meta: { key: string; ts: number; size: number }[] = [];
    let cursor = await d.transaction("audio").store.openCursor();
    while (cursor) {
      const size = cursor.value.bytes.byteLength;
      total += size;
      meta.push({ key: cursor.value.key, ts: cursor.value.ts, size });
      cursor = await cursor.continue();
    }
    if (total <= MAX_SAVED_BYTES) return;
    meta.sort((a, b) => a.ts - b.ts); // oldest first
    for (const m of meta) {
      if (total <= MAX_SAVED_BYTES * 0.9) break;
      await d.delete("audio", m.key);
      total -= m.size;
    }
  } finally {
    trimming = false;
  }
}

/* ---------- sentences ---------- */

/** A passage split into sentences (very short pieces join the one before). */
export function sentencesOf(text: string): string[] {
  let parts: string[];
  const Seg = (Intl as unknown as { Segmenter?: new (l: string, o: { granularity: string }) => { segment(t: string): Iterable<{ segment: string }> } }).Segmenter;
  if (Seg) parts = Array.from(new Seg("en", { granularity: "sentence" }).segment(text), (s) => s.segment.trim());
  else parts = text.match(/[^.!?…]+(?:[.!?…]+["”’)\]]*\s*|$)/g)?.map((s) => s.trim()) ?? [text];
  const out: string[] = [];
  for (const p of parts.filter(Boolean)) {
    if (out.length && p.length < 12) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out.length ? out : [text];
}

export async function savedAudioSize(bookId?: string) {
  const d = await db();
  const recs = bookId ? await d.getAllFromIndex("audio", "byBook", bookId) : await d.getAll("audio");
  return recs.reduce((a, r) => a + r.bytes.byteLength, 0);
}

export async function clearSavedAudio() {
  await (await db()).clear("audio");
}

/* ---------- the book's text, paragraph by paragraph ---------- */

export const BLOCK = "p,h1,h2,h3,h4,h5,h6,li,blockquote,dd,dt,pre,figcaption,div,td,th,caption";

/** Paragraph-like elements in reading order: innermost blocks that have words in them. */
export function blockElements(doc: Document): Element[] {
  const body = doc.querySelector("body");
  if (!body) return [];
  return Array.from(body.querySelectorAll(BLOCK)).filter(
    (el) => !el.querySelector(BLOCK) && /\w/.test(el.textContent ?? ""),
  );
}

export const blockText = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

/** Long paragraphs are split at sentence ends so the first sound comes quickly. */
export function splitForSpeech(text: string, max = 1200): string[] {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?…]+(?:[.!?…]+["”’)\]]*\s*|$)/g) ?? [text];
  const parts: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (cur && cur.length + s.length > max) { parts.push(cur.trim()); cur = ""; }
    if (s.length > max) {
      for (let i = 0; i < s.length; i += max) parts.push(s.slice(i, i + max).trim());
    } else cur += s;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}
