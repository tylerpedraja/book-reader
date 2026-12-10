// How far the desktop has got with a book's audiobook: the step it's on (with its own bar) and the book overall.
import { bookProgress, type DesktopBook, type DesktopStage } from "../desktop";
import { h } from "../ui";

/** The step being worked on, in words, and how far through it (0–1). Steps without a count go by the clock. */
export function stageOf(p: DesktopBook): { label: string; frac: number } | undefined {
  const st = p.stage;
  if (!st) return undefined;
  const clock = (s: number) => Math.min(0.95, (Date.now() - st.since) / 1000 / s);
  const count = st.total ? st.done / st.total : 0;
  const steps: Record<DesktopStage["step"], [string, number]> = {
    cast: ["Getting characters", clock(60)],
    gpu: ["Renting a GPU (about 10 minutes)", clock(600)],
    direct: ["Creating performance data", count],
    voice: ["Generating performance audio", count],
  };
  const [label, frac] = steps[st.step] ?? ["Working", 0];
  return { label, frac };
}

/** A labelled bar: what it's doing and how far. */
export function stageBar(label: string, frac: number) {
  const pct = Math.round(Math.max(0, Math.min(1, frac)) * 100);
  return h("div", { class: "stage", role: "progressbar", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) },
    h("div", { class: "stage-head" }, h("span", {}, label), h("span", { class: "stage-pct" }, `${pct}%`)),
    h("div", { class: "stage-track" }, h("div", { class: "stage-fill", style: `width:${pct}%` })));
}

/** The book overall, in words. */
export function overallText(p: DesktopBook) {
  if (p.error) return `Desktop problem: ${p.error}`;
  if (p.done >= p.total) return "Made: the whole book is ready";
  if (p.running && p.done === 0 && !p.stage) return "Starting: renting a GPU and setting up (about 10 minutes)";
  // a count, not only a percentage: a long book sits at "0%" for its whole first hour
  const pct = p.total ? Math.floor((p.done / p.total) * 100) : 0;
  return `${p.running ? "Making" : "Paused"}: ${p.done.toLocaleString()} of ${p.total.toLocaleString()} paragraphs ready (${pct}%)`;
}

/** Fill [el] with the book's progress, and keep it current (every few seconds) while it's on screen. */
export function showProgress(bookId: string, el: HTMLElement, first?: DesktopBook, onText?: (t: string) => void) {
  const draw = (p: DesktopBook | undefined) => {
    if (!p) { el.textContent = "Not sent to the desktop yet"; return; }
    const st = stageOf(p);
    const text = overallText(p);
    el.replaceChildren(...(st && p.running ? [stageBar(st.label, st.frac)] : []), h("div", {}, text));
    onText?.(text);
  };
  let first_ = true; // the first look happens even before [el] is on the page
  const tick = async () => {
    if (!first_ && !el.isConnected) return;
    first_ = false;
    try { draw(await bookProgress(bookId)); } catch (e) { el.textContent = (e as Error).message; }
    setTimeout(tick, 3000);
  };
  if (first) { draw(first); first_ = false; setTimeout(tick, 3000); }
  else { el.textContent = "Checking the desktop…"; void tick(); }
}
