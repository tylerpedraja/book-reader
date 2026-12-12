import { coverBlob, db, deleteBook, getSettings, type BookRec } from "../db";
import { getChapters, importEpub } from "../epub";
import { discoverPeople, peopleAuto } from "../people";
import { formatUsd, totals } from "../cost";
import { cover, h, hideToast, icon, timeAgo, toast } from "../ui";

function progressLabel(b: BookRec) {
  if (b.finished) return "Finished";
  if (b.percent === undefined) return "Not started";
  if (b.percent >= 0.995 || b.finished) return "Finished";
  return `${Math.round(b.percent * 100)}%`;
}

export async function libraryView(root: HTMLElement) {
  const d = await db();
  const books = (await d.getAll("books")).sort(
    (a, b) => (b.lastOpened ?? b.addedAt) - (a.lastOpened ?? a.addedAt),
  );
  const s = await getSettings();
  const t = await totals();

  const fileInput = h("input", {
    type: "file",
    accept: ".epub,application/epub+zip",
    multiple: true,
    class: "visually-hidden",
    "aria-label": "Choose EPUB files",
    onchange: async () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = "";
      let added = 0;
      for (const f of files) {
        try {
          const rec = await importEpub(f, (msg) => toast(msg, 0));
          // read it for its characters meanwhile (from the start; the reader picks up where this stops)
          if (peopleAuto() && (await getSettings()).geminiKey)
            void getChapters(rec.id).then((ch) => discoverPeople(rec, ch)).catch((e) => console.warn("characters:", e));
          added++;
        } catch (e) {
          console.error(e);
          toast(`Couldn't open ${f.name}. Is it a DRM-free EPUB?`, 6000);
          return;
        }
      }
      hideToast();
      if (added) toast(added === 1 ? "Book added" : `${added} books added`);
      libraryView(root);
    },
  }) as HTMLInputElement;

  const addButton = h("button", { class: "pill add-pill", onclick: () => fileInput.click(), "aria-label": "Add EPUB from Files" }, icon("plus", 16), "Add", h("span", { class: "chip-long" }, " book"));

  // Filter the shelf by title or author as you type.
  const grid = h("div", { class: "grid" });
  const noMatch = h("p", { class: "muted empty", hidden: true }, "No books match.");
  const searchBox = h("input", {
    type: "search", class: "lib-search", placeholder: "Search title or author", "aria-label": "Search books by title or author",
    enterkeyhint: "search", autocomplete: "off",
    oninput: () => paintGrid(),
  }) as HTMLInputElement;
  function paintGrid() {
    const q = searchBox.value.trim().toLowerCase();
    const shown = q ? books.filter((b) => `${b.title} ${b.author}`.toLowerCase().includes(q)) : books;
    grid.replaceChildren(...shown.map(tile));
    noMatch.hidden = shown.length > 0;
  }

  const recent = books.find((b) => b.lastOpened);
  const open = (b: BookRec) => (location.hash = `#/book/${encodeURIComponent(b.id)}`);

  const isRead = (b: BookRec) => !!b.finished || (b.percent ?? 0) >= 0.995;

  // ⋯ opens a small menu: Mark as read / Delete
  let closeMenu: (() => void) | null = null;
  function bookMenu(b: BookRec, anchor: HTMLElement) {
    closeMenu?.();
    const item = (label: string, ic: string, cls: string, act: () => void) =>
      h("button", { class: `menu-item ${cls}`, role: "menuitem", onclick: () => { closeMenu?.(); act(); } }, icon(ic, 16), label);
    const menu = h("div", { class: "menu", role: "menu", "aria-label": `Options for ${b.title}` },
      item(isRead(b) ? "Mark as unread" : "Mark as read", "check", "", async () => {
        const d = await db();
        const cur = await d.get("books", b.id);
        if (!cur) return;
        const finished = !isRead(cur);
        await d.put("books", { ...cur, finished, ...(finished ? {} : cur.percent !== undefined && cur.percent >= 0.995 ? { percent: 0.99 } : {}) });
        libraryView(root);
      }),
      item("Delete", "trash", "danger", async () => {
        if (confirm(`Delete “${b.title}” from this phone? Its chats and summaries go too. Spending history stays.`)) {
          await deleteBook(b.id);
          libraryView(root);
        }
      }),
    );
    const r = anchor.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    document.body.append(menu);
    anchor.setAttribute("aria-expanded", "true");
    const away = (e: Event) => { if (!menu.contains(e.target as Node) && e.target !== anchor && !anchor.contains(e.target as Node)) closeMenu?.(); };
    setTimeout(() => document.addEventListener("pointerdown", away, true));
    window.addEventListener("hashchange", () => closeMenu?.(), { once: true });
    closeMenu = () => {
      menu.remove();
      anchor.setAttribute("aria-expanded", "false");
      document.removeEventListener("pointerdown", away, true);
      closeMenu = null;
    };
  }

  // free, legal places to find EPUBs and papers
  const LINKS: [string, string, string][] = [
    ["Project Gutenberg", "https://www.gutenberg.org/", "70,000+ free public-domain books"],
    ["Standard Ebooks", "https://standardebooks.org/", "Carefully made public-domain EPUBs"],
    ["arXiv", "https://arxiv.org/", "Open research papers"],
    ["Unpaywall", "https://unpaywall.org/", "Finds free, legal copies of papers"],
    ["OpenAlex", "https://openalex.org/", "Open index of research papers"],
    ["Directory of Open Access Books", "https://www.doabooks.org/", "Peer-reviewed open-access books"],
  ];
  function linksMenu(anchor: HTMLElement) {
    closeMenu?.();
    const menu = h("div", { class: "menu links-menu", role: "menu", "aria-label": "Links" },
      ...LINKS.map(([name, href, about]) => h("a", { class: "menu-item link-item", role: "menuitem", href, target: "_blank", rel: "noopener", onclick: () => closeMenu?.() },
        h("span", { class: "link-name" }, name), h("span", { class: "muted small" }, about))),
    );
    const r = anchor.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    document.body.append(menu);
    // under the button, kept on screen
    menu.style.left = `${Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    anchor.setAttribute("aria-expanded", "true");
    const away = (e: Event) => { if (!menu.contains(e.target as Node) && e.target !== anchor && !anchor.contains(e.target as Node)) closeMenu?.(); };
    setTimeout(() => document.addEventListener("pointerdown", away, true));
    window.addEventListener("hashchange", () => closeMenu?.(), { once: true });
    closeMenu = () => { menu.remove(); anchor.setAttribute("aria-expanded", "false"); document.removeEventListener("pointerdown", away, true); closeMenu = null; };
  }
  const linksBtn: HTMLElement = h("button", { class: "chip-link", "aria-haspopup": "menu", "aria-expanded": "false",
    onclick: () => (linksBtn.getAttribute("aria-expanded") === "true" ? closeMenu?.() : linksMenu(linksBtn)) }, "Links");

  const tile = (b: BookRec) => {
    const more: HTMLElement = h("button", {
      class: "icon-btn small-btn",
      "aria-label": `More options for ${b.title}`,
      "aria-haspopup": "menu",
      "aria-expanded": "false",
      onclick: () => (more.getAttribute("aria-expanded") === "true" ? closeMenu?.() : bookMenu(b, more)),
    }, icon("more", 18));
    return h("div", { class: "tile" },
      h("button", { class: "tile-open", onclick: () => open(b), "aria-label": `Open ${b.title}` },
        cover(b.title, coverBlob(b)),
        isRead(b) && h("span", { class: "read-badge", "aria-label": "Read" }, icon("check", 14)),
      ),
      h("div", { class: "tile-row" },
        h("span", { class: "muted small" }, progressLabel(b)),
        more,
      ),
    );
  };

  root.replaceChildren(
    h("div", { class: "page library" },
      h("header", { class: "page-head" },
        h("h1", { class: "serif" }, "Library"),
        h("div", { class: "head-actions" },
          h("a", { class: "chip-link", href: "#/spending" }, icon("coin", 16), formatUsd(t.month), h("span", { class: "chip-long" }, " this month")),
          linksBtn,
          addButton,
          h("a", { class: "icon-btn outlined", href: "#/settings", "aria-label": "Settings" }, icon("gear")),
        ),
      ),
      !s.geminiKey && h("a", { class: "notice", href: "#/settings" }, "Add your Gemini API key in Settings to ask about your books."),
      recent &&
        h("section", { class: "section" },
          h("h2", { class: "label" }, "Continue reading"),
          h("button", { class: "continue", onclick: () => open(recent) },
            cover(recent.title, coverBlob(recent), "cover cover-sm"),
            h("div", { class: "continue-body" },
              h("div", { class: "serif continue-title" }, recent.title),
              recent.author && h("div", { class: "muted" }, recent.author),
              h("div", { class: "muted" }, `${progressLabel(recent)} · opened ${timeAgo(recent.lastOpened!)}`),
              h("div", { class: "bar-track" }, h("div", { class: "bar-fill", style: `width:${Math.round((recent.percent ?? 0) * 100)}%` })),
            ),
          ),
        ),
      h("section", { class: "section grow" },
        h("h2", { class: "label" }, books.length ? `All books · ${books.length}` : "No books yet"),
        books.length > 1 && searchBox,
        books.length
          ? [grid, noMatch]
          : h("p", { class: "muted empty" },
              "Tap Add book to choose a DRM-free EPUB from the Files app. Free classics: Project Gutenberg or Standard Ebooks. Books bought from Apple Books or Kindle are locked and won't open here."),
      ),
      fileInput,
    ),
  );
  paintGrid();
}
