import { coverBlob, db, deleteBook, getSettings, type BookRec } from "../db";
import { importEpub } from "../epub";
import { formatUsd, totals } from "../cost";
import { cover, h, hideToast, icon, timeAgo, toast } from "../ui";

function progressLabel(b: BookRec) {
  if (b.percent === undefined) return "Not started";
  if (b.percent >= 0.995) return "Finished";
  return `${Math.round(b.percent * 100)}%`;
}

export async function libraryView(root: HTMLElement) {
  const d = await db();
  const books = (await d.getAll("books")).sort(
    (a, b) => (b.lastOpened ?? b.addedAt) - (a.lastOpened ?? a.addedAt),
  );
  const s = await getSettings();
  const t = await totals();
  const nearLimit = t.month >= s.monthlyLimit * 0.8 || t.week >= s.weeklyLimit * 0.8;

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
          await importEpub(f, (msg) => toast(msg, 0));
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

  const addButton = h("button", { class: "btn primary block", onclick: () => fileInput.click() }, icon("plus", 18), "Add EPUB from Files");

  const recent = books.find((b) => b.lastOpened);
  const open = (b: BookRec) => (location.hash = `#/book/${encodeURIComponent(b.id)}`);

  const tile = (b: BookRec) =>
    h("div", { class: "tile" },
      h("button", { class: "tile-open", onclick: () => open(b), "aria-label": `Open ${b.title}` }, cover(b.title, coverBlob(b))),
      h("div", { class: "tile-row" },
        h("span", { class: "muted small" }, progressLabel(b)),
        h("button", {
          class: "icon-btn small-btn",
          "aria-label": `More options for ${b.title}`,
          onclick: async () => {
            if (confirm(`Remove “${b.title}” from this phone? Its chats and summaries go too. Spending history stays.`)) {
              await deleteBook(b.id);
              libraryView(root);
            }
          },
        }, icon("more", 18)),
      ),
    );

  root.replaceChildren(
    h("div", { class: "page library" },
      h("header", { class: "page-head" },
        h("h1", { class: "serif" }, "Library"),
        h("div", { class: "head-actions" },
          h("a", { class: `chip-link${nearLimit ? " warn" : ""}`, href: "#/spending" }, icon("coin", 16), `${formatUsd(t.month)} this month`),
          h("a", { class: "icon-btn outlined", href: "#/settings", "aria-label": "Settings" }, icon("gear")),
        ),
      ),
      !s.apiKey && h("a", { class: "notice", href: "#/settings" }, "Add your Anthropic API key in Settings to ask questions about your books."),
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
        books.length
          ? h("div", { class: "grid" }, books.map(tile))
          : h("p", { class: "muted empty" },
              "Add a DRM-free EPUB from the Files app. Free classics: Project Gutenberg or Standard Ebooks. Books bought from Apple Books or Kindle are locked and won't open here."),
      ),
      h("div", { class: "page-foot" }, addButton, fileInput),
    ),
  );
}
