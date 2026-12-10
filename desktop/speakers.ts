// Who says each line of dialogue. The director marks mood and pace for whole passages and often
// hands a line to the narrator or to the wrong person; this asks the model about each quote on its
// own, with the conversation around it, the way a careful reader works it out. The model decides;
// the only rule enforced here is a fact: a line inside quote marks is never the narrator's.
import type { Character, Stretch } from "../src/direction.ts";

export type Chat = (system: string, user: string, maxTokens: number, schema: object) => Promise<string>;

/** The speech service won't answer at all (credits run out, a bad key): the book stops until it's fixed.
 *  Never read as "nobody speaks here": that once handed 3,500 paragraphs of a book to the narrator. */
export class ServiceStopped extends Error { constructor(m: string) { super(m); this.name = "ServiceStopped"; } }
/** Only a garbled reply is worth asking again or working around; anything else stops the pass. */
const garbled = (e: unknown) => e instanceof SyntaxError;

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
      catch (e) { if (!garbled(e)) throw e; opts.log?.("speakers: reply unreadable", e instanceof Error ? e.message : e); }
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
export function speakerStretches(text: string, p: number, directed: Stretch[], speakers: Map<string, string>, fallback: (q: Quote, d: Stretch) => string, spans: Quote[] = quotesIn(text, p)): Stretch[] {
  // where each directed stretch starts in the paragraph
  const starts: number[] = [];
  let from = 0;
  for (const d of directed) { const at = text.indexOf(d.text, from); starts.push(at < 0 ? from : at); from = at < 0 ? from : at + d.text.length; }
  const cover = (pos: number) => { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= pos) k++; return directed[k]; };
  const pieces: { start: number; end: number; q?: Quote }[] = [];
  let at = 0;
  for (const q of [...spans].sort((x, y) => x.start - y.start)) {
    if (q.start < at) continue; // overlaps the one before
    if (q.start > at) pieces.push({ start: at, end: q.start });
    pieces.push({ start: q.start, end: q.end, q }); at = q.end;
  }
  if (at < text.length) pieces.push({ start: at, end: text.length });
  const out: Stretch[] = [], outAt: number[] = [];
  for (const pc of pieces) {
    const t = text.slice(pc.start, pc.end).trim();
    if (!/\w/.test(t)) continue;
    const d = cover(pc.start) ?? { text, speaker: "narrator", mood: "calm, even narration", style: "calm, even narration", level: 1 };
    out.push(pc.q
      ? { ...d, text: t, speaker: speakers.get(`${p}:${pc.q.start}`) ?? fallback(pc.q, d), pause: "none", said: true }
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

/** Earlier decisions, from paragraphs already directed this way (each spoken line its own stretch). */
export function knownSpeakers(paras: string[], dirs: Record<number, Stretch[]>, from: number, to: number) {
  const known = new Map<string, string>();
  for (let p = Math.max(0, from); p < to; p++) {
    let at = 0;
    for (const s of dirs[p] ?? []) {
      const i = paras[p].indexOf(s.text, at);
      if (i < 0) continue;
      at = i + s.text.length;
      if (s.said) known.set(`${p}:${i}`, s.speaker);
    }
  }
  return known;
}

/** Books that write speech without quote marks ("We should go now, Uncle Ned says."): hardly
 *  any paragraph has a quoted line. Then a model has to find the spoken words as well as the speaker. */
export function writesSpeechUnquoted(paras: string[]) {
  const quoted = paras.reduce((n, t) => n + (quotesIn(t).length ? 1 : 0), 0);
  return paras.length > 50 && quoted / paras.length < 0.03;
}

const FIND_SYSTEM = `You find the dialogue in a novel that writes speech WITHOUT quote marks, e.g. "We should go now, Uncle Ned says. Before it rains."
Go through EVERY numbered paragraph ([P12] …) and decide whether someone says words out loud in it. For each paragraph give:
- "why": under 12 words.
- "spoken": true if anyone says words out loud in it: to someone, to a room, to a sleeping child, or to themself. A paragraph of nothing but a character talking, with no tag at all (a long speech that carries on from the paragraph before), is spoken. Narration is not speech, and neither are the narrator's thoughts, wonderings and questions to themself ("Is she angry?", "Where did he go?"), reported speech ("He said he would go"), signs, letters, chapter numbers or headings.
- "speaker": who says it: a cast name exactly as listed, or for someone new their usual name in the book (a name, not "his wife"); "narrator" if the one telling the story ("I") says it aloud; "" if not spoken. Work it out from tags, who is answered or addressed, and the back-and-forth. A line can be a paragraph on its own, introduced at the end of the one before ("...and then Rosa said,").
- "not_said": when spoken, every piece of the paragraph that is NOT the spoken words, copied exactly: the speech tags ("Uncle Ned says", "she says without looking up") and any narration around them. Everything else in the paragraph counts as said. [] when the whole paragraph is said, or when not spoken.
Example: [P5] Listen, Uncle Ned says, the river is higher than last year. → {"p":5,"why":"Ned warns the boy","spoken":true,"speaker":"Uncle Ned","not_said":["Uncle Ned says,"]}
<before> and <after> are context only.
Reply with JSON only: {"paragraphs":[{"p":12,"why":"…","spoken":false,"speaker":"","not_said":[]}]}, one per numbered paragraph, in order.`;
const FIND_SCHEMA = { type: "object", required: ["paragraphs"], properties: { paragraphs: { type: "array", items: {
  type: "object", required: ["p", "why", "spoken", "speaker", "not_said"], properties: {
    p: { type: "integer" }, why: { type: "string" }, spoken: { type: "boolean" }, speaker: { type: "string" }, not_said: { type: "array", items: { type: "string" } } } } } } };

/** Where [words] sit in [text] from [from], as [start, end), ignoring case and curly quotes. */
const flat = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/…/g, "."); // same length
function locate(text: string, words: string, from: number): [number, number] | undefined {
  const w = words.replace(/^\s*\[P\d+\]\s*/, "").trim(); // sometimes copied with the paragraph's number
  if (!/\w/.test(w)) return undefined;
  const i = flat(text).indexOf(flat(w), from);
  return i >= 0 ? [i, i + w.length] : undefined;
}

/** The spoken parts of a paragraph: all of it but the pieces that aren't said (tags, narration). */
const SAY = "says?|said|asks?|asked|yells?|yelled|shouts?|shouted|whispers?|whispered|answers?|answered|replies|reply|replied|mutters?|muttered|screams?|screamed";
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Speech tags the model left in ("…, Uncle Ned says without looking up. …", "…? I ask."): a name or
 *  pronoun and a saying word, after a comma, question or exclamation mark, up to the next punctuation. */
export function tagsIn(text: string, names: string[]) {
  const who = [...names.map(escapeRe), "[A-Z][\\w’']+(?: [A-Z][\\w’']+)?", "[Hh]e", "[Ss]he", "I"].join("|");
  const re = new RegExp(`(?<=^|[,?!…—-]\\s)(?:${who})\\s+(?:${SAY})\\b[^.,?!…]{0,50}[.,?!…]`, "g");
  return [...text.matchAll(re)].map((m) => [m.index!, m.index! + m[0].length] as [number, number]);
}

function spokenParts(text: string, p: number, notSaid: string[], names: string[], log?: (...a: unknown[]) => void): Quote[] {
  const cuts: [number, number][] = tagsIn(text, names);
  let from = 0;
  for (const piece of notSaid) {
    if (!/\w/.test(piece.replace(/^\s*\[P\d+\]\s*/, ""))) continue;
    // as copied, else without the punctuation at its ends ("Ned says," for "Ned says.")
    const bare = piece.replace(/^[\s,.;:!?]+|[\s,.;:!?]+$/g, "");
    const hit = locate(text, piece, from) ?? locate(text, piece, 0) ?? locate(text, bare, from) ?? locate(text, bare, 0);
    if (!hit) { if (!new RegExp(`\\b(${SAY})\\b`, "i").test(piece)) log?.(`speech finder: not in P${p}: ${piece.slice(0, 50)}`); continue; }
    cuts.push(hit);
    from = hit[1];
  }
  cuts.sort((x, y) => x[0] - y[0]);
  const out: Quote[] = [];
  let at = 0;
  const keep = (a: number, b: number) => {
    // trimmed of space and of the commas a cut tag leaves at the front
    while (a < b && /[\s,;:.!?…]/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    if (/\w/.test(text.slice(a, b))) out.push({ p, start: a, end: b, text: text.slice(a, b) });
  };
  for (const [a, b] of cuts) { if (a > at) keep(at, a); at = Math.max(at, b); }
  keep(at, text.length);
  return out;
}

/**
 * Spoken words and who says them, in paragraphs [from, to) of a book without quote marks.
 * Returns the spans per paragraph (as quotes) and key `${p}:${start}` → speaker.
 */
export async function findSpeech(chat: Chat, opts: { title: string; paras: string[]; from: number; to: number; cast: Character[]; log?: (...a: unknown[]) => void }) {
  const { paras } = opts;
  const spans = new Map<number, Quote[]>();
  const said = new Map<string, string>();
  const castText = opts.cast.length ? opts.cast.map((c) => `- ${c.name}`).join("\n") : "(nobody yet)";
  for (let a = opts.from; a < opts.to;) {
    let b = a, chars = 0;
    while (b < opts.to && b - a < 10 && (b === a || chars + paras[b].length <= 1200)) chars += paras[b++].length;
    const before = paras.slice(back(paras, a, 2500), a).join("\n\n");
    const after = paras.slice(b, ahead(paras, b, 700)).join("\n\n");
    const numbered = paras.slice(a, b).map((t, k) => `[P${a + k}] ${t}`).join("\n\n");
    const user = `Book: ${opts.title}\n\n<cast>\n${castText}\n</cast>\n\n${before ? `<before>\n${before}\n</before>\n\n` : ""}<text>\n${numbered}\n</text>${after ? `\n\n<after>\n${after}\n</after>` : ""}\n\nGo through P${a} to P${b - 1}.`;
    let found: { p: number; spoken: boolean; speaker: string; not_said: string[] }[] = [];
    // room for every paragraph's answer, and for narration copied into not_said; an answer cut off or
    // garbled loses the whole batch, so it is asked once more
    for (let attempt = 0; attempt < 2 && !found.length; attempt++) {
      try { found = (JSON.parse(await chat(FIND_SYSTEM, user, 500 + 100 * (b - a) + Math.round(chars / 3), FIND_SCHEMA)) as { paragraphs: typeof found }).paragraphs ?? []; }
      catch (e) { if (!garbled(e)) throw e; opts.log?.(`speech finder: reply unreadable${attempt ? "" : ", asking again"}`, e instanceof Error ? e.message : e); }
    }
    // no answer is not "nobody speaks": the paragraphs aren't directed, and are tried again
    if (!found.length) throw new Error(`speech finder: no answer for paragraphs ${a}–${b - 1}`);
    // one answer per paragraph, in order: go by the order (the numbers it gives can slip by one)
    if (found.length === b - a) found.forEach((f, k) => (f.p = a + k));
    for (const f of found) {
      if (!f.spoken || !(f.p >= a && f.p < b) || spans.has(f.p)) continue;
      // "…and then Rosa said," leads into the next paragraph's line: itself narration
      if (new RegExp(`\\b(${SAY})\\s*[,:]$`, "i").test(paras[f.p].trim())) continue;
      const parts = spokenParts(paras[f.p], f.p, Array.isArray(f.not_said) ? f.not_said.filter((x) => typeof x === "string") : [], opts.cast.map((c) => c.name), opts.log);
      const s = (f.speaker ?? "").trim();
      const name = /^narrat/i.test(s) || !looksLikeName(s) ? "narrator" : s.slice(0, 60);
      spans.set(f.p, parts);
      for (const q of parts) said.set(`${f.p}:${q.start}`, name);
    }
    a = b;
  }
  return { spans, said };
}
