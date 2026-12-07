// Who says each line of dialogue. The director marks mood and pace for whole passages and often
// hands a line to the narrator or to the wrong person; this asks the model about each quote on its
// own, with the conversation around it, the way a careful reader works it out. The model decides;
// the only rule enforced here is a fact: a line inside quote marks is never the narrator's.
import type { Character, Stretch } from "../src/direction.ts";

export type Chat = (system: string, user: string, maxTokens: number, schema: object) => Promise<string>;

/** Spoken words: “double” quotes, or British ‘single’ ones (a ’ followed by a letter is an apostrophe). */
const QUOTES = /“[^”]*”?|"[^"]*"?|‘(?:[^’]|’(?=\w))*’?/g;
export interface Quote { p: number; start: number; end: number; text: string }
export function quotesIn(text: string, p = 0): Quote[] {
  return [...text.matchAll(QUOTES)].filter((m) => /\w/.test(m[0])).map((m) => ({ p, start: m.index!, end: m.index! + m[0].length, text: m[0] }));
}

const SYSTEM = `You work out who speaks each line of dialogue in a novel, as a careful reader would.
In the text, the lines to decide are numbered like [Q4]“…”. Lines already decided show their speaker like [Mrs. Bennet]“…”.
For each numbered line, work out who says it from the context: speech tags ("said her father": work out who that is), who is being answered or addressed, the back-and-forth of the conversation, what each person would say, and anything the text tells you. Read on past the line when the answer comes later.
Every line in quote marks is said by a character, never by the narrator. Pieces of one speech broken by a tag ("…,” said she, “…”) are usually the same speaker.
Give the person's name: a cast name exactly as listed, or for someone not in the cast their usual name in the book (a name, not "his wife" or "the girl"). Only if it truly can't be told, "unknown".
Reply with JSON only: {"answers":[{"q":4,"reason":"under 15 words","speaker":"…"}]}, one per numbered line, in order.`;
const SCHEMA = { type: "object", required: ["answers"], properties: { answers: { type: "array", items: {
  type: "object", required: ["q", "reason", "speaker"], properties: { q: { type: "integer" }, reason: { type: "string" }, speaker: { type: "string" } } } } } };

/** The text from paragraph [a] to [b), with the lines to decide numbered and earlier ones labelled. */
function render(paras: string[], a: number, b: number, ask: Map<string, number>, known: Map<string, string>) {
  const out: string[] = [];
  for (let p = a; p < b; p++) {
    let t = paras[p], shift = 0;
    for (const q of quotesIn(paras[p], p)) {
      const key = `${p}:${q.start}`;
      const tag = ask.has(key) ? `[Q${ask.get(key)}]` : known.has(key) ? `[${known.get(key)}]` : "";
      if (!tag) continue;
      t = t.slice(0, q.start + shift) + tag + t.slice(q.start + shift);
      shift += tag.length;
    }
    out.push(t);
  }
  return out.join("\n\n");
}

/** Paragraph index before [p] where about [chars] of context begins. */
function back(paras: string[], p: number, chars: number) {
  let a = p, n = 0;
  while (a > 0 && n < chars) n += paras[--a].length;
  return a;
}
function ahead(paras: string[], p: number, chars: number) {
  let b = p, n = 0;
  while (b < paras.length && n < chars) n += paras[b++].length;
  return b;
}

const looksLikeName = (s: string) => /^[A-Z]/.test(s) && !/^(unknown|narrator|none|the |a |an )/i.test(s) && !/\b(his|her|their|my)\b/i.test(s);

/**
 * Speakers for every quote in paragraphs [from, to): key `${p}:${start}` → name. [known] holds
 * earlier decisions (shown to the model as context); [castNames] are the names to reuse.
 */
export async function attribute(chat: Chat, opts: { title: string; paras: string[]; from: number; to: number; cast: Character[]; known: Map<string, string>; log?: (...a: unknown[]) => void }) {
  const { paras, from, to, cast } = opts;
  const known = new Map(opts.known);
  const result = new Map<string, string>();
  const castText = cast.length ? cast.map((c) => `- ${c.name}`).join("\n") : "(nobody yet)";
  const all: Quote[] = [];
  for (let p = from; p < to; p++) all.push(...quotesIn(paras[p], p));
  // a few lines at a time, each group seeing the conversation before and after it
  for (let i = 0; i < all.length;) {
    const group: Quote[] = [];
    let chars = 0;
    while (i < all.length && (group.length < 3 || (group.length < 10 && chars < 1500))) { group.push(all[i]); chars += all[i].text.length; i++; }
    let todo = group;
    for (const [backChars, aheadChars] of [[2500, 900], [6000, 2500]]) {
      if (!todo.length) break;
      const ask = new Map(todo.map((q, n) => [`${q.p}:${q.start}`, n + 1]));
      const a = back(paras, todo[0].p, backChars), b = ahead(paras, todo[todo.length - 1].p + 1, aheadChars);
      const user = `Book: ${opts.title}\n\n<cast>\n${castText}\n</cast>\n\n<text>\n${render(paras, a, b, ask, known)}\n</text>\n\nWho speaks each of Q1 to Q${todo.length}?`;
      let answers: { q: number; speaker: string; reason?: string }[] = [];
      try { answers = (JSON.parse(await chat(SYSTEM, user, 120 + 60 * todo.length, SCHEMA)) as { answers: typeof answers }).answers ?? []; }
      catch (e) { opts.log?.("speakers: reply unreadable", e instanceof Error ? e.message : e); }
      const left: Quote[] = [];
      todo.forEach((q, n) => {
        const s = answers.find((x) => x.q === n + 1)?.speaker?.trim() ?? "";
        const key = `${q.p}:${q.start}`;
        if (looksLikeName(s)) { result.set(key, s.slice(0, 60)); known.set(key, s.slice(0, 60)); }
        else left.push(q);
      });
      todo = left;
    }
    for (const q of todo) opts.log?.(`speakers: couldn't tell who says ${q.text.slice(0, 50)}`);
  }
  return result;
}

/**
 * A paragraph cut into narration and quotes: narration is the narrator's, each quote its speaker's,
 * with the mood, level and pace the director gave the stretch it falls in.
 */
export function speakerStretches(text: string, p: number, directed: Stretch[], speakers: Map<string, string>, fallback: (q: Quote, d: Stretch) => string): Stretch[] {
  // where each directed stretch starts in the paragraph
  const starts: number[] = [];
  let from = 0;
  for (const d of directed) { const at = text.indexOf(d.text, from); starts.push(at < 0 ? from : at); from = at < 0 ? from : at + d.text.length; }
  const cover = (pos: number) => { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= pos) k++; return directed[k]; };
  const pieces: { start: number; end: number; q?: Quote }[] = [];
  let at = 0;
  for (const q of quotesIn(text, p)) { if (q.start > at) pieces.push({ start: at, end: q.start }); pieces.push({ start: q.start, end: q.end, q }); at = q.end; }
  if (at < text.length) pieces.push({ start: at, end: text.length });
  const out: Stretch[] = [], outAt: number[] = [];
  for (const pc of pieces) {
    const t = text.slice(pc.start, pc.end).trim();
    if (!/\w/.test(t)) continue;
    const d = cover(pc.start) ?? { text, speaker: "narrator", mood: "calm, even narration", style: "calm, even narration", level: 1 };
    out.push(pc.q
      ? { ...d, text: t, speaker: speakers.get(`${p}:${pc.q.start}`) ?? fallback(pc.q, d), pause: "none" }
      : { ...d, text: t, speaker: "narrator", level: 1, pace: "normal", pause: "none", sound: undefined });
    outAt.push(pc.start);
  }
  // the pause the director put after a stretch goes after its last piece
  for (let k = 0; k < directed.length; k++) {
    const end = starts[k] + directed[k].text.length;
    let last = -1;
    outAt.forEach((s, n) => { if (s < end) last = n; });
    if (last >= 0 && directed[k].pause && directed[k].pause !== "none") out[last].pause = directed[k].pause;
  }
  return out;
}

/** Earlier decisions, from paragraphs already directed this way (each quote its own stretch). */
export function knownSpeakers(paras: string[], dirs: Record<number, Stretch[]>, from: number, to: number) {
  const known = new Map<string, string>();
  for (let p = Math.max(0, from); p < to; p++) {
    const st = dirs[p];
    if (!st) continue;
    const qs = quotesIn(paras[p], p);
    const spoken = st.filter((s) => /^[“"‘]/.test(s.text) && s.speaker !== "narrator");
    if (spoken.length !== qs.length) continue; // directed some other way: no use as context
    qs.forEach((q, n) => known.set(`${p}:${q.start}`, spoken[n].speaker));
  }
  return known;
}
