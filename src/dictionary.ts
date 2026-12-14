// Offline dictionary: WordNet meanings + CMU pronunciations, built by scripts/make-dictionary.mjs into
// public/dict/<first two letters>.json. Each file is fetched the first time a word in it is looked up;
// the service worker keeps it, so lookups work offline after that (and every file is fetched quietly
// once, so the whole dictionary is there before the first flight).

export type Sense = { pos: string; def: string };
export type Entry = { word: string; ipa?: string; senses: Sense[] };

type Raw = { p?: string; s: [string, string][] };
const POS: Record<string, string> = { n: "noun", v: "verb", a: "adjective", r: "adverb" };
const BASE = `${import.meta.env.BASE_URL}dict/`;
/** Matches VERSION in scripts/make-dictionary.mjs: a new one fetches the files again (the service worker keeps old ones). */
const DICT_VERSION = 3;
const shards = new Map<string, Promise<Record<string, Raw>>>();

function shardOf(w: string) { return (w.slice(0, 2).replace(/[^a-z]/g, "_") || "_").padEnd(2, "_"); }

function shard(key: string) {
  let p = shards.get(key);
  if (!p) {
    p = fetch(`${BASE}${key}.json?v=${DICT_VERSION}`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
    shards.set(key, p);
    // a failed fetch (offline, first time) may succeed later
    p.then((d) => { if (!Object.keys(d).length) shards.delete(key); });
  }
  return p;
}

// the forms a word in a book may take, back to its dictionary headword
function candidates(w: string): string[] {
  const out = [w];
  const add = (x: string) => { if (x.length > 1 && !out.includes(x)) out.push(x); };
  if (w.endsWith("'s")) add(w.slice(0, -2));
  if (w.endsWith("ies")) add(w.slice(0, -3) + "y");
  if (w.endsWith("es")) add(w.slice(0, -2));
  if (w.endsWith("s") && !w.endsWith("ss")) add(w.slice(0, -1));
  if (w.endsWith("ied")) add(w.slice(0, -3) + "y");
  if (w.endsWith("ed")) { add(w.slice(0, -2)); add(w.slice(0, -1)); }
  if (w.endsWith("ing")) { add(w.slice(0, -3)); add(w.slice(0, -3) + "e"); }
  if (/(.)\1(ed|ing)$/.test(w)) add(w.replace(/(.)\1(ed|ing)$/, "$1"));
  if (w.endsWith("ier")) add(w.slice(0, -3) + "y");
  if (w.endsWith("iest")) add(w.slice(0, -4) + "y");
  if (w.endsWith("er")) { add(w.slice(0, -2)); add(w.slice(0, -1)); }
  if (w.endsWith("est")) { add(w.slice(0, -3)); add(w.slice(0, -2)); }
  if (w.endsWith("ly")) add(w.slice(0, -2));
  return out;
}

/** The selection as a word or short phrase to look up ("mason jar"), or null when it isn't one. */
export function phrase(text: string): string | null {
  const words = text.trim().replace(/[’]/g, "'").split(/\s+/).map(oneWord);
  if (!words.length || words.length > 5 || words.some((w) => !w)) return null;
  const t = words.join(" ");
  return t.length > 60 ? null : t;
}

/** The selection as one word to look up, or null when it isn't one word. */
export function oneWord(text: string): string | null {
  const t = text.trim().replace(/[’]/g, "'").replace(/^[^\p{L}]+|[^\p{L}']+$/gu, "").replace(/'$/, "");
  if (!t || t.length > 40 || !/^[\p{L}][\p{L}'-]*$/u.test(t)) return null;
  return t;
}

export async function lookup(text: string): Promise<Entry | null> {
  const w = phrase(text)?.toLowerCase();
  if (!w) return null;
  // a phrase: as written, then its last word's other forms ("mason jars" → "mason jar"), with hyphens or spaces
  const words = w.split(" ");
  const last = words.pop()!;
  const forms = candidates(last).map((l) => [...words, l].join(" "));
  const all = [...new Set(forms.flatMap((x) => [x, x.replace(/-/g, " "), x.replace(/ /g, "-")]))];
  for (const c of all) {
    const d = await shard(shardOf(c));
    const e = d[c];
    if (e?.s.length) return { word: c, ipa: e.p, senses: e.s.map(([p, def]) => ({ pos: POS[p] ?? p, def })) };
  }
  return null;
}

/** Fetch every part of the dictionary once, quietly, so it works offline from then on. */
export async function prefetchDictionary() {
  try {
    if (localStorage.getItem("dict-ready") === String(DICT_VERSION)) return;
    const v = await fetch(`${BASE}version.json`).then((r) => r.json());
    for (const key of v.shards as string[]) { await shard(key); await new Promise((r) => setTimeout(r, 40)); }
    localStorage.setItem("dict-ready", String(v.v));
  } catch { /* try again next time */ }
}
