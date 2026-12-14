import ePub, { type Rendition } from "epubjs";
import { bookBytes, coverBlob, db, getSettings, saveSettings, type BookRec, type PeopleRec } from "../db";
import { discoverPeople, discovering, loadPeople, peopleAt, peopleAuto, peopleProgress, peopleStopped } from "../people";
import { openPeople } from "./people";
import { formatUsd, totals } from "../cost";
import { log } from "../log";
import { getChapters } from "../epub";
import { ensureSummaries, type Position } from "../ai";
import { createChat } from "./chat";
import { createSearchPanel } from "./search-panel";
import { flash, locate, openPeek } from "./peek";
import { bestQuote } from "../cite";
import { AMBIENCES, playAmbience, resumeAmbience, setAmbienceVolume, stopAmbience } from "../ambience";
import { takePendingJump, setPendingJump, type Hit } from "../search";
import { sanitizeBookDoc } from "../sanitize";
import { installTouchSelect } from "../touch-select";
import { currentHinge, watchHinge } from "../fold";
import { h, icon, toast } from "../ui";
import { lookFirstView, setUniform, styleBook } from "../book-look";
import { haptic } from "../haptic";
import { lookup, phrase, prefetchDictionary, type Entry } from "../dictionary";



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

  /* The chapter you're in, by the book's own contents list: the last entry that starts at or
     before the top of the page. Section files don't line up with chapters (one chapter can be
     split over several files, or several chapters share one), so the stored per-file titles
     can name the wrong chapter. */
  interface TocEntry { label: string; spine: number; frag: string; order: number }
  const tocEntries: TocEntry[] = [];
  {
    const walk = (items: { href: string; label: string; subitems?: unknown[] }[]) => {
      for (const t of items) {
        const [file, frag = ""] = t.href.split("#");
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sec = (book.spine as any).get(file) ?? (book.spine as any).get(decodeURIComponent(file));
        if (sec && t.label?.trim()) tocEntries.push({ label: t.label.trim(), spine: sec.index, frag, order: tocEntries.length });
        if (t.subitems?.length) walk(t.subitems as never);
      }
    };
    try { walk(((await book.loaded.navigation).toc ?? []) as never); } catch { /* no contents list */ }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const CFI = (ePub as any).CFI;
  function chapterTitleAt(spineIndex: number, pageEndCfi?: string): string | undefined {
    const before = tocEntries.filter((t) => t.spine <= spineIndex);
    if (!before.length) return chapterFor(spineIndex)?.title;
    const at = Math.max(...before.map((t) => t.spine));
    const here = before.filter((t) => t.spine === at);
    if (at < spineIndex || here.length === 1 || !pageEndCfi || !CFI) {
      // the chapter began in an earlier file (take its last entry), or there's only one choice
      return (at < spineIndex ? here[here.length - 1] : here[0]).label;
    }
    // several chapters in this file: the last one whose heading is on this page or before it
    type Loaded = { sectionIndex: number; document: Document; cfiFromNode(n: Node): string };
    const doc = (rendition.getContents() as unknown as Loaded[]).find((c) => c.sectionIndex === at);
    let pick = here[0];
    for (const t of here) {
      const el = t.frag ? doc?.document.getElementById(t.frag) : null;
      if (!t.frag) continue;
      if (!el || !doc) break;
      try {
        if (new CFI().compare(doc.cfiFromNode(el), pageEndCfi) <= 0) pick = t; else break;
      } catch { break; }
    }
    return pick.label;
  }

  const pos: Position = { chapterIndex: bookRec.chapterIndex ?? chapters[0]?.index ?? 0, fraction: bookRec.chapterFraction ?? 0 };
  const chapterFor = (spineIndex: number) => chapters.filter((c) => c.index <= spineIndex).pop();

  /* ---------- layout ---------- */
  const titleEl = h("div", { class: "reader-title" });
  const viewer = h("div", { class: "viewer" });
  const spine = h("div", { class: "spine", "aria-hidden": "true" });
  // Strips down the left and right edges: tap or swipe there to turn the page.
  const edgeLeft = h("div", { class: "turn-edge left", role: "button", "aria-label": "Previous page" }, h("span"));
  const edgeRight = h("div", { class: "turn-edge right", role: "button", "aria-label": "Next page" }, h("span"));
  const selLayer = h("div", { class: "sel-layer", "aria-hidden": "true" });
  const stage = h("div", { class: "stage" }, viewer, selLayer, spine, edgeLeft, edgeRight);
  const slider = h("input", { type: "range", min: 0, max: 1000, value: 0, disabled: true, "aria-label": "Position in book", class: "slider" }) as HTMLInputElement;
  const posLabel = h("span", { class: "muted small pos-label" }, "");
  const selBar = h("div", { class: "sel-bar", hidden: true });
  const popover = h("div", { class: "popover", hidden: true });

  let startImmersive = false;
  try { startImmersive = localStorage.getItem("reader.immersive") === "1"; } catch { /* private mode */ }
  const shell = h("div", { class: `reader${startImmersive ? " immersive" : ""}` });
  /* ---------- characters: read for as you go (from the start), shown only up to where you are ---------- */
  let peopleRecs = new Map<number, PeopleRec>();
  // who each one is so far is written only when asked for (Who's this, or the character list), not ahead
  const reloadPeople = async () => { peopleRecs = await loadPeople(bookId); };
  void reloadPeople();
  if (peopleAuto() && settings.geminiKey)
    void discoverPeople(bookRec, chapters, () => void reloadPeople()).catch((e) => log("warn", "characters:", e));
  const showPeople = (only?: string[]) =>
    openPeople(root, { book: bookRec, chapters, recs: () => peopleRecs, pos, bookId, hasKey: !!settings.geminiKey, only });

  const chat = await createChat({
    book: bookRec,
    chapters,
    getPos: () => pos,
    getPageText: () => {
      // from where the page starts to where it ends, in the chapter on screen
      try {
        const loc = rendition.currentLocation() as unknown as { start?: { cfi: string }; end?: { cfi: string } };
        const contents = (rendition.getContents() as unknown as { range(cfi: string): Range; document: Document }[])[0];
        if (!loc?.start || !loc.end || !contents) return;
        const a = contents.range(loc.start.cfi), b = contents.range(loc.end.cfi);
        const r = contents.document.createRange();
        r.setStart(a.startContainer, a.startOffset);
        r.setEnd(b.endContainer, b.endOffset);
        return r.toString().replace(/[ \t]+/g, " ").trim() || undefined;
      } catch { return undefined; }
    },
    onOpenChange: (open) => { shell.classList.toggle("chat-open", open); if (open) search.close(); },
    // A cited passage opens where it is in the book, in the same temporary view as search results.
    onCite: (src, claim) => {
      // mark the sentence of the passage the claim rests on, found near where the passage starts
      const term = bestQuote(src.text, claim);
      const near = src.text.replace(/\s+/g, " ").trim().split(" ").slice(0, 8).join(" ");
      chat.close();
      peekAt({ bookId, bookTitle: bookRec.title, chapterIndex: src.chapterIndex, chapterTitle: src.chapterTitle, chapterOrder: 0, n: 0, before: "", match: term, after: "", ahead: false }, term, "Source", near);
    },
  });

  const askBtn = h("button", { class: "btn primary ask-btn", "aria-label": "Ask about the book", onclick: () => { if (!chat.justDragged()) chat.open(); } }, icon("ai", 24));
  askBtn.addEventListener("pointerdown", (e) => chat.dragOpen(e));
  const askTab = h("button", { class: "ask-tab", "aria-label": "Ask about the book", onclick: () => { if (!chat.justDragged()) chat.open(); } },
    icon("ai", 24));
  askTab.addEventListener("pointerdown", (e) => chat.dragOpen(e));
  const search = createSearchPanel({
    bookId,
    onJump: (hit, term) => peekAt(hit, term),
    onOpenChange: (open) => { shell.classList.toggle("search-open", open); if (open) chat.close(); },
  });
  const closePanels = () => { chat.close(); search.close(); };
  const scrim = h("div", { class: "scrim", onclick: closePanels });
  const aaBtn = h("button", { class: "icon-btn serif aa", "aria-label": "Text size and theme", "aria-expanded": "false", onclick: () => togglePopover("aa") }, "Aa");
  const tocBtn = h("button", { class: "icon-btn", "aria-label": "Contents", "aria-expanded": "false", onclick: () => togglePopover("toc") }, icon("list"));
  const soundBtn = h("button", { class: `icon-btn sound-btn${settings.ambience !== "off" ? " on" : ""}`, "aria-label": "Background sound", "aria-expanded": "false", onclick: () => togglePopover("sound") }, icon("volume"));
  const findBtn = h("button", { class: "icon-btn", "aria-label": "Find in books", onclick: () => (search.isOpen() ? search.close() : search.open()) }, icon("search"));

  shell.append(
    h("header", { class: "bar top" },
      h("a", { class: "icon-btn", href: "#/", "aria-label": "Back to library" }, icon("back", 22)),
      titleEl,
      aaBtn,
      soundBtn,
      findBtn,
      tocBtn,
    ),
    stage,
    h("footer", { class: "bar bottom" },
      h("div", { class: "progress" }, slider, posLabel),
    ),
    askBtn,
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
    // each page is laid out with its look and fonts already in place, so its page count is final
    view: lookFirstView(() => rendition),
  } as never);
  styleBook(rendition, settings.theme, settings.fontSize, settings.uniformStyle);

  /* ---------- your place ---------- */
  // Your place is the first words of the page you last turned to (bookRec.cfi). Only reading moves it:
  // turning a page, the slider, contents, a link, a search hit. The screen changing shape
  // (Duo folded or opened, one page or two, rotation, fonts arriving, the app reopened) lays the book
  // out again and shows the page holding those same words; it never saves the new page's start,
  // which would creep backwards a little every time.
  let movedAt = 0;
  const reading = () => { movedAt = Date.now(); };
  const byReading = () => Date.now() - movedAt < 5000;
  let refitTimer = 0;
  /** After the layout changed: show the kept place again (once things stop moving). */
  function refit() {
    movedAt = 0;
    clearTimeout(refitTimer);
    refitTimer = window.setTimeout(() => {
      if (bookRec.cfi) rendition.display(bookRec.cfi).catch((e) => console.warn("refit failed", e));
    }, 250);
  }

  let reshowTimer = 0;
  /** After the text reflowed in place (a font arrived): if the page showing no longer holds your place, show it. */
  function reshow() {
    clearTimeout(reshowTimer);
    reshowTimer = window.setTimeout(() => {
      if (Date.now() - movedAt < 1000) return reshow(); // a page turn on its way; look after it lands
      const cfi = bookRec.cfi;
      const loc = rendition.currentLocation() as unknown as { start?: { cfi: string }; end?: { cfi: string } } | undefined;
      if (!cfi || !loc?.start?.cfi || !loc.end?.cfi) return;
      const c = new CFI();
      try { if (c.compare(loc.start.cfi, cfi) <= 0 && c.compare(cfi, loc.end.cfi) <= 0) return; } catch { /* odd cfi: show it again */ }
      movedAt = 0;
      rendition.display(cfi).catch((e) => console.warn("reshow failed", e));
    }, 300);
  }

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
    // One page, two pages, or Auto (two when the screen is wide enough, always two in book pose)
    const layout = settings.pageLayout;
    const spread = layout === "single" ? "none" : layout === "double" || hinge ? "always" : "auto";
    const key = `${!!hinge}|${spread}`;
    if (r.settings.gap === gap && shell.dataset.layoutKey === key) return;
    shell.dataset.layoutKey = key;
    r.settings.gap = gap;
    if (r.manager) r.manager.settings.gap = gap;
    r.spread(spread, 600);
    if (r.manager) try { r.resize(); refit(); } catch { /* not shown yet */ }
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
    if (cfi) { reading(); rendition.display(cfi); }
  });

  /* ---------- position tracking ---------- */
  let saveTimer = 0;
  let lastChapterIndex = pos.chapterIndex;

  let saveDue: (() => Promise<void>) | undefined;
  /** Being swiped away: save now, not in a moment. */
  function flushSave() { if (saveDue) { clearTimeout(saveTimer); void saveDue(); } }
  function savePosition(delay: number) {
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(saveDue = async () => {
      saveDue = undefined;
      const cur = (await d.get("books", bookId))!;
      await d.put("books", { ...cur, cfi: bookRec.cfi, percent: bookRec.percent, chapterIndex: bookRec.chapterIndex, chapterFraction: bookRec.chapterFraction, lastOpened: Date.now() });
    }, delay);
  }

  const percentAt = (cfi: string) => (book.locations.length() ? book.locations.percentageFromCfi(cfi) : undefined);
  function updatePercent(cfi: string) {
    const pct = percentAt(cfi);
    if (pct === undefined) return;
    bookRec.percent = pct;
    slider.value = String(Math.round(pct * 1000));
  }

  // Turning the page drops a finished selection (but not one still being dragged across pages).
  rendition.on("relocated", () => {
    const doc = (rendition.getContents() as unknown as { document: Document }[])[0]?.document;
    if (clearSelection && !doc?.documentElement.dataset.selecting) clearSelection();
  });
  let lastLoc: { start: { cfi: string; index: number }; end: { cfi: string; index: number } } | undefined;
  rendition.on("relocated", (loc: {
    start: { cfi: string; index: number; displayed: { page: number; total: number } };
    end: { index: number; displayed: { page: number; total: number } };
  }) => {
    selBar.hidden = true;
    lastLoc = loc as unknown as typeof lastLoc;
    pos.chapterIndex = loc.end.index;
    pos.title = chapterTitleAt(loc.start.index, loc.end.index === loc.start.index ? (loc.end as { cfi?: string }).cfi : undefined);
    pos.fraction = loc.end.displayed.total ? loc.end.displayed.page / loc.end.displayed.total : 0;
    // the slider and % show this page
    const shown = percentAt(loc.start.cfi) ?? bookRec.percent;
    if (shown !== undefined) slider.value = String(Math.round(shown * 1000));
    const moved = byReading();
    if (moved) {
      bookRec.cfi = loc.start.cfi;
      bookRec.chapterIndex = pos.chapterIndex;
      bookRec.chapterFraction = pos.fraction;
      bookRec.percent = shown;
    }
    const ch = chapterFor(loc.start.index);
    titleEl.replaceChildren(
      h("span", { class: "strong" }, bookRec.title),
      pos.title ?? ch?.title ? h("span", { class: "muted" }, ` · ${pos.title ?? ch?.title}`) : "",
    );
    posLabel.dataset.cfi = loc.start.cfi; // tests use it to see the page changed
    // Page id: book section . page within it (pages count from 1), so you can say "went 18.1 → 17.9".
    const pageId = `${loc.start.index + 1}.${loc.start.displayed.page}`;
    posLabel.dataset.page = pageId;
    posLabel.textContent = `p ${pageId}/${loc.start.displayed.total}` + (shown !== undefined ? ` · ${Math.round(shown * 100)}%` : "");
    if (moved) savePosition(300);

    // Moving into a new chapter: quietly summarize the ones finished (Flash-Lite, ~0.2¢ each).
    if (pos.chapterIndex > lastChapterIndex) {
      lastChapterIndex = pos.chapterIndex;
      getSettings().then((s) => {
        if (s.geminiKey) ensureSummaries(bookRec, chapters, pos.chapterIndex).catch((e) => console.warn("summary failed", e));
      });
    }
  });

  /** Run on every page of the book: the ones showing now and every one loaded later. */
  type PageContents = { document: Document; window: Window };
  function onEveryPage(fn: (c: PageContents) => void) {
    rendition.hooks.content.register(fn);
    (rendition.getContents() as unknown as PageContents[]).forEach(fn);
  }

  /* ---------- page turning ---------- */
  const next = () => { reading(); return rendition.next(); };
  const prev = () => { reading(); return rendition.prev(); };
  rendition.on("linkClicked", reading);

  // Full-page reading: a tap in the middle hides the title and progress bars;
  // a tap at the very top or bottom of the page brings them back.
  const setImmersive = (on: boolean) => {
    if (shell.classList.contains("immersive") === on) return;
    shell.classList.toggle("immersive", on);
    try { localStorage.setItem("reader.immersive", on ? "1" : ""); } catch { /* private mode */ }
  };

  // Taps: left third back, right third forward, middle shows/hides the bars, and closes overlays.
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
    const y = (frame?.getBoundingClientRect().top ?? 0) + e.clientY;
    const vr = viewer.getBoundingClientRect();
    const relY = (y - vr.top) / vr.height;
    const immersive = shell.classList.contains("immersive");
    if (immersive && (relY < 0.12 || relY > 0.88)) setImmersive(false);
    else if (rel < 0.3) prev();
    else if (rel > 0.7) next();
    else setImmersive(!immersive);
  });
  // The margins above and below the text (where the bars sit) are outside the book's page:
  // a tap there brings the bars back.
  stage.addEventListener("click", (e) => {
    if (e.target !== stage || !shell.classList.contains("immersive")) return;
    const vr = viewer.getBoundingClientRect();
    if (e.clientY < vr.top || e.clientY > vr.bottom) setImmersive(false);
  });

  // The book's font arrives a moment after a chapter is laid out and changes how many pages it
  // takes; the reader didn't measure again, so the last pages of a chapter were cut off (and going
  // back from the next chapter landed a couple of pages short of its end). Measure again when fonts load.
  onEveryPage((contents) => {
    const c = contents as unknown as { document: Document; expand(): void };
    const fonts = c.document.fonts;
    if (!fonts) return;
    // The text moved, so the page showing may no longer hold your place (on a cold start the font
    // comes after the page is drawn, and you saw a page you'd already read). Show your place again.
    const again = () => { try { c.expand(); } catch { /* page gone */ } reshow(); };
    fonts.ready.then(again);
    fonts.addEventListener("loadingdone", again);
    // the font's stylesheet coming late (slow network) moves the text too
    c.document.addEventListener("load", (e) => { if ((e.target as Element)?.tagName === "LINK") again(); }, true);
  });

  // Swipes inside the page
  onEveryPage((contents) => {
    let x0 = 0, y0 = 0;
    contents.document.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    contents.document.addEventListener("touchend", (e) => {
      if (contents.document.documentElement.dataset.selecting) return; // finishing a word selection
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
  // Selection tint, drawn over the page in the app (not inside the book, whose styling could shift it).
  function drawSelection(rects: DOMRect[], frame: HTMLElement | null, lens?: DOMRect) {
    selLayer.replaceChildren();
    selLayer.style.clipPath = "";
    if (!frame || !rects.length) return;
    const f = frame.getBoundingClientRect(), st = stage.getBoundingClientRect();
    // the magnifier is inside the page, under this layer: cut its shape out so the selection doesn't cover it
    if (lens) {
      const x = f.left + lens.left - st.left, y = f.top + lens.top - st.top, w = lens.width, hh = lens.height, r = hh / 2;
      selLayer.style.clipPath = `path(evenodd, "M-9999 -9999H99999V99999H-9999Z M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + hh}H${x + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z")`;
    }
    for (const r of rects) {
      const box = document.createElement("div");
      box.style.cssText = `left:${f.left + r.left - st.left}px;top:${f.top + r.top - st.top}px;width:${r.width}px;height:${r.height}px`;
      selLayer.appendChild(box);
    }
  }
  let clearSelection: (() => void) | null = null;

  // Put the bar just above the selected text, or below it if there's no room, never over it.
  function placeSelBar(rect: DOMRect | undefined, frame: HTMLElement | null) {
    const st = stage.getBoundingClientRect();
    const v = viewer.getBoundingClientRect();
    const barH = selBar.offsetHeight || 52, barW = selBar.offsetWidth || 300;
    let top: number, cx: number;
    if (!rect || !frame) {
      top = st.bottom - barH - 12;
      cx = st.left + st.width / 2;
    } else {
      const f = frame.getBoundingClientRect();
      const sTop = f.top + rect.top, sBottom = f.top + rect.bottom;
      cx = Math.min(Math.max(f.left + rect.left + rect.width / 2, v.left), v.right);
      if (sTop - barH - 12 >= st.top) top = sTop - barH - 12;
      else if (sBottom + barH + 12 <= st.bottom) top = sBottom + 12;
      else top = st.top + 8; // selection fills the page: top of the page
    }
    const half = barW / 2 + 8;
    cx = Math.min(Math.max(cx, half), innerWidth - half);
    Object.assign(selBar.style, { top: `${top}px`, bottom: "auto", left: `${cx}px` });
  }

  /** Held text that could be someone's name: a few words, each starting with a capital. */
  const looksLikeName = (t: string) => {
    const w = t.trim().replace(/[’']s$/, "").replace(/[.,;:!?”"’)]+$/, "").split(/\s+/);
    return w.length <= 4 && t.length <= 40 && w.every((x) => /^[“"(]?\p{Lu}/u.test(x));
  };
  /** Why a held name has no character entry yet. */
  const whyNoEntry = (t: string) => {
    if (!settings.geminiKey) return "Add your Gemini key in Settings to look up characters.";
    const p = peopleProgress(bookId);
    const readToHere = !chapters.some((c) => c.index <= pos.chapterIndex && !peopleRecs.has(c.index));
    if (!readToHere && discovering(bookId)) return `Still reading the book for characters (${Math.floor((p ?? 0) * 100)}%). Try again in a bit.`;
    const stopped = peopleStopped(bookId);
    if (!readToHere && stopped) return `Reading the book for characters paused: ${stopped}. Opening the book again tries again.`;
    if (!readToHere) return "The book hasn't been read for characters up to here yet. Opening it again starts that.";
    return `No one called “${t.trim()}” met before this page. Someone just introduced shows a page or two later.`;
  };

  function showSelBar(text: string, clearSel: () => void, rect?: DOMRect, frame?: HTMLElement | null) {
    const clear = () => { clearSel(); selBar.hidden = true; clearSelection = null; };
    clearSelection = clear;
    const btn = (label: string | (string | Node)[], onclick: () => void, cls = "sel-btn", name?: string) =>
      h("button", { class: cls, onclick, ...(name ? { "aria-label": name } : {}) }, ...(Array.isArray(label) ? label : [label]));
    // a highlighted name of someone met so far: their entry
    const named = peopleAt(chapters, peopleRecs, pos).find(text);
    // one word: its dictionary meaning, shown with the buttons as soon as it's found
    const ask = ++selAsk;
    let entry: Entry | null = null;
    const defBlock = () => {
      if (!entry) return "";
      const byPos = new Map<string, string[]>();
      for (const s of entry.senses) byPos.set(s.pos, [...(byPos.get(s.pos) ?? []), s.def]);
      return h("div", { class: "sel-def", "data-word": entry.word },
        h("div", { class: "sel-def-head" }, h("b", { class: "sel-def-word" }, entry.word), entry.ipa ? h("span", { class: "sel-def-ipa" }, entry.ipa) : ""),
        ...[...byPos].map(([pos, defs]) => h("div", { class: "sel-def-pos" },
          h("i", {}, pos),
          defs.length === 1 ? h("p", {}, defs[0]) : h("ol", {}, ...defs.map((d) => h("li", {}, d))))),
      );
    };
    const main = () => selBar.replaceChildren(
      defBlock(),
      btn([icon("ai", 20)], () => { clear(); chat.open(text); }, "sel-btn strong sel-ai", "Ask about this"),
      named.length ? btn([icon("voices", 16), named.length === 1 ? "Who’s this" : "Who’s this ›"], () => { clear(); showPeople(named.map((p) => p.name)); }, "sel-btn", "Character")
        // a held name with no entry: the button shows, greyed, and a tap says why
        : looksLikeName(text) ? btn([icon("voices", 16), "Who’s this"], () => toast(whyNoEntry(text), 5000), "sel-btn off", "Character (no entry yet)") : "",
      btn([icon("search", 16), "Find ›"], findMenu),
      btn("Copy", async () => { await navigator.clipboard?.writeText(text).catch(() => {}); clear(); toast("Copied"); }),
    );
    // Find opens a second level, like the iPhone's own menus
    const findMenu = () => selBar.replaceChildren(
      btn([icon("back", 16)], main),
      btn("This book", () => { clear(); search.open(text, "book"); }),
      btn("All books", () => { clear(); search.open(text, "all"); }),
    );
    selBar.classList.remove("with-def");
    main();
    selBar.hidden = false;
    placeSelBar(rect, frame ?? null);
    if (phrase(text)) void lookup(text).then((e) => {
      if (!e || ask !== selAsk || selBar.hidden) return;
      entry = e;
      selBar.classList.add("with-def");
      main();
      placeSelBar(rect, frame ?? null);
    });
  }
  let selAsk = 0;
  setTimeout(() => void prefetchDictionary(), 8000);

  // Touch screens: our own press-and-hold selection (no iPhone Copy/Look Up menu).
  onEveryPage((contents) =>
    installTouchSelect(contents.document, {
      draw: (rects, lens) => drawSelection(rects, contents.window.frameElement as HTMLElement | null, lens),
      onSelect: (text, clear, rect) => showSelBar(text, clear, rect, contents.window.frameElement as HTMLElement | null),
      onClear: () => { selBar.hidden = true; },
      onStart: haptic,
      edge: {
        at(clientX) {
          const frame = contents.window.frameElement as HTMLElement | null;
          const x = (frame?.getBoundingClientRect().left ?? 0) + clientX;
          const v = viewer.getBoundingClientRect();
          return x > v.right - 36 ? 1 : x < v.left + 36 ? -1 : 0;
        },
        // only within this chapter: a selection can't span two chapter files
        turn(dir) {
          const loc = rendition.currentLocation() as unknown as { start: { displayed: { page: number } }; end: { displayed: { page: number; total: number } } };
          if (dir > 0 && loc.end.displayed.page >= loc.end.displayed.total) return false;
          if (dir < 0 && loc.start.displayed.page <= 1) return false;
          (dir > 0 ? next : prev)();
          return true;
        },
      },
    }));

  // Mouse and trackpad: the browser's own selection.
  rendition.on("selected", (_cfi: string, contents: { window: Window }) => {
    const text = contents.window.getSelection()?.toString().trim() ?? "";
    if (text.length < 2) return;
    const r = contents.window.getSelection()?.getRangeAt(0).getBoundingClientRect();
    showSelBar(text, () => contents.window.getSelection()?.removeAllRanges(), r, contents.window.frameElement as HTMLElement | null);
  });

  /* ---------- Aa and contents ---------- */
  function closePopover() {
    popover.hidden = true;
    aaBtn.setAttribute("aria-expanded", "false");
    tocBtn.setAttribute("aria-expanded", "false");
    soundBtn.setAttribute("aria-expanded", "false");
  }

  function togglePopover(kind: "aa" | "toc" | "sound") {
    if (!popover.hidden && popover.dataset.kind === kind) return closePopover();
    popover.dataset.kind = kind;
    aaBtn.setAttribute("aria-expanded", String(kind === "aa"));
    tocBtn.setAttribute("aria-expanded", String(kind === "toc"));
    soundBtn.setAttribute("aria-expanded", String(kind === "sound"));
    if (kind === "sound") {
      popover.replaceChildren(
        h("div", { class: "pop-sound" },
          h("span", { class: "pop-title" }, "Background sound"),
          h("div", { class: "sound-picks", role: "group", "aria-label": "Background sound" },
            AMBIENCES.map(([v, label]) =>
              h("button", {
                class: "sound-pick",
                "aria-pressed": String(settings.ambience === v),
                onclick: async (e: Event) => {
                  settings.ambience = v;
                  const group = (e.currentTarget as HTMLElement).parentElement!;
                  group.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
                  playAmbience(v, settings.ambienceVolume);
                  soundBtn.classList.toggle("on", v !== "off");
                  await saveSettings({ ambience: v });
                },
              }, label)),
          ),
          h("label", { class: "sound-volume" },
            icon("volume", 18),
            h("input", {
              type: "range", min: 0, max: 100, value: Math.round(settings.ambienceVolume * 100), "aria-label": "Sound volume",
              oninput: (e: Event) => { settings.ambienceVolume = Number((e.target as HTMLInputElement).value) / 100; setAmbienceVolume(settings.ambienceVolume); },
              onchange: () => void saveSettings({ ambienceVolume: settings.ambienceVolume }),
            }),
          ),
        )
      );
    } else if (kind === "aa") {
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
        h("div", { class: "pop-row" },
          h("span", {}, "Pages"),
          h("div", { class: "segmented", role: "group", "aria-label": "Page layout" },
            ([["auto", "Auto"], ["single", "One"], ["double", "Two"]] as const).map(([v, label]) =>
              h("button", {
                "aria-pressed": String(settings.pageLayout === v),
                onclick: async (e: Event) => {
                  settings.pageLayout = v;
                  const group = (e.currentTarget as HTMLElement).parentElement!;
                  group.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.currentTarget)));
                  applyHinge();
                  await saveSettings({ pageLayout: v });
                },
              }, label)),
          ),
        ),
        h("div", { class: "pop-row" },
          h("div", {}, h("div", {}, "Book’s own fonts"), h("div", { class: "muted small" }, "Off: every book looks the same")),
          h("button", {
            class: "switch", role: "switch", "aria-label": "Use the book’s own fonts and sizes",
            "aria-checked": String(!settings.uniformStyle),
            onclick: async (e: Event) => {
              settings.uniformStyle = !settings.uniformStyle;
              (e.currentTarget as HTMLElement).setAttribute("aria-checked", String(!settings.uniformStyle));
              setUniform(rendition, settings.uniformStyle);
              await saveSettings({ uniformStyle: settings.uniformStyle });
            },
          }, h("span")),
        ),
      );
    } else {
      popover.replaceChildren(
        h("button", { class: "btn small toc-people", onclick: () => { closePopover(); showPeople(); } }, icon("voices", 16), "Characters"),
        h("div", { class: "toc" },
          tocEntries.length
            // the book's own contents list, so chapters sharing a file each get a line
            ? tocEntries.map((t) =>
              h("button", {
                class: `toc-item${t.label === pos.title ? " current" : ""}`,
                onclick: () => { closePopover(); reading(); rendition.display(book.spine.get(t.spine).href + (t.frag ? `#${t.frag}` : "")); },
              }, t.label))
            : chapters.map((c) =>
              h("button", {
                class: `toc-item${c.index === chapterFor(pos.chapterIndex)?.index ? " current" : ""}`,
                onclick: () => { closePopover(); reading(); rendition.display(book.spine.get(c.index).href); },
              }, c.title)),
        ),
      );
    }
    popover.hidden = false;
  }

  /* ---------- search results: go to the place, highlight it briefly ---------- */
  async function jumpTo(hit: Pick<Hit, "bookId" | "chapterIndex" | "n">, term: string, knownCfi?: string) {
    if (hit.bookId !== bookId) {
      setPendingJump({ bookId: hit.bookId, chapterIndex: hit.chapterIndex, n: hit.n, term });
      location.hash = `#/book/${encodeURIComponent(hit.bookId)}`;
      return;
    }
    const { cfi, href } = knownCfi ? { cfi: knownCfi, href: "" } : await locate(book, hit.chapterIndex, hit.n, term);
    reading();
    await rendition.display(cfi ?? href);
    if (cfi && !knownCfi) flash(rendition, cfi);
  }

  // Tapping a Find result opens a temporary copy of the book there; your place stays put.
  async function peekAt(hit: Hit, term: string, kind?: "Search result" | "Source", near?: string) {
    shell.classList.add("peeking");
    await openPeek({
      host: shell,
      hit,
      term,
      theme: (await getSettings()).theme,
      fontSize: (await getSettings()).fontSize,
      uniform: (await getSettings()).uniformStyle,
      sameBook: hit.bookId === bookId,
      kind,
      near,
      onReadHere: (cfi) => jumpTo(hit, term, hit.bookId === bookId ? cfi : undefined),
      onClose: () => shell.classList.remove("peeking"),
    }).catch((e) => { console.error("peek failed", e); shell.classList.remove("peeking"); });
  }
  const pending = takePendingJump(bookId);
  if (pending) jumpTo({ bookId, chapterIndex: pending.chapterIndex, n: pending.n }, pending.term).catch(console.warn);

  /* ---------- keep the page fitted ---------- */
  // only a real change of size: the watcher also calls once when it starts, and showing the kept place
  // again then undid a page turned in that moment (a quick tap back landed on the page just left)
  let stageSize = "";
  const ro = new ResizeObserver(([e]) => {
    const size = `${Math.round(e.contentRect.width)}x${Math.round(e.contentRect.height)}`;
    const first = !stageSize;
    if (size === stageSize) return;
    stageSize = size;
    if (first) return;
    (rendition as unknown as { resize(): void }).resize();
    refit();
  });
  ro.observe(stage);

  /* ---------- coming back to the app ---------- */
  // iPhone may throw away the page's contents while the app sits in the background; coming back
  // then showed a blank page. Check on return and draw the page again where the reader was.
  let hiddenAt = 0;
  async function redraw() {
    movedAt = 0;
    const cfi = bookRec.cfi;
    try { (rendition as unknown as { clear?(): void }).clear?.(); } catch { /* nothing shown */ }
    await rendition.display(cfi || undefined).catch((e) => console.warn("redraw failed", e));
  }
  function pageIsBlank() {
    const frame = viewer.querySelector("iframe");
    const body = frame?.contentDocument?.body;
    return !frame || !body || !(body.textContent ?? "").trim() || frame.clientWidth === 0;
  }
  const onVisibility = () => {
    if (document.visibilityState === "hidden") { hiddenAt = Date.now(); flushSave(); return; }
    // blank: draw it again; away a while: redraw anyway, it's cheap and safe
    if (pageIsBlank() || Date.now() - hiddenAt > 60_000) void redraw();
  };
  const onPageShow = (e: PageTransitionEvent) => { if (e.persisted || pageIsBlank()) void redraw(); };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onPageShow);
  // the sound chosen last time, from the first touch here (browsers start sound only from one), and on coming back
  const startSound = () => { if (settings.ambience !== "off") playAmbience(settings.ambience, settings.ambienceVolume); };
  shell.addEventListener("pointerdown", startSound, { once: true, capture: true });
  rendition.hooks.content.register((c: { document: Document }) => c.document.addEventListener("pointerdown", startSound, { once: true }));
  const onSoundBack = () => { if (document.visibilityState === "visible") resumeAmbience(); };
  document.addEventListener("visibilitychange", onSoundBack);

  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onPageShow);
    document.removeEventListener("visibilitychange", onSoundBack);
    stopAmbience();
    window.removeEventListener("keydown", onKey);
    stopHinge();
    ro.disconnect();
    clearTimeout(refitTimer);
    flushSave();
    book.destroy();
  };
}
