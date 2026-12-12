import { db, type SpendRec } from "./db";

/** List prices, USD per million tokens. Claude models stay listed so older records still read right. */
interface Price { input: number; output: number; cacheRead?: number; longInput?: number; longOutput?: number; longFrom?: number }

const after2026 = () => Date.now() >= Date.UTC(2027, 0, 1);

function prices(): Record<string, Price> {
  return {
    // Gemini 3.8 Flash: introductory price until the end of 2026, then double
    "gemini-3.8-flash": after2026() ? { input: 1.5, output: 7.5, cacheRead: 0.15 } : { input: 0.75, output: 3.75, cacheRead: 0.075 },
    "gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheRead: 0.03 },
    "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
    "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
    "claude-haiku-5-5": { input: 0.1, output: 0.5, longInput: 0.5, longOutput: 2.5, longFrom: 100_000 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  };
}
const UNKNOWN: Price = { input: 1.5, output: 7.5 }; // cautious guess for a model not listed

export const MODELS = {
  lite: "gemini-3.5-flash-lite",
  flash: "gemini-3.8-flash",
  hydrogen: "gemini-4-hydrogen",
  neon: "gemini-4-neon",
} as const;
export type AnswerModel = keyof typeof MODELS;

/** The models a question can go to, cheapest first. Gemini 4 Neon is already more than any question
 *  about a book needs; Carbon (above it) isn't offered. Output counts the thinking too. */
export const ANSWER_MODELS: { key: AnswerModel; label: string; thinking?: "low" | "medium"; output: number; maxTokens: number }[] = [
  { key: "lite", label: "Flash-Lite", output: 500, maxTokens: 3000 },
  { key: "flash", label: "Flash", thinking: "low", output: 900, maxTokens: 6000 },
  { key: "hydrogen", label: "Gemini 4 Hydrogen", thinking: "medium", output: 1500, maxTokens: 8000 },
  { key: "neon", label: "Gemini 4 Neon", thinking: "medium", output: 2000, maxTokens: 8000 },
];
export const answerModel = (k: string) => ANSWER_MODELS.find((m) => m.key === k) ?? ANSWER_MODELS[0];
export const isAnswerModel = (k: unknown): k is AnswerModel => ANSWER_MODELS.some((m) => m.key === k);

export function modelLabel(model: string) {
  if (model.includes("flash-lite")) return "Flash-Lite";
  if (model.includes("hydrogen")) return "Gemini 4 Hydrogen";
  if (model.includes("neon")) return "Gemini 4 Neon";
  if (model.includes("flash")) return "Flash";
  if (model.includes("haiku")) return "Haiku";
  if (model.includes("sonnet")) return "Sonnet";
  return model;
}

/** Tokens as Gemini counts them: input (cached part included) and output (thinking included). */
export interface UsageLike { input: number; cached?: number; output: number }

export function priceFor(model: string): { price: Price; known: boolean } {
  const p = prices();
  const key = Object.keys(p)
    .sort((a, b) => b.length - a.length)
    .find((k) => model === k || model.startsWith(k + "-"));
  return key ? { price: p[key], known: true } : { price: UNKNOWN, known: false };
}

export function costOf(model: string, u: UsageLike) {
  const { price, known } = priceFor(model);
  const cached = Math.min(u.cached ?? 0, u.input);
  const long = price.longFrom !== undefined && u.input > price.longFrom;
  const inRate = long ? price.longInput! : price.input;
  const outRate = long ? price.longOutput! : price.output;
  const usd = ((u.input - cached) * inRate + cached * (price.cacheRead ?? inRate) + u.output * outRate) / 1_000_000;
  return { usd, known };
}

/** Rough pre-send estimate from text length (about 4 characters per token). */
export function estimate(model: string, promptChars: number, expectedOutputTokens = 600) {
  return costOf(model, { input: Math.ceil(promptChars / 4), output: expectedOutputTokens }).usd;
}

export function formatUsd(usd: number) {
  const cents = usd * 100;
  if (cents === 0) return "0¢";
  if (cents < 0.05) return "<0.1¢";
  if (cents < 10) return `${cents.toFixed(1).replace(/\.0$/, "")}¢`;
  if (cents < 100) return `${Math.round(cents)}¢`;
  return `$${usd.toFixed(2)}`;
}

export async function recordSpend(rec: Omit<SpendRec, "id">) {
  await (await db()).add("spend", rec);
}

export function startOfWeek(d = new Date()) {
  const s = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (s.getDay() + 6) % 7; // Monday = 0
  s.setDate(s.getDate() - day);
  return s.getTime();
}

export function startOfMonth(d = new Date()) {
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

export async function spendSince(ts: number) {
  const recs = await (await db()).getAllFromIndex("spend", "byTs", IDBKeyRange.lowerBound(ts));
  return { recs, total: recs.reduce((a, r) => a + r.usd, 0) };
}

export async function totals() {
  const [week, month] = await Promise.all([spendSince(startOfWeek()), spendSince(startOfMonth())]);
  return { week: week.total, month: month.total, monthRecs: month.recs };
}
