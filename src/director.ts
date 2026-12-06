// Expressive reading: Gemini marks where the tone of a passage changes ("hushed, tense",
// "light and amused"), who is speaking, and how strongly to perform it, a few passages at a time
// just ahead of the voice. The passage is cut at those places and each stretch is read with its
// own direction. Each character gets a voice profile the first time they speak ("woman in her
// thirties, low warm voice…"), kept for the whole book, so they sound the same every time.
// Directions and the cast are kept on the phone, so a passage is only ever directed once.
import { db, type BookRec } from "./db";
import { writeDirections } from "./ai";
import { cutAtMarks, findCharacter, type Character, type Directed } from "./direction";
import { hash } from "./tts";

export { findCharacter, styleText, cutAtMarks, type Directed } from "./direction";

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
