import { marked } from "marked";
import DOMPurify from "dompurify";
import { db, getSettings, saveSettings, type BookRec, type ChapterRec, type ChatRec } from "../db";
import { ask, ensureSummaries, friendlyError, NoKeyError, prepare, currentChapter, type Position } from "../ai";
import { ANSWER_MODELS, formatUsd, isAnswerModel, modelLabel, totals, type AnswerModel } from "../cost";
import { h, icon, toast } from "../ui";
import { installTouchSelect } from "../touch-select";
import { haptic } from "../haptic";

/** A chapter's own title, short enough for a button. */
function shortTitle(t?: string) {
  const s = (t ?? "this chapter").replace(/\s+/g, " ").trim();
  return s.length > 32 ? s.slice(0, 30).trimEnd() + "…" : s;
}

type Src = NonNullable<ChatRec["sources"]>[number];
const CITE = /\s?\[(\d+(?:\s*,\s*\d+)*)\]/g;

/** Markdown to safe HTML, with each [n] turned into a small source button. */
function md(text: string, sources: Src[] = []) {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const html = DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }) as string);
  return html.replace(CITE, (_m, ids: string) =>
    ids.split(",").map((x) => byId.get(Number(x.trim()))).filter((s): s is Src => !!s).map((s) =>
      `<button type="button" class="cite" data-src="${s.id}" aria-label="Source: ${escapeAttr(s.chapterTitle)}">${s.id}</button>`,
    ).join(""));
}
const escapeAttr = (s: string) => s.replace(/[&"<>]/g, (c) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[c]!);

/** Only the passages an answer actually cites are kept with it. */
function citedSources(text: string, all: Src[]) {
  const ids = new Set([...text.matchAll(CITE)].flatMap((m) => m[1].split(",").map((x) => Number(x.trim()))));
  return all.filter((s) => ids.has(s.id));
}

export interface ChatPanel {
  el: HTMLElement;
  open(quote?: string): void;
  close(): void;
  /** Start sliding the closed panel out with a finger (from the tab or button that opens it). */
  dragOpen(e: PointerEvent): void;
  /** True for a moment after a slide ends, so the tap that ended it doesn't also count. */
  justDragged(): boolean;
  isOpen(): boolean;
  askNow(question: string, quote?: string): void;
}

export async function createChat(opts: {
  book: BookRec;
  chapters: ChapterRec[];
  getPos: () => Position;
  /** The words on screen right now, if they can be read. */
  getPageText?: () => string | undefined;
  onOpenChange: (open: boolean) => void;
  /** Open the place a cited passage came from. */
  onCite?: (source: Src) => void;
}): Promise<ChatPanel> {
  const { book, chapters } = opts;
  const d = await db();
  const history: ChatRec[] = (await d.getAllFromIndex("chats", "byBook", book.id)).sort((a, b) => a.ts - b.ts);
  let quote: string | undefined;
  let quoteFromAnswer = false; // the quote is part of an answer, not the book
  let busy = false;
  let isOpen = false;

  const list = h("div", { class: "chat-list", "aria-live": "polite" });
  const status = h("div", { class: "chat-status muted small" });
  const quoteBox = h("div", { class: "quote-chip", hidden: true });
  const input = h("textarea", { id: "chat-q", rows: 1, placeholder: "Ask anything…", enterkeyhint: "send" }) as HTMLTextAreaElement;
  // Which model answers: the one from Settings unless picked here; each shows its price for this question.
  const modelPick = h("select", { id: "chat-model", "aria-label": "Model" },
    ...ANSWER_MODELS.map((m) => h("option", { value: m.key }, m.label))) as HTMLSelectElement;
  const priceEl = h("span", { class: "muted small chat-price" });
  const picked = () => modelPick.value as AnswerModel;
  async function useDefaultModel() {
    const d = (await getSettings()).defaultModel;
    modelPick.value = isAnswerModel(d) ? d : "lite";
  }
  let priceTimer = 0;
  /** Price every model for the question as it stands (the same context it would be sent with). */
  function refreshPrices(delay = 250) {
    clearTimeout(priceTimer);
    priceTimer = window.setTimeout(async () => {
      try {
        const p = await prepare({ book, chapters, pos: opts.getPos(), question: input.value.trim() || "…", quote, quoteFromAnswer, model: picked(), history });
        for (const o of Array.from(modelPick.options)) {
          const m = ANSWER_MODELS.find((a) => a.key === o.value)!;
          o.textContent = `${m.label} · ~${formatUsd(p.estimates[m.key])}`;
        }
        priceEl.textContent = `~${formatUsd(p.estimates[picked()])}`;
      } catch (e) { console.warn("price estimate failed", e); }
    }, delay);
  }
  modelPick.addEventListener("change", () => refreshPrices(0));
  const sendBtn = h("button", { type: "submit", class: "send-btn", "aria-label": "Send" }, icon("send", 18));
  const spoilerChip = h("button", { type: "button", class: "spoiler-chip" });

  async function refreshSpoilerChip() {
    const s = await getSettings();
    const cur = currentChapter(chapters, opts.getPos());
    spoilerChip.replaceChildren(icon("shield", 14), s.spoilerSafe ? `Spoiler-safe · knows up to ${shortTitle(opts.getPos().title ?? cur?.title)}` : "Spoilers allowed · knows the whole book");
    spoilerChip.classList.toggle("off", !s.spoilerSafe);
  }
  spoilerChip.addEventListener("click", async () => {
    const s = await getSettings();
    if (s.spoilerSafe && !confirm("Let the AI use the whole book, including parts you haven't read yet?")) return;
    await saveSettings({ spoilerSafe: !s.spoilerSafe });
    refreshSpoilerChip();
  });

  function setQuote(q?: string, fromAnswer = false) {
    quote = q?.trim() || undefined;
    quoteFromAnswer = !!quote && fromAnswer;
    quoteBox.hidden = !quote;
    if (quote) {
      const short = quote.length > 140 ? quote.slice(0, 140) + "…" : quote;
      quoteBox.replaceChildren(
        h("span", { class: "serif" }, `“${short}”`),
        h("button", { type: "button", class: "icon-btn small-btn", "aria-label": "Remove quote", onclick: () => setQuote() }, icon("close", 16)),
      );
    }
    paintQuick();
    refreshPrices();
  }

  function bubble(rec: ChatRec) {
    if (rec.role === "user") {
      return h("div", { class: "msg user" },
        rec.quote && h("div", { class: "msg-quote serif" }, `“${rec.quote.length > 160 ? rec.quote.slice(0, 160) + "…" : rec.quote}”`),
        h("div", { class: "msg-text" }, rec.text),
      );
    }
    const body = h("div", { class: `msg-text${rec.error ? " error" : ""}` });
    if (rec.error) body.textContent = rec.text;
    else body.innerHTML = md(rec.text, rec.sources);
    body.addEventListener("click", (e) => {
      const b = (e.target as Element).closest<HTMLElement>(".cite");
      const src = b && rec.sources?.find((s) => s.id === Number(b.dataset.src));
      if (src) opts.onCite?.(src);
    });
    return h("div", { class: "msg assistant" },
      body,
      rec.costUsd !== undefined && h("div", { class: "msg-meta" },
        [formatUsd(rec.costUsd), rec.model && modelLabel(rec.model), rec.thoughtHarder && "thought harder"].filter(Boolean).join(" · ")),
    );
  }

  function renderAll() {
    list.replaceChildren(
      ...(history.length
        ? history.map(bubble)
        : [h("p", { class: "muted small chat-empty" }, "")]),
    );
    list.scrollTop = list.scrollHeight;
  }

  async function addRec(rec: ChatRec) {
    rec.id = await d.add("chats", rec);
    history.push(rec);
    return rec;
  }

  async function send(question: string, q?: string, mode?: { wholeChapter?: boolean; needSummaries?: boolean; page?: boolean; fromAnswer?: boolean }) {
    if (busy || !question.trim()) return;
    const s = await getSettings();
    if (!s.geminiKey) {
      status.textContent = new NoKeyError().message;
      return;
    }
    busy = true;
    sendBtn.disabled = true;
    status.textContent = "";
    const pos = opts.getPos();
    try {
      if (mode?.needSummaries) {
        await ensureSummaries(book, chapters, s.spoilerSafe ? pos.chapterIndex : Infinity, (done, total) => {
          status.textContent = total ? `Summarizing earlier chapters ${done}/${total}…` : "";
        });
        status.textContent = "";
      }
      const p = await prepare({ book, chapters, pos, question, quote: q, quoteFromAnswer: mode?.fromAnswer, page: mode?.page ? opts.getPageText?.() : undefined, model: picked(), wholeChapter: mode?.wholeChapter, history });

      const userRec = await addRec({ bookId: book.id, role: "user", text: question, quote: q, ts: Date.now() });
      list.querySelector(".chat-empty")?.remove();
      list.appendChild(bubble(userRec));
      input.value = "";
      autoGrow();
      setQuote();

      const live = h("div", { class: "msg-text" }, h("span", { class: "typing" }, "Thinking…"));
      const liveWrap = h("div", { class: "msg assistant" }, live);
      list.appendChild(liveWrap);
      list.scrollTop = list.scrollHeight;
      let acc = "";
      let raf = 0;
      try {
        const r = await ask(book, p, (chunk) => {
          acc += chunk;
          if (!raf) raf = requestAnimationFrame(() => { raf = 0; live.innerHTML = md(acc, p.sources); list.scrollTop = list.scrollHeight; });
        });
        cancelAnimationFrame(raf);
        const text = r.refused ? "The AI declined to answer this one." : r.text || "(No answer came back.)";
        const rec = await addRec({ bookId: book.id, role: "assistant", text, ts: Date.now(), costUsd: r.usd, model: r.model, sources: citedSources(text, p.sources) });
        liveWrap.replaceWith(bubble(rec));
        await useDefaultModel(); // the next question goes back to the usual model
        refreshPrices();
      } catch (e) {
        cancelAnimationFrame(raf);
        console.error(e);
        const rec = await addRec({ bookId: book.id, role: "assistant", text: friendlyError(e), ts: Date.now(), error: true });
        liveWrap.replaceWith(bubble(rec));
      }
      list.scrollTop = list.scrollHeight;
    } catch (e) {
      console.error(e);
      status.textContent = friendlyError(e);
    } finally {
      busy = false;
      sendBtn.disabled = false;
    }
  }

  function autoGrow() {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 140) + "px";
  }
  input.addEventListener("input", () => { autoGrow(); refreshPrices(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  const form = h("form", {
    class: "chat-form",
    onsubmit: (e: Event) => {
      e.preventDefault();
      send(input.value.trim(), quote, { fromAnswer: quoteFromAnswer });
    },
  },
    quoteBox,
    h("div", { class: "chat-input-row" },
      h("label", { for: "chat-q", class: "visually-hidden" }, "Your question"),
      input,
      sendBtn,
    ),
    h("div", { class: "harder" }, modelPick, priceEl),
  );

  const SIMPLE_PASSAGE = "Explain this passage simply, like I'm 12. Define any hard words.";
  const SIMPLE_PAGE = "Explain what this page is about simply, like I'm 12. Define any hard words.";
  const curTitle = () => shortTitle(opts.getPos().title ?? currentChapter(chapters, opts.getPos())?.title);
  // Quick prompts follow what's selected: one word, a passage, or nothing.
  const quick = h("div", { class: "quick" });
  function paintQuick() {
    const pill = (label: string | (string | Node)[], onclick: () => void) =>
      h("button", { type: "button", class: "pill", onclick }, ...(Array.isArray(label) ? label : [label]));
    const words = quote?.split(/\s+/).filter(Boolean) ?? [];
    const first = words.length === 1 ? words[0].replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "") : "";
    quick.replaceChildren(
      ...(first
        ? [pill(["Tell me about ", h("b", { class: "pill-var" }, first)], () => send(`Tell me about “${first}”: what it means here and its role in the story so far.`, quote))]
        : quote
          ? [
              pill("Summarize this passage", () => send("Summarize this passage in plain words.", quote)),
              pill("Explain it simply", () => send(SIMPLE_PASSAGE, quote)),
            ]
          : [
              pill("Summarize this page", () => send("Summarize this page in a few plain sentences.", undefined, { page: true })),
              pill("Explain it simply", () => send(SIMPLE_PAGE, undefined, { page: true })),
            ]),
      pill(["Summarize ", h("b", { class: "pill-var" }, curTitle())], () => send(`Summarize “${curTitle()}” so far.`, undefined, { wholeChapter: true })),
    );
  }
  paintQuick();

  const handle = h("button", { type: "button", class: "chat-handle", "aria-label": "Close chat" }, h("span"));
  const el = h("aside", { class: "chat", "aria-label": "Ask about the book", "aria-hidden": "true" },
    handle,
    h("div", { class: "chat-inner" },
      h("header", { class: "chat-head" },
        h("h2", { class: "chat-title", "aria-label": "Ask about the book" }, icon("ai", 22)),
        h("button", { type: "button", class: "icon-btn chat-close", "aria-label": "Close chat", onclick: () => api.close() }, icon("close")),
      ),
      h("div", { class: "chat-tools" }, spoilerChip, quick),
      list,
      status,
      form,
    ),
  );
  // Grab the panel with a thumb and slide it: down on phones, right on wide screens.
  // It follows the finger; let go past a third of the way (or flick) and it closes.
  const wide = () => window.matchMedia("(min-width: 600px)").matches;
  function drag(e: PointerEvent, fromOpen: boolean) {
    const horiz = wide();
    const size = horiz ? el.offsetWidth : el.offsetHeight;
    const start = horiz ? e.clientX : e.clientY;
    const base = fromOpen ? 0 : size;
    let off = base, moved = false, lastT = e.timeStamp, lastP = start, v = 0;
    // Hold on to the finger even when it moves over the page (an iframe would swallow the moves).
    // Capture on the exact element touched, so a plain tap still clicks it.
    const grabbed = e.target as Element;
    try { grabbed.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    const move = (m: PointerEvent) => {
      if (m.pointerId !== e.pointerId) return;
      const p = horiz ? m.clientX : m.clientY;
      if (!moved && Math.abs(p - start) < 6) return;
      if (!moved) {
        moved = true;
        el.style.transition = "none";
        el.style.visibility = "visible";
        el.classList.add("dragging");
      }
      off = Math.min(size, Math.max(0, base + p - start));
      const dt = m.timeStamp - lastT;
      if (dt > 0) v = (p - lastP) / dt;
      lastT = m.timeStamp; lastP = p;
      el.style.transform = horiz ? `translateX(${off}px)` : `translateY(${off}px)`;
    };
    const up = (u: PointerEvent) => {
      if (u.pointerId !== e.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!moved) return; // a plain tap: the element's own click handles it
      if (u.timeStamp - lastT > 100) v = 0; // held still before letting go: not a flick
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
      const shut = v > 0.5 || (v > -0.5 && off > size / 3);
      el.style.transition = "";
      el.style.transform = "";
      el.style.visibility = "";
      el.classList.remove("dragging");
      if (shut) { if (isOpen) api.close(); } else if (!isOpen) api.open();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
  let suppressClick = false;
  handle.addEventListener("click", () => { if (!suppressClick) api.close(); });
  el.addEventListener("pointerdown", (e) => {
    if ((e.target as Element).closest("textarea,input,button:not(.chat-handle),a,.chat-list")) return;
    drag(e, true);
  });

  // Hold on an answer to select some of it, like in the book: a bar to quote it in a follow-up, or copy it.
  const selLayer = h("div", { class: "chat-sel-layer" });
  const selBar = h("div", { class: "chat-sel-bar", role: "toolbar", "aria-label": "Selection", hidden: true });
  el.append(selLayer, selBar);
  let clearSel: (() => void) | null = null;
  const hideSel = () => { const c = clearSel; clearSel = null; selBar.hidden = true; c?.(); };
  function showSel(text: string, clear: () => void, rect?: DOMRect) {
    clearSel = clear;
    const btn = (label: string | (string | Node)[], onclick: () => void, cls = "sel-btn", name?: string) =>
      h("button", { type: "button", class: cls, onclick, ...(name ? { "aria-label": name } : {}) }, ...(Array.isArray(label) ? label : [label]));
    selBar.replaceChildren(
      btn([icon("ai", 20), "Ask about this"], () => { hideSel(); setQuote(text, true); input.focus(); }, "sel-btn strong sel-ai"),
      btn("Explain", () => { hideSel(); send("Explain this part of your answer in plain words.", text, { fromAnswer: true }); }),
      btn("Copy", async () => { await navigator.clipboard?.writeText(text).catch(() => {}); hideSel(); toast("Copied"); }),
    );
    selBar.hidden = false;
    const box = el.getBoundingClientRect(), lr = list.getBoundingClientRect();
    const barH = selBar.offsetHeight || 52, barW = selBar.offsetWidth || 300;
    let top = lr.top + 8;
    if (rect) top = rect.top - barH - 10 >= lr.top ? rect.top - barH - 10 : Math.min(rect.bottom + 10, lr.bottom - barH);
    const half = barW / 2 + 8;
    const cx = Math.min(Math.max(rect ? rect.left + rect.width / 2 : box.left + box.width / 2, box.left + half), box.right - half);
    Object.assign(selBar.style, { top: `${top - box.top}px`, bottom: "auto", left: `${cx - box.left}px` });
  }
  installTouchSelect(document, {
    root: list,
    draw: (rects) => {
      const box = el.getBoundingClientRect();
      selLayer.replaceChildren(...rects.map((r) => {
        const d = document.createElement("div");
        d.style.cssText = `left:${r.left - box.left}px;top:${r.top - box.top}px;width:${r.width}px;height:${r.height}px`;
        return d;
      }));
    },
    onSelect: (text, clear, rect) => showSel(text, clear, rect),
    onClear: () => { clearSel = null; selBar.hidden = true; },
    onStart: haptic,
  });
  // Mouse and trackpad: the browser's own selection gets the same bar.
  list.addEventListener("mouseup", () => setTimeout(() => {
    const s = window.getSelection();
    const text = s?.toString().trim() ?? "";
    if (!s || s.rangeCount === 0 || text.length < 2 || !list.contains(s.anchorNode)) return;
    showSel(text, () => s.removeAllRanges(), s.getRangeAt(0).getBoundingClientRect());
  }));
  list.addEventListener("scroll", () => { if (clearSel) hideSel(); }, { passive: true });
  document.addEventListener("pointerdown", (e) => {
    if (clearSel && !selBar.contains(e.target as Node) && !list.contains(e.target as Node)) hideSel();
  }, true);

  const api: ChatPanel = {
    el,
    open(q?: string) {
      if (q) setQuote(q);
      isOpen = true;
      el.setAttribute("aria-hidden", "false");
      opts.onOpenChange(true);
      refreshSpoilerChip();
      void useDefaultModel().then(() => refreshPrices(0));
      paintQuick(); // chapter number may have changed while reading
      list.scrollTop = list.scrollHeight;
      if (q && !window.matchMedia("(pointer: coarse)").matches) input.focus();
    },
    close() {
      isOpen = false;
      el.setAttribute("aria-hidden", "true");
      input.blur();
      opts.onOpenChange(false);
    },
    isOpen: () => isOpen,
    dragOpen: (e: PointerEvent) => drag(e, false),
    justDragged: () => suppressClick,
    askNow(question: string, q?: string) {
      api.open();
      send(question, q);
    },
  };

  renderAll();
  refreshSpoilerChip();
  void useDefaultModel();
  return api;
}
