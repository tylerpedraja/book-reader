import { searchBooks, type Hit } from "../search";
import { h, icon } from "../ui";

export interface SearchPanel {
  el: HTMLElement;
  open(term?: string, scope?: "book" | "all"): void;
  close(): void;
  isOpen(): boolean;
}

/** Find a word or phrase in this book or every book, with the words around each place it appears. */
export function createSearchPanel(opts: {
  bookId: string;
  onJump: (hit: Hit, term: string) => void;
  onOpenChange: (open: boolean) => void;
}): SearchPanel {
  let scope: "book" | "all" = "book";
  let open = false;
  let seq = 0;

  const input = h("input", { type: "search", id: "find-q", placeholder: "Find a word or phrase", enterkeyhint: "search", autocomplete: "off" }) as HTMLInputElement;
  const scopeBtns = (["book", "all"] as const).map((s) =>
    h("button", { type: "button", "aria-pressed": "false", onclick: () => { scope = s; paintScope(); run(); } }, s === "book" ? "This book" : "All books"));
  const summary = h("div", { class: "muted small find-summary", "aria-live": "polite" });
  const list = h("div", { class: "find-list" });

  function paintScope() {
    scopeBtns.forEach((b, i) => b.setAttribute("aria-pressed", String((i === 0) === (scope === "book"))));
  }

  async function run() {
    const term = input.value.trim();
    const mine = ++seq;
    if (term.length < 2) {
      summary.textContent = "Type at least two letters.";
      list.replaceChildren();
      return;
    }
    summary.textContent = "Searching…";
    const { hits, total } = await searchBooks(term, scope === "book" ? [opts.bookId] : null);
    if (mine !== seq) return; // a newer search started
    summary.textContent = total === 0
      ? `No matches for “${term}”.`
      : `${total} match${total === 1 ? "" : "es"}${total > hits.length ? `, showing the first ${hits.length}` : ""}`;
    let lastGroup = "";
    const rows: HTMLElement[] = [];
    for (const hit of hits) {
      const group = scope === "all" ? `${hit.bookTitle} · ${hit.chapterTitle}` : hit.chapterTitle;
      if (group !== lastGroup) {
        rows.push(h("div", { class: "find-group" }, group));
        lastGroup = group;
      }
      rows.push(h("button", { type: "button", class: "find-hit serif", onclick: () => { api.close(); opts.onJump(hit, term); } },
        hit.before, h("mark", {}, hit.match), hit.after,
        hit.ahead && h("span", { class: "find-ahead" }, "ahead of you"),
      ));
    }
    list.replaceChildren(...rows);
  }

  let timer = 0;
  input.addEventListener("input", () => { clearTimeout(timer); timer = window.setTimeout(run, 250); });
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") api.close(); });

  const el = h("aside", { class: "chat search-panel", "aria-label": "Find in books", "aria-hidden": "true" },
    h("button", { type: "button", class: "chat-handle", "aria-label": "Close search", onclick: () => api.close() }, h("span")),
    h("div", { class: "chat-inner" },
      h("header", { class: "chat-head" },
        h("h2", { class: "serif" }, "Find"),
        h("button", { type: "button", class: "icon-btn chat-close", "aria-label": "Close search", onclick: () => api.close() }, icon("close")),
      ),
      h("div", { class: "find-tools" },
        h("label", { for: "find-q", class: "visually-hidden" }, "Find"),
        input,
        h("div", { class: "segmented", role: "group", "aria-label": "Where to search" }, scopeBtns),
        summary,
      ),
      list,
    ),
  );

  const api: SearchPanel = {
    el,
    open(term, s) {
      if (s) scope = s;
      if (term !== undefined) input.value = term;
      paintScope();
      open = true;
      el.setAttribute("aria-hidden", "false");
      opts.onOpenChange(true);
      run();
      if (!term) input.focus();
    },
    close() {
      if (!open) return;
      open = false;
      el.setAttribute("aria-hidden", "true");
      opts.onOpenChange(false);
    },
    isOpen: () => open,
  };
  return api;
}
