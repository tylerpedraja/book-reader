import Anthropic from "@anthropic-ai/sdk";
import { db, getSettings, type BookRec, type ChapterRec, type ChatRec } from "./db";
import { costOf, estimate, MODELS, recordSpend } from "./cost";
import { bm25, chunk } from "./retrieval";

/* ---------- client ---------- */

function client(apiKey: string) {
  return new Anthropic({
    apiKey,
    // The key lives only on this phone and requests go straight to Anthropic.
    dangerouslyAllowBrowser: true,
    baseURL: import.meta.env.VITE_API_BASE || undefined,
    maxRetries: 2,
  });
}

export class NoKeyError extends Error {
  constructor() { super("Add your Anthropic API key in Settings first."); }
}

export function friendlyError(e: unknown): string {
  if (e instanceof NoKeyError) return e.message;
  if (e instanceof Anthropic.AuthenticationError) return "Your API key was rejected. Check it in Settings.";
  if (e instanceof Anthropic.PermissionDeniedError) return "This API key isn't allowed to use that model.";
  if (e instanceof Anthropic.RateLimitError) return "Too many requests right now. Try again in a minute.";
  if (e instanceof Anthropic.BadRequestError) {
    const msg = e.message.toLowerCase();
    if (msg.includes("credit")) return "Your Anthropic account is out of credit. Add credit in the Anthropic Console.";
    return `The request was rejected: ${e.message}`;
  }
  if (e instanceof Anthropic.APIConnectionError) return "Couldn't reach Anthropic. Check your connection.";
  if (e instanceof Anthropic.APIError) return `Anthropic error ${e.status ?? ""}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

type Msg = Anthropic.MessageParam;

interface Result { text: string; model: string; usd: number; known: boolean; refused: boolean; usage: Anthropic.Usage }

async function run(opts: {
  model: string;
  system: string;
  messages: Msg[];
  maxTokens: number;
  onText?: (t: string) => void;
}): Promise<Result> {
  const s = await getSettings();
  if (!s.apiKey) throw new NoKeyError();
  const c = client(s.apiKey);
  let msg: Anthropic.Message | Anthropic.Beta.BetaMessage;
  if (opts.model === MODELS.sonnet) {
    // Sonnet: if it declines on a safety false-positive, the API retries on a fallback model.
    const stream = c.beta.messages.stream({
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: opts.messages as Anthropic.Beta.BetaMessageParam[],
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (opts.onText) stream.on("text", opts.onText);
    msg = await stream.finalMessage();
  } else {
    const stream = c.messages.stream({
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: opts.messages,
      output_config: { effort: "low" },
    });
    if (opts.onText) stream.on("text", opts.onText);
    msg = await stream.finalMessage();
  }
  const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  const { usd, known } = costOf(msg.model, msg.usage);
  return { text, model: msg.model, usd, known, refused: msg.stop_reason === "refusal", usage: msg.usage as Anthropic.Usage };
}

async function logSpend(book: BookRec, kind: "question" | "summary" | "direction", r: Result) {
  await recordSpend({
    ts: Date.now(),
    bookId: book.id,
    bookTitle: book.title,
    kind,
    model: r.model,
    inputTokens: r.usage.input_tokens,
    outputTokens: r.usage.output_tokens,
    cacheReadTokens: r.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: r.usage.cache_creation_input_tokens ?? 0,
    usd: r.usd,
    estimatedPrice: !r.known,
  });
}

/* ---------- what the AI may see ---------- */

export interface Position {
  chapterIndex: number;
  fraction: number; // end of the visible page
  title?: string;   // the chapter's name as the book's contents list gives it, where the reader is now
}

// Chapters go by their own titles: section numbers count cover and title pages, so they mislead.
function label(c: ChapterRec) {
  return `“${c.title}”`;
}

function cut(text: string, fraction: number) {
  return text.slice(0, Math.ceil(text.length * Math.min(1, Math.max(0, fraction))));
}

function lastWords(text: string, n: number) {
  const words = text.split(/(\s+)/);
  return words.length / 2 > n ? "…" + words.slice(-n * 2).join("") : text;
}

/** A numbered excerpt the AI saw, so an answer's [n] can open the place it came from. */
export interface Source { id: number; chapterIndex: number; chapterTitle: string; text: string }

export function currentChapter(chapters: ChapterRec[], pos: Position) {
  return chapters.filter((c) => c.index <= pos.chapterIndex).pop() ?? chapters[0];
}

interface BuildOpts {
  book: BookRec;
  chapters: ChapterRec[];
  summaries: Map<number, string>;
  pos: Position;
  spoilerSafe: boolean;
  query: string;
  wholeChapter?: boolean; // "Summarize this chapter"
}

function buildContext(o: BuildOpts) {
  const cur = currentChapter(o.chapters, o.pos);
  const before = o.chapters.filter((c) => c.index < cur.index);
  const after = o.spoilerSafe ? [] : o.chapters.filter((c) => c.index > cur.index);
  const curVisible = o.spoilerSafe ? cut(cur.text, o.pos.fraction) : cur.text;

  const currentText = o.wholeChapter
    ? curVisible.slice(0, 240_000)
    : o.spoilerSafe
      ? lastWords(curVisible, 2500)
      : lastWords(cut(cur.text, o.pos.fraction), 2000) + cur.text.slice(cut(cur.text, o.pos.fraction).length, cut(cur.text, o.pos.fraction).length + 3000);

  const pool = [...before, ...after].flatMap((c) => chunk(c.text, c.index, label(c)));
  // Earlier parts of the current chapter that aren't already included
  const shownStart = curVisible.length - currentText.length;
  if (!o.wholeChapter && shownStart > 500) pool.push(...chunk(curVisible.slice(0, shownStart), cur.index, label(cur)));
  const passages = o.query ? bm25(pool, o.query, 6) : [];

  // Every excerpt gets a number the answer can cite as [n]; the app turns those into source links.
  const sources: Source[] = [];
  const tag = (chapterIndex: number, text: string) => {
    const c = o.chapters.find((x) => x.index === chapterIndex) ?? cur;
    const id = sources.push({ id: sources.length + 1, chapterIndex, chapterTitle: c.title, text });
    return `<passage id="${id}" chapter="${label(c)}">\n${text}\n</passage>`;
  };

  const sums = [...before, ...after]
    .filter((c) => o.summaries.has(c.index))
    .map((c) => `${label(c)}: ${o.summaries.get(c.index)}`);

  const pct = Math.round(o.pos.fraction * 100);
  const parts = [
    `<book>“${o.book.title}”${o.book.author ? ` by ${o.book.author}` : ""}</book>`,
    `<reader_position>${label(cur)} (section ${cur.order} of ${o.chapters.length} in the file), about ${pct}% of the way through it.</reader_position>`,
  ];
  if (sums.length) parts.push(`<chapter_summaries>\n${sums.join("\n")}\n</chapter_summaries>`);
  if (passages.length)
    parts.push(`<relevant_passages>\n${passages.map((p) => tag(p.chapterIndex, p.text)).join("\n")}\n</relevant_passages>`);
  parts.push(
    `<current_text chapter="${label(cur)}">\n${chunk(currentText, cur.index, label(cur)).map((p) => tag(cur.index, p.text)).join("\n")}\n</current_text>`,
  );
  return { context: parts.join("\n\n"), cur, sources };
}

function systemPrompt(book: BookRec, spoilerSafe: boolean) {
  return [
    `You are a reading companion helping someone understand the book “${book.title}”${book.author ? ` by ${book.author}` : ""}. They are reading it on their phone and ask you questions as they go.`,
    "Each question comes with excerpts from the book: summaries of earlier chapters, passages that match the question, and the text the reader has just read. Base your answers on these. Quote short phrases from the text when it helps.",
    spoilerSafe
      ? "Spoiler-safe mode is on: the reader has only read up to their current position. Never reveal or hint at anything that happens later, even if you know this book well. If the answer depends on later events, say it hasn't been revealed yet."
      : "Spoiler-safe mode is off: the reader is happy to hear about any part of the book.",
    "Cite your sources: right after a sentence that uses a passage, add that passage's id in square brackets, like [3] or [2, 5]. Only use ids from the passages in the latest message. Don't cite the chapter summaries.",
    "Keep answers short and conversational, usually under 150 words, unless they ask for more. Plain prose; use a short list only when listing several things. No headings.",
  ].join("\n\n");
}

/* ---------- summaries ---------- */

export async function loadSummaries(bookId: string) {
  const list = await (await db()).getAllFromIndex("summaries", "byBook", bookId);
  return new Map(list.map((s) => [s.index, s.text]));
}

/** Summaries for every chapter before the current one that doesn't have one yet (Haiku, ~0.1¢ each). */
export async function ensureSummaries(
  book: BookRec,
  chapters: ChapterRec[],
  upToIndex: number,
  onProgress?: (done: number, total: number) => void,
) {
  const have = await loadSummaries(book.id);
  const todo = chapters.filter((c) => c.index < upToIndex && !have.has(c.index));
  let done = 0;
  onProgress?.(0, todo.length);
  const worker = async () => {
    for (let c = todo.shift(); c; c = todo.shift()) {
      const r = await run({
        model: MODELS.haiku,
        maxTokens: 1500,
        system: "You write short, factual chapter summaries for a reader's notes.",
        messages: [{
          role: "user",
          content: `From “${book.title}”, ${label(c)}:\n\n<chapter>\n${c.text.slice(0, 240_000)}\n</chapter>\n\nSummarize this chapter in at most 120 words: the key events, who appears, and anything that changes. Use character names. No preamble.`,
        }],
      });
      await logSpend(book, "summary", r);
      if (!r.refused && r.text.trim()) {
        await (await db()).put("summaries", { bookId: book.id, index: c.index, text: r.text.trim(), createdAt: Date.now() });
        have.set(c.index, r.text.trim());
      }
      onProgress?.(++done, done + todo.length);
    }
  };
  const total = todo.length;
  await Promise.all(Array.from({ length: Math.min(4, total) }, worker));
  return have;
}

/* ---------- asking ---------- */

export interface AskOpts {
  book: BookRec;
  chapters: ChapterRec[];
  pos: Position;
  question: string;
  quote?: string;
  thinkHarder: boolean;
  wholeChapter?: boolean;
  history: ChatRec[];
}

export async function prepare(o: AskOpts) {
  const s = await getSettings();
  const model = o.thinkHarder || s.defaultModel === "sonnet" ? MODELS.sonnet : MODELS.haiku;
  const summaries = await loadSummaries(o.book.id);
  const { context, sources } = buildContext({
    book: o.book,
    chapters: o.chapters,
    summaries,
    pos: o.pos,
    spoilerSafe: s.spoilerSafe,
    query: `${o.question} ${o.quote ?? ""}`,
    wholeChapter: o.wholeChapter,
  });
  const prior: Msg[] = o.history
    .filter((h) => !h.error)
    .slice(-6)
    .map((h) => ({ role: h.role, content: h.quote ? `About “${h.quote}”: ${h.text}` : h.text }));
  // The API needs the conversation to start with the reader and alternate.
  while (prior.length && prior[0].role !== "user") prior.shift();
  const latest = [
    context,
    o.quote ? `<highlighted_passage>\n${o.quote}\n</highlighted_passage>` : "",
    `Question: ${o.question}`,
  ].filter(Boolean).join("\n\n");
  const messages: Msg[] = [...prior, { role: "user", content: latest }];
  const system = systemPrompt(o.book, s.spoilerSafe);
  const chars = system.length + messages.reduce((a, m) => a + (typeof m.content === "string" ? m.content.length : 0), 0);
  return { model, system, messages, sources, estimate: estimate(model, chars, model === MODELS.sonnet ? 900 : 500) };
}

export async function ask(book: BookRec, p: Awaited<ReturnType<typeof prepare>>, onText: (t: string) => void) {
  const r = await run({
    model: p.model,
    system: p.system,
    messages: p.messages,
    maxTokens: p.model === MODELS.sonnet ? 6000 : 3000,
    onText,
  });
  await logSpend(book, "question", r);
  return r;
}

/* ---------- directions for expressive reading aloud ---------- */

const DIRECTOR = `You direct an audiobook narrator. Read the passages, then mark only the places where the delivery should change: a shift in mood, a character starting to speak, rising tension, a release. Many passages need just one direction; a change can start mid-sentence.
For each change give:
- "at": the first 3 to 6 words where it starts, copied exactly from the passage
- "style": 2 to 6 words on how it sounds (for example "calm, even narration", "hushed, tense", "light and amused", "slow, heavy with grief", "sharp, urgent, rising")
- "level": how strongly to perform it, 1 to 5. 1 = barely coloured, 2 = gentle, 3 = clearly felt, 4 = strong, 5 = full force (terror, sobbing, shouting). Plain description is 1. Keep 4 and 5 for the most intense moments.
Every passage's first change starts at its first words, carrying on from the passage before if the mood hasn't changed.
Reply with JSON only: {"p":[[{"at":"…","style":"…","level":1}],[…]]}, one array per passage, in order.`;

export interface ToneMark { at: string; style: string; level: number }

/** Where the tone changes in each passage, how it should sound, and how strongly. */
export async function writeDirections(book: BookRec, chapterTitle: string, passages: string[]): Promise<ToneMark[][]> {
  const body = passages.map((t, i) => `<passage n="${i + 1}">\n${t}\n</passage>`).join("\n");
  const r = await run({
    model: MODELS.haiku,
    system: DIRECTOR,
    messages: [{ role: "user", content: `Book: ${book.title}${chapterTitle ? `\nChapter: ${chapterTitle}` : ""}\n\n${body}` }],
    maxTokens: 200 + passages.reduce((a, t) => a + 40 + Math.ceil(t.length / 25), 0),
  });
  await logSpend(book, "direction", r);
  let parsed: unknown[] = [];
  try {
    const j = JSON.parse(r.text.slice(r.text.indexOf("{"), r.text.lastIndexOf("}") + 1)) as { p?: unknown };
    if (Array.isArray(j.p)) parsed = j.p;
  } catch { /* fall back below */ }
  return passages.map((_, i) => {
    const marks = Array.isArray(parsed[i]) ? (parsed[i] as Record<string, unknown>[]) : [];
    return marks
      .filter((m) => m && typeof m === "object")
      .map((m) => ({
        at: String(m.at ?? "").slice(0, 120),
        style: String(m.style ?? "calm, even narration").slice(0, 80),
        level: Math.min(5, Math.max(1, Math.round(Number(m.level) || 1))),
      }));
  });
}
