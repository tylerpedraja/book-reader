import ePub, { type Book, type Rendition } from "epubjs";
import { bookBytes, db } from "../db";
import { sanitizeBookDoc } from "../sanitize";
import type { Hit } from "../search";
import { h, icon } from "../ui";
import { styleBook } from "../book-look";

const BLOCK = /^(p|div|li|h[1-6]|blockquote|br|td|th|tr|dd|dt|pre|section|article|figcaption|header|footer|hr|table|ul|ol)$/i;
/** One character as it is compared: case, curly quotes, dashes and odd spaces don't matter. */
function fold(c: string) {
  if (/\s/.test(c)) return " ";
  if (/[\u00AD\u200B-\u200D\uFEFF]/.test(c)) return "";
  if (/[‘’‚‛′]/.test(c)) return "'";
  if (/[“”„″]/.test(c)) return '"';
  if (/[–—―]/.test(c)) return "-";
  const l = c.toLowerCase();
  return l.length === 1 ? l : c;
}
const foldAll = (s: string) => [...s].map(fold).join("").replace(/ +/g, " ").trim();

/** A chapter's text as one folded string, with where each character came from. */
function textMap(doc: Document) {
  let text = "";
  const at: [Text, number][] = [];
  let gap = false;
  const walk = doc.createTreeWalker(doc.body ?? doc.documentElement, 1 | 4); // elements and text
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (n.nodeType === 1) {
      if (/^(script|style|head)$/i.test((n as Element).localName)) { gap = true; continue; }
      if (BLOCK.test((n as Element).localName)) gap = true;
      continue;
    }
    if ((n.parentNode as Element | null)?.closest?.("script,style")) continue;
    const t = n as Text, v = t.data;
    if (gap && text && !text.endsWith(" ")) { text += " "; at.push(at[at.length - 1]); }
    gap = false;
    for (let i = 0; i < v.length; i++) {
      const c = fold(v[i]);
      if (!c || (c === " " && (!text || text.endsWith(" ")))) continue;
      text += c;
      at.push([t, i]);
    }
  }
  return { text, at };
}

function allIndexes(hay: string, needle: string) {
  const out: number[] = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * CFI of the n-th place `term` appears in a chapter, matched across italics, line breaks and curly quotes.
 * With `near`, the place closest after where `near` appears is used instead (a cited passage's start).
 */
export async function locate(book: Book, chapterIndex: number, n: number, term: string, near?: string) {
  const section = book.spine.get(chapterIndex) as unknown as {
    href: string; document?: Document; load(l: unknown): Promise<unknown>;
    find(q: string): { cfi: string }[]; cfiFromRange(r: Range): string;
  };
  try {
    await section.load(book.load.bind(book));
    const doc = section.document;
    if (doc) {
      const { text, at } = textMap(doc);
      const words = foldAll(term).split(" ");
      // the whole phrase, then its start, its end, then just a few words
      const tries = [words, words.slice(0, 8), words.slice(-8), words.slice(0, 4)].map((w) => w.join(" ")).filter((w, i, a) => w && a.indexOf(w) === i);
      for (const needle of tries) {
        const hits = allIndexes(text, needle);
        if (!hits.length) continue;
        let i = hits[Math.min(n, hits.length - 1)];
        const anchors = near ? allIndexes(text, foldAll(near)) : [];
        if (anchors.length) {
          // the first match at or after a start of the passage; the nearest one to it
          let bestD = Infinity;
          for (const h of hits) for (const a of anchors) {
            const d = h >= a ? h - a : (a - h) * 4;
            if (d < bestD) { bestD = d; i = h; }
          }
        }
        const [sn, so] = at[i], [en, eo] = at[i + needle.length - 1];
        const range = doc.createRange();
        range.setStart(sn, so);
        range.setEnd(en, eo + 1);
        return { cfi: section.cfiFromRange(range), href: section.href, text: range.toString() };
      }
    }
    // a page this can't read: the old way, word for word within one run of text
    let found = section.find(term);
    if (!found.length) found = section.find(term.split(" ").slice(0, 3).join(" "));
    return { cfi: found[Math.min(n, found.length - 1)]?.cfi, href: section.href, text: undefined };
  } catch (e) {
    console.warn("find failed", e);
    return { cfi: undefined, href: section.href, text: undefined };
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
  near?: string; // where a cited passage starts, to pick the right copy of a repeated sentence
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

  const { cfi, href, text } = await locate(book, opts.hit.chapterIndex, opts.hit.n, opts.term, opts.near);
  if (text) el.dataset.found = text;
  await rendition.display(cfi ?? href);
  if (cfi) flash(rendition, cfi);
  return { close };
}
