// The reader's own computer, the hub that makes audiobooks on rented RunPod GPUs (desktop/server.ts).
// Reached over the reader's private network (Tailscale); only the desktop code from its config
// goes with each request — never the Gemini key.
import { getSettings } from "./db";
import { log } from "./log";

export interface DesktopBook {
  id: string; title: string; stamp?: string; total: number; done: number;
  readyFrom: number; aheadCount: number; running: boolean; error?: string;
  note?: string;        // worth knowing, not an error (e.g. the sample is made)
  sample?: boolean;     // making (or made) only a sample: about 10 minutes from the reader's place
  made?: number;        // of the whole book, by length (0–1)
  /** When listening can start: ready, the share of the book made by then (for a mark on the bar), and minutes until. */
  listen?: { ready: boolean; at: number; inMin: number };
  stage?: DesktopStage; // the step it's on now
}
/** What the desktop is doing for a book: reading it for its characters, renting a GPU, working out how each line
 *  is performed, or making the audio. done/total: paragraphs of the stretch in hand; since: when the step began. */
export interface DesktopStage { step: "cast" | "gpu" | "direct" | "voice"; done: number; total: number; since: number }

export class DesktopError extends Error {
  constructor(message: string) { super(message); this.name = "DesktopError"; }
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  try { return await callOnce(path, init); }
  catch (e) { log("warn", `desktop ${init.method ?? "GET"} ${path.replace(/\/clip\/\d+$/, "/clip/…")}:`, e instanceof Error ? e.message : e); throw e; }
}
async function callOnce(path: string, init: RequestInit): Promise<Response> {
  const s = await getSettings();
  if (!s.desktopUrl || !s.desktopToken) throw new DesktopError("Add your desktop's address and code in Settings first.");
  let r: Response;
  try {
    r = await fetch(`${s.desktopUrl.replace(/\/+$/, "")}${path}`, {
      ...init,
      headers: { ...(init.body ? { "content-type": "application/json" } : {}), "x-desktop-token": s.desktopToken },
    });
  } catch {
    throw new DesktopError("Couldn't reach your desktop. Is it on, with Tailscale connected on both?");
  }
  if (r.status === 401) throw new DesktopError("The desktop didn't accept the code. Check it in Settings.");
  if (!r.ok && r.status !== 202) throw new DesktopError(`Desktop: ${((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.status}`);
  return r;
}

export const desktopStatus = async () => (await (await call("/status")).json()) as { ok: boolean; books: DesktopBook[] };

/** Send a book's paragraphs (in reading order) and start or stop making it, from the reader's place. */
export async function sendBook(id: string, title: string, chunks: { text: string; pause: number }[], startAt: number, run: boolean) {
  log("info", `desktop: sending "${title}" (${chunks.length} paragraphs, from ${startAt}, ${run ? "start" : "stay paused"})`);
  return (await (await call(`/books/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ title, chunks, startAt, run }) })).json()) as DesktopBook;
}

export async function bookProgress(id: string): Promise<DesktopBook | undefined> {
  try { return (await (await call(`/books/${encodeURIComponent(id)}`)).json()) as DesktopBook; }
  catch (e) { if (e instanceof DesktopError && /isn't on the desktop/.test(e.message)) return undefined; throw e; }
}

/** [sample]: only about 10 minutes from the reader's place, then it pauses (a try before the whole book). */
export const startBook = async (id: string, sample = false) => (await (await call(`/books/${encodeURIComponent(id)}/start${sample ? "?sample=1" : ""}`, { method: "POST" })).json()) as DesktopBook;
export const pauseBook = async (id: string) => (await (await call(`/books/${encodeURIComponent(id)}/pause`, { method: "POST" })).json()) as DesktopBook;

/** One paragraph's audio, or undefined if the desktop hasn't made it yet. */
export async function desktopClip(id: string, index: number): Promise<{ bytes: ArrayBuffer; type: string } | undefined> {
  const r = await call(`/books/${encodeURIComponent(id)}/clip/${index}`);
  if (r.status === 202) return undefined;
  return { bytes: await r.arrayBuffer(), type: r.headers.get("content-type") ?? "audio/mp4" };
}

/* ---------- the cast picker: each character's choices of voice ---------- */
/** A speaking character: who they are (without spoilers), how often they speak, their voices so far and which is
 *  theirs; making: a first voice is being made for them now. */
export interface CastPerson { name: string; about?: string; voice?: string; lines: number; choices: number; picked: number; making?: boolean }
const castPath = (id: string, name?: string) => `/books/${encodeURIComponent(id)}/cast${name !== undefined ? `/${encodeURIComponent(name)}` : ""}`;
export const castList = async (id: string) => ((await (await call(castPath(id))).json()) as { people: CastPerson[] }).people;
/** The whole book read for its speaking cast first (once, about a minute), so voices can be picked before it's made. */
export const findCast = async (id: string) => ((await (await call(`${castPath(id)}/find`, { method: "POST" })).json()) as { people: CastPerson[] }).people;
/** One choice's sample, to play. */
export async function voiceChoice(id: string, name: string, n: number) {
  const r = await call(`${castPath(id, name)}/${n}`);
  return new Blob([await r.arrayBuffer()], { type: r.headers.get("content-type") ?? "audio/mpeg" });
}
/** More choices: [n] Gemini voices not offered yet (three, or one to try another). */
export const moreVoices = async (id: string, name: string, n = 3) =>
  (await (await call(`${castPath(id, name)}/more${n === 3 ? "" : `?n=${n}`}`, { method: "POST" })).json()) as { person: CastPerson; note?: string };
/** A first voice for everyone without one, made on the desktop (it carries on if the phone closes the setup). */
export const firstVoices = async (id: string) => ((await (await call(`${castPath(id)}/voices`, { method: "POST" })).json()) as { people: CastPerson[] }).people;
/** Make choice [n] theirs: their lines are made again in it. */
export const pickVoice = async (id: string, name: string, n: number) =>
  (await (await call(`${castPath(id, name)}/pick/${n}`, { method: "POST" })).json()) as { person: CastPerson; redo: number };
