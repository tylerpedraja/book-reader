import ePub, { type Rendition } from "epubjs";
import { bookBytes, db, getSettings, saveSettings, type BookRec } from "../db";
import { getChapters } from "../epub";
import { ensureSummaries, type Position } from "../ai";
import { createChat } from "./chat";
import { createSearchPanel } from "./search-panel";
import { takePendingJump, setPendingJump, type Hit } from "../search";
import { sanitizeBookDoc } from "../sanitize";
import { currentHinge, watchHinge } from "../fold";
import { h, icon, toast } from "../ui";

const THEMES = {
  paper: { body: { background: "#FBF8F3", color: "#1F1B16" }, a: { color: "#2F5D8A" } },
  white: { body: { background: "#FFFFFF", color: "#1F1B16" }, a: { color: "#2F5D8A" } },
  dark: { body: { background: "#1A1714", color: "#EDE6DA" }, a: { color: "#9CC0E6" } },
};
const FONT_CSS = "https://fonts.googleapis.com/css2?family=Literata:opsz,wght@7..72,400;7..72,600&display=swap";

export async function readerView(root: HTMLElement, bookId: string) {
  const d = await db();
  const rec = await d.get("books", bookId);
  if (!rec) {
    location.hash = "#/";
    return;
  }
  const bookRec: BookRec = rec;
  const chapters = await getChapters(bookId);
  const settings = await getSettings();

  bookRec.lastOpened = Date.now();
  await d.put("books", bookRec);

  const book = ePub(await bookBytes(bookRec));
  await book.ready;
  (book.spine as unknown as { hooks: { content: { register(f: (d: Document) => void): void } } }).hooks.content.register(sanitizeBookDoc);

  const pos: Position = { chapterIndex: bookRec.chapterIndex ?? chapters[0]?.index ?? 0, fraction: bookRec.chapterFraction ?? 0 };
  const chapterFor = (spineIndex: number) => chapters.filter((c) => c.index <= spineIndex).pop();

  /* ---------- layout ---------- */
  const titleEl = h("div", { class: "reader-title" });
  const viewer = h("div", { class: "viewer" });
  const spine = h("div", { class: "spine", "aria-hidden": "true" });
  // Strips down the left and right edges: tap or swipe there to turn the page.
  const edgeLeft = h("div", { class: "turn-edge left", role: "button", "aria-label": "Previous page" }, h("span"));
  const edgeRight = h("div", { class: "turn-edge right", role: "button", "aria-label": "Next page" }, h("span"));
  const stage = h("div", { class: "stage" }, viewer, spine, edgeLeft, edgeRight);
  const slider = h("input", { type: "range", min: 0, max: 1000, value: 0, disabled: true, "aria-label": "Position in book", class: "slider" }) as HTMLInputElement;
  const posLabel = h("span", { class: "muted small pos-label" }, "");
  const selBar = h("div", { class: "sel-bar", hidden: true });
  const popover = h("div", { class: "popover", hidden: true });

  const shell = h("div", { class: "reader" });
  const chat = await createChat({
    book: bookRec,
    chapters,
    getPos: () => pos,
    onOpenChange: (open) => { shell.classList.toggle("chat-open", open); if (open) search.close(); },
  });

  const askTab = h("button", { class: "ask-tab", "aria-label": "Slide out the chat", onclick: () => chat.open() },
    icon("chat", 18), h("span", {}, "Ask"));
  const search = createSearchPanel({
    bookId,
    onJump: (hit, term) => jumpTo(hit, term),
    onOpenChange: (open) => { shell.classList.toggle("search-open", open); if (open) chat.close(); },
  });
  const closePanels = () => { chat.close(); search.close(); };
  const scrim = h("div", { class: "scrim", onclick: closePanels });
  const aaBtn = h("button", { class: "icon-btn serif aa", "aria-label": "Text size and theme", "aria-expanded": "false", onclick: () => togglePopover("aa") }, "Aa");
  const tocBtn = h("button", { class: "icon-btn", "aria-label": "Contents", "aria-expanded": "false", onclick: () => togglePopover("toc") }, icon("list"));
  const findBtn = h("button", { class: "icon-btn", "aria-label": "Find in books", onclick: () => (search.isOpen() ? search.close() : search.open()) }, icon("search"));

  shell.append(
    h("header", { class: "bar top" },
      h("a", { class: "icon-btn", href: "#/", "aria-label": "Back to library" }, icon("back", 22)),
      titleEl,
      aaBtn,
      findBtn,
      tocBtn,
    ),
    stage,
    h("footer", { class: "bar bottom" },
      h("div", { class: "progress" }, slider, posLabel),
      h("button", { class: "btn primary ask-btn", onclick: () => chat.open() }, icon("chat", 18), "Ask about the book"),
    ),
    selBar,
    popover,
    askTab,
    scrim,
    chat.el,
    search.el,
  );
  root.replaceChildren(shell);

  /* ---------- rendition ---------- */
  const rendition: Rendition = book.renderTo(viewer, {
    width: "100%",
    height: "100%",
    flow: "paginated",
    spread: "auto",
    minSpreadWidth: 600, // two pages side by side when the phone is opened out
    // Needed for taps, swipes and selection on iPhone; the book's own scripts are stripped (sanitize.ts).
    allowScriptedContent: true,
  } as never);
  for (const [name, rules] of Object.entries(THEMES)) rendition.themes.register(name, rules);
  rendition.themes.select(settings.theme);
  rendition.themes.font("Literata, Georgia, serif");
  rendition.themes.fontSize(`${settings.fontSize}%`);
  // App feel inside the page too: no double-tap zoom, no bounce; long-press still selects text.
  rendition.themes.default({
    html: { "touch-action": "manipulation", "overscroll-behavior": "none", "-webkit-text-size-adjust": "100%" },
    body: { "overscroll-behavior": "none" },
    "::selection": { background: "rgba(47, 93, 138, 0.28)" },
  });
  rendition.hooks.content.register((contents: { addStylesheet: (u: string) => void }) => contents.addStylesheet(FONT_CSS));

  /* ---------- book pose: one page each side of the hinge ---------- */
  const SPINE_MARGIN = 28; // text margin either side of the hinge
  function applyHinge() {
    const hinge = currentHinge();
    shell.classList.toggle("book", !!hinge);
    let gap: number | undefined;
    if (hinge) {
      const st = stage.getBoundingClientRect();
      const center = hinge.x + hinge.width / 2;
      // Centre the two-page spread on the hinge so the gap between the pages sits on it.
      const half = Math.max(0, Math.min(center - st.left, st.right - center) - 20);
      Object.assign(viewer.style, { left: `${center - st.left - half}px`, width: `${half * 2}px`, right: "auto" });
      Object.assign(spine.style, { left: `${hinge.x - st.left - SPINE_MARGIN}px`, width: `${hinge.width + SPINE_MARGIN * 2}px` });
      shell.style.setProperty("--hinge-x", `${hinge.x}px`);
      shell.style.setProperty("--right-w", `${innerWidth - hinge.x - hinge.width}px`);
      gap = hinge.width + SPINE_MARGIN * 2;
    } else {
      viewer.style.left = viewer.style.width = viewer.style.right = "";
    }
    const r = rendition as unknown as { settings: { gap?: number }; manager?: { settings: { gap?: number } }; spread(s: string, min?: number): void; resize(): void };
    if (r.settings.gap === gap && shell.dataset.hinge === String(!!hinge)) return;
    shell.dataset.hinge = String(!!hinge);
    r.settings.gap = gap;
    if (r.manager) r.manager.settings.gap = gap;
    r.spread(hinge ? "always" : "auto", 600);
    if (r.manager) try { r.resize(); } catch { /* not shown yet */ }
  }
  applyHinge();
  const stopHinge = watchHinge(() => requestAnimationFrame(applyHinge));

  if (bookRec.locations) book.locations.load(bookRec.locations);
  await rendition.display(bookRec.cfi || undefined);

  const enableSlider = () => {
    slider.disabled = false;
    const loc = rendition.currentLocation() as unknown as { start?: { percentage?: number } };
    if (loc?.start?.percentage !== undefined) slider.value = String(Math.round(loc.start.percentage * 1000));
  };
  if (bookRec.locations) enableSlider();
  else
    // Working out page positions for the whole book takes a few seconds; do it in the background.
    book.locations.generate(1200).then(async () => {
      bookRec.locations = book.locations.save();
      await d.put("books", { ...(await d.get("books", bookId))!, locations: bookRec.locations });
      enableSlider();
      const loc = rendition.currentLocation() as unknown as { start: { cfi: string } };
      if (loc?.start) updatePercent(loc.start.cfi);
    });

  slider.addEventListener("change", () => {
    const cfi = book.locations.cfiFromPercentage(Number(slider.value) / 1000);
    if (cfi) rendition.display(cfi);
  });

  /* ---------- position tracking ---------- */
  let saveTimer = 0;
  let lastChapterIndex = pos.chapterIndex;

  function updatePercent(cfi: string) {
    if (!book.locations.length()) return;
    const pct = book.locations.percentageFromCfi(cfi);
    bookRec.percent = pct;
    slider.value = String(Math.round(pct * 1000));
  }

  rendition.on("relocated", (loc: {
    start: { cfi: string; index: number; displayed: { page: number; total: number } };
    end: { index: number; displayed: { page: number; total: number } };
  }) => {
    selBar.hidden = true;
    pos.chapterIndex = loc.end.index;
    pos.fraction = loc.end.displayed.total ? loc.end.displayed.page / loc.end.displayed.total : 0;
    bookRec.cfi = loc.start.cfi;
    bookRec.chapterIndex = pos.chapterIndex;
    bookRec.chapterFraction = pos.fraction;
    updatePercent(loc.start.cfi);
    const ch = chapterFor(loc.start.index);
    titleEl.replaceChildren(
      h("span", { class: "strong" }, bookRec.title),
      ch ? h("span", { class: "muted" }, ` · ${ch.title}`) : "",
    );
    const { page, total } = loc.start.displayed;
    const endPage = loc.end.index === loc.start.index ? loc.end.displayed.page : page;
    posLabel.textContent = `${bookRec.percent !== undefined ? Math.round(bookRec.percent * 100) + "% · " : ""}${endPage > page ? `pp. ${page}–${endPage}` : `p. ${page}`} of ${total}`;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(async () => {
      const cur = (await d.get("books", bookId))!;
      await d.put("books", { ...cur, cfi: bookRec.cfi, percent: bookRec.percent, chapterIndex: bookRec.chapterIndex, chapterFraction: bookRec.chapterFraction, lastOpened: Date.now() });
    }, 600);

    // Moving into a new chapter: quietly summarize the ones finished (Haiku, ~0.1¢ each).
    if (pos.chapterIndex > lastChapterIndex) {
      lastChapterIndex = pos.chapterIndex;
      getSettings().then((s) => {
        if (s.apiKey) ensureSummaries(bookRec, chapters, pos.chapterIndex).catch((e) => console.warn("summary failed", e));
      });
    }
  });

  /* ---------- page turning ---------- */
  const next = () => rendition.next();
  const prev = () => rendition.prev();

  // Taps: left third back, right third forward, middle closes overlays.
  rendition.on("click", (e: MouseEvent) => {
    const target = e.target as Element | null;
    if (target?.closest?.("a")) return;
    const sel = (e.view as Window | null)?.getSelection?.();
    if (sel && sel.toString().trim()) return;
    if (!popover.hidden) return closePopover();
    if (chat.isOpen() || search.isOpen()) return closePanels();
    const frame = (e.view as Window | null)?.frameElement as HTMLElement | null;
    const x = (frame?.getBoundingClientRect().left ?? 0) + e.clientX;
    const r = stage.getBoundingClientRect();
    const rel = (x - r.left) / r.width;
    if (rel < 0.3) prev();
    else if (rel > 0.7) next();
  });

  // Swipes inside the page
  rendition.hooks.content.register((contents: { document: Document }) => {
    let x0 = 0, y0 = 0;
    contents.document.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    contents.document.addEventListener("touchend", (e) => {
      const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) (dx < 0 ? next : prev)();
    }, { passive: true });
  });

  // Edge strips: tap to turn, or swipe across them.
  for (const [edge, dir] of [[edgeLeft, -1], [edgeRight, 1]] as const) {
    let x0 = 0;
    edge.addEventListener("pointerdown", (e) => { x0 = e.clientX; edge.setPointerCapture(e.pointerId); edge.classList.add("pressed"); });
    edge.addEventListener("pointercancel", () => edge.classList.remove("pressed"));
    edge.addEventListener("pointerup", (e) => {
      edge.classList.remove("pressed");
      if (!popover.hidden) return closePopover();
      const dx = e.clientX - x0;
      if (Math.abs(dx) > 30) (dx < 0 ? next : prev)();
      else (dir < 0 ? prev : next)();
    });
  }

  const onKey = (e: KeyboardEvent) => {
    if ((e.target as Element).closest("input,textarea")) return;
    if (e.key === "ArrowRight") next();
    if (e.key === "ArrowLeft") prev();
    if (e.key === "Escape") { closePanels(); closePopover(); }
  };
  window.addEventListener("keydown", onKey);
  rendition.on("keyup", onKey);

  /* ---------- selection: ask about a passage ---------- */
  rendition.on("selected", (_cfi: string, contents: { window: Window }) => {
    const text = contents.window.getSelection()?.toString().trim() ?? "";
    if (text.length < 2) return;
    const clear = () => { contents.window.getSelection()?.removeAllRanges(); selBar.hidden = true; };
    selBar.replaceChildren(
      h("button", { class: "sel-btn strong", onclick: () => { clear(); chat.open(text); } }, icon("chat", 16), "Ask about this"),
      h("button", { class: "sel-btn", onclick: () => { clear(); chat.askNow("Explain this passage in plain words.", text); } }, "Explain"),
      h("button", { class: "sel-btn", onclick: () => { clear(); search.open(text, "book"); } }, icon("search", 16), "Find in book"),
      h("button", { class: "sel-btn", onclick: () => { clear(); search.open(text, "all"); } }, "All books"),
      h("button", { class: "sel-btn", onclick: async () => { await navigator.clipboard?.writeText(text).catch(() => {}); clear(); toast("Copied"); } }, "Copy"),
    );
    selBar.hidden = false;
  });

  /* ---------- Aa and contents ---------- */
  function closePopover() {
    popover.hidden = true;
    aaBtn.setAttribute("aria-expanded", "false");
    tocBtn.setAttribute("aria-expanded", "false");
  }

  function togglePopover(kind: "aa" | "toc") {
    if (!popover.hidden && popover.dataset.kind === kind) return closePopover();
    popover.dataset.kind = kind;
    aaBtn.setAttribute("aria-expanded", String(kind === "aa"));
    tocBtn.setAttribute("aria-expanded", String(kind === "toc"));
    if (kind === "aa") {
      const setSize = async (delta: number) => {
        const s = await getSettings();
        const size = Math.min(180, Math.max(70, s.fontSize + delta));
        await saveSettings({ fontSize: size });
        rendition.themes.fontSize(`${size}%`);
        sizeLabel.textContent = `${size}%`;
      };
      const sizeLabel = h("span", { class: "muted" }, `${settings.fontSize}%`);
      popover.replaceChildren(
        h("div", { class: "pop-row" },
          h("button", { class: "btn", "aria-label": "Smaller text", onclick: () => setSize(-10) }, h("span", { class: "serif", style: "font-size:14px" }, "A")),
          sizeLabel,
          h("button", { class: "btn", "aria-label": "Larger text", onclick: () => setSize(10) }, h("span", { class: "serif", style: "font-size:22px" }, "A")),
        ),
        h("div", { class: "pop-row" },
          (["paper", "white", "dark"] as const).map((t) =>
            h("button", {
              class: `theme-dot theme-${t}`,
              "aria-label": `${t[0].toUpperCase()}${t.slice(1)} theme`,
              onclick: async () => {
                await saveSettings({ theme: t });
                settings.theme = t;
                rendition.themes.select(t);
              },
            }, "Aa")),
        ),
      );
    } else {
      popover.replaceChildren(
        h("div", { class: "toc" },
          chapters.map((c) =>
            h("button", {
              class: `toc-item${c.index === chapterFor(pos.chapterIndex)?.index ? " current" : ""}`,
              onclick: () => { closePopover(); rendition.display(book.spine.get(c.index).href); },
            }, h("span", { class: "muted small" }, String(c.order)), c.title)),
        ),
      );
    }
    popover.hidden = false;
  }

  /* ---------- search results: go to the place, highlight it briefly ---------- */
  async function jumpTo(hit: Hit, term: string) {
    if (hit.bookId !== bookId) {
      setPendingJump({ bookId: hit.bookId, chapterIndex: hit.chapterIndex, n: hit.n, term });
      location.hash = `#/book/${encodeURIComponent(hit.bookId)}`;
      return;
    }
    const section = book.spine.get(hit.chapterIndex) as unknown as {
      href: string; load(l: unknown): Promise<unknown>; find(q: string): { cfi: string }[];
    };
    let cfi: string | undefined;
    try {
      await section.load(book.load.bind(book));
      const found = section.find(term);
      cfi = found[Math.min(hit.n, found.length - 1)]?.cfi;
    } catch (e) {
      console.warn("find failed", e);
    }
    await rendition.display(cfi ?? section.href);
    if (cfi) {
      const hl = cfi;
      rendition.annotations.highlight(hl, {}, undefined, "find-hl", { fill: "#F2C94C", "fill-opacity": "0.45" });
      setTimeout(() => rendition.annotations.remove(hl, "highlight"), 4000);
    }
  }
  const pending = takePendingJump(bookId);
  if (pending) jumpTo({ bookId, chapterIndex: pending.chapterIndex, n: pending.n } as Hit, pending.term).catch(console.warn);

  /* ---------- keep the page fitted ---------- */
  const ro = new ResizeObserver(() => (rendition as unknown as { resize(): void }).resize());
  ro.observe(stage);

  return () => {
    window.removeEventListener("keydown", onKey);
    stopHinge();
    ro.disconnect();
    clearTimeout(saveTimer);
    book.destroy();
  };
}
