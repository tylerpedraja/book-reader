import ePub from "epubjs";
import { db, type BookRec, type ChapterRec, type StoredImage } from "./db";

const BLOCK = "p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,tr,dt,dd,br,div,section,article";

/** Plain text of an XHTML chapter, keeping paragraph breaks. */
function docText(doc: Document | Element): string {
  // epub.js hands back the chapter's <html> element (not a Document)
  const html = "documentElement" in doc ? doc.documentElement : doc;
  const root = (html.querySelector("body") ?? html).cloneNode(true) as Element;
  root.querySelectorAll("script,style").forEach((n) => n.remove());
  root.querySelectorAll(BLOCK).forEach((el) => el.appendChild(root.ownerDocument.createTextNode("\n\n")));
  return (root.textContent ?? "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface TocItem { href: string; label: string; subitems?: TocItem[] }

function flattenToc(items: TocItem[], out: TocItem[] = []) {
  for (const i of items) {
    out.push(i);
    if (i.subitems?.length) flattenToc(i.subitems, out);
  }
  return out;
}

const bare = (href: string) => decodeURIComponent(href.split("#")[0]).replace(/^(\.\.\/|\.\/)+/, "");

async function hashId(parts: string[]) {
  const data = new TextEncoder().encode(parts.join("|"));
  const digest = await crypto.subtle.digest("SHA-1", data);
  return Array.from(new Uint8Array(digest).slice(0, 10), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function importEpub(file: File, onProgress?: (msg: string) => void): Promise<BookRec> {
  onProgress?.(`Opening ${file.name}…`);
  const buf = await file.arrayBuffer();
  const book = ePub(buf as ArrayBuffer);
  try {
    await book.ready;
    const meta = await book.loaded.metadata;
    const title = (meta.title || file.name.replace(/\.epub$/i, "")).trim();
    const author = (meta.creator || "").trim();
    const id = await hashId([title, author, String(file.size)]);

    let cover: StoredImage | undefined;
    try {
      const url = await book.coverUrl();
      if (url) {
        const res = await fetch(url);
        cover = { type: res.headers.get("content-type") || "image/jpeg", bytes: await res.arrayBuffer() };
      }
    } catch { /* no cover */ }

    const toc = flattenToc(((await book.loaded.navigation).toc ?? []) as TocItem[]);
    const titleFor = (href: string) => {
      const h = bare(href);
      const hit = toc.find((t) => {
        const th = bare(t.href);
        return th && (h.endsWith(th) || th.endsWith(h));
      });
      return hit?.label.trim();
    };

    const chapters: ChapterRec[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const items: any[] = (book.spine as any).spineItems ?? [];
    for (const item of items) {
      onProgress?.(`Reading ${title}: section ${item.index + 1} of ${items.length}`);
      let text = "";
      let heading = "";
      try {
        const doc: Document | Element = await item.load(book.load.bind(book));
        text = docText(doc);
        heading = doc.querySelector("h1,h2,h3")?.textContent?.trim() ?? "";
      } catch { /* unreadable section */ }
      item.unload?.();
      if (text.replace(/\s/g, "").length < 40) continue; // cover pages, blank separators
      chapters.push({
        bookId: id,
        index: item.index,
        order: chapters.length + 1,
        // a file with no contents entry of its own carries on the chapter before it
        title: titleFor(item.href) || (toc.length ? chapters.at(-1)?.title : undefined) || heading.slice(0, 80) || `Section ${chapters.length + 1}`,
        text,
      });
    }

    const d = await db();
    const existing = await d.get("books", id);
    const rec: BookRec = {
      ...(existing ?? {}),
      id,
      title,
      author,
      file: buf,
      cover,
      addedAt: existing?.addedAt ?? Date.now(),
      chapterCount: chapters.length,
    };
    const tx = d.transaction(["books", "chapters"], "readwrite");
    await tx.objectStore("books").put(rec);
    for (const c of chapters) await tx.objectStore("chapters").put(c);
    await tx.done;
    return rec;
  } finally {
    book.destroy();
  }
}

export async function getChapters(bookId: string) {
  const list = await (await db()).getAllFromIndex("chapters", "byBook", bookId);
  return list.sort((a, b) => a.index - b.index);
}
