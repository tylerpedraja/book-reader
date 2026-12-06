import { marked } from "marked";
import DOMPurify from "dompurify";
import { db, getSettings, saveSettings, type BookRec, type ChapterRec, type ChatRec } from "../db";
import { ask, ensureSummaries, friendlyError, NoKeyError, prepare, currentChapter, type Position } from "../ai";
import { formatUsd, modelLabel, totals } from "../cost";
import { h, icon } from "../ui";

/** A chapter's own title, short enough for a button. */
function shortTitle(t?: string) {
  const s = (t ?? "this chapter").replace(/\s+/g, " ").trim();
  return s.length > 32 ? s.slice(0, 30).trimEnd() + "…" : s;
}

function md(text: string) {
  return DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }) as string);
}

export interface ChatPanel {
  el: HTMLElement;
  open(quote?: string): void;
  close(): void;
  isOpen(): boolean;
  askNow(question: string, quote?: string): void;
}

export async function createChat(opts: {
  book: BookRec;
  chapters: ChapterRec[];
  getPos: () => Position;
  onOpenChange: (open: boolean) => void;
}): Promise<ChatPanel> {
  const { book, chapters } = opts;
  const d = await db();
  const history: ChatRec[] = (await d.getAllFromIndex("chats", "byBook", book.id)).sort((a, b) => a.ts - b.ts);
  let quote: string | undefined;
  let busy = false;
  let isOpen = false;

  const list = h("div", { class: "chat-list", "aria-live": "polite" });
  const status = h("div", { class: "chat-status muted small" });
  const quoteBox = h("div", { class: "quote-chip", hidden: true });
  const input = h("textarea", { id: "chat-q", rows: 1, placeholder: "Ask anything about the book…", enterkeyhint: "send" }) as HTMLTextAreaElement;
  const harder = h("input", { type: "checkbox", id: "chat-harder" }) as HTMLInputElement;
  const sendBtn = h("button", { type: "submit", class: "send-btn", "aria-label": "Send" }, icon("send", 18));
  const spoilerChip = h("button", { type: "button", class: "spoiler-chip" });

  async function refreshSpoilerChip() {
    const s = await getSettings();
    const cur = currentChapter(chapters, opts.getPos());
    spoilerChip.replaceChildren(icon("shield", 14), s.spoilerSafe ? `Spoiler-safe · knows up to ${shortTitle(cur?.title)}` : "Spoilers allowed · knows the whole book");
    spoilerChip.classList.toggle("off", !s.spoilerSafe);
  }
  spoilerChip.addEventListener("click", async () => {
    const s = await getSettings();
    if (s.spoilerSafe && !confirm("Let the AI use the whole book, including parts you haven't read yet?")) return;
    await saveSettings({ spoilerSafe: !s.spoilerSafe });
    refreshSpoilerChip();
  });

  function setQuote(q?: string) {
    quote = q?.trim() || undefined;
    quoteBox.hidden = !quote;
    if (quote) {
      const short = quote.length > 140 ? quote.slice(0, 140) + "…" : quote;
      quoteBox.replaceChildren(
        h("span", { class: "serif" }, `“${short}”`),
        h("button", { type: "button", class: "icon-btn small-btn", "aria-label": "Remove quote", onclick: () => setQuote() }, icon("close", 16)),
      );
    }
    paintQuick();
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
    else body.innerHTML = md(rec.text);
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

  async function send(question: string, q?: string, mode?: { wholeChapter?: boolean; needSummaries?: boolean }) {
    if (busy || !question.trim()) return;
    const s = await getSettings();
    if (!s.apiKey) {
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
      const p = await prepare({ book, chapters, pos, question, quote: q, thinkHarder: harder.checked, wholeChapter: mode?.wholeChapter, history });

      // Spending checks before sending
      const t = await totals();
      if (t.month + p.estimate > s.monthlyLimit &&
          !confirm(`You've spent ${formatUsd(t.month)} this month; your limit is ${formatUsd(s.monthlyLimit)}. Send anyway (about ${formatUsd(p.estimate)})?`)) return;
      if (t.week + p.estimate > s.weeklyLimit && t.month + p.estimate <= s.monthlyLimit &&
          !confirm(`You've spent ${formatUsd(t.week)} this week; your limit is ${formatUsd(s.weeklyLimit)}. Send anyway (about ${formatUsd(p.estimate)})?`)) return;
      if (p.estimate > s.askOver && !confirm(`This question will cost about ${formatUsd(p.estimate)}. Send it?`)) return;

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
          if (!raf) raf = requestAnimationFrame(() => { raf = 0; live.innerHTML = md(acc); list.scrollTop = list.scrollHeight; });
        });
        cancelAnimationFrame(raf);
        const text = r.refused ? "The AI declined to answer this one." : r.text || "(No answer came back.)";
        const rec = await addRec({ bookId: book.id, role: "assistant", text, ts: Date.now(), costUsd: r.usd, model: r.model, thoughtHarder: harder.checked });
        liveWrap.replaceWith(bubble(rec));
        harder.checked = false;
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
  input.addEventListener("input", autoGrow);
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
      send(input.value.trim(), quote);
    },
  },
    quoteBox,
    h("div", { class: "chat-input-row" },
      h("label", { for: "chat-q", class: "visually-hidden" }, "Your question"),
      input,
      sendBtn,
    ),
    h("label", { class: "harder", for: "chat-harder" }, harder, "Think harder", h("span", { class: "muted" }, " (Sonnet, ~2¢)")),
  );

  const curTitle = () => shortTitle(currentChapter(chapters, opts.getPos())?.title);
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
          ? [pill("Summarize this passage", () => send("Summarize this passage in plain words.", quote))]
          : []),
      pill(["Summarize ", h("b", { class: "pill-var" }, curTitle())], () => send(`Summarize “${curTitle()}” so far.`, undefined, { wholeChapter: true })),
    );
  }
  paintQuick();

  const handle = h("button", { type: "button", class: "chat-handle", "aria-label": "Close chat" }, h("span"));
  const el = h("aside", { class: "chat", "aria-label": "Ask about the book", "aria-hidden": "true" },
    handle,
    h("div", { class: "chat-inner" },
      h("header", { class: "chat-head" },
        h("h2", { class: "serif" }, "Ask about the book"),
        h("button", { type: "button", class: "icon-btn chat-close", "aria-label": "Close chat", onclick: () => api.close() }, icon("close")),
      ),
      h("div", { class: "chat-tools" }, spoilerChip, quick),
      list,
      status,
      form,
    ),
  );
  handle.addEventListener("click", () => api.close());

  // Swipe the panel away (down on phones, right on wide screens)
  let sx = 0, sy = 0, dragging = false;
  el.addEventListener("pointerdown", (e) => {
    if ((e.target as Element).closest("textarea,input,button:not(.chat-handle),a,.chat-list")) return;
    sx = e.clientX; sy = e.clientY; dragging = true;
  });
  el.addEventListener("pointerup", (e) => {
    if (!dragging) return;
    dragging = false;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    const wide = window.matchMedia("(min-width: 600px)").matches;
    if ((wide && dx > 60 && Math.abs(dy) < dx) || (!wide && dy > 80 && Math.abs(dx) < dy)) api.close();
  });

  const api: ChatPanel = {
    el,
    open(q?: string) {
      if (q) setQuote(q);
      isOpen = true;
      el.setAttribute("aria-hidden", "false");
      opts.onOpenChange(true);
      refreshSpoilerChip();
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
    askNow(question: string, q?: string) {
      api.open();
      send(question, q);
    },
  };

  renderAll();
  refreshSpoilerChip();
  return api;
}
