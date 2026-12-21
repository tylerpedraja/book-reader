// The app's two typefaces, served by the app itself (not Google): after the first visit the service worker has them,
// so a book's page is laid out in its real font from the start, online or not, and never moves when a font arrives late.
import litNormal from "@fontsource-variable/literata/files/literata-latin-opsz-normal.woff2?url";
import litNormalExt from "@fontsource-variable/literata/files/literata-latin-ext-opsz-normal.woff2?url";
import litItalic from "@fontsource-variable/literata/files/literata-latin-opsz-italic.woff2?url";
import litItalicExt from "@fontsource-variable/literata/files/literata-latin-ext-opsz-italic.woff2?url";
import inter from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import interExt from "@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2?url";

const LATIN = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const EXT = "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF";
// book pages are about:srcdoc frames: they need whole addresses
const abs = (u: string) => new URL(u, document.baseURI).href;
const face = (family: string, url: string, range: string, style = "normal", weight = "200 900") =>
  `@font-face { font-family: ${family}; font-style: ${style}; font-weight: ${weight}; font-display: swap; src: url(${abs(url)}) format("woff2"); unicode-range: ${range}; }`;
const BOOK = [
  face("Literata", litNormal, LATIN), face("Literata", litNormalExt, EXT),
  face("Literata", litItalic, LATIN, "italic"), face("Literata", litItalicExt, EXT, "italic"),
].join("\n");
const UI = [face("Inter", inter, LATIN, "normal", "100 900"), face("Inter", interExt, EXT, "normal", "100 900")].join("\n");

/** Tests: a book font that comes late (and looks different), as a slow network once brought. */
const late = (globalThis as { __lateBookFont?: { css: string; delay: number } }).__lateBookFont;

function addStyle(doc: Document, id: string, css: string) {
  if (doc.getElementById(id)) return;
  const st = doc.createElement("style");
  st.id = id;
  st.textContent = css;
  (doc.head ?? doc.documentElement).appendChild(st);
}

/** The app's own page: Inter for the app, Literata for titles; starts loading both now, so they're ready for the first book. */
export function installAppFonts() {
  addStyle(document, "app-fonts", `${UI}\n${BOOK}`);
  for (const f of ["1em Inter", "1em Literata", "italic 1em Literata"]) void document.fonts?.load(f).catch(() => {});
}

/** A book page: Literata. Resolves once its fonts are declared; "fontsadded" goes to the page then (the text may move). */
export function installBookFonts(doc: Document): Promise<void> {
  if (!late) { addStyle(doc, "book-fonts", BOOK); return Promise.resolve(); }
  return new Promise((ok) => setTimeout(() => { addStyle(doc, "book-fonts", late.css); doc.dispatchEvent(new Event("fontsadded")); ok(); }, late.delay));
}
