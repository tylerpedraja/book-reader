import { openDB, type DBSchema, type IDBPDatabase } from "idb";

export interface BookRec {
  id: string;
  title: string;
  author: string;
  // Raw bytes, not Blobs: iPhone Safari loses Blobs stored in IndexedDB
  // ("The object can not be found here"). Old records may still hold a Blob.
  file: ArrayBuffer | Blob;    // the EPUB itself
  cover?: StoredImage | Blob;
  addedAt: number;
  lastOpened?: number;
  cfi?: string;          // reading position
  percent?: number;      // 0..1
  chapterIndex?: number; // spine index at the reading position
  chapterFraction?: number; // how far through that chapter, 0..1
  locations?: string;    // epub.js locations JSON (for % and the slider)
  chapterCount: number;  // readable chapters
  finished?: boolean;    // marked as read from the library
}

export interface StoredImage { type: string; bytes: ArrayBuffer }

export class BookFileLostError extends Error {
  constructor() {
    super("This book's file was lost by an older version of the app. Delete it from the library and add it again.");
    this.name = "BookFileLostError";
  }
}

/** The EPUB's bytes, from either the current or the old (Blob) storage format. */
export async function bookBytes(b: BookRec): Promise<ArrayBuffer> {
  if (b.file instanceof ArrayBuffer) return b.file;
  try {
    return await b.file.arrayBuffer();
  } catch {
    throw new BookFileLostError();
  }
}

export function coverBlob(b: BookRec): Blob | undefined {
  if (!b.cover) return undefined;
  if (b.cover instanceof Blob) return b.cover;
  return new Blob([b.cover.bytes], { type: b.cover.type });
}

export interface ChapterRec {
  bookId: string;
  index: number;   // spine index
  order: number;   // 1-based position among readable chapters
  title: string;
  text: string;
}

export interface SummaryRec {
  bookId: string;
  index: number;   // spine index
  text: string;
  createdAt: number;
}

export interface ChatRec {
  id?: number;
  bookId: string;
  role: "user" | "assistant";
  text: string;
  quote?: string;
  ts: number;
  costUsd?: number;
  model?: string;
  thoughtHarder?: boolean;
  error?: boolean;
  sources?: { id: number; chapterIndex: number; chapterTitle: string; text: string }[]; // the passages it cites
}

export interface SpendRec {
  id?: number;
  ts: number;
  bookId: string;
  bookTitle: string;
  kind: "question" | "summary" | "audio" | "direction"; // audio: inputTokens = characters (Chirp) or text tokens (Gemini), outputTokens = audio tokens
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usd: number;
  estimatedPrice: boolean; // true when the model wasn't in the price table
}

interface Schema extends DBSchema {
  books: { key: string; value: BookRec };
  chapters: { key: [string, number]; value: ChapterRec; indexes: { byBook: string } };
  summaries: { key: [string, number]; value: SummaryRec; indexes: { byBook: string } };
  chats: { key: number; value: ChatRec; indexes: { byBook: string } };
  spend: { key: number; value: SpendRec; indexes: { byTs: number } };
  kv: { key: string; value: unknown };
  audio: { key: string; value: AudioRec; indexes: { byBook: string } };
  directions: { key: string; value: DirectionRec };
}

/** How each sentence of a passage should sound, written by Claude for expressive reading. */
export interface DirectionRec { key: string; bookId: string; sentences: string[]; styles: string[] }

/** A clip of read-aloud audio, kept so replaying a passage costs nothing. */
export interface AudioRec {
  key: string;      // book | voice | text hash
  bookId: string;
  bytes: ArrayBuffer;
  type: string;     // audio/mpeg
  chars: number;
  ts: number;
}

let dbp: Promise<IDBPDatabase<Schema>> | null = null;

export function db() {
  if (!dbp) {
    dbp = openDB<Schema>("reader", 3, {
      upgrade(d, oldVersion) {
        if (oldVersion < 1) {
          d.createObjectStore("books", { keyPath: "id" });
          d.createObjectStore("chapters", { keyPath: ["bookId", "index"] }).createIndex("byBook", "bookId");
          d.createObjectStore("summaries", { keyPath: ["bookId", "index"] }).createIndex("byBook", "bookId");
          d.createObjectStore("chats", { keyPath: "id", autoIncrement: true }).createIndex("byBook", "bookId");
          d.createObjectStore("spend", { keyPath: "id", autoIncrement: true }).createIndex("byTs", "ts");
          d.createObjectStore("kv");
        }
        if (oldVersion < 2) d.createObjectStore("audio", { keyPath: "key" }).createIndex("byBook", "bookId");
        if (oldVersion < 3) d.createObjectStore("directions", { keyPath: "key" });
      },
    });
  }
  return dbp;
}

export async function deleteBook(id: string) {
  const d = await db();
  const tx = d.transaction(["books", "chapters", "summaries", "chats", "audio"], "readwrite");
  await tx.objectStore("books").delete(id);
  for (const store of ["chapters", "summaries", "chats", "audio"] as const) {
    const s = tx.objectStore(store);
    for (const key of await s.index("byBook").getAllKeys(id)) await s.delete(key as never);
  }
  await tx.done;
  // Spending records stay: they are the history of what was spent.
}

/* ---------- settings ---------- */

export interface Settings {
  apiKey: string;
  defaultModel: "haiku" | "sonnet";
  weeklyLimit: number;   // USD
  monthlyLimit: number;  // USD
  askOver: number;       // USD per question
  spoilerSafe: boolean;
  theme: "paper" | "white" | "dark";
  fontSize: number;      // percent
  pageLayout: "auto" | "single" | "double"; // Auto: two pages when the screen is wide enough
  uniformStyle: boolean; // override each book's fonts, sizes and spacing so all books look alike
  ttsKey: string;        // Gemini API key, for reading aloud
  ttsVoice: string;      // a Gemini voice ("Charon"; older "en-US-Chirp3-HD-Charon" names still work)
  ttsRate: number;       // playback speed
  ttsEngine: "chirp" | "gemini"; // "chirp" (the old name) = steady, one calm style; "gemini" = expressive, directed by Claude
  ttsGeminiModel: string;
  lastBackup?: number;
}

export const DEFAULT_SETTINGS: Settings = {
  apiKey: "",
  defaultModel: "haiku",
  weeklyLimit: 0.5,
  monthlyLimit: 2,
  askOver: 0.05,
  spoilerSafe: true,
  theme: "paper",
  fontSize: 100,
  uniformStyle: true,
  ttsKey: "",
  ttsVoice: "Charon",
  ttsRate: 1,
  ttsEngine: "chirp",
  ttsGeminiModel: "gemini-3.8-flash-lite-tts",
  pageLayout: "auto",
};

let cached: Settings | null = null;

export async function getSettings(): Promise<Settings> {
  if (!cached) {
    const stored = (await (await db()).get("kv", "settings")) as Partial<Settings> | undefined;
    cached = { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
  }
  return cached;
}

export async function saveSettings(patch: Partial<Settings>) {
  const next = { ...(await getSettings()), ...patch };
  cached = next;
  await (await db()).put("kv", next, "settings");
  document.documentElement.dataset.theme = next.theme;
  return next;
}
