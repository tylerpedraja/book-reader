import { db, getSettings, type BookRec, type ChapterRec, type ChatRec } from "./db";
import { ANSWER_MODELS, answerModel, costOf, estimate, MODELS, recordSpend, type AnswerModel } from "./cost";
import { bm25, chunk } from "./retrieval";
import { generate, type Turn, type Usage } from "./gemini";
import { DIRECTOR, directionRequest, parseDirections, type Character, type ToneMark } from "./direction";

export { NoKeyError, friendlyError } from "./gemini";

interface Result { text: string; model: string; usd: number; known: boolean; refused: boolean; usage: Usage }

async function run(opts: {
  model: string;
  system: string;
  turns: Turn[];
  maxTokens: number;
  thinking?: "low" | "medium" | "high";
  json?: boolean;
  onText?: (t: string) => void;
}): Promise<Result> {
  const r = await generate(opts);
  const { usd, known } = costOf(r.model, r.usage);
  const refused = !r.text.trim() && r.status !== "completed";
  return { text: r.text, model: r.model, usd, known, refused, usage: r.usage };
}

async function logSpend(book: BookRec, kind: "question" | "summary" | "direction", r: Result) {
  await recordSpend({
    ts: Date.now(),
    bookId: book.id,
    bookTitle: book.title,
    kind,
    model: r.model,
    inputTokens: r.usage.input,
    outputTokens: r.usage.output,
    cacheReadTokens: r.usage.cached,
    cacheWriteTokens: 0,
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

/** Summaries for every chapter before the current one that doesn't have one yet (Flash-Lite, ~0.2¢ each). */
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
        model: MODELS.lite,
        maxTokens: 1500,
        system: "You write short, factual chapter summaries for a reader's notes.",
        turns: [{
          role: "user",
          text: `From “${book.title}”, ${label(c)}:\n\n<chapter>\n${c.text.slice(0, 240_000)}\n</chapter>\n\nSummarize this chapter in at most 120 words: the key events, who appears, and anything that changes. Use character names. No preamble.`,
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
  /** The words on the reader's screen, for questions about "this page". */
  page?: string;
  /** The quote is from one of the assistant's own answers, not the book. */
  quoteFromAnswer?: boolean;
  /** Which model answers (Settings has the usual one). */
  model: AnswerModel;
  wholeChapter?: boolean;
  history: ChatRec[];
}

export async function prepare(o: AskOpts) {
  const s = await getSettings();
  const m = answerModel(o.model);
  const model = MODELS[m.key];
  const summaries = await loadSummaries(o.book.id);
  const { context, sources } = buildContext({
    book: o.book,
    chapters: o.chapters,
    summaries,
    pos: o.pos,
    spoilerSafe: s.spoilerSafe,
    query: `${o.question} ${(o.quoteFromAnswer ? "" : o.quote) ?? o.page ?? ""}`,
    wholeChapter: o.wholeChapter,
  });
  const prior: Turn[] = o.history
    .filter((h) => !h.error)
    .slice(-6)
    .map((h) => ({ role: h.role, text: h.quote ? `About “${h.quote}”: ${h.text}` : h.text }));
  // The conversation starts with the reader and alternates.
  while (prior.length && prior[0].role !== "user") prior.shift();
  const latest = [
    context,
    o.page ? `<current_page>\n${o.page}\n</current_page>` : "",
    o.quote && o.quoteFromAnswer ? `<quoted_from_your_earlier_answer>\n${o.quote}\n</quoted_from_your_earlier_answer>` : "",
    o.quote && !o.quoteFromAnswer ? `<highlighted_passage>\n${o.quote}\n</highlighted_passage>` : "",
    `Question: ${o.question}`,
  ].filter(Boolean).join("\n\n");
  const turns: Turn[] = [...prior, { role: "user", text: latest }];
  const system = systemPrompt(o.book, s.spoilerSafe);
  const chars = system.length + turns.reduce((a, t) => a + t.text.length, 0);
  /** What each model would cost for this question. */
  const estimates = Object.fromEntries(ANSWER_MODELS.map((a) => [a.key, estimate(MODELS[a.key], chars, a.output)])) as Record<AnswerModel, number>;
  return { model, system, turns, sources, thinking: m.thinking, maxTokens: m.maxTokens, estimate: estimates[m.key], estimates };
}

export async function ask(book: BookRec, p: Awaited<ReturnType<typeof prepare>>, onText: (t: string) => void) {
  const r = await run({
    model: p.model,
    system: p.system,
    turns: p.turns,
    maxTokens: p.maxTokens,
    thinking: p.thinking,
    onText,
  });
  await logSpend(book, "question", r);
  return r;
}

/* ---------- directions for expressive reading aloud ---------- */

export type { ToneMark, Character } from "./direction";

export async function writeDirections(book: BookRec, chapterTitle: string, passages: string[], cast: Character[]): Promise<{ marks: ToneMark[][]; newCast: Character[] }> {
  const req = directionRequest(book.title, chapterTitle, passages, cast);
  const r = await run({ model: MODELS.lite, system: DIRECTOR, json: true, turns: [{ role: "user", text: req.text }], maxTokens: req.maxTokens });
  await logSpend(book, "direction", r);
  return parseDirections(r.text, passages);
}
