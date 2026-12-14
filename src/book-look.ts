import type { Rendition } from "epubjs";
import IframeView from "epubjs/src/managers/views/iframe";

/** How book pages look, shared by the reader and the search-result peek. */
export const THEMES = {
  paper: { body: { background: "#FBF8F3", color: "#1F1B16" }, a: { color: "#2F5D8A" } },
  white: { body: { background: "#FFFFFF", color: "#1F1B16" }, a: { color: "#2F5D8A" } },
  dark: { body: { background: "#1A1714", color: "#EDE6DA" }, a: { color: "#9CC0E6" } },
};
export const FONT_CSS = "https://fonts.googleapis.com/css2?family=Literata:opsz,wght@7..72,400;7..72,600&display=swap";

/**
 * "Uniform" look: one typeface, one body size and line spacing for every book. Keeps what carries
 * meaning: italics, bold, alignment, indents, heading sizes (normalized), code in monospace.
 */
const U = "html.uniform";
const UNIFORM_CSS = `
${U} body *:not(pre):not(code):not(kbd):not(samp):not(tt) { font-family: inherit !important; }
${U} body { line-height: 1.55 !important; }
${U} :is(p, div, li, blockquote, dd, dt, td, th, span, a, section, article, em, i, b, strong, cite) {
  font-size: inherit !important; line-height: inherit !important; letter-spacing: normal !important; word-spacing: normal !important;
}
${U} h1 { font-size: 1.6em !important; line-height: 1.25 !important; }
${U} h2 { font-size: 1.35em !important; line-height: 1.3 !important; }
${U} h3 { font-size: 1.15em !important; line-height: 1.35 !important; }
${U} :is(h4, h5, h6) { font-size: 1em !important; line-height: 1.4 !important; }
${U} :is(sup, sub) { font-size: 0.75em !important; }
${U} p { margin-top: 0 !important; margin-bottom: 0.8em !important; }
`;

type Contents = { document: Document };

function applyUniform(contents: Contents, on: boolean) {
  const doc = contents.document;
  if (!doc.getElementById("uniform-style")) {
    const st = doc.createElement("style");
    st.id = "uniform-style";
    st.textContent = UNIFORM_CSS;
    (doc.head ?? doc.documentElement).appendChild(st);
  }
  doc.documentElement.classList.toggle("uniform", on);
}

let uniformNow = true;
/** Switch the uniform look on or off for the pages showing now and those loaded later. */
export function setUniform(rendition: Rendition, on: boolean) {
  uniformNow = on;
  (rendition.getContents() as unknown as Contents[]).forEach((c) => applyUniform(c, on));
  try { (rendition as unknown as { resize(): void }).resize(); } catch { /* not shown yet */ }
}

export function styleBook(rendition: Rendition, theme: string, fontSize: number, uniform = true) {
  const settings = { theme, fontSize };
  uniformNow = uniform;
  rendition.hooks.content.register((c: Contents) => applyUniform(c, uniformNow));
  for (const [name, rules] of Object.entries(THEMES)) rendition.themes.register(name, rules);
  rendition.themes.select(settings.theme);
  rendition.themes.font("Literata, Georgia, serif");
  rendition.themes.fontSize(`${settings.fontSize}%`);
  // App feel inside the page too: no double-tap zoom, no bounce; long-press still selects text.
  rendition.themes.default({
    html: { "touch-action": "manipulation", "overscroll-behavior": "none", "-webkit-text-size-adjust": "100%" },
    body: { "overscroll-behavior": "none" },
    // A book's own zoom throws off where touches land; text size is set by the app instead
    "html, body": { zoom: "1 !important" },
    "::selection": { background: "rgba(47, 93, 138, 0.28)" },
    // Pictures fit inside one page instead of spilling over the text
    "img, svg, video": { "max-width": "100% !important", "max-height": "92vh !important", "object-fit": "contain", "break-inside": "avoid" },
    // a picture keeps its proportions, but a height the book set stays (the space it saved for the picture)
    img: { height: "auto" },
  });
  rendition.hooks.content.register((contents: { addStylesheet: (u: string) => void }) => contents.addStylesheet(FONT_CSS));
}

const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<void>((ok) => setTimeout(ok, ms))]);
/** A page as it will look (theme, text size, the uniform look, its fonts and pictures loaded) before it's laid out into pages.
 *  epub.js counts a chapter's pages once, as it's shown; a font arriving after that made the chapter longer, so
 *  going back into it landed a few pages short of its end. */
// Empty paragraphs and line breaks after a chapter's last words made a page of their own: a blank
// screen before the next chapter. Shrink them to nothing (kept in place, so links to them still land).
const VISIBLE = "img,svg,image,video,audio,canvas,hr,table,iframe,object,math,input,button";
function isEmpty(e: Element) {
  return !(e.textContent ?? "").trim() && !e.matches(VISIBLE) && !e.querySelector(VISIBLE);
}
export function trimTrailingEmpty(el: Element) {
  for (let n = el.lastChild; n; n = n.previousSibling) {
    if (n.nodeType === Node.TEXT_NODE) { if ((n.textContent ?? "").trim()) return; continue; }
    if (n.nodeType !== Node.ELEMENT_NODE) continue;
    const e = n as HTMLElement;
    if (!isEmpty(e)) { trimTrailingEmpty(e); return; }
    if (e.tagName.toLowerCase() === "br") e.style.setProperty("display", "none", "important");
    else for (const [k, v] of [["height", "0"], ["min-height", "0"], ["margin", "0"], ["padding", "0"], ["border", "0"], ["overflow", "hidden"], ["break-before", "auto"], ["break-after", "auto"], ["page-break-before", "auto"], ["page-break-after", "auto"]])
      e.style.setProperty(k, v, "important");
    e.dataset.trimmed = "";
  }
}

async function lookFirst(rendition: Rendition, c: Contents) {
  const themes = rendition.themes as unknown as { inject(c: Contents): void; overrides(c: Contents): void };
  themes.inject(c);
  themes.overrides(c);
  applyUniform(c, uniformNow);
  const doc = (c as unknown as { document: Document }).document;
  await within((c as unknown as { addStylesheet(u: string): Promise<unknown> }).addStylesheet(FONT_CSS), 3000);
  if (!doc) return;
  if (doc.body) trimTrailingEmpty(doc.body);
  void doc.body?.offsetHeight; // work out the styles, so the fonts the page uses start loading
  // its fonts and pictures, which change how many pages it takes
  const pictures = [...doc.images].map((i) => (i.complete ? undefined : i.decode().catch(() => undefined)));
  const fonts = doc.fonts ? [doc.fonts.load("1em Literata"), doc.fonts.load("600 1em Literata"), doc.fonts.ready] : [];
  await within(Promise.all([...fonts, ...pictures]).catch(() => undefined), 3000);
}
/** epub.js's page view, waiting for the page's look before its pages are counted (see lookFirst). */
export function lookFirstView(rendition: () => Rendition) {
  return class extends IframeView {
    load(contents: string) {
      return super.load(contents).then(async (c) => {
        try { await lookFirst(rendition(), c as Contents); } catch (e) { console.warn("page look", e); }
        return c;
      });
    }
  };
}
