// Reading aloud with Gemini text-to-speech (one Google key, the Gemini API).
// Audio is made a paragraph at a time, only just ahead of the listener, and every clip is
// kept on the phone so hearing a passage again costs nothing.
import { db, getSettings, type BookRec } from "./db";
import { recordSpend } from "./cost";

/** A few Gemini voices; any other Gemini voice name works too. */
export const VOICES: [name: string, label: string][] = [
  ["Charon", "Charon · low, calm"],
  ["Iapetus", "Iapetus · warm"],
  ["Orus", "Orus · firm"],
  ["Algieba", "Algieba · smooth"],
  ["Sulafat", "Sulafat · gentle"],
  ["Kore", "Kore · bright"],
  ["Aoede", "Aoede · light"],
  ["Leda", "Leda · young"],
];

/** How steady reading sounds (no directions from Claude). */
export const STEADY = "calm, even audiobook narration";

export class NoTtsKeyError extends Error {
  constructor() { super("Add a Gemini API key in Settings to read aloud."); this.name = "NoTtsKeyError"; }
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
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(detail)) return "Turn on the Gemini API (Generative Language API) for this key's Google Cloud project, then try again.";
  if (/billing/i.test(detail)) return "Google needs billing turned on for this key's project.";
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

/** What kind of audio the bytes are (Gemini sends WAV; audio saved by older versions may be MP3). */
export function audioType(bytes: ArrayBuffer) {
  const b = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 ? "audio/wav" : "audio/mpeg";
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

/** A passage to read: its text, and for expressive reading its stretches with a direction each. */
export interface Speech { text: string; sentences?: string[]; styles?: string[] }

/** The Gemini voice name ("Charon"), also from older settings ("en-US-Chirp3-HD-Charon"). */
export const geminiVoice = (voice: string) => voice.split("-").pop() || "Charon";

/** The clip from the phone if it's been made before, otherwise from Google (and kept). */
export async function clip(book: BookRec, speech: Speech, beforeSpend?: (usd: number) => Promise<boolean>): Promise<Clip> {
  const s = await getSettings();
  const directed = s.ttsEngine === "gemini" && !!speech.styles?.length;
  const sentences = directed ? speech.sentences! : [speech.text];
  const styles = directed ? speech.styles! : [STEADY];
  const voice = `${s.ttsGeminiModel}/${geminiVoice(s.ttsVoice)}`;
  const key = clipKey(book.id, voice, `${speech.text}\u0000${styles.join("|")}`);
  const d = await db();
  const saved = await d.get("audio", key);
  if (saved) return { bytes: saved.bytes, type: saved.type, cached: true };
  if (!s.ttsKey) throw new NoTtsKeyError();

  const estimate = geminiCost(s.ttsGeminiModel, speech.text.length, speech.text.length / 15);
  if (beforeSpend && !(await beforeSpend(estimate))) throw new StoppedError();
  const bytes = await synthesizeGemini(sentences, styles, geminiVoice(s.ttsVoice), s.ttsGeminiModel, s.ttsKey);
  const inputTokens = Math.ceil((speech.text.length + styles.join(" ").length) / 4);
  const outputTokens = Math.ceil(wavSeconds(bytes) * AUDIO_TOKENS_PER_SECOND);
  const usd = geminiCostTokens(s.ttsGeminiModel, inputTokens, outputTokens);
  const type = audioType(bytes);
  await d.put("audio", { key, bookId: book.id, bytes, type, chars: speech.text.length, ts: Date.now() });
  await recordSpend({
    ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "audio", model: voice,
    inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, usd, estimatedPrice: true,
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
/** Rough cost of an hour of listening, for the settings screen (expressive adds Claude's directions). */
export function geminiHourly(model: string, expressive = false) {
  return geminiCost(model, 54_000, 3600) + (expressive ? 0.01 : 0);
}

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
      throw new TtsError(r.status, "Turn on the Gemini API (Generative Language API) for this key's Google Cloud project.");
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
