import ePub, { type Rendition } from "epubjs";
import { bookBytes, coverBlob, db, getSettings, saveSettings, type BookRec, type ListenAt, type PeopleRec, type VoiceEngine } from "../db";
import { discoverPeople, loadPeople, peopleAt, peopleAuto, portraitsFresh, portraitsKept, writePortraits } from "../people";
import { openPeople } from "./people";
import { formatUsd, totals } from "../cost";
import { createNarrator, type Chunk, type Place } from "../narrator";
import { bookProgress, pauseBook, sendBook, startBook, type DesktopBook } from "../desktop";
import { log } from "../log";
import { createDirector } from "../director";
import { blockElements } from "../tts";
import { getChapters } from "../epub";
import { ensureSummaries, type Position } from "../ai";
import { createChat } from "./chat";
import { createSearchPanel } from "./search-panel";
import { openSetup } from "./setup";
import { showProgress } from "./progress";
import { flash, locate, openPeek } from "./peek";
import { takePendingJump, setPendingJump, type Hit } from "../search";
import { sanitizeBookDoc } from "../sanitize";
import { installTouchSelect } from "../touch-select";
import { currentHinge, watchHinge } from "../fold";
import { h, icon, toast } from "../ui";
import { setUniform, styleBook } from "../book-look";
import { haptic } from "../haptic";



export async function readerView(root: HTMLElement, bookId: string) {
  const d = await db();
  const rec = await d.get("books", bookId);
  if (!rec) {
    location.hash = "#/";
    return;
  }
  const bookRec: BookRec = rec;
  let listenAt = (await d.get("kv", `listen|${bookId}`)) as ListenAt | undefined;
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
  // who each one is so far, written ahead (once the book's been read for characters up to here), so a tapped name shows at once
  const freshenPortraits = async () => {
    if (!peopleAuto() || !settings.geminiKey) return;
    if (chapters.some((c) => c.index <= pos.chapterIndex && !peopleRecs.has(c.index))) return;
    const at = peopleAt(chapters, peopleRecs, pos);
    if (!at.people.length || portraitsFresh(await portraitsKept(bookId, at), at)) return;
    await writePortraits(bookRec, at).catch((e) => log("warn", "character portraits:", e));
  };
  const reloadPeople = async () => { peopleRecs = await loadPeople(bookId); void freshenPortraits(); };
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
    onCite: (src) => {
      const firstPara = src.text.split(/\n\n+/)[0].replace(/\s+/g, " ").trim();
      const term = firstPara.split(" ").slice(0, 6).join(" ");
      chat.close();
      peekAt({ bookId, bookTitle: bookRec.title, chapterIndex: src.chapterIndex, chapterTitle: src.chapterTitle, chapterOrder: 0, n: 0, before: "", match: term, after: "", ahead: false }, term, "Source");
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
  } as never);
  styleBook(rendition, settings.theme, settings.fontSize, settings.uniformStyle);

  /* ---------- your place ---------- */
  // Your place is the first words of the page you last turned to (bookRec.cfi). Only reading moves it:
  // turning a page, the slider, contents, a link, a search hit, the voice. The screen changing shape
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
      let idle = true;
      try { idle = listen.state() === "idle"; } catch { /* reading aloud not set up yet */ }
      if (bookRec.cfi && idle) rendition.display(bookRec.cfi).catch((e) => console.warn("refit failed", e));
    }, 250);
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
  // While the voice reads on with the page left behind (you turned pages yourself, or the screen is
  // off), your place in the book is the voice's, not the page's: the app opens there next time.
  let voiceOwnsPlace = () => false;
  rendition.on("relocated", (loc: {
    start: { cfi: string; index: number; displayed: { page: number; total: number } };
    end: { index: number; displayed: { page: number; total: number } };
  }) => {
    selBar.hidden = true;
    lastLoc = loc as unknown as typeof lastLoc;
    pos.chapterIndex = loc.end.index;
    pos.title = chapterTitleAt(loc.start.index, loc.end.index === loc.start.index ? (loc.end as { cfi?: string }).cfi : undefined);
    pos.fraction = loc.end.displayed.total ? loc.end.displayed.page / loc.end.displayed.total : 0;
    // the slider and % always show this page; the place kept in the book may be the voice's
    const shown = percentAt(loc.start.cfi) ?? bookRec.percent;
    if (shown !== undefined) slider.value = String(Math.round(shown * 1000));
    const moved = byReading();
    if (moved && !voiceOwnsPlace()) {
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
    if (moved && !voiceOwnsPlace()) savePosition(300);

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
  const next = () => { listen.userMoved(); reading(); return rendition.next(); };
  const prev = () => { listen.userMoved(); reading(); return rendition.prev(); };
  rendition.on("linkClicked", reading);

  /* ---------- read aloud ---------- */
  const listen = setupListen();
  voiceOwnsPlace = () => listen.ownsPlace();
  aaBtn.before(listen.btn);
  stage.after(listen.bar);
  function setupListen() {
    type Loaded = { sectionIndex: number; document: Document; cfiFromNode(n: Node): string; cfiFromRange(r: Range): string };
    const loaded = (section: number) => (rendition.getContents() as unknown as Loaded[]).find((c) => c.sectionIndex === section);
    let following = true;   // the page keeps up with the voice until you turn pages yourself
    let ourMove = false;
    let lastTurn = 0;
    let marked: Element | null = null;
    let current: Chunk | undefined;
    let lastFrac = 0;

    const playBtn = h("button", { class: "icon-btn listen-play", "aria-label": "Pause", onclick: () => narrator.toggle() }, icon("pause", 22));
    const rateBtn = h("button", { class: "icon-btn listen-rate", "aria-label": "Reading speed", onclick: () => cycleRate() }, `${settings.ttsRate}×`);
    const locateBtn = h("button", { class: "icon-btn listen-locate", "aria-label": "Back to the voice", hidden: true, onclick: () => { following = true; locateBtn.hidden = true; if (current) follow(current, 0, true); } }, icon("locate", 20));
    // how much of the audiobook the desktop has made, while it's making it (tap: the voices menu, with more)
    const madeBtn = h("button", { class: "listen-made", hidden: true, onclick: () => voiceMenu() });
    const madeTick = async () => {
      if (!bookRec.desktopAudio || engine() !== "chatterbox") { madeBtn.hidden = true; return; }
      const p = await bookProgress(bookId).catch(() => undefined);
      const pct = Math.floor((p?.made ?? (p?.total ? p.done / p.total : 0)) * 100); // the same as the bar in the voices menu
      madeBtn.hidden = !p || p.done >= p.total;
      madeBtn.textContent = `${pct}%`;
      madeBtn.setAttribute("aria-label", `Audiobook generated: ${pct}%`);
      madeBtn.title = p?.running ? "Generating the audiobook" : "Audiobook paused";
      madeBtn.classList.toggle("paused", !p?.running);
    };
    setInterval(() => { if (!bar.hidden && bar.isConnected) void madeTick(); }, 5000);
    const bar = h("div", { class: "listen-bar", hidden: true, role: "group", "aria-label": "Reading aloud" },
      h("button", { class: "icon-btn", "aria-label": "Previous paragraph", onclick: () => narrator.skip(-1) }, icon("skipBack", 20)),
      playBtn,
      h("button", { class: "icon-btn", "aria-label": "Next paragraph", onclick: () => narrator.skip(1) }, icon("skipFwd", 20)),
      rateBtn,
      locateBtn,
      madeBtn,
      h("button", { class: "icon-btn", "aria-label": "Voices", onclick: () => voiceMenu() }, icon("voices", 20)),
      h("button", { class: "icon-btn", "aria-label": "Stop reading aloud", onclick: () => narrator.stop() }, icon("close", 18)),
    );
    const btn = h("button", { class: "icon-btn listen-btn", "aria-label": "Read aloud", "aria-pressed": "false", onclick: () => startHere() }, icon("headphones"));
    // how much of the audiobook is made, beside the headphones while it's being made
    const badge = h("span", { class: "listen-badge", hidden: true });
    btn.append(badge);
    const badgeTick = async () => {
      if (!bookRec.desktopAudio || engine() !== "chatterbox" || document.visibilityState === "hidden") { if (!bookRec.desktopAudio) badge.hidden = true; return; }
      const p = await bookProgress(bookId).catch(() => undefined);
      const pct = Math.floor((p?.made ?? (p?.total ? p.done / p.total : 0)) * 100);
      badge.hidden = !p || p.done >= p.total || (!p.running && p.done === 0);
      badge.textContent = `${pct}%`;
      badge.classList.toggle("paused", !p?.running);
      btn.setAttribute("aria-label", badge.hidden ? "Read aloud" : `Read aloud (audiobook ${pct}% made)`);
    };
    setInterval(() => { if (btn.isConnected) void badgeTick(); }, 10_000);
    void badgeTick();

    const RATES = [0.8, 1, 1.15, 1.3, 1.5, 1.75, 2];
    function cycleRate() {
      const r = RATES[(RATES.indexOf(settings.ttsRate) + 1) % RATES.length] ?? 1;
      settings.ttsRate = r;
      narrator.setRate(r);
      rateBtn.textContent = `${r}×`;
      saveSettings({ ttsRate: r });
    }

    const narrator = createNarrator({
      book, bookRec, rate: settings.ttsRate,
      director: createDirector(bookRec, (section) => chapterFor(section)?.title ?? ""),
      onChunk: (c) => {
        current = c;
        lastFrac = 0;
        follow(c, 0, true);
        if ("mediaSession" in navigator) {
          const art = coverBlob(bookRec);
          navigator.mediaSession.metadata = new MediaMetadata({
            title: pos.title ?? chapterFor(c.section)?.title ?? bookRec.title,
            artist: bookRec.author,
            album: bookRec.title,
            ...(art ? { artwork: [{ src: coverUrl ||= URL.createObjectURL(art), type: art.type }] } : {}),
          });
        }
      },
      onProgress: (c, f) => { lastFrac = f; follow(c, f, false); },
      onPlace: (p) => rememberPlace(p),
      onState: (st) => {
        bar.hidden = st === "idle";
        if (!bar.hidden) void madeTick();
        shell.classList.toggle("listening", st !== "idle");
        btn.setAttribute("aria-pressed", String(st !== "idle"));
        playBtn.replaceChildren(icon(st === "playing" || st === "loading" ? "pause" : "play", 22));
        playBtn.setAttribute("aria-label", st === "paused" ? "Play" : "Pause");
        playBtn.classList.toggle("loading", st === "loading");
        if ("mediaSession" in navigator) navigator.mediaSession.playbackState = st === "playing" ? "playing" : st === "paused" ? "paused" : "none";
        if (st === "idle") { unmark(); current = undefined; }
        if (st === "paused" && listenAt) rememberPlace(listenAt, true);
      },
      onError: (m) => toast(m, 6000),
      onWaiting: (w) => { if (w) toast("Your desktop is still making this part. It plays as soon as it’s ready.", 6000); },
    });
    let coverUrl = "";
    if ("mediaSession" in navigator) {
      const ms = navigator.mediaSession;
      const set = (a: MediaSessionAction, f: () => void) => { try { ms.setActionHandler(a, f); } catch { /* not supported */ } };
      set("play", () => narrator.toggle());
      set("pause", () => narrator.toggle());
      set("nexttrack", () => narrator.skip(1));
      set("previoustrack", () => narrator.skip(-1));
    }

    function unmark() { marked?.classList.remove("tts-current"); marked = null; }

    /** Where the voice is, kept with the book: pressing play on that page later carries on from
     *  there (to the second), not from the top of the page. Kept at each new piece, and every few
     *  seconds within one, since the phone may put the app away for good at any moment. */
    let placeSaved = 0;
    function rememberPlace(p: Place, now = false) {
      listenAt = { section: p.section, block: p.block, i: p.i, t: p.t, at: Date.now() };
      if (!now && p.t > 0 && Date.now() - placeSaved < 3000) return;
      placeSaved = Date.now();
      void d.put("kv", listenAt, `listen|${bookId}`).catch(() => undefined);
    }

    /** Where a character in a paragraph is, as a point in the book. */
    function rangeAt(el: Element, offset: number): Range {
      const doc = el.ownerDocument;
      const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let seen = 0, last: Text | null = null;
      for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
        // count like blockText does: runs of spaces are one
        const len = n.data.replace(/\s+/g, " ").length;
        last = n;
        if (seen + len > offset) {
          const r = doc.createRange();
          const at = Math.min(n.data.length, Math.max(0, offset - seen));
          r.setStart(n, at); r.setEnd(n, at);
          return r;
        }
        seen += len;
      }
      const r = doc.createRange();
      if (last) { r.setStart(last, last.data.length); r.setEnd(last, last.data.length); } else r.selectNodeContents(el);
      return r;
    }

    const move = async (to: string) => {
      ourMove = true;
      reading();
      try { await rendition.display(to); } finally { ourMove = false; }
    };

    /** Screen off, or the page left behind: remember the paragraph the voice is on as the place in
     *  the book, without turning pages, so the app opens there even if the phone reloads it meanwhile. */
    async function keepPlace(c: Chunk) {
      try {
        const item = book.spine.get(c.section) as unknown as { url: string; cfiFromElement(el: Element): string };
        const doc = (await (book as unknown as { load(u: string): Promise<Document> }).load(item.url));
        const el = blockElements(doc)[c.block];
        if (!el) return;
        bookRec.cfi = item.cfiFromElement(el);
        bookRec.chapterIndex = c.section;
        bookRec.percent = percentAt(bookRec.cfi) ?? bookRec.percent; // the slider stays on the page shown
        savePosition(0);
      } catch (e) { console.warn("couldn't keep the place", e); }
    }

    /** Light up the paragraph being read and, while following, keep it on screen. */
    async function follow(c: Chunk, frac: number, start: boolean) {
      // screen off: don't turn pages nobody sees (they'd all play out, one after another, when the
      // screen comes back on); wake() goes straight to the voice instead
      if (document.visibilityState === "hidden") { if (start) void keepPlace(c); return; }
      let page = loaded(c.section);
      if (!page && start && following) {
        await move(book.spine.get(c.section).href);
        page = loaded(c.section);
      }
      if (!page) return;
      const el = blockElements(page.document)[c.block];
      if (!el) return;
      // the light keeps up even after you turn pages yourself (paging back, the paragraph shows
      // where the voice is); only the page turning waits for Back to the voice
      if (marked !== el) { unmark(); el.classList.add("tts-current"); marked = el; }
      if (!following) { if (start) void keepPlace(c); return; }
      if (!start && Date.now() - lastTurn < 700) return;
      if (!lastLoc || !CFI) return;
      let cfi: string;
      try { cfi = page.cfiFromRange(rangeAt(el, c.offset + Math.floor(frac * c.text.length))); } catch { return; }
      const cmp = new CFI();
      const onPage = lastLoc.start.index === c.section && lastLoc.end.index === c.section
        ? cmp.compare(cfi, lastLoc.start.cfi) >= 0 && cmp.compare(cfi, lastLoc.end.cfi) <= 0
        : lastLoc.start.index <= c.section && c.section <= lastLoc.end.index;
      if (onPage) return;
      lastTurn = Date.now();
      // just past the end of this page: turn it; anywhere else: go there
      if (!start && lastLoc.end.index === c.section && cmp.compare(cfi, lastLoc.end.cfi) > 0) {
        ourMove = true;
        reading();
        try { await rendition.next(); } finally { ourMove = false; }
      } else await move(cfi);
    }

    /** The paragraph at the top of this page. */
    function here() {
      const section = lastLoc?.start.index ?? pos.chapterIndex;
      let block = 0;
      const page = loaded(section);
      if (page && lastLoc && CFI) {
        const cmp = new CFI();
        blockElements(page.document).forEach((el, i) => {
          try { if (cmp.compare(page.cfiFromNode(el), lastLoc!.start.cfi) <= 0) block = i; } catch { /* skip */ }
        });
      }
      return { section, block };
    }

    /** Have the desktop make this book's audiobook (from here on first), and read aloud with it. It's sent
     *  paused: the setup picks the voices first (openSetup), and its Next starts it. */
    async function useDesktop(on: boolean): Promise<DesktopBook | undefined> {
      if (narrator.state() !== "idle") narrator.stop();
      let p: DesktopBook | undefined;
      if (on) {
        const { chunks, offsets } = await narrator.allChunks();
        const { section, block } = here();
        const list = chunks.slice(offsets[section], offsets[section + 1] ?? chunks.length);
        const k = list.findIndex((c) => c.block >= block);
        p = await sendBook(bookRec.id, bookRec.title, chunks.map((c) => ({ text: c.text, pause: c.pause })), offsets[section] + Math.max(0, k), false);
      } else {
        p = await pauseBook(bookRec.id).catch(() => undefined);
      }
      bookRec.desktopAudio = on;
      await d.put("books", { ...(await d.get("books", bookId))!, desktopAudio: on });
      return p;
    }

    /** Start reading at the paragraph at the top of this page. */
    async function startHere() {
      if (narrator.state() !== "idle") return narrator.toggle();
      const s = await getSettings();
      // Chatterbox, but this book's audiobook isn't under way: its setup first (picks up where it was left)
      if (engine() === "chatterbox") {
        const p = bookRec.desktopAudio ? await bookProgress(bookId).catch(() => null) : undefined;
        if (p !== null && (!p || (!p.running && p.done === 0))) return generate();
      }
      if (!s.geminiKey && !bookRec.desktopAudio) {
        toast("Add your Gemini API key in Settings.", 5000);
        return;
      }
      following = true;
      locateBtn.hidden = true;
      const section = lastLoc?.start.index ?? pos.chapterIndex;
      // the paragraph at the top of the page (or running onto it), and the last one starting on it
      let block = 0, last = lastLoc && lastLoc.end.index > section ? Infinity : -1;
      const page = loaded(section);
      if (page && lastLoc && CFI) {
        const cmp = new CFI();
        blockElements(page.document).forEach((el, i) => {
          try {
            const at = page.cfiFromNode(el);
            if (cmp.compare(at, lastLoc!.start.cfi) <= 0) block = i;
            if (lastLoc!.end.index === section && cmp.compare(at, lastLoc!.end.cfi) <= 0) last = i;
          } catch { /* skip */ }
        });
      } else last = Infinity;
      // the voice stopped on this page: carry on from exactly there, not from the top of the page
      const was = listenAt;
      if (was && was.section === section && was.block >= block && was.block <= Math.max(block, last))
        return narrator.start(was.section, was.block, { i: was.i, t: was.t });
      await narrator.start(section, block);
    }

    // a newly drawn page: light the paragraph again, at the place the voice has got to (not its start,
    // which may be a page back)
    onEveryPage(() => { if (current) requestAnimationFrame(() => follow(current!, lastFrac, false)); });

    return {
      bar, btn, useDesktop, startHere, badgeTick,
      stop: () => narrator.stop(),
      state: () => narrator.state(),
      /** Back from the lock screen: show the page the voice is on, in one move. */
      async wake() {
        if (!current || !following || narrator.state() === "idle") return false;
        lastTurn = 0;
        await follow(current, lastFrac, true);
        return true;
      },
      /** The page is unseen, or left behind while the voice reads on (paused, the page is yours again). */
      ownsPlace() {
        const st = narrator.state();
        return document.visibilityState === "hidden" ? st !== "idle" : !following && (st === "playing" || st === "loading");
      },
      userMoved() {
        if (ourMove || narrator.state() === "idle") return;
        following = false;
        locateBtn.hidden = false;
      },
    };
  }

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
    const again = () => { try { c.expand(); } catch { /* page gone */ } };
    fonts.ready.then(again);
    fonts.addEventListener("loadingdone", again);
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
  function drawSelection(rects: DOMRect[], frame: HTMLElement | null) {
    selLayer.replaceChildren();
    if (!frame || !rects.length) return;
    const f = frame.getBoundingClientRect(), st = stage.getBoundingClientRect();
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

  function showSelBar(text: string, clearSel: () => void, rect?: DOMRect, frame?: HTMLElement | null) {
    const clear = () => { clearSel(); selBar.hidden = true; clearSelection = null; };
    clearSelection = clear;
    const btn = (label: string | (string | Node)[], onclick: () => void, cls = "sel-btn", name?: string) =>
      h("button", { class: cls, onclick, ...(name ? { "aria-label": name } : {}) }, ...(Array.isArray(label) ? label : [label]));
    // a highlighted name of someone met so far: their entry
    const named = peopleAt(chapters, peopleRecs, pos).find(text);
    const main = () => selBar.replaceChildren(
      btn([icon("ai", 20)], () => { clear(); chat.open(text); }, "sel-btn strong sel-ai", "Ask about this"),
      named.length ? btn([icon("voices", 16), named.length === 1 ? "Who’s this" : "Who’s this ›"], () => { clear(); showPeople(named.map((p) => p.name)); }, "sel-btn", "Character") : "",
      btn([icon("search", 16), "Find ›"], findMenu),
      btn("Copy", async () => { await navigator.clipboard?.writeText(text).catch(() => {}); clear(); toast("Copied"); }),
    );
    // Find opens a second level, like the iPhone's own menus
    const findMenu = () => selBar.replaceChildren(
      btn([icon("back", 16)], main),
      btn("This book", () => { clear(); search.open(text, "book"); }),
      btn("All books", () => { clear(); search.open(text, "all"); }),
    );
    main();
    selBar.hidden = false;
    placeSelBar(rect, frame ?? null);
  }

  // Touch screens: our own press-and-hold selection (no iPhone Copy/Look Up menu).
  onEveryPage((contents) =>
    installTouchSelect(contents.document, {
      draw: (rects) => drawSelection(rects, contents.window.frameElement as HTMLElement | null),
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

  /* ---------- the desktop's audiobook ---------- */
  function desktopNote(p: DesktopBook | undefined, el: HTMLElement) {
    if (!p) { el.textContent = "Off: read aloud with Google’s voice"; return; }
    let said = "";
    showProgress(bookId, el, p, (t) => { if (t !== said) log("info", `desktop book: ${(said = t)}`); });
  }

  /** Generate Audiobook, the simple way: one yes, then it's made with a voice picked for everyone (changed later,
   *  from the voices menu, if one doesn't suit); how far it's got shows beside the headphones. */
  async function generate() {
    if (!confirm(`Generate the audiobook of “${bookRec.title}”? A voice is picked for each character; you can change any later. About $5–8.`)) return;
    try {
      await listen.useDesktop(true);
      await startBook(bookId);
      toast("Generating the audiobook. Tap the headphones to listen as it’s made.", 6000);
    } catch (e) { toast(e instanceof Error ? e.message : String(e), 6000); }
    void listen.badgeTick();
  }

  /** Generate Audiobook (characters, then their voices); the book goes to the desktop first if it isn't there. */
  function setup() {
    openSetup(root, bookId, {
      prepare: bookRec.desktopAudio ? undefined : async () => { await listen.useDesktop(true); },
      onListen: () => void listen.startHere(),
    });
  }

  /** What reads this book aloud: its own choice, else Chatterbox once its audiobook was made, else Settings. */
  function engine(): VoiceEngine {
    const e = bookRec.voiceEngine ?? (bookRec.desktopAudio ? "chatterbox" : settings.voiceEngine);
    return e === "chatterbox" && settings.desktopUrl ? "chatterbox" : "gemini";
  }
  const voiceMenu = () => { if (popover.hidden || popover.dataset.kind !== "voice") togglePopover("voice"); };

  /** The voices menu (from the read-aloud bar, or the first play under Chatterbox): Gemini or
   *  Chatterbox for this book, and its characters' voices. */
  function voiceRows() {
    const e = engine();
    const note = h("div", { class: "muted small" });
    const pick = (v: VoiceEngine) => async () => {
      if (v === engine()) return;
      bookRec.voiceEngine = v;
      await d.put("books", { ...(await d.get("books", bookId))!, voiceEngine: v });
      // back to Gemini: the desktop stops making this book (it keeps what it made)
      if (v === "gemini" && bookRec.desktopAudio) await listen.useDesktop(false).catch(() => undefined);
      popover.replaceChildren(...voiceRows());
    };
    const action = e === "gemini" ? ""
      : h("button", { class: `btn small${bookRec.desktopAudio ? "" : " primary"}`, onclick: () => { closePopover(); if (bookRec.desktopAudio) setup(); else void generate(); } },
        bookRec.desktopAudio ? "Character voices" : "Generate Audiobook");
    if (e === "gemini") note.textContent = "Google’s voice, made as you listen.";
    else if (!bookRec.desktopAudio) note.textContent = "The desktop makes this book’s audiobook, a voice for each character: about $2–6.";
    else showProgress(bookId, note);
    return [
      h("div", { class: "pop-row" },
        h("span", {}, "This book"),
        h("div", { class: "segmented", role: "group", "aria-label": "Read this book with" },
          ([["gemini", "Gemini"], ["chatterbox", "Chatterbox"]] as const).map(([v, label]) =>
            h("button", { "aria-pressed": String(e === v), disabled: v === "chatterbox" && !settings.desktopUrl, onclick: pick(v) }, label)),
        ),
      ),
      h("div", { class: "pop-row voice-row" }, note, action),
      settings.desktopUrl ? "" : h("div", { class: "muted small pop-note" }, "Chatterbox needs your desktop: set it up in Settings."),
    ];
  }

  /* ---------- Aa and contents ---------- */
  function closePopover() {
    popover.hidden = true;
    aaBtn.setAttribute("aria-expanded", "false");
    tocBtn.setAttribute("aria-expanded", "false");
  }

  function togglePopover(kind: "aa" | "toc" | "voice") {
    if (!popover.hidden && popover.dataset.kind === kind) return closePopover();
    popover.dataset.kind = kind;
    aaBtn.setAttribute("aria-expanded", String(kind === "aa"));
    tocBtn.setAttribute("aria-expanded", String(kind === "toc"));
    if (kind === "voice") popover.replaceChildren(...voiceRows());
    else if (kind === "aa") {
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
  async function peekAt(hit: Hit, term: string, kind?: "Search result" | "Source") {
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
      onReadHere: (cfi) => jumpTo(hit, term, hit.bookId === bookId ? cfi : undefined),
      onClose: () => shell.classList.remove("peeking"),
    }).catch((e) => { console.error("peek failed", e); shell.classList.remove("peeking"); });
  }
  const pending = takePendingJump(bookId);
  if (pending) jumpTo({ bookId, chapterIndex: pending.chapterIndex, n: pending.n }, pending.term).catch(console.warn);

  /* ---------- keep the page fitted ---------- */
  const ro = new ResizeObserver(() => { (rendition as unknown as { resize(): void }).resize(); refit(); });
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
    // reading aloud: go straight to where the voice is (drawing the page again first if it's blank)
    if (listen.state() !== "idle") {
      void (pageIsBlank() ? redraw() : Promise.resolve()).then(() => listen.wake());
      return;
    }
    // blank: draw it again; away a while (and not reading aloud): redraw anyway, it's cheap and safe
    if (pageIsBlank() || (Date.now() - hiddenAt > 60_000 && listen.state() === "idle")) void redraw();
  };
  const onPageShow = (e: PageTransitionEvent) => { if (e.persisted || pageIsBlank()) void redraw(); };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onPageShow);

  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onPageShow);
    listen.stop();
    window.removeEventListener("keydown", onKey);
    stopHinge();
    ro.disconnect();
    clearTimeout(refitTimer);
    flushSave();
    book.destroy();
  };
}
