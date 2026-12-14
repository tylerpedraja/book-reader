/**
 * Our own text selection for touch screens. iPhone Safari always shows its Copy / Look Up /
 * Translate menu over a native selection and pages can't turn it off, so on touch the book
 * text isn't natively selectable: press and hold a word, drag to extend, let go.
 * The selection is drawn by the caller, over the page.
 */

const WORD = /[\p{L}\p{N}'’\-]/u;
const HOLD_MS = 490; // long enough that a slow swipe is never mistaken for a hold (was 650: felt slow)
const SLOP = 10; // px a finger may wander before the hold becomes a swipe


const near = (r: Range, x: number, y: number, pad = 3) =>
  Array.from(r.getClientRects()).some((b) => x >= b.left - pad && x <= b.right + pad && y >= b.top - pad && y <= b.bottom + pad);

/** Fallback: look through the words of the element under the finger for the one whose box holds the point. */
function wordByScan(doc: Document, x: number, y: number): Range | null {
  let el = doc.elementFromPoint(x, y);
  for (let depth = 0; el && depth < 3; depth++, el = el.parentElement) {
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      for (const m of n.data.matchAll(/[\p{L}\p{N}'’\-]+/gu)) {
        const r = doc.createRange();
        r.setStart(n, m.index!);
        r.setEnd(n, m.index! + m[0].length);
        if (near(r, x, y, 1)) return r;
      }
    }
  }
  return null;
}

function wordAt(doc: Document, x: number, y: number): Range | null {
  const r = caretWord(doc, x, y);
  // Some books' styling confuses the browser's lookup; trust it only if the word is really under the finger.
  if (r && near(r, x, y)) return r;
  return wordByScan(doc, x, y) ?? r;
}

function caretWord(doc: Document, x: number, y: number): Range | null {
  // WebKit finds no text under the finger while text is unselectable, so lift that for a moment
  const html = doc.documentElement;
  html.classList.add("measuring");
  const caret = (doc as Document & { caretRangeFromPoint?(x: number, y: number): Range | null }).caretRangeFromPoint?.(x, y);
  html.classList.remove("measuring");
  const node = caret?.startContainer;
  if (!caret || !node || node.nodeType !== Node.TEXT_NODE) return null;
  const text = (node as Text).data;
  let i = caret.startOffset, j = caret.startOffset;
  while (i > 0 && WORD.test(text[i - 1])) i--;
  while (j < text.length && WORD.test(text[j])) j++;
  if (i === j) return null;
  const r = doc.createRange();
  r.setStart(node, i);
  r.setEnd(node, j);
  return r;
}

/** The part of a range that's on screen (a long selection may start on an earlier page). */
function visibleRect(r: Range): DOMRect | undefined {
  const win = r.startContainer.ownerDocument!.defaultView!;
  const rects = Array.from(r.getClientRects()).filter((b) => b.width > 0 && b.right > 0 && b.left < win.innerWidth * 4);
  if (!rects.length) return undefined;
  const top = Math.min(...rects.map((b) => b.top)), bottom = Math.max(...rects.map((b) => b.bottom));
  const left = Math.min(...rects.map((b) => b.left)), right = Math.max(...rects.map((b) => b.right));
  return new DOMRect(left, top, right - left, bottom - top);
}

/**
 * The magnifier: while a finger selects, a lens above it shows the words under it, larger, with the
 * selection, like the iPhone's own. It holds a copy of the page (made once per hold) moved and scaled
 * so the point under the finger sits in its middle.
 */
const LENS_W = 150, LENS_H = 64, LENS_ZOOM = 1.4, LENS_LIFT = 74;
function makeLens(doc: Document) {
  const win = doc.defaultView!;
  const body = doc.body;
  const lens = doc.createElement("div");
  lens.className = "sel-lens";
  lens.setAttribute("aria-hidden", "true");
  lens.style.cssText = `position:fixed;z-index:2147483647;width:${LENS_W}px;height:${LENS_H}px;border-radius:${LENS_H / 2}px;overflow:hidden;pointer-events:none;box-shadow:0 4px 18px rgba(0,0,0,.28),0 0 0 .5px rgba(0,0,0,.25);`;
  const cs = win.getComputedStyle(body), html = win.getComputedStyle(doc.documentElement);
  lens.style.background = cs.backgroundColor !== "rgba(0, 0, 0, 0)" ? cs.backgroundColor : html.backgroundColor !== "rgba(0, 0, 0, 0)" ? html.backgroundColor : "#fff";
  const inner = doc.createElement("div");
  inner.style.cssText = `position:absolute;left:0;top:0;transform-origin:0 0;width:${doc.documentElement.scrollWidth}px;height:${doc.documentElement.scrollHeight}px;`;
  const copy = body.cloneNode(true) as HTMLElement;
  for (let i = 0; i < cs.length; i++) copy.style.setProperty(cs[i], cs.getPropertyValue(cs[i]));
  copy.style.setProperty("pointer-events", "none");
  copy.querySelectorAll("[id]").forEach((e) => e.removeAttribute("id"));
  const marks = doc.createElement("div");
  marks.style.cssText = "position:absolute;left:0;top:0;";
  inner.append(copy, marks);
  lens.append(inner);
  doc.documentElement.append(lens);
  return {
    show(x: number, y: number, rects: DOMRect[]): DOMRect {
      // the part of the page that's on screen, in this page's own coordinates (a page turn moves it)
      const frame = win.frameElement?.getBoundingClientRect();
      const viewL = frame ? -frame.left : 0, viewR = viewL + (frame ? win.parent.innerWidth : win.innerWidth);
      const viewT = Math.max(0, frame ? -frame.top : 0); // the page itself clips at its top
      const left = Math.min(Math.max(x - LENS_W / 2, viewL + 4), viewR - LENS_W - 4);
      let top = y - LENS_LIFT - LENS_H / 2;
      if (top < viewT + 4) top = y + 40; // no room above: below the finger
      lens.style.left = `${left}px`;
      lens.style.top = `${top}px`;
      // the finger's point, magnified, in the middle of the lens (sideways: where the lens sits over it)
      const cx = Math.min(Math.max(x - left, LENS_W * 0.15), LENS_W * 0.85);
      inner.style.transform = `translate(${cx - x * LENS_ZOOM}px, ${LENS_H / 2 - y * LENS_ZOOM}px) scale(${LENS_ZOOM})`;
      marks.replaceChildren(...rects.map((b) => {
        const m = doc.createElement("div");
        m.style.cssText = `position:absolute;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;background:rgba(0,122,255,.25);border-radius:2px;`;
        return m;
      }));
      return lens.getBoundingClientRect();
    },
    remove() { lens.remove(); },
  };
}

const installed = new WeakSet<Document | Element>();

export function installTouchSelect(doc: Document, opts: {
  onSelect: (text: string, clear: () => void, rect?: DOMRect) => void;
  onClear: () => void;
  /** Selecting across pages: hold the finger at a page edge to turn the page. */
  edge?: { at(clientX: number): -1 | 0 | 1; turn(dir: -1 | 1): boolean };
  /** Draws the selection (outside the book page, so the book's own styling can't shift it). */
  draw: (rects: DOMRect[], lens?: DOMRect) => void;
  /** Called the moment a hold becomes a selection (for a haptic tap). */
  onStart?: () => void;
  /** Only this part of the page (which still scrolls normally); otherwise the whole page. */
  root?: HTMLElement;
}) {
  const target: Document | HTMLElement = opts.root ?? doc;
  if (installed.has(target)) return; // one set of listeners per page
  installed.add(target);
  const win = doc.defaultView!;
  if (opts.root) {
    opts.root.classList.add("touch-select");
    if (!doc.getElementById("touch-select-style")) {
      const style = doc.createElement("style");
      style.id = "touch-select-style";
      style.textContent = `
        @media (pointer: coarse) { .touch-select { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; } }
        html.measuring .touch-select { -webkit-user-select: text !important; user-select: text !important; }`;
      (doc.head ?? doc.documentElement).appendChild(style);
    }
  } else {
    const style = doc.createElement("style");
    style.textContent = `
      @media (pointer: coarse) {
        html, body { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; touch-action: none; }
      }
      html.measuring, html.measuring body { -webkit-user-select: text !important; user-select: text !important; }`;
    (doc.head ?? doc.documentElement).appendChild(style);
  }
  const on = <K extends keyof DocumentEventMap>(type: K, f: (e: DocumentEventMap[K]) => void, o?: AddEventListenerOptions) =>
    target.addEventListener(type, f as EventListener, o);

  let timer = 0, x0 = 0, y0 = 0;
  let down = false, downAt = 0; // a finger is on the glass, since when
  let anchor: Range | null = null;
  let range: Range | null = null;
  let selecting = false;
  let shown = false;
  let justSelected = 0;
  let dwell = 0, lastX = 0, lastY = 0, dwellDir: -1 | 0 | 1 = 0;
  const EDGE_DWELL_MS = 650;

  let lens: ReturnType<typeof makeLens> | null = null;
  let fingerX = 0, fingerY = 0;
  const paint = () => {
    const rects = range ? Array.from(range.getClientRects()).filter((b) => b.width >= 1) : [];
    let at: DOMRect | undefined;
    if (selecting && !opts.root) {
      try { lens ??= makeLens(doc); at = lens.show(fingerX, fingerY, rects); } catch { /* no lens: selecting still works */ }
    }
    opts.draw(rects, at); // the selection drawn over the page leaves the lens clear
  };
  const dropLens = () => { lens?.remove(); lens = null; };
  const clear = () => {
    dropLens();
    range = anchor = null;
    shown = false;
    paint();
  };

  const isTouch = (e: PointerEvent) => e.pointerType === "touch" || e.pointerType === "pen";

  on("pointerdown", (e) => {
    if (!isTouch(e)) return;
    if (shown) { clear(); opts.onClear(); }
    x0 = e.clientX; y0 = e.clientY;
    down = true; downAt = Date.now();
    clearTimeout(timer);
    timer = win.setTimeout(() => {
      // Only a finger still held down the whole time selects; a tap never does.
      if (!down || Date.now() - downAt < HOLD_MS - 20) return;
      const w = wordAt(doc, x0, y0);
      if (!w) return;
      anchor = w;
      range = w.cloneRange();
      selecting = true;
      fingerX = x0; fingerY = y0;
      doc.documentElement.dataset.selecting = "1";
      paint();
      opts.onStart?.();
    }, HOLD_MS);
  });

  // Moves arrive as pointer events, and on iPhone after a long press only as touch events.
  function move(x: number, y: number, e: Event) {
    if (!selecting) {
      if (Math.hypot(x - x0, y - y0) > SLOP) clearTimeout(timer);
      return;
    }
    if (e.cancelable) e.preventDefault();
    lastX = x; lastY = y;
    fingerX = x; fingerY = y;
    watchEdge();
    extendTo(x, y);
  }
  on("pointermove", (e) => { if (isTouch(e)) move(e.clientX, e.clientY, e); });
  on("touchmove", (e) => { const t = e.touches[0]; if (t) move(t.clientX, t.clientY, e); }, { passive: false });

  // Finger resting at the edge while selecting: turn the page and keep selecting.
  function watchEdge() {
    const d = opts.edge?.at(lastX) ?? 0;
    if (d === dwellDir) return;
    dwellDir = d;
    clearTimeout(dwell);
    if (!d) return;
    const tick = () => {
      if (!selecting || dwellDir !== d) return;
      if (opts.edge!.turn(d)) {
        // after the page has moved, the same finger position points at new words
        win.setTimeout(() => { extendTo(lastX, lastY); dwell = win.setTimeout(tick, EDGE_DWELL_MS); }, 350);
      }
    };
    dwell = win.setTimeout(tick, EDGE_DWELL_MS);
  }

  function extendTo(x: number, y: number) {
    const w = wordAt(doc, x, y);
    if (!w || !anchor) return;
    const r = doc.createRange();
    if (w.compareBoundaryPoints(Range.START_TO_START, anchor) < 0) {
      r.setStart(w.startContainer, w.startOffset);
      r.setEnd(anchor.endContainer, anchor.endOffset);
    } else {
      r.setStart(anchor.startContainer, anchor.startOffset);
      r.setEnd(w.endContainer, w.endOffset);
    }
    range = r;
    paint();
  }

  // The finger lifted. iPhone may not send pointerup after a long press, so touchend counts too;
  // whichever arrives first finishes the selection and shows the bar straight away.
  function end() {
    down = false;
    clearTimeout(timer);
    clearTimeout(dwell);
    dwellDir = 0;
    if (!selecting) return dropLens();
    selecting = false;
    if (lens) { dropLens(); paint(); } // the selection drawn whole again, no lens cut out of it
    justSelected = Date.now();
    // keep the flag until this touch's touchend has been seen by the swipe handler
    win.setTimeout(() => delete doc.documentElement.dataset.selecting, 50);
    const text = range?.toString().trim() ?? "";
    if (text.length < 1) return clear();
    shown = true;
    opts.onSelect(text, clear, visibleRect(range!));
  }
  on("pointerup", (e) => { if (isTouch(e)) end(); });
  on("touchend", (e) => { if (e.touches.length === 0) end(); }, { passive: true });
  on("touchcancel", end, { passive: true });
  // pointercancel is ignored: iPhone sends it when its own long-press handling starts, while the finger is still down.

  // A long press must not also count as a tap (which would turn the page).
  (opts.root ?? win).addEventListener("click", (e) => {
    if (Date.now() - justSelected < 600) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  on("contextmenu", (e) => { if (!opts.root || win.matchMedia("(pointer: coarse)").matches) e.preventDefault(); });
}
