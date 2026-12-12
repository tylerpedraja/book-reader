import { bookBytes, coverBlob, db, saveSettings, getSettings } from "./db";

async function blobToB64(b: Blob | ArrayBuffer) {
  const bytes = new Uint8Array(b instanceof ArrayBuffer ? b : await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64ToBytes(s: string): ArrayBuffer {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

/** Everything except the API keys and saved read-aloud audio, as one JSON file. */
export async function makeBackup(): Promise<File> {
  const d = await db();
  const books = await Promise.all(
    (await d.getAll("books")).map(async (b) => {
      const c = coverBlob(b);
      return {
        ...b,
        file: await blobToB64(await bookBytes(b)),
        cover: c ? { type: c.type, data: await blobToB64(c) } : undefined,
      };
    }),
  );
  const { geminiKey: _omit, desktopToken: _omit2, ...settings } = await getSettings();
  const data = {
    app: "reader",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings,
    books,
    chapters: await d.getAll("chapters"),
    summaries: await d.getAll("summaries"),
    people: await d.getAll("people"),
    chats: await d.getAll("chats"),
    spend: await d.getAll("spend"),
  };
  const name = `reader-backup-${new Date().toISOString().slice(0, 10)}.json`;
  return new File([JSON.stringify(data)], name, { type: "application/json" });
}

export async function shareOrDownload(file: File) {
  const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title: file.name });
      return;
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
    }
  }
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement("a"), { href: url, download: file.name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function restoreBackup(file: File) {
  const data = JSON.parse(await file.text());
  if (data?.app !== "reader") throw new Error("That file isn't a Reader backup.");
  const d = await db();
  const tx = d.transaction(["books", "chapters", "summaries", "chats", "spend", "people"], "readwrite");
  for (const b of data.books ?? []) {
    await tx.objectStore("books").put({
      ...b,
      file: b64ToBytes(b.file),
      cover: b.cover ? { type: b.cover.type, bytes: b64ToBytes(b.cover.data) } : undefined,
    });
  }
  for (const c of data.chapters ?? []) await tx.objectStore("chapters").put(c);
  for (const s of data.summaries ?? []) await tx.objectStore("summaries").put(s);
  for (const p of data.people ?? []) await tx.objectStore("people").put(p);
  for (const c of data.chats ?? []) await tx.objectStore("chats").put(c);
  for (const s of data.spend ?? []) await tx.objectStore("spend").put(s);
  await tx.done;
  if (data.settings) {
    // keys never come from a backup: keep this phone's
    const { apiKey: _a, ttsKey: _t, geminiKey: _g, desktopToken: _d, ...rest } = data.settings;
    const cur = await getSettings();
    await saveSettings({ ...rest, defaultModel: ["lite", "flash", "hydrogen", "neon"].includes(rest.defaultModel) ? rest.defaultModel : rest.defaultModel === "sonnet" ? "flash" : "lite", geminiKey: cur.geminiKey, desktopToken: cur.desktopToken });
  }
  return (data.books ?? []).length as number;
}
