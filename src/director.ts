// Expressive reading: Gemini marks where the tone of a passage changes ("hushed, tense",
// "light and amused"), who is speaking, and how strongly to perform it, a few passages at a time
// just ahead of the voice. The passage is cut at those places and each stretch is read with its
// own direction. Each character gets a voice profile the first time they speak ("woman in her
// thirties, low warm voice…"), kept for the whole book, so they sound the same every time.
// Directions and the cast are kept on the phone, so a passage is only ever directed once.
import { db, type BookRec } from "./db";
import { writeDirections, type Character, type ToneMark } from "./ai";
import { hash } from "./tts";

/** A passage cut where its tone changes: the stretches of text, and how each should sound. */
export interface Directed { sentences: string[]; styles: string[] }

const STRENGTH = ["", "barely coloured", "gently", "clearly felt", "strongly", "with full force"];

/** The cast entry for a speaker's name ("Maren" finds "Maren Holt"). */
export function findCharacter(cast: Character[], name?: string) {
  if (!name || /^narrat/i.test(name)) return undefined;
  const n = name.toLowerCase();
  return cast.find((c) => c.name.toLowerCase() === n)
    ?? cast.find((c) => c.name.toLowerCase().split(/\s+/).includes(n) || n.split(/\s+/).includes(c.name.toLowerCase()));
}

/** How a stretch should sound, as the voice is told it: the character's fixed voice, then the mood. */
export function styleText(m: ToneMark, cast: Character[] = []) {
  const mood = m.level <= 1 ? m.style : `${m.style}, ${STRENGTH[m.level]}`;
  if (!m.speaker || /^narrat/i.test(m.speaker)) return mood;
  const who = findCharacter(cast, m.speaker);
  return who ? `as ${who.name} (${who.voice}): ${mood}` : `as ${m.speaker}: ${mood}`;
}

const norm = (s: string) => s.toLowerCase().replace(/[“”"‘’'`]/g, "'").replace(/[—–]/g, "-").replace(/\s/g, " ");

/** Cut a passage at each mark's opening words (found in order; marks that can't be found are dropped). */
export function cutAtMarks(text: string, marks: ToneMark[], cast: Character[] = []): Directed {
  const hay = norm(text); // same length as text: every replacement above is one character for one
  const cuts: { at: number; style: string }[] = [];
  let from = 0;
  for (const m of marks) {
    const words = norm(m.at).trim().split(" ").filter(Boolean);
    let at = -1;
    for (let n = Math.min(words.length, 6); n >= 2 && at < 0; n--) at = hay.indexOf(words.slice(0, n).join(" "), from);
    if (at < 0 && cuts.length === 0) at = 0; // the first direction always covers the start
    if (at < 0) continue;
    // start at the beginning of the word
    while (at > 0 && /\S/.test(text[at - 1])) at--;
    if (cuts.length && at <= cuts[cuts.length - 1].at) { cuts[cuts.length - 1].style = styleText(m, cast); continue; }
    cuts.push({ at: cuts.length ? at : 0, style: styleText(m, cast) });
    from = at + 1;
  }
  if (!cuts.length) cuts.push({ at: 0, style: "calm, even narration" });
  const sentences: string[] = [], styles: string[] = [];
  cuts.forEach((c, i) => {
    const piece = text.slice(c.at, cuts[i + 1]?.at ?? text.length).trim();
    if (!piece) return;
    // a stretch of a word or two joins the one before, unless someone else is speaking it
    // ("Pip asked," between two of Pip's lines stays the narrator's)
    const voiceOf = (st: string) => (st.startsWith("as ") ? st.slice(0, st.indexOf(":")) : "narrator");
    if (sentences.length && piece.split(" ").length < 3 && voiceOf(styles[styles.length - 1]) === voiceOf(c.style)) {
      sentences[sentences.length - 1] += ` ${piece}`;
      return;
    }
    sentences.push(piece);
    styles.push(c.style);
  });
  return { sentences, styles };
}

const BATCH_CHARS = 3500;      // passages per call, by length
const FIRST_BATCH_CHARS = 700; // smaller first call, so the first sound comes quickly

export function createDirector(book: BookRec, chapterTitle: (section: number) => string) {
  const pending = new Map<string, Promise<Directed>>();
  let first = true;
  // "tone2": directions that know who is speaking (older ones didn't)
  const keyOf = (text: string) => `${book.id}|tone2|${hash(text)}`;
  const castKey = `cast|${book.id}`;
  // one shared list, loaded once (two calls at the same time must not each get their own copy)
  let cast: Promise<Character[]> | undefined;
  const loadCast = () => (cast ??= db().then(async (d) => ((await d.get("kv", castKey)) as Character[] | undefined) ?? []));

  /** Directions for passage `i` of a section's passages (and, in the same call, a few after it). */
  async function get(section: number, texts: string[], i: number): Promise<Directed> {
    const key = keyOf(texts[i]);
    const p = pending.get(key);
    if (p) return p;
    const saved = await (await db()).get("directions", key);
    if (saved) return { sentences: saved.sentences, styles: saved.styles };
    if (pending.has(key)) return pending.get(key)!;

    // gather this passage and the next few that aren't directed yet
    const batch: number[] = [];
    let chars = 0;
    const limit = first ? FIRST_BATCH_CHARS : BATCH_CHARS;
    first = false;
    const d = await db();
    for (let j = i; j < texts.length && (batch.length === 0 || chars + texts[j].length <= limit); j++) {
      const k = keyOf(texts[j]);
      if (j > i && (pending.has(k) || (await d.getKey("directions", k)))) break;
      batch.push(j);
      chars += texts[j].length;
    }
    const known = await loadCast();
    const call = writeDirections(book, chapterTitle(section), batch.map((j) => texts[j]), known).then(async (r) => {
      // new characters join the cast for the rest of the book (a name already there keeps its voice)
      const added = r.newCast.filter((c) => !findCharacter(known, c.name));
      if (added.length) {
        known.push(...added);
        await (await db()).put("kv", known, castKey);
      }
      return r.marks;
    });
    batch.forEach((j, n) => {
      const k = keyOf(texts[j]);
      const one = call.then(async (all) => {
        const cut = cutAtMarks(texts[j], all[n], known);
        const rec = { key: k, bookId: book.id, sentences: cut.sentences, styles: cut.styles };
        await (await db()).put("directions", rec);
        return { sentences: rec.sentences, styles: rec.styles };
      });
      one.catch(() => undefined).finally(() => pending.delete(k));
      pending.set(k, one);
    });
    return pending.get(key)!;
  }

  return { get };
}

export type Director = ReturnType<typeof createDirector>;
