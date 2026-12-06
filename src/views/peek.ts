import ePub, { type Book, type Rendition } from "epubjs";
import { bookBytes, db } from "../db";
import { sanitizeBookDoc } from "../sanitize";
import type { Hit } from "../search";
import { h, icon } from "../ui";
import { styleBook } from "../book-look";

/** CFI of the n-th place `term` appears in a chapter (falls back to the last one found). */
export async function locate(book: Book, chapterIndex: number, n: number, term: string) {
  const section = book.spine.get(chapterIndex) as unknown as {
    href: string; load(l: unknown): Promise<unknown>; find(q: string): { cfi: string }[];
  };
  try {
    await section.load(book.load.bind(book));
    let found = section.find(term);
    // a long phrase can straddle italics or a line break in the page; try its first words
    if (!found.length) found = section.find(term.split(" ").slice(0, 3).join(" "));
    return { cfi: found[Math.min(n, found.length - 1)]?.cfi, href: section.href };
  } catch (e) {
    console.warn("find failed", e);
    return { cfi: undefined, href: section.href };
  }
}

export function flash(rendition: Rendition, cfi: string) {
  rendition.annotations.highlight(cfi, {}, undefined, "find-hl", { fill: "#F2C94C", "fill-opacity": "0.45" });
  setTimeout(() => rendition.annotations.remove(cfi, "highlight"), 4000);
}

/**
 * A second, temporary copy of a book opened at a search result, laid over the reader.
 * Read around the match, then close it to be back exactly where you were.
 */
export async function openPeek(opts: {
  host: HTMLElement;
  hit: Hit;
  term: string;
  theme: string;
  fontSize: number;
  uniform: boolean;
  sameBook: boolean;
  kind?: "Search result" | "Source";
  onReadHere: (cfi: string | undefined) => void; // move your real place here
  onClose: () => void;
}) {
  const rec = (await (await db()).get("books", opts.hit.bookId))!;
  const book = ePub(await bookBytes(rec));
  await book.ready;
  (book.spine as unknown as { hooks: { content: { register(f: (d: Document) => void): void } } }).hooks.content.register(sanitizeBookDoc);

  const viewer = h("div", { class: "peek-viewer" });
  const prevBtn = h("button", { class: "turn-edge left", "aria-label": "Previous page (search result)" }, h("span"));
  const nextBtn = h("button", { class: "turn-edge right", "aria-label": "Next page (search result)" }, h("span"));
  let current: string | undefined;

  const close = () => {
    el.remove();
    book.destroy();
    document.removeEventListener("keydown", onKey);
    opts.onClose();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
    if (e.key === "ArrowRight") rendition.next();
    if (e.key === "ArrowLeft") rendition.prev();
  };
  document.addEventListener("keydown", onKey);

  const el = h("section", { class: "peek", role: "dialog", "aria-label": "Search result, opened temporarily" },
    h("header", { class: "peek-bar" },
      h("div", { class: "peek-title" },
        h("span", { class: "peek-badge" }, icon(opts.kind === "Source" ? "book" : "search", 14), opts.kind ?? "Search result"),
        h("span", { class: "peek-where" }, `${opts.sameBook ? "" : `${opts.hit.bookTitle} · `}${opts.hit.chapterTitle}`),
      ),
      h("button", { class: "btn small", onclick: () => { const c = current; close(); opts.onReadHere(c); } },
        opts.sameBook ? "Read from here" : "Open book here"),
      h("button", { class: "icon-btn", "aria-label": "Close search result", onclick: close }, icon("close")),
    ),
    h("div", { class: "peek-stage" }, viewer, prevBtn, nextBtn),
  );
  opts.host.append(el);

  const rendition = book.renderTo(viewer, {
    width: "100%", height: "100%", flow: "paginated", spread: "auto", minSpreadWidth: 600, allowScriptedContent: true,
  } as never);
  styleBook(rendition, opts.theme, opts.fontSize, opts.uniform);
  rendition.hooks.content.register((contents: { document: Document }) => {
    let x0 = 0;
    contents.document.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    contents.document.addEventListener("touchend", (e) => {
      const dx = e.changedTouches[0].clientX - x0;
      if (Math.abs(dx) > 50) (dx < 0 ? rendition.next() : rendition.prev());
    }, { passive: true });
  });
  rendition.on("relocated", (loc: { start: { cfi: string } }) => { current = loc.start.cfi; });
  prevBtn.addEventListener("click", () => rendition.prev());
  nextBtn.addEventListener("click", () => rendition.next());

  const { cfi, href } = await locate(book, opts.hit.chapterIndex, opts.hit.n, opts.term);
  await rendition.display(cfi ?? href);
  if (cfi) flash(rendition, cfi);
  return { close };
}
