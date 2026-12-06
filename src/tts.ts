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
  const used = recs.filter((r) => r.kind === "audio").reduce((a, r) => a + r.inputTokens, 0);
  const free = Math.max(0, FREE_CHARS_PER_MONTH - used);
  return { used, usd: Math.max(0, chars - free) * USD_PER_CHAR };
}

function hash(s: string) {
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

// Keyed by the words, not where they are: the same text read twice is made once.
export const clipKey = (bookId: string, voice: string, text: string) => `${bookId}|${voice}|${hash(text)}`;

/** The clip from the phone if it's been made before, otherwise from Google (and kept). */
export async function clip(book: BookRec, text: string, beforeSpend?: (usd: number) => Promise<boolean>): Promise<Clip> {
  const s = await getSettings();
  const key = clipKey(book.id, s.ttsVoice, text);
  const d = await db();
  const saved = await d.get("audio", key);
  if (saved) return { bytes: saved.bytes, type: saved.type, cached: true };
  if (!s.ttsKey) throw new NoTtsKeyError();
  const { usd } = await audioCost(text.length);
  if (beforeSpend && !(await beforeSpend(usd))) throw new StoppedError();
  const bytes = await synthesize(text, s.ttsVoice, s.ttsKey);
  const type = audioType(bytes);
  await d.put("audio", { key, bookId: book.id, bytes, type, chars: text.length, ts: Date.now() });
  await recordSpend({
    ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "audio", model: s.ttsVoice,
    inputTokens: text.length, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, usd, estimatedPrice: false,
  });
  return { bytes, type, cached: false };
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

const BLOCK = "p,h1,h2,h3,h4,h5,h6,li,blockquote,dd,dt,pre,figcaption,div,td,th,caption";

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
