// Who's this: who a character is, as of the reader's place. Nothing is prepared ahead. A tap finds the name in the
// text read so far (on the phone, free) and sends only a few excerpts around it, so a lookup costs a fraction of a
// cent however long the book is, and nothing later in the book can show.
import { db, type BookRec, type ChapterRec } from "./db";
import { costOf, MODELS, recordSpend } from "./cost";
import { generate } from "./gemini";
import { tokenize } from "./retrieval";
import type { Position } from "./ai";

const AROUND = 280;  // characters of text each side of a mention
const EXCERPTS = 24; // the most that are sent: about 4,000 tokens

interface Spot { order: number; chapter: string; text: string; from: number; to: number }
export interface Mentions { count: number; excerpts: { chapter: string; text: string }[] }

const TITLES = /^(mr|mrs|ms|miss|dr|sir|lady|lord|king|queen|prince|princess|uncle|aunt|old|young|captain|father|mother|master|mistress|professor|saint|st)\.?$/i;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const whole = (s: string, flags = "gu") =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escape(s).replace(/['’]/g, "['’]").replace(/ /g, "\\s+")}(?![\\p{L}\\p{N}])`, flags);

/** "She", "When", "The": never a name by themselves ("Will" can be). */
const plain = (w: string) => /^[\x00-\x7f]+$/.test(w) && w !== "Will" && !tokenize(w).length;

/** The held text as a name: no possessive or punctuation around it, "GANDALF" as "Gandalf"; null when it can't be one. */
export function asName(held: string): string | null {
  let t = held.trim().replace(/\s+/g, " ").replace(/^[^\p{L}]+|[^\p{L}\p{N}.]+$/gu, "").replace(/[’']s$/, "").replace(/[.]+$/, "");
  const words = t.split(" ");
  while (words.length > 1 && plain(words[0])) words.shift(); // "The Shire", "When Frodo"
  t = words.join(" ");
  if (/\p{L}{5,}[.,!?;:]/u.test(t)) return null; // runs on into the next sentence
  if (!t || t.length > 40 || words.length > 4 || !/^\p{Lu}/u.test(words[0]) || !/^\p{Lu}/u.test(words[words.length - 1])) return null;
  if (plain(t)) return null;
  if (t.length > 3 && t === t.toUpperCase()) t = t.toLowerCase().replace(/(^|[\s-])\p{L}/gu, (m) => m.toUpperCase());
  return t;
}

/** What's been read: each chapter up to here, and this one as far as the page showing. */
const readSoFar = (chapters: ChapterRec[], pos: Position) =>
  chapters.filter((c) => c.index <= pos.chapterIndex).sort((a, b) => a.index - b.index)
    .map((c) => ({ c, text: c.index < pos.chapterIndex ? c.text : c.text.slice(0, Math.ceil(c.text.length * Math.min(1, Math.max(0, pos.fraction)))) }));

/** Whether the held text is used as a name: capitalised in the middle of a sentence, or never written without its capital
 *  (so "Suddenly" at the start of a sentence isn't one, and "Rose" is). */
export function isName(held: string, chapters: ChapterRec[], pos: Position) {
  const name = asName(held);
  if (!name) return false;
  if (name.includes(" ")) return true;
  const mid = new RegExp(`[\\p{Ll},;] ${whole(name, "u").source}`, "u"), lower = whole(name.toLowerCase(), "u");
  let small = false;
  for (const { text } of readSoFar(chapters, pos)) {
    if (mid.test(text)) return true;
    small ||= lower.test(text);
  }
  return !small;
}

// words that tend to come where a book says who someone is
const TELLS = /\b(son|daughter|brother|sister|father|mother|wife|husband|uncle|aunt|cousin|friend|servant|king|queen|lord|captain|called|named|known as|name is|name was|who (is|was|had)|he was|she was|I am)\b/gi;

/** The excerpts that say most about [name] so far: where they come in, the latest, and the most telling from all along between. */
export function mentionsOf(name: string, chapters: ChapterRec[], pos: Position): Mentions {
  const read = readSoFar(chapters, pos);
  const find = (what: string) => {
    const out: Spot[] = [];
    let count = 0;
    read.forEach(({ c, text }, order) => {
      for (const m of text.matchAll(whole(what, /^\p{Lu}/u.test(what) ? "gu" : "giu"))) {
        count++;
        const last = out[out.length - 1];
        if (last && last.order === order && m.index < last.to) continue; // the last excerpt holds it already
        let from = Math.max(0, m.index - AROUND), to = Math.min(text.length, m.index + m[0].length + AROUND);
        // whole words
        while (from > 0 && /\S/.test(text[from - 1])) from--;
        while (to < text.length && /\S/.test(text[to])) to++;
        if (last && last.order === order) from = Math.max(from, last.to);
        out.push({ order, chapter: c.title, text: text.slice(from, to).trim(), from, to });
      }
    });
    return { spots: out, count };
  };
  let { spots, count } = find(name);
  // "Maren Holt" is mostly written "Maren"
  const first = name.split(" ").find((w) => !TITLES.test(w) && tokenize(w).length);
  if (name.includes(" ") && spots.length < 8 && first && /^\p{Lu}/u.test(first)) {
    const wider = find(first);
    if (wider.count > count) ({ spots, count } = wider);
  }
  let picked = spots;
  if (spots.length > EXCERPTS) {
    const head = spots.slice(0, 6), tail = spots.slice(-6), middle = spots.slice(6, -6), n = EXCERPTS - 12;
    const score = (s: Spot) => s.text.match(TELLS)?.length ?? 0;
    const between = Array.from({ length: Math.min(n, middle.length) }, (_, k, size = Math.min(n, middle.length)) =>
      middle.slice(Math.floor((k * middle.length) / size), Math.floor(((k + 1) * middle.length) / size))
        .reduce((a, b) => (score(b) > score(a) ? b : a)));
    picked = [...head, ...between, ...tail];
  }
  return { count, excerpts: picked.map(({ chapter, text }) => ({ chapter, text })) };
}

/* ---------- answers, kept ---------- */

interface Kept { chapterIndex: number; fraction: number; count: number; text: string }
export const whoKey = (bookId: string) => `who|${bookId}`;
const writing = new Map<string, Promise<string>>();

/** Who [name] is so far. Asked again only once the reader has met them a good deal more; never an answer from further on. */
export async function whoIs(book: BookRec, name: string, m: Mentions, at: Position): Promise<string> {
  const pos = { chapterIndex: at.chapterIndex, fraction: at.fraction }; // where it was asked: the reader may move on
  const d = await db();
  const load = async () => ((await d.get("kv", whoKey(book.id))) ?? {}) as Record<string, Kept[]>;
  const mine = (all: Record<string, Kept[]>) => (Object.hasOwn(all, name) ? all[name] : []);
  const kept = mine(await load())
    .filter((k) => k.chapterIndex < pos.chapterIndex || (k.chapterIndex === pos.chapterIndex && k.fraction <= pos.fraction))
    .sort((a, b) => b.count - a.count)[0];
  if (kept && m.count <= kept.count * 1.25 + 2) return kept.text;

  const id = `${book.id}|${name}|${m.count}`;
  let p = writing.get(id);
  if (!p) {
    p = (async () => {
      const r = await generate({
        model: MODELS.lite, maxTokens: 800,
        system: "You remind a reader who a character is, part-way through a book. Use only the excerpts given: they are all from what the reader has read. Never add anything you know of the book from elsewhere, and never hint at what comes later.",
        turns: [{
          role: "user",
          text: `Book: “${book.title}”.\n\nExcerpts that mention “${name}”, in story order (the last are nearest the reader's page):\n\n` +
            m.excerpts.map((e) => `<excerpt chapter="${e.chapter}">\n${e.text}\n</excerpt>`).join("\n") +
            `\n\nWho is ${name}? Answer the way a friend who has read this far would: who they are and how they relate to the others first, then what matters about them in the story so far and where things stand with them now. ` +
            `Give any other names the excerpts show they go by. Two to four plain sentences; one is enough if the excerpts say little. ` +
            `If others share the name, describe the one nearest the reader's page. If it isn't a person, say what it is. No headings, no mention of the excerpts.`,
        }],
      });
      const { usd, known } = costOf(r.model, r.usage);
      await recordSpend({ ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "who", model: r.model, inputTokens: r.usage.input,
        outputTokens: r.usage.output, cacheReadTokens: r.usage.cached, cacheWriteTokens: 0, usd, estimatedPrice: !known });
      const text = r.text.trim();
      if (!text) throw new Error("No answer came back. Try again.");
      const all = await load(); // another lookup may have been kept meanwhile
      await d.put("kv", { ...all, [name]: [...mine(all), { ...pos, count: m.count, text }].slice(-6) }, whoKey(book.id));
      return text;
    })().finally(() => writing.delete(id));
    writing.set(id, p);
  }
  return p;
}
