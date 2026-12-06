// Reading aloud with Gemini text-to-speech (one Google key, the Gemini API).
// Audio is made a paragraph at a time, only just ahead of the listener, and every clip is
// kept on the phone so hearing a passage again costs nothing.
import { db, getSettings, type BookRec } from "./db";
import { recordSpend } from "./cost";
import { GeminiError, NoKeyError, post } from "./gemini";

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

/** How steady reading sounds (no tone marks). */
export const STEADY = "calm, even audiobook narration";

export { NoKeyError as NoTtsKeyError };

/** Reading aloud was stopped before this clip was made (for example, over the spending limit). */
export class StoppedError extends Error {
  constructor() { super("Stopped"); this.name = "StoppedError"; }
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

/** How a passage is read with the current settings: its stretches, their directions, and where it's kept. */
async function plan(book: BookRec, speech: Speech) {
  const s = await getSettings();
  const directed = s.ttsEngine === "gemini" && !!speech.styles?.length;
  const sentences = directed ? speech.sentences! : [speech.text];
  const styles = directed ? speech.styles! : [STEADY];
  const voice = `${s.ttsGeminiModel}/${geminiVoice(s.ttsVoice)}`;
  return { s, sentences, styles, voice, key: clipKey(book.id, voice, `${speech.text}\u0000${styles.join("|")}`) };
}

/** The clip if it's already on the phone. */
export async function savedClip(book: BookRec, speech: Speech): Promise<Clip | undefined> {
  const saved = await (await db()).get("audio", (await plan(book, speech)).key);
  return saved && { bytes: saved.bytes, type: saved.type, cached: true };
}

/** The clip from the phone if it's been made before, otherwise from Google (and kept). */
export async function clip(book: BookRec, speech: Speech, beforeSpend?: (usd: number) => Promise<boolean>): Promise<Clip> {
  return (await clips(book, [speech], beforeSpend))[0];
}

/**
 * Several passages in one request to Google (it allows only so many a minute and a day), then cut
 * back into one clip per passage at the pauses between them. Passages already on the phone aren't
 * asked for again.
 */
export async function clips(book: BookRec, speeches: Speech[], beforeSpend?: (usd: number) => Promise<boolean>): Promise<Clip[]> {
  const plans = await Promise.all(speeches.map((sp) => plan(book, sp)));
  const d = await db();
  const out: (Clip | undefined)[] = await Promise.all(plans.map(async (p) => {
    const saved = await d.get("audio", p.key);
    return saved && { bytes: saved.bytes, type: saved.type, cached: true };
  }));
  // the same words twice (books repeat lines) are asked for once
  const todo = speeches.map((_, i) => i).filter((i) => !out[i] && plans.findIndex((p) => p.key === plans[i].key) === i);
  if (!todo.length) return out as Clip[];
  const { s, voice } = plans[0];
  if (!s.geminiKey) throw new NoKeyError();

  const chars = todo.reduce((a, i) => a + speeches[i].text.length, 0);
  if (beforeSpend && !(await beforeSpend(geminiCost(s.ttsGeminiModel, chars, chars / 15)))) throw new StoppedError();
  const sentences = todo.flatMap((i) => plans[i].sentences);
  const styles = todo.flatMap((i) => plans[i].styles);
  const bytes = await synthesizeGemini(sentences, styles, geminiVoice(s.ttsVoice), s.ttsGeminiModel);
  const parts = todo.length === 1 ? [bytes] : splitWav(bytes, todo.map((i) => speeches[i].text.length));
  if (!parts) throw new GeminiError(200, "the audio couldn't be divided into paragraphs");

  const inputTokens = Math.ceil((chars + styles.join(" ").length) / 4);
  const outputTokens = Math.ceil(wavSeconds(bytes) * AUDIO_TOKENS_PER_SECOND);
  const usd = geminiCostTokens(s.ttsGeminiModel, inputTokens, outputTokens);
  for (const [n, i] of todo.entries()) {
    const b = parts[n], type = audioType(b);
    await d.put("audio", { key: plans[i].key, bookId: book.id, bytes: b, type, chars: speeches[i].text.length, ts: Date.now() });
    out[i] = { bytes: b, type, cached: false };
  }
  plans.forEach((p, i) => { out[i] ??= out[plans.findIndex((q) => q.key === p.key)]; });
  await recordSpend({
    ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "audio", model: voice,
    inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, usd, estimatedPrice: true,
  });
  void trimSavedAudio();
  return out as Clip[];
}

/* ---------- cutting one recording into paragraphs ---------- */

interface Wav { rate: number; channels: number; bits: number; data: number; length: number }

function readWav(bytes: ArrayBuffer): Wav | undefined {
  if (audioType(bytes) !== "audio/wav") return undefined;
  const v = new DataView(bytes);
  let rate = 0, channels = 0, bits = 0;
  for (let p = 12; p + 8 <= bytes.byteLength;) {
    const id = String.fromCharCode(v.getUint8(p), v.getUint8(p + 1), v.getUint8(p + 2), v.getUint8(p + 3));
    const size = v.getUint32(p + 4, true);
    if (id === "fmt ") { channels = v.getUint16(p + 10, true); rate = v.getUint32(p + 12, true); bits = v.getUint16(p + 22, true); }
    if (id === "data") return bits === 16 && rate ? { rate, channels, bits, data: p + 8, length: Math.min(size, bytes.byteLength - p - 8) } : undefined;
    p += 8 + size + (size % 2);
  }
  return undefined;
}

function makeWav(w: Wav, pcm: Uint8Array): ArrayBuffer {
  const b = new ArrayBuffer(44 + pcm.byteLength);
  const v = new DataView(b);
  const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + pcm.byteLength, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, w.channels, true); v.setUint32(24, w.rate, true);
  v.setUint32(28, w.rate * w.channels * 2, true); v.setUint16(32, w.channels * 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, pcm.byteLength, true);
  new Uint8Array(b, 44).set(pcm);
  return b;
}

/**
 * Cut a recording of several passages into one piece per passage. Each cut goes in the longest
 * pause near where it should fall, judging by how much text comes before it.
 */
export function splitWav(bytes: ArrayBuffer, lengths: number[]): ArrayBuffer[] | undefined {
  const w = readWav(bytes);
  if (!w) return undefined;
  const frameSamples = Math.round(w.rate / 100); // 10 ms
  const step = frameSamples * w.channels * 2;
  const frames = Math.floor(w.length / step);
  const v = new DataView(bytes, w.data, frames * step);
  // loudness of each 10 ms
  const level = new Float32Array(frames);
  let peak = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < frameSamples * w.channels; i++) { const x = v.getInt16((f * frameSamples * w.channels + i) * 2, true); sum += x * x; }
    level[f] = Math.sqrt(sum / (frameSamples * w.channels));
    peak = Math.max(peak, level[f]);
  }
  const quiet = Math.max(peak * 0.04, 60);
  // runs of quiet at least 120 ms long: [start, end) in frames
  const gaps: [number, number][] = [];
  for (let f = 0; f < frames;) {
    if (level[f] >= quiet) { f++; continue; }
    const a = f;
    while (f < frames && level[f] < quiet) f++;
    if (f - a >= 12 && a > 0 && f < frames) gaps.push([a, f]);
  }
  const total = lengths.reduce((a, b) => a + b, 0);
  const cuts: number[] = [];
  let before = 0, from = 0;
  for (let k = 0; k < lengths.length - 1; k++) {
    before += lengths[k];
    const expect = (before / total) * frames;
    const reach = Math.max(300, frames * 0.12); // look within 3 s, or 12% of the whole
    let best: number | undefined, bestScore = -Infinity;
    for (const [a, b] of gaps) {
      const mid = (a + b) / 2;
      if (mid <= from || Math.abs(mid - expect) > reach) continue;
      const score = (b - a) - Math.abs(mid - expect) * 0.05; // long pauses win; nearness breaks ties
      if (score > bestScore) { bestScore = score; best = Math.round(mid); }
    }
    const at = best ?? Math.round(Math.max(expect, from + 1));
    cuts.push(at);
    from = at;
  }
  const pcm = new Uint8Array(bytes, w.data, frames * step);
  const edges = [0, ...cuts, frames];
  return lengths.map((_, k) => makeWav(w, pcm.slice(edges[k] * step, edges[k + 1] * step)));
}

/**
 * The clip with its own quiet at either end cut down (the voice leaves different amounts each time,
 * and a group cut in its pauses leaves half a pause on each side), then `padMs` of quiet in front:
 * so the gap before a paragraph is the one we choose. Not a WAV: unchanged (undefined).
 */
export function tightWav(bytes: ArrayBuffer, padMs: number, keepLeadMs = 40, keepTailMs = 120): ArrayBuffer | undefined {
  const w = readWav(bytes);
  if (!w) return undefined;
  const frameSamples = Math.max(1, Math.round(w.rate / 100)); // 10 ms
  const step = frameSamples * w.channels * 2;
  const frames = Math.floor(w.length / step);
  if (!frames) return undefined;
  const v = new DataView(bytes, w.data, frames * step);
  const level = new Float32Array(frames);
  let peak = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = 0; i < frameSamples * w.channels; i++) { const x = v.getInt16((f * frameSamples * w.channels + i) * 2, true); sum += x * x; }
    level[f] = Math.sqrt(sum / (frameSamples * w.channels));
    peak = Math.max(peak, level[f]);
  }
  const quiet = Math.max(peak * 0.04, 60);
  let a = 0, b = frames;
  while (a < b && level[a] < quiet) a++;
  while (b > a && level[b - 1] < quiet) b--;
  if (a >= b) return undefined; // all quiet: leave it alone
  a = Math.max(0, a - Math.round(keepLeadMs / 10));
  b = Math.min(frames, b + Math.round(keepTailMs / 10));
  const pad = Math.round((padMs / 1000) * w.rate) * w.channels * 2;
  const pcm = new Uint8Array(pad + (b - a) * step); // starts zeroed: the quiet in front
  pcm.set(new Uint8Array(bytes, w.data + a * step, (b - a) * step), pad);
  return makeWav(w, pcm);
}

/* ---------- expressive reading: Gemini text-to-speech ---------- */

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
/** Rough cost of an hour of listening, for the settings screen (expressive adds the tone marks). */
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
export async function synthesizeGemini(sentences: string[], styles: string[], voice: string, model: string): Promise<ArrayBuffer> {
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
  const r = await post({ ...body, store: false });
  type Step = { type?: string; content?: { type?: string; data?: string }[] };
  const j = await r.json() as { steps?: Step[] };
  const audio = (j.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).filter((c) => c.type === "audio" && c.data);
  const data = audio[audio.length - 1]?.data;
  if (!data) throw new GeminiError(r.status, "no audio in the reply");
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
