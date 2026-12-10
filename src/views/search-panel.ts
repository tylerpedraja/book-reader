import { coverBlob } from "../db";
import { searchBooks, type BookHits, type Hit } from "../search";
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
  // in All books: the book whose matches are listed (none: a card for each book with matches)
  let inBook: { id: string; title: string } | null = null;
  let covers: string[] = [];
  let open = false;
  let seq = 0;

  const input = h("input", { type: "search", id: "find-q", placeholder: "Find a word or phrase", enterkeyhint: "search", autocomplete: "off" }) as HTMLInputElement;
  const scopeBtns = (["book", "all"] as const).map((s) =>
    h("button", { type: "button", "aria-pressed": "false", onclick: () => { scope = s; inBook = null; paintScope(); run(); } }, s === "book" ? "This book" : "All books"));
  const summary = h("div", { class: "muted small find-summary", "aria-live": "polite" });
  const list = h("div", { class: "find-list" });

  function paintScope() {
    scopeBtns.forEach((b, i) => b.setAttribute("aria-pressed", String((i === 0) === (scope === "book"))));
  }

  const plural = (n: number, w: string) => `${n.toLocaleString()} ${w}${n === 1 ? "" : w.endsWith("ch") ? "es" : "s"}`;
  const snippet = (hit: Hit) => [hit.before, h("mark", {}, hit.match), hit.after];

  /** All books: one card per book that has the term — its cover, how often, and the first place. */
  function bookCards(term: string, byBook: BookHits[], total: number) {
    covers.forEach((u) => URL.revokeObjectURL(u));
    covers = [];
    summary.textContent = total === 0 ? `No matches for “${term}”.` : `${plural(total, "match")} in ${plural(byBook.length, "book")}`;
    list.replaceChildren(...[...byBook].sort((a, b) => b.count - a.count).map(({ book, count, first }) => {
      const blob = coverBlob(book);
      const url = blob ? URL.createObjectURL(blob) : "";
      if (url) covers.push(url);
      return h("button", {
        type: "button", class: "find-book", "aria-label": `${book.title}: ${plural(count, "match")}`,
        onclick: () => { inBook = { id: book.id, title: book.title }; run(); list.scrollTop = 0; },
      },
        url ? h("img", { class: "find-book-cover", src: url, alt: "" }) : h("div", { class: "find-book-cover blank" }, book.title.slice(0, 1)),
        h("div", { class: "find-book-text" },
          h("div", { class: "find-book-head" },
            h("span", { class: "find-book-title" }, book.title),
            h("span", { class: "find-book-count" }, plural(count, "match")),
          ),
          book.author ? h("div", { class: "muted small" }, book.author) : "",
          h("div", { class: "find-book-first serif" }, ...snippet(first)),
        ),
      );
    }));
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
    const ids = scope === "book" ? [opts.bookId] : inBook ? [inBook.id] : null;
    const { hits, total, byBook } = await searchBooks(term, ids);
    if (mine !== seq) return; // a newer search started
    if (!ids) return bookCards(term, byBook, total);
    const count = total === 0
      ? `No matches for “${term}”.`
      : `${plural(total, "match")}${total > hits.length ? `, showing the first ${hits.length}` : ""}`;
    if (inBook && scope === "all") {
      summary.replaceChildren(
        h("button", { type: "button", class: "find-back", onclick: () => { inBook = null; run(); } }, icon("back", 16), "All books"),
        h("span", { class: "find-in" }, h("span", { class: "find-book-title" }, inBook.title), ` · ${count}`),
      );
    } else summary.textContent = count;
    let lastGroup = "";
    const rows: HTMLElement[] = [];
    for (const hit of hits) {
      const group = hit.chapterTitle;
      if (group !== lastGroup) {
        rows.push(h("div", { class: "find-group" }, group));
        lastGroup = group;
      }
      rows.push(h("button", { type: "button", class: "find-hit serif", onclick: () => { api.close(); opts.onJump(hit, term); } },
        ...snippet(hit),
        hit.ahead && h("span", { class: "find-ahead" }, "ahead of you"),
      ));
    }
    list.replaceChildren(...rows);
  }

  let timer = 0;
  input.addEventListener("input", () => { clearTimeout(timer); inBook = null; timer = window.setTimeout(run, 250); });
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
      if (term !== undefined && term !== input.value) { input.value = term; inBook = null; }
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
