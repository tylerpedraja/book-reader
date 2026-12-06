// Small keyword search (BM25) over the parts of the book the reader is allowed to see.
// No embeddings API needed; good enough to find the passages a question is about.

const STOP = new Set(
  "a an and are as at be but by did do does for from had has have he her hers him his how i if in into is it its me my no not of on or our she so than that the their them then there these they this to too was we were what when where which who whom why will with would you your about after again all also am any been before being both can could each few more most other out over own same should some such through under until up very just".split(" "),
);

export function tokenize(s: string) {
  return (s.toLowerCase().match(/[a-z0-9'’]+/g) ?? [])
    .map((w) => w.replace(/['’]s$/, "").replace(/['’]/g, ""))
    .filter((w) => w.length > 1 && !STOP.has(w));
}

export interface Passage { chapterIndex: number; chapterLabel: string; text: string }

export function chunk(text: string, chapterIndex: number, chapterLabel: string, words = 220): Passage[] {
  const paras = text.split(/\n\n+/);
  const out: Passage[] = [];
  let cur: string[] = [];
  let count = 0;
  for (const p of paras) {
    const n = p.split(/\s+/).length;
    if (count + n > words && cur.length) {
      out.push({ chapterIndex, chapterLabel, text: cur.join("\n\n") });
      cur = [];
      count = 0;
    }
    cur.push(p);
    count += n;
  }
  if (cur.length) out.push({ chapterIndex, chapterLabel, text: cur.join("\n\n") });
  return out;
}

export function bm25(passages: Passage[], query: string, topK = 6): Passage[] {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !passages.length) return [];
  const docs = passages.map((p) => tokenize(p.text));
  const avg = docs.reduce((a, d) => a + d.length, 0) / docs.length;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) if (q.includes(t)) df.set(t, (df.get(t) ?? 0) + 1);
  const k1 = 1.4, b = 0.75, N = docs.length;
  const scored = docs.map((d, i) => {
    const tf = new Map<string, number>();
    for (const t of d) if (q.includes(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
    let s = 0;
    for (const [t, f] of tf) {
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
    }
    return { i, s };
  });
  return scored
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, topK)
    .sort((a, b) => a.i - b.i) // back in reading order
    .map((x) => passages[x.i]);
}
