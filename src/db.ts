import { openDB, type DBSchema, type IDBPDatabase } from "idb";

/** Gemini: Google's voice, made as you listen. Chatterbox: the desktop makes the whole audiobook
 *  (a voice for each character) on rented GPUs. */
export type VoiceEngine = "gemini" | "chatterbox";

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
  desktopAudio?: boolean; // read aloud with the audiobook the desktop makes, not Google's voice
  voiceEngine?: VoiceEngine; // this book's voice, if not the one set in Settings
}

/** Where the voice was last in a book: section, paragraph, piece of it, seconds into that piece,
 *  and when. Kept in "kv" as `listen|<book id>`, apart from the book (whose record holds the file). */
export interface ListenAt { section: number; block: number; i: number; t: number; at: number }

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

/** Who is in each part of a chapter (parts cut at paragraph ends; [end] is where one ends in the chapter's text). */
export interface PartPeople { end: number; people: { name: string; aliases: string[]; now: string; did: string }[]; failed?: boolean /* read again next time */ }
export interface PeopleRec { bookId: string; index: number; parts: PartPeople[]; createdAt: number }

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
  kind: "question" | "summary" | "audio" | "direction" | "people"; // audio: inputTokens = characters (Chirp) or text tokens (Gemini), outputTokens = audio tokens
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
  people: { key: [string, number]; value: PeopleRec; indexes: { byBook: string } };
  chats: { key: number; value: ChatRec; indexes: { byBook: string } };
  spend: { key: number; value: SpendRec; indexes: { byTs: number } };
  kv: { key: string; value: unknown };
  audio: { key: string; value: AudioRec; indexes: { byBook: string } };
  directions: { key: string; value: DirectionRec };
}

/** How each stretch of a passage should sound, for expressive reading. */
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
    dbp = openDB<Schema>("reader", 4, {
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
        if (oldVersion < 4) d.createObjectStore("people", { keyPath: ["bookId", "index"] }).createIndex("byBook", "bookId");
      },
    });
  }
  return dbp;
}

export async function deleteBook(id: string) {
  const d = await db();
  const tx = d.transaction(["books", "chapters", "summaries", "chats", "audio", "people"], "readwrite");
  await tx.objectStore("books").delete(id);
  for (const store of ["chapters", "summaries", "chats", "audio", "people"] as const) {
    const s = tx.objectStore(store);
    for (const key of await s.index("byBook").getAllKeys(id)) await s.delete(key as never);
  }
  await tx.done;
  await d.delete("kv", `cast|${id}`); // the characters' voices for this book
  await d.delete("kv", `listen|${id}`); // where the voice was
  // Spending records stay: they are the history of what was spent.
}

/* ---------- settings ---------- */

export interface Settings {
  geminiKey: string;     // Google Gemini API key: answers, summaries and reading aloud
  defaultModel: "lite" | "flash" | "hydrogen" | "neon";
  spoilerSafe: boolean;
  theme: "paper" | "white" | "dark";
  fontSize: number;      // percent
  pageLayout: "auto" | "single" | "double"; // Auto: two pages when the screen is wide enough
  uniformStyle: boolean; // override each book's fonts, sizes and spacing so all books look alike
  ttsVoice: string;      // a Gemini voice ("Charon"; older "en-US-Chirp3-HD-Charon" names still work)
  ttsRate: number;       // playback speed
  ttsEngine: "chirp" | "gemini"; // "chirp" (the old name) = steady, one calm style; "gemini" = expressive, with tone marks
  ttsGeminiModel: string;
  voiceEngine: VoiceEngine; // what reads aloud, unless a book says otherwise
  desktopUrl: string;    // the reader's desktop audiobook maker (its Tailscale https address)
  desktopToken: string;  // its code, from the desktop's config.json; stays on this phone
  lastBackup?: number;
}

export const DEFAULT_SETTINGS: Settings = {
  geminiKey: "",
  defaultModel: "lite",
  spoilerSafe: true,
  theme: "paper",
  fontSize: 100,
  uniformStyle: true,
  ttsVoice: "Charon",
  ttsRate: 1,
  ttsEngine: "chirp",
  ttsGeminiModel: "gemini-3.8-flash-lite-tts",
  pageLayout: "auto",
  voiceEngine: "gemini",
  desktopUrl: "",
  desktopToken: "",
};

let cached: Settings | null = null;

export async function getSettings(): Promise<Settings> {
  if (!cached) {
    const stored = (await (await db()).get("kv", "settings")) as (Partial<Settings> & { apiKey?: string; ttsKey?: string; defaultModel?: string }) | undefined;
    const { apiKey, ttsKey, ...rest } = stored ?? {};
    cached = { ...DEFAULT_SETTINGS, ...rest } as Settings;
    // Older versions used Claude (Anthropic key) plus a separate read-aloud key; now one Gemini key does both.
    if (!cached.geminiKey && ttsKey?.startsWith("AIza")) cached.geminiKey = ttsKey;
    if (!["lite", "flash", "hydrogen", "neon"].includes(cached.defaultModel)) cached.defaultModel = (rest.defaultModel as string) === "sonnet" ? "flash" : "lite";
    // forget the Anthropic key: it's no longer used
    if (apiKey !== undefined || ttsKey !== undefined) await (await db()).put("kv", cached, "settings");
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
