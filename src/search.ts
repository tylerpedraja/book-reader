import { db, type BookRec } from "./db";

/** One place a word or phrase appears, with the words around it. */
export interface Hit {
  bookId: string;
  bookTitle: string;
  chapterIndex: number; // spine index
  chapterTitle: string;
  chapterOrder: number;
  n: number;            // which occurrence in that chapter (0-based)
  before: string;
  match: string;
  after: string;
  ahead: boolean;       // past the reader's place in that book
}

const CONTEXT = 70; // characters each side

function trimContext(s: string, side: "before" | "after") {
  if (s.length < CONTEXT) return s;
  // cut at a word boundary so the snippet starts and ends on whole words
  return side === "before" ? "…" + s.slice(s.indexOf(" ") + 1) : s.slice(0, s.lastIndexOf(" ")) + "…";
}

/** One book's share of an all-books search: how often the term appears, and its first place. */
export interface BookHits { book: BookRec; count: number; first: Hit }

/** Case-insensitive search of the saved chapter text. bookIds = null searches every book. */
export async function searchBooks(term: string, bookIds: string[] | null, limit = 300) {
  const q = term.trim().replace(/\s+/g, " ").toLowerCase();
  const hits: Hit[] = [];
  const byBook: BookHits[] = [];
  let total = 0;
  if (q.length < 2) return { hits, total, byBook };
  const d = await db();
  const books = new Map<string, BookRec>((await d.getAll("books")).map((b) => [b.id, b]));
  const ids = bookIds ?? [...books.keys()];
  for (const id of ids) {
    const book = books.get(id);
    if (!book) continue;
    let mine: BookHits | undefined;
    const chapters = (await d.getAllFromIndex("chapters", "byBook", id)).sort((a, b) => a.index - b.index);
    for (const c of chapters) {
      const text = c.text.replace(/\s+/g, " ");
      const lower = text.toLowerCase();
      let at = lower.indexOf(q);
      let n = 0;
      while (at !== -1) {
        total++;
        const hit = (): Hit => ({
          bookId: id,
          bookTitle: book.title,
          chapterIndex: c.index,
          chapterTitle: c.title,
          chapterOrder: c.order,
          n,
          before: trimContext(text.slice(Math.max(0, at - CONTEXT), at), "before"),
          match: text.slice(at, at + q.length),
          after: trimContext(text.slice(at + q.length, at + q.length + CONTEXT), "after"),
          ahead: c.index > (book.chapterIndex ?? -1),
        });
        if (mine) mine.count++;
        else byBook.push(mine = { book, count: 1, first: hit() });
        if (hits.length < limit) hits.push(hit());
        n++;
        at = lower.indexOf(q, at + q.length);
      }
    }
  }
  return { hits, total, byBook };
}

/** A jump waiting for a book to open (search result in another book). */
const JUMP_KEY = "reader-jump";
export interface Jump { bookId: string; chapterIndex: number; n: number; term: string }
export const setPendingJump = (j: Jump) => sessionStorage.setItem(JUMP_KEY, JSON.stringify(j));
export function takePendingJump(bookId: string): Jump | null {
  const raw = sessionStorage.getItem(JUMP_KEY);
  if (!raw) return null;
  const j = JSON.parse(raw) as Jump;
  if (j.bookId !== bookId) return null;
  sessionStorage.removeItem(JUMP_KEY);
  return j;
}
