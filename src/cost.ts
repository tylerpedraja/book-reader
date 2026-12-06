import { db, type SpendRec } from "./db";

/** Anthropic list prices, USD per million tokens. */
interface Price { input: number; output: number; cacheRead?: number; longInput?: number; longOutput?: number; longFrom?: number }

const PRICES: Record<string, Price> = {
  // Claude Haiku 5.5: higher rate when the prompt is over 100K tokens
  "claude-haiku-5-5": { input: 0.1, output: 0.5, longInput: 0.5, longOutput: 2.5, longFrom: 100_000 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
};
const UNKNOWN: Price = { input: 5, output: 25 }; // cautious guess for a model not listed

export const MODELS = {
  haiku: "claude-haiku-5-5",
  sonnet: "claude-sonnet-5-5",
} as const;

export function modelLabel(model: string) {
  if (model.includes("haiku")) return "Haiku";
  if (model.includes("sonnet")) return "Sonnet";
  if (model.includes("opus")) return "Opus";
  return model;
}

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function priceFor(model: string): { price: Price; known: boolean } {
  const key = Object.keys(PRICES)
    .sort((a, b) => b.length - a.length)
    .find((k) => model === k || model.startsWith(k + "-"));
  return key ? { price: PRICES[key], known: true } : { price: UNKNOWN, known: false };
}

export function costOf(model: string, u: UsageLike) {
  const { price, known } = priceFor(model);
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const prompt = u.input_tokens + cacheRead + cacheWrite;
  const long = price.longFrom !== undefined && prompt > price.longFrom;
  const inRate = long ? price.longInput! : price.input;
  const outRate = long ? price.longOutput! : price.output;
  const usd =
    (u.input_tokens * inRate +
      cacheWrite * inRate * 1.25 +
      cacheRead * (price.cacheRead ?? inRate * 0.1) +
      u.output_tokens * outRate) / 1_000_000;
  return { usd, known };
}

/** Rough pre-send estimate from text length (about 4 characters per token). */
export function estimate(model: string, promptChars: number, expectedOutputTokens = 600) {
  return costOf(model, { input_tokens: Math.ceil(promptChars / 4), output_tokens: expectedOutputTokens }).usd;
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
