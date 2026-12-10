// The book's characters, met as you read: each chapter is cut into parts (in code, at paragraph ends), and each part
// is read on its own, with only the names met before it, for who is in it: who they are now, and what they do or
// learn there. What the reader sees is built from the parts before where they are, so nothing later shows: not
// a person, not another name for them, not a word of what they do.
import { db, type BookRec, type ChapterRec, type PeopleRec, type PartPeople } from "./db";
import { costOf, MODELS, recordSpend } from "./cost";
import { generate } from "./gemini";
import type { Position } from "./ai";

const PART = 3000; // characters a part, about two pages: someone shows up soon after you meet them

/** A chapter cut into parts at paragraph ends: where each part ends (an offset into the chapter's text). */
export function partEnds(text: string, size = PART) {
  const ends: number[] = [];
  let from = 0;
  while (from < text.length) {
    let end = Math.min(text.length, from + size);
    if (end < text.length) {
      const br = text.lastIndexOf("\n", end);
      if (br > from + size / 2) end = br + 1;
    }
    // the last scrap goes with the part before it
    if (text.length - end < size / 4) end = text.length;
    ends.push(end);
    from = end;
  }
  return ends;
}

const SYSTEM = `You keep a reader's notes on the characters in a book, one part of the book at a time. You see only this part and the names already met. Never use anything you know of the book from elsewhere: only what this part says.`;

interface Known { name: string; aliases: string[] }

async function readPart(book: BookRec, chapter: ChapterRec, text: string, known: Known[]): Promise<PartPeople["people"]> {
  const roster = known.length ? known.map((k) => `- ${k.name}${k.aliases.length ? ` (also: ${k.aliases.join(", ")})` : ""}`).join("\n") : "(nobody yet)";
  const r = await generate({
    model: MODELS.lite, maxTokens: 3000, json: true, system: SYSTEM,
    turns: [{
      role: "user",
      text: `Book: “${book.title}”. Chapter: “${chapter.title}”.\n\n<met_so_far>\n${roster}\n</met_so_far>\n\n<part>\n${text}\n</part>\n\n` +
        `List every character who appears or is talked about in this part in a way that matters (not passing mentions of crowds). For each:\n` +
        `- "name": for someone already met, exactly their name above; otherwise the fullest name this part gives them. Two different people are never one entry, even if their names share a word ("Mommy" and "Other Mommy" are two people).\n` +
        `- "aliases": other names this part calls them (nicknames, titles, "Dad"); [] if none.\n` +
        `- "now": up to 20 words, who they are as of the end of this part (role, relation to others), from this part and what was known before.\n` +
        `- "did": up to 30 words, what they do, say or learn in this part that matters. Past tense. "" if nothing.\n` +
        `Reply with JSON only: {"people":[…]}`,
    }],
  });
  const { usd, known: priced } = costOf(r.model, r.usage);
  await recordSpend({ ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "people", model: r.model, inputTokens: r.usage.input,
    outputTokens: r.usage.output, cacheReadTokens: r.usage.cached, cacheWriteTokens: 0, usd, estimatedPrice: !priced });
  const j = JSON.parse(r.text || "{}") as { people?: { name?: string; aliases?: string[]; now?: string; did?: string }[] };
  return (j.people ?? []).filter((p) => p.name?.trim()).map((p) => ({
    name: p.name!.trim().slice(0, 60),
    aliases: (p.aliases ?? []).map((a) => a.trim().slice(0, 40)).filter(Boolean).slice(0, 8),
    now: (p.now ?? "").trim().slice(0, 200),
    did: (p.did ?? "").trim().slice(0, 300),
  }));
}

/* ---------- who is who, as of a place in the book ---------- */

export interface Person {
  name: string;
  aliases: string[];       // other names, as far as the reader has got
  now: string;             // who they are, as of the latest part that says
  did: { chapter: string; text: string }[]; // what they've done, in order
  first: number;           // order met (0 = first)
}

const norm = (s: string) => s.toLowerCase().replace(/[’']s\b/g, "").replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim();

/** Everyone met before [pos], from the parts read so far: each merged under one name by their exact name or a
 *  declared alias, never by a shared word. */
export function peopleAt(chapters: ChapterRec[], recs: Map<number, PeopleRec>, pos: Position) {
  const people: Person[] = [];
  const byName = new Map<string, Person>();
  for (const c of chapters) {
    if (c.index > pos.chapterIndex) break;
    const rec = recs.get(c.index);
    if (!rec) continue;
    const upTo = c.index < pos.chapterIndex ? Infinity : c.text.length * pos.fraction;
    for (const part of rec.parts) {
      if (part.end > upTo + 1) break;
      for (const p of part.people) {
        let who = byName.get(norm(p.name));
        for (const a of p.aliases) if (!who) who = byName.get(norm(a));
        if (!who) {
          who = { name: p.name, aliases: [], now: "", did: [], first: people.length };
          people.push(who);
          byName.set(norm(p.name), who);
        }
        for (const a of p.aliases) {
          const k = norm(a);
          // another name for them, unless it is already someone else's
          if (k && !byName.has(k)) { byName.set(k, who); who.aliases.push(a); }
        }
        if (p.now) who.now = p.now;
        if (p.did) who.did.push({ chapter: c.title, text: p.did });
      }
    }
  }
  return { people, find: (text: string) => matchNames(byName, text) };
}

/** Characters a highlighted bit of text names (their name, or another name for them). */
function matchNames(byName: Map<string, Person>, text: string) {
  const t = norm(text.replace(/^(the|a|an)\s+/i, ""));
  if (!t || t.length > 60) return [];
  const exact = byName.get(t);
  if (exact) return [exact];
  // a part of someone's name ("Maren" for "Maren Holt"), if it is a whole word of it
  const hits = new Set<Person>();
  for (const [k, p] of byName) if (k.split(" ").includes(t) && t.length > 2) hits.add(p);
  return [...hits];
}

/* ---------- reading the book for them ---------- */

export async function loadPeople(bookId: string) {
  const list = await (await db()).getAllFromIndex("people", "byBook", bookId);
  return new Map(list.map((r) => [r.index, r]));
}

const running = new Map<string, Promise<void>>();
let auto = !(navigator as { webdriver?: boolean }).webdriver; // tests turn it on themselves
/** Tests: read books for their characters by themselves (off under test automation, so other tests make no calls). */
export function setPeopleAuto(on: boolean) { auto = on; }
export const peopleAuto = () => auto;

/** Read the book for its characters, part by part, from the start; chapters done before are skipped (it picks up
 *  where it stopped). [onProgress]: chapters done, of all. Without a Gemini key it does nothing. */
export function discoverPeople(book: BookRec, chapters: ChapterRec[], onProgress?: (done: number, total: number) => void) {
  let p = running.get(book.id);
  if (!p) {
    p = (async () => {
      const d = await db();
      const have = await loadPeople(book.id);
      const known: Known[] = [];
      const remember = (rec: PeopleRec) => {
        for (const part of rec.parts) for (const q of part.people) {
          const k = known.find((x) => x.name.toLowerCase() === q.name.toLowerCase() || x.aliases.some((a) => a.toLowerCase() === q.name.toLowerCase()));
          if (!k) known.push({ name: q.name, aliases: [...q.aliases] });
          else for (const a of q.aliases) if (!k.aliases.includes(a)) k.aliases.push(a);
        }
      };
      let done = 0;
      for (const c of chapters) {
        const old = have.get(c.index);
        if (!old) {
          const ends = partEnds(c.text);
          const parts: PartPeople[] = [];
          let from = 0;
          for (const end of ends) {
            // too short to hold anyone (a title page): nobody
            const people = c.text.slice(from, end).trim().length < 200 ? [] : await readPart(book, c, c.text.slice(from, end), known);
            parts.push({ end, people });
            remember({ bookId: book.id, index: c.index, parts: [{ end, people }], createdAt: 0 });
            from = end;
          }
          const rec: PeopleRec = { bookId: book.id, index: c.index, parts, createdAt: Date.now() };
          await d.put("people", rec);
          have.set(c.index, rec);
        } else remember(old);
        onProgress?.(++done, chapters.length);
      }
    })().finally(() => running.delete(book.id));
    running.set(book.id, p);
  }
  return p;
}
export const discovering = (bookId: string) => running.has(bookId);
