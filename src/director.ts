// Expressive reading: Claude writes a short direction for every sentence ("hushed, tense",
// "light and amused"), a few passages at a time just ahead of the voice. Directions are kept on
// the phone, so a passage is only ever directed once.
import { db, type BookRec } from "./db";
import { writeDirections } from "./ai";
import { hash, sentencesOf } from "./tts";

export interface Directed { sentences: string[]; styles: string[] }

const BATCH_CHARS = 3500;      // passages per call to Claude, by length
const FIRST_BATCH_CHARS = 700; // smaller first call, so the first sound comes quickly

export function createDirector(book: BookRec, chapterTitle: (section: number) => string) {
  const pending = new Map<string, Promise<Directed>>();
  let first = true;
  const keyOf = (text: string) => `${book.id}|${hash(text)}`;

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
    const sentences = batch.map((j) => sentencesOf(texts[j]));
    const call = writeDirections(book, chapterTitle(section), sentences);
    batch.forEach((j, n) => {
      const k = keyOf(texts[j]);
      const one = call.then(async (all) => {
        const rec = { key: k, bookId: book.id, sentences: sentences[n], styles: all[n] };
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
