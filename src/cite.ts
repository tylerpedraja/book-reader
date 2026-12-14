// Which sentence of a cited passage an answer's claim rests on, so tapping the cite marks that sentence.
import { tokenize } from "./retrieval";

/** A passage cut into sentences (closing quotes and brackets stay with their sentence). */
export function sentences(text: string): string[] {
  return text.split(/\n\n+/).flatMap((p) =>
    (p.replace(/\s+/g, " ").match(/[^.!?…]+(?:[.!?…]+["”’')\]]*|$)/g) ?? []).map((s) => s.trim()).filter((s) => /\w/.test(s)));
}

const stem = (w: string) => (w.length > 4 ? w.replace(/(ies|ing|ed|es|s|ly)$/, "") : w);
const flat = (s: string) => s.toLowerCase().replace(/[‘’‚‛]/g, "'").replace(/[“”„]/g, '"').replace(/\s+/g, " ");

/** The sentence of `passage` that best supports `claim` (the first one if nothing matches). */
export function bestQuote(passage: string, claim: string): string {
  const sents = sentences(passage);
  if (!sents.length) return passage.trim().split(/\s+/).slice(0, 8).join(" ");
  const quoted = [...claim.matchAll(/["“]([^"”]{4,})["”]/g)].map((m) => flat(m[1]).trim());
  const want = new Set(tokenize(claim).map(stem));
  let best = 0, bestScore = 0;
  sents.forEach((s, i) => {
    const words = new Set(tokenize(s).map(stem));
    let hit = 0;
    for (const w of words) if (want.has(w)) hit++;
    let score = hit / Math.sqrt(words.size + 1);
    if (quoted.some((q) => flat(s).includes(q))) score += 10;
    if (score > bestScore) { best = i; bestScore = score; }
  });
  return sents[best];
}

/** The sentence a cite button closes: the text before it in its block, other cites left out. */
export function claimBefore(btn: Element): string {
  const block = btn.closest("p, li, blockquote, td, h1, h2, h3, h4, h5, h6") ?? btn.parentElement;
  if (!block) return "";
  const r = document.createRange();
  r.setStart(block, 0);
  r.setEndBefore(btn);
  const frag = r.cloneContents();
  frag.querySelectorAll(".cite").forEach((c) => c.remove());
  const text = (frag.textContent ?? "").replace(/\s+/g, " ").trim();
  const parts = text.split(/(?<=[.!?…]["”’)]?)\s+(?=["“A-Z0-9])/);
  return parts.at(-1) ?? text;
}
