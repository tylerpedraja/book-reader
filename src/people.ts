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
        `- "did": up to 30 words, what they do, say or learn here that matters to the story or shows who they are. Past tense. Leave out routine actions (leaving for work, eating) and being merely mentioned. "" if nothing matters.\n` +
        `Reply with JSON only: {"people":[…]}`,
    }],
  });
  const { usd, known: priced } = costOf(r.model, r.usage);
  await recordSpend({ ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "people", model: r.model, inputTokens: r.usage.input,
    outputTokens: r.usage.output, cacheReadTokens: r.usage.cached, cacheWriteTokens: 0, usd, estimatedPrice: !priced });
  const j = parseJson(r.text) as { people?: { name?: string; aliases?: string[]; now?: string; did?: string }[] };
  return (j.people ?? []).filter((p) => p.name?.trim()).map((p) => ({
    name: p.name!.trim().slice(0, 60),
    aliases: (p.aliases ?? []).map((a) => a.trim().slice(0, 40)).filter(Boolean).slice(0, 8),
    now: (p.now ?? "").trim().slice(0, 200),
    did: (p.did ?? "").trim().slice(0, 300),
  }));
}

/** JSON from a reply, even with words or a code fence around it; throws if there's none. */
function parseJson(text: string): unknown {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* look inside */ }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new SyntaxError("no JSON in the reply");
}
/** A part read, tried again if the reply was garbled; after three tries it's marked to be read again next time
 *  (one bad reply used to stop the whole book). */
async function readPartSafely(book: BookRec, chapter: ChapterRec, text: string, known: Known[]): Promise<PartPeople["people"] | undefined> {
  for (let k = 0; k < 3; k++) {
    try { return await readPart(book, chapter, text, known); }
    catch (e) {
      // offline, no key, out of quota: stop here and pick up next time; only a garbled reply is tried again or skipped
      if (!(e instanceof SyntaxError)) throw e;
      console.warn(`characters: ${chapter.title}, try ${k + 1}:`, e);
    }
  }
  return undefined;
}

/* ---------- who is who, as of a place in the book ---------- */

export interface Person {
  name: string;
  aliases: string[];       // other names, as far as the reader has got
  now: string;             // who they are, as of the latest part that says
  did: { chapter: string; text: string }[]; // what they've done, in order
  first: number;           // order met (0 = first)
  seen: number;            // how many parts of the book so far they're in (the main character is in most)
}

const norm = (s: string) => s.toLowerCase().replace(/[’']s\b/g, "").replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim();

/** Everyone met before [pos], from the parts read so far: each merged under one name by their exact name or a
 *  declared alias, never by a shared word. */
export function peopleAt(chapters: ChapterRec[], recs: Map<number, PeopleRec>, pos: Position) {
  const people: Person[] = [];
  const byName = new Map<string, Person>();
  let parts = 0;
  for (const c of chapters) {
    if (c.index > pos.chapterIndex) break;
    const rec = recs.get(c.index);
    if (!rec) continue;
    const upTo = c.index < pos.chapterIndex ? Infinity : c.text.length * pos.fraction;
    for (const part of rec.parts) {
      if (part.end > upTo + 1) break;
      parts++;
      for (const p of part.people) {
        let who = byName.get(norm(p.name));
        for (const a of p.aliases) if (!who) who = byName.get(norm(a));
        if (!who) {
          who = { name: p.name, aliases: [], now: "", did: [], first: people.length, seen: 0 };
          people.push(who);
          byName.set(norm(p.name), who);
        }
        for (const a of p.aliases) {
          const k = norm(a);
          // another name for them, unless it is already someone else's
          if (k && !byName.has(k)) { byName.set(k, who); who.aliases.push(a); }
        }
        who.seen++;
        if (p.now) who.now = p.now;
        if (p.did) who.did.push({ chapter: c.title, text: p.did });
      }
    }
  }
  return { people, parts, find: (text: string) => matchNames(byName, text) };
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
const stoppedBy = new Map<string, string>(); // book -> why reading it for characters last stopped
/** Why reading the book for characters stopped short (no credit, offline…), to show instead of silence. */
export const peopleStopped = (bookId: string) => stoppedBy.get(bookId);
const progress = new Map<string, number>(); // book -> share of its parts read so far, while reading
/** How far reading a book for its characters has got (0–1), while it's going on. */
export const peopleProgress = (bookId: string) => progress.get(bookId);
/** "progress" events, with the book's id, whenever that changes. */
export const peopleEvents = new EventTarget();
const told = (bookId: string) => peopleEvents.dispatchEvent(new CustomEvent("progress", { detail: bookId }));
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
      const total = chapters.reduce((n, c) => n + (have.get(c.index)?.parts.length ?? partEnds(c.text).length), 0) || 1;
      let partsDone = 0;
      const step = () => { progress.set(book.id, Math.min(1, partsDone / total)); told(book.id); };
      step();
      for (const c of chapters) {
        const old = have.get(c.index);
        // read: a chapter not read yet, or one with parts whose reply was garbled (only those are read again)
        if (!old || old.parts.some((x) => x.failed)) {
          const ends = old?.parts.map((x) => x.end) ?? partEnds(c.text);
          const parts: PartPeople[] = [];
          let from = 0;
          for (const [k, end] of ends.entries()) {
            const before = old?.parts[k];
            let part: PartPeople;
            if (before && !before.failed) part = before;
            else if (c.text.slice(from, end).trim().length < 200) part = { end, people: [] }; // too short to hold anyone (a title page)
            else {
              const people = await readPartSafely(book, c, c.text.slice(from, end), known);
              part = people ? { end, people } : { end, people: [], failed: true };
            }
            parts.push(part);
            partsDone++;
            step();
            remember({ bookId: book.id, index: c.index, parts: [part], createdAt: 0 });
            from = end;
          }
          const rec: PeopleRec = { bookId: book.id, index: c.index, parts, createdAt: Date.now() };
          await d.put("people", rec);
          have.set(c.index, rec);
        } else { remember(old); partsDone += old.parts.length; step(); }
        onProgress?.(++done, chapters.length);
      }
    })().then(() => { stoppedBy.delete(book.id); }, (e) => { stoppedBy.set(book.id, (e as Error).message || String(e)); throw e; })
      .finally(() => { running.delete(book.id); progress.delete(book.id); told(book.id); });
    running.set(book.id, p);
  }
  return p;
}
export const discovering = (bookId: string) => running.has(bookId);

/* ---------- who each one is in the story so far ---------- */

export type PeopleAt = ReturnType<typeof peopleAt>;
interface Portraits { parts: number; who: Record<string, string> }
const kvKey = (bookId: string) => `portraits|${bookId}`;
const writing = new Map<string, Promise<Portraits>>();

/** The latest portraits written no further on than [at] (never anything from later in the book). */
export async function portraitsKept(bookId: string, at: PeopleAt): Promise<Portraits | undefined> {
  const all = ((await (await db()).get("kv", kvKey(bookId))) ?? []) as Portraits[];
  return all.filter((x) => x.parts <= at.parts).sort((x, y) => y.parts - x.parts)[0];
}
/** Kept portraits are this close to where the reader is (a few pages behind is fine). */
export const portraitsFresh = (p: Portraits | undefined, at: PeopleAt) => !!p && at.parts - p.parts < 3;

/** A short portrait of everyone met so far, written in one go from the notes up to here (and only those, so nothing
 *  later can show): who they are in the story, not a list of what they did. Kept, and written again as the reader
 *  gets further. Written when asked for (Who’s this or the list), not ahead, so it costs nothing until then. */
export function writePortraits(book: BookRec, at: PeopleAt): Promise<Portraits> {
  const k = `${book.id}|${at.parts}`;
  let p = writing.get(k);
  if (p) return p;
  p = (async () => {
    const people = [...at.people].sort((x, y) => y.seen - x.seen).slice(0, 40);
    const notes = people.map((x) => {
      const did = x.did.map((d) => d.text);
      // a long run of notes: the start and the most recent, which say most about who they are now
      const kept = did.length > 40 ? [...did.slice(0, 10), "…", ...did.slice(-30)] : did;
      return `## ${x.name}${x.aliases.length ? ` (also called ${x.aliases.join(", ")})` : ""}: in ${x.seen} of the ${at.parts} parts read\n` +
        `Latest: ${x.now || "(not said)"}\n${kept.map((t) => `- ${t}`).join("\n")}`;
    }).join("\n\n");
    const r = await generate({
      model: MODELS.flash, maxTokens: 6000, thinking: "low", json: true,
      system: "You write the character list a reader keeps for a book they are part-way through. Use only the notes given: they are everything the reader knows so far. Never add anything from later in the book or from what you may know of it.",
      turns: [{
        role: "user",
        text: `Book: “${book.title}”.\n\nNotes on each character, in the order things happened:\n\n${notes}\n\n` +
          `For each character write "about": who they are in the story so far, the way a friend who has read this far would sum them up. ` +
          `Their place in the story first (whether they're the main character or the one telling it, and how they matter to it), then who they are to the others, what they're like, and what they're going through or wanting now. ` +
          `Weigh the whole story so far: a single event is mentioned only if it changed things for them. No lists of actions, no chapter numbers. ` +
          `Main characters 3 to 4 sentences; people met once or twice one sentence.\n` +
          `Reply with JSON only: {"people":[{"name":"…","about":"…"}]}, names exactly as given.`,
      }],
    });
    const { usd, known: priced } = costOf(r.model, r.usage);
    await recordSpend({ ts: Date.now(), bookId: book.id, bookTitle: book.title, kind: "people", model: r.model, inputTokens: r.usage.input,
      outputTokens: r.usage.output, cacheReadTokens: r.usage.cached, cacheWriteTokens: 0, usd, estimatedPrice: !priced });
    const j = parseJson(r.text) as { people?: { name?: string; about?: string }[] };
    const out: Portraits = { parts: at.parts, who: {} };
    for (const x of j.people ?? []) if (x.name && x.about?.trim()) out.who[x.name.trim()] = x.about.trim();
    const d = await db();
    const all = ((await d.get("kv", kvKey(book.id))) ?? []) as Portraits[];
    // a few kept (going back in the book uses an earlier one)
    await d.put("kv", [...all.filter((x) => x.parts !== out.parts), out].sort((x, y) => x.parts - y.parts).slice(-12), kvKey(book.id));
    return out;
  })().finally(() => writing.delete(k));
  writing.set(k, p);
  return p;
}
