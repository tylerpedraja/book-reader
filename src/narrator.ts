// The read-aloud player: walks the book paragraph by paragraph, keeps a few minutes of audio
// made ahead, and plays it through one <audio> element (so it keeps going with the screen locked).
import type { Book } from "epubjs";
import { db, getSettings, type BookRec } from "./db";
import { BLOCK, blockElements, blockText, clips, hash, savedClip, silence, splitForSpeech, StoppedError, tightWav, type Clip, type Speech } from "./tts";
import type { Director } from "./director";
import { bookProgress, desktopClip } from "./desktop";
import { log } from "./log";

export interface Chunk {
  section: number; // spine index
  block: number;   // paragraph number within the section (see blockElements)
  part: number;    // piece of a long paragraph
  offset: number;  // where this piece starts in the paragraph's text
  text: string;
  i: number;       // position in the section's list of pieces
  pause: number;   // milliseconds of quiet before it (after a heading, at a scene break, between chapters)
}

// Quiet before a piece. Between paragraphs it depends on what kind of break it is: a line of
// dialogue answering the one before is a quick turn, not a new thought; a new subject gets a breath.
const PAUSE = { chapter: 2500, scene: 1500, heading: 900, paragraph: 650, aside: 350, turn: 120, sentence: 60 };

/** Someone speaking in this paragraph: an opening quote mark, or a dash at the start (some books). */
export const isDialogue = (t: string) => /(^|[\s(\[—–-])["“‘«„]/.test(t) || /^\s*[—–]\s*\S/.test(t);

/** The quiet between two paragraphs with nothing marked between them. */
export function paragraphPause(before: string | undefined, after: string) {
  if (before === undefined) return PAUSE.paragraph;
  const a = isDialogue(before), b = isDialogue(after);
  if (a && b) return PAUSE.turn;          // back-and-forth conversation
  if (a || b) return PAUSE.aside;         // into or out of a conversation
  return PAUSE.paragraph;                 // narration to narration: a change of subject, or a beat
}

export type NarratorState = "idle" | "loading" | "playing" | "paused";

/** Exactly where the voice is: the piece playing, and how many seconds into its words. */
export interface Place { section: number; block: number; i: number; t: number }

export interface NarratorOpts {
  book: Book;
  bookRec: BookRec;
  rate: number;
  onChunk(c: Chunk): void;               // a piece starts playing
  onProgress(c: Chunk, frac: number): void;
  onState(s: NarratorState): void;
  onError(message: string): void;
  onWaiting?(waiting: boolean): void;    // the desktop hasn't made the next part yet
  onPlace?(p: Place): void;              // where the voice is, as it goes (to carry on from later)
  beforeSpend?(usd: number): Promise<boolean>;
  director: Director;      // directions per sentence, for expressive reading
}

const AHEAD_CHARS = 5000; // about five minutes of speech made ahead
let WAIT_MS = 10_000;     // how often to ask the desktop again for a part it hasn't made yet
/** For tests. */
export function setDesktopWait(ms: number) { WAIT_MS = ms; }

export function createNarrator(o: NarratorOpts) {
  const audio = new Audio();
  audio.preload = "auto";
  audio.setAttribute("playsinline", "");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const spine = o.book.spine as any;
  const sectionCount: number = spine.spineItems?.length ?? 0;

  const chunkCache = new Map<number, Promise<Chunk[]>>();
  function chunksOf(section: number): Promise<Chunk[]> {
    let p = chunkCache.get(section);
    if (!p) {
      p = (async () => {
        const item = spine.get(section);
        if (!item) return [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const doc = (await (o.book as any).load(item.url)) as Document;
        const out: Chunk[] = [];
        const kept = blockElements(doc);
        const index = new Map(kept.map((el, i) => [el, i]));
        // walk everything in order, so scene breaks (a rule, or a line of * * *) become pauses
        let pending = 0;
        let prevText: string | undefined;
        for (const el of Array.from(doc.querySelectorAll(`${BLOCK},hr`))) {
          const block = index.get(el);
          if (block === undefined) {
            const isBreak = el.localName === "hr" || (!el.querySelector(BLOCK) && /^[\s*•·⁂~#=_—–-]+$/.test(el.textContent ?? "") && /\S/.test(el.textContent ?? ""));
            if (isBreak) pending = Math.max(pending, PAUSE.scene);
            continue;
          }
          let offset = 0;
          const full = blockText(el);
          splitForSpeech(full).forEach((text, part) => {
            const at = full.indexOf(text, offset);
            offset = at >= 0 ? at : offset;
            out.push({ section, block, part, offset, text, i: out.length, pause: part === 0 ? Math.max(pending, paragraphPause(prevText, full)) : PAUSE.sentence });
            offset += text.length;
          });
          pending = /^h[1-6]$/.test(el.localName) ? PAUSE.heading : 0;
          prevText = full;
        }
        return out;
      })().catch((e) => { console.warn("read aloud: couldn't read section", section, e); return []; });
      chunkCache.set(section, p);
    }
    return p;
  }

  /** Every piece of the book in reading order, with the quiet before each (a chapter's start gets
   *  the chapter pause): what the desktop is sent, and how its paragraphs are numbered. */
  let all: Promise<{ chunks: Chunk[]; offsets: number[] }> | undefined;
  function allChunks() {
    return (all ??= (async () => {
      const chunks: Chunk[] = [], offsets: number[] = [];
      for (let sec = 0; sec < sectionCount; sec++) {
        offsets.push(chunks.length);
        const list = await chunksOf(sec);
        list.forEach((c, k) => chunks.push(k === 0 && chunks.length ? { ...c, pause: PAUSE.chapter } : chunks.length ? c : { ...c, pause: 0 }));
      }
      return { chunks, offsets };
    })());
  }

  // how the desktop makes its audio; kept with each saved paragraph so a remade book never mixes with the old one
  let stamp: Promise<string> | undefined;
  const stampKey = `desktop-stamp|${o.bookRec.id}`;
  function renderStamp() {
    return (stamp ??= bookProgress(o.bookRec.id).then(
      (p) => { const st = p?.stamp ?? ""; try { localStorage.setItem(stampKey, st); } catch { /* private mode */ } return st; },
      () => { try { return localStorage.getItem(stampKey) ?? ""; } catch { return ""; } }, // offline: what it was last time
    ));
  }

  /** A paragraph from the desktop's audiobook (kept on the phone once fetched); waits while it's being made. */
  async function desktopFetch(c: Chunk, g: number): Promise<Clip> {
    const { offsets } = await allChunks();
    const index = offsets[c.section] + c.i;
    const key = `${o.bookRec.id}|desktop|${await renderStamp()}|${index}|${hash(c.text)}`;
    const d = await db();
    const saved = await d.get("audio", key);
    if (saved) return { bytes: saved.bytes, type: saved.type, cached: true };
    for (let waited = false; ; waited = true) {
      if (g !== gen) throw new StoppedError();
      const got = await desktopClip(o.bookRec.id, index);
      if (got) {
        if (waited) o.onWaiting?.(false);
        await d.put("audio", { key, bookId: o.bookRec.id, bytes: got.bytes, type: got.type, chars: c.text.length, ts: Date.now() });
        return { ...got, cached: false };
      }
      if (!waited) o.onWaiting?.(true);
      await new Promise((ok) => setTimeout(ok, WAIT_MS));
    }
  }

  let state: NarratorState = "idle";
  const setState = (s: NarratorState) => { if (s !== state) { state = s; o.onState(s); } };

  interface Entry { chunk: Chunk; clip: Promise<Clip>; pause: number }
  let queue: Entry[] = []; // queue[0] is the one playing
  let cursor = { section: 0, i: 0 }; // the next piece to queue
  let gen = 0;          // bumps on every stop or jump; older work then gives up
  let fetching: Promise<unknown> = Promise.resolve(); // one request to Google at a time
  let filling = -1;
  let url = "";
  let inPause = false;   // the audio element is playing a stretch of quiet, not words
  let lead = 0;          // seconds of quiet at the start of the clip playing (the pause before it)
  let lastQueued: Chunk | undefined;
  let seekTo = 0;        // carrying on mid-piece: start this many seconds into the first one's words
  let lastSection = -1;  // for the log: when the voice moves into another section

  async function take(): Promise<Chunk | null> {
    while (cursor.section < sectionCount) {
      const list = await chunksOf(cursor.section);
      if (cursor.i < list.length) return list[cursor.i++];
      cursor = { section: cursor.section + 1, i: 0 };
    }
    return null;
  }

  // Google allows only so many voice requests a minute and a day, so each request covers a few
  // minutes of reading (the first one less, so the voice starts quickly) and is cut back into
  // paragraphs afterwards; the paragraphs after this one then come straight from the phone.
  const FIRST_GROUP_CHARS = 600;
  const GROUP_CHARS = 4000;
  let firstGroup = true;

  async function speechOf(c: Chunk, list: Chunk[]): Promise<Speech> {
    if ((await getSettings()).ttsEngine !== "gemini") return { text: c.text };
    const d = await o.director.get(c.section, list.map((x) => x.text), c.i);
    return { text: c.text, sentences: d.sentences, styles: d.styles };
  }

  function fetchClip(c: Chunk, g: number): Promise<Clip> {
    const p = fetching.catch(() => undefined).then(async () => {
      if (g !== gen) throw new StoppedError();
      if (o.bookRec.desktopAudio) return desktopFetch(c, g);
      const list = await chunksOf(c.section);
      const first = await speechOf(c, list);
      if (g !== gen) throw new StoppedError();
      const saved = await savedClip(o.bookRec, first);
      if (saved) return saved;
      const group = [first];
      const budget = firstGroup ? FIRST_GROUP_CHARS : GROUP_CHARS;
      firstGroup = false;
      let chars = c.text.length;
      for (let j = c.i + 1; j < list.length && chars + list[j].text.length <= budget; j++) {
        const sp = await speechOf(list[j], list);
        if (g !== gen) throw new StoppedError();
        if (await savedClip(o.bookRec, sp)) break;
        group.push(sp);
        chars += sp.text.length;
      }
      return (await clips(o.bookRec, group, o.beforeSpend))[0];
    });
    fetching = p;
    return p;
  }

  async function fill(g: number) {
    if (filling === g) return;
    filling = g;
    try {
      for (;;) {
        const ahead = queue.slice(1).reduce((a, e) => a + e.chunk.text.length, 0);
        if (queue.length >= 2 && ahead >= AHEAD_CHARS) break;
        const c = await take();
        if (g !== gen || !c) break;
        // a longer quiet where a new chapter starts; none before the very first piece
        // (the desktop's audio has its pauses in it already)
        const pause = !lastQueued || o.bookRec.desktopAudio ? 0 : lastQueued.section !== c.section ? PAUSE.chapter : c.pause;
        lastQueued = c;
        const entry = { chunk: c, clip: fetchClip(c, g), pause };
        entry.clip.catch(() => undefined); // handled when it's played
        queue.push(entry);
      }
    } finally {
      if (filling === g) filling = -1;
    }
  }

  async function playHead(g: number) {
    if (!queue.length) await fill(g);
    if (g !== gen) return;
    const e = queue[0];
    if (!e) { log("info", "read aloud: end of the book"); return stop(); } // end of the book
    setState("loading");
    let c: Clip;
    try {
      c = await e.clip;
    } catch (err) {
      if (g !== gen) return;
      if (!(err instanceof StoppedError)) {
        log("warn", `read aloud: stopped at section ${e.chunk.section} paragraph ${e.chunk.block}:`, err);
        o.onError(err instanceof Error ? err.message : String(err));
      }
      return stop();
    }
    if (g !== gen) return;
    // the pause goes inside the clip (its own loose quiet trimmed first): one clip per paragraph,
    // so the gap is exactly the one chosen above, with no extra wait for a second clip to load
    lead = 0;
    if (!inPause) {
      const tight = tightWav(c.bytes, e.pause * o.rate);
      if (tight) { c = { ...c, bytes: tight, type: "audio/wav" }; lead = (e.pause * o.rate) / 1000; e.pause = 0; }
    }
    if (e.pause > 0) {
      // play the quiet first, through the same element, so it carries on with the screen locked
      const ms = e.pause;
      e.pause = 0;
      inPause = true;
      setSrc(silence(Math.round(ms / o.rate)), "audio/wav");
      try { await audio.play(); if (g === gen) setState("playing"); } catch { if (g === gen) setState("paused"); }
      return;
    }
    inPause = false;
    setSrc(c.bytes, c.type);
    audio.playbackRate = o.rate;
    if (seekTo > 0) {
      // a couple of seconds back, so the sentence it stopped in starts again
      const t = Math.max(0, seekTo - 2), at = lead;
      seekTo = 0;
      const go = () => { try { audio.currentTime = at + t; } catch { /* plays from the start */ } };
      if (audio.readyState >= 1) go(); else audio.addEventListener("loadedmetadata", go, { once: true });
    }
    if (e.chunk.section !== lastSection) {
      if (lastSection >= 0) log("info", `read aloud: on into section ${e.chunk.section} (from ${lastSection})`);
      lastSection = e.chunk.section;
    }
    o.onChunk(e.chunk);
    o.onPlace?.({ section: e.chunk.section, block: e.chunk.block, i: e.chunk.i, t: 0 });
    try {
      await audio.play();
      if (g === gen) setState("playing");
    } catch (err) {
      console.warn("read aloud: play() refused", err);
      if (g === gen) setState("paused");
    }
    void fill(g);
  }

  function setSrc(bytes: ArrayBuffer, type: string) {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([bytes], { type }));
    audio.src = url;
  }

  audio.addEventListener("ended", () => {
    if (inPause) inPause = false; // the quiet is over: now the words
    else queue.shift();
    void playHead(gen);
  });
  audio.addEventListener("timeupdate", () => {
    const e = queue[0];
    if (e && !inPause && audio.duration > lead) {
      o.onProgress(e.chunk, Math.min(1, Math.max(0, audio.currentTime - lead) / (audio.duration - lead)));
      o.onPlace?.({ section: e.chunk.section, block: e.chunk.block, i: e.chunk.i, t: Math.max(0, audio.currentTime - lead) });
    }
  });
  audio.addEventListener("pause", () => { if (state === "playing" && !audio.ended) setState("paused"); });
  audio.addEventListener("play", () => { if (state === "paused") setState("playing"); });

  /** Start reading at a paragraph (and keep going to the end of the book); with [from], carry on
   *  exactly where the voice stopped in it (a piece of the paragraph and seconds into it). */
  async function start(section: number, block: number, from?: { i: number; t: number }) {
    const g = ++gen;
    firstGroup = true;
    audio.pause();
    queue = [];
    lastQueued = undefined;
    inPause = false;
    seekTo = 0;
    const list = await chunksOf(section);
    if (g !== gen) return;
    let i = list.findIndex((c) => c.block >= block);
    if (from && list[from.i]?.block === block) { i = from.i; seekTo = from.t; }
    cursor = { section, i: i < 0 ? list.length : i };
    lastSection = section;
    log("info", `read aloud: start at section ${section} paragraph ${block}${seekTo ? ` piece ${i}, ${Math.round(seekTo)}s in` : ""}`);
    setState("loading");
    await playHead(g);
  }

  function stop() {
    gen++;
    queue = [];
    lastQueued = undefined;
    inPause = false;
    seekTo = 0;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (url) { URL.revokeObjectURL(url); url = ""; }
    setState("idle");
  }

  function toggle() {
    if (state === "idle") return;
    if (audio.paused) audio.play().then(() => setState("playing"), () => setState("paused"));
    else { audio.pause(); setState("paused"); }
  }

  /** Next or previous paragraph. Back restarts the paragraph if it's a few seconds in. */
  async function skip(dir: 1 | -1) {
    const e = queue[0];
    if (!e) return;
    const { section, block } = e.chunk;
    if (dir === 1) {
      const list = await chunksOf(section);
      const next = list.find((c) => c.block > block);
      return next ? start(section, next.block) : start(section + 1, 0);
    }
    if (audio.currentTime - lead > 3 || e.chunk.part > 0) return start(section, block);
    if (block > 0) return start(section, block - 1);
    for (let s = section - 1; s >= 0; s--) {
      const list = await chunksOf(s);
      if (list.length) return start(s, list[list.length - 1].block);
    }
    return start(section, 0);
  }

  function setRate(r: number) {
    o.rate = r;
    audio.playbackRate = r;
  }

  return {
    start, stop, toggle, skip, setRate, allChunks,
    state: () => state,
    current: () => queue[0]?.chunk,
    audio,
  };
}

export type Narrator = ReturnType<typeof createNarrator>;
