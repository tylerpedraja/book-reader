import type { Rendition } from "epubjs";

/** How book pages look, shared by the reader and the search-result peek. */
export const THEMES = {
  paper: { body: { background: "#FBF8F3", color: "#1F1B16" }, a: { color: "#2F5D8A" } },
  white: { body: { background: "#FFFFFF", color: "#1F1B16" }, a: { color: "#2F5D8A" } },
  dark: { body: { background: "#1A1714", color: "#EDE6DA" }, a: { color: "#9CC0E6" } },
};
export const FONT_CSS = "https://fonts.googleapis.com/css2?family=Literata:opsz,wght@7..72,400;7..72,600&display=swap";

export function styleBook(rendition: Rendition, theme: string, fontSize: number) {
  const settings = { theme, fontSize };
  for (const [name, rules] of Object.entries(THEMES)) rendition.themes.register(name, rules);
  rendition.themes.select(settings.theme);
  rendition.themes.font("Literata, Georgia, serif");
  rendition.themes.fontSize(`${settings.fontSize}%`);
  // App feel inside the page too: no double-tap zoom, no bounce; long-press still selects text.
  rendition.themes.default({
    html: { "touch-action": "manipulation", "overscroll-behavior": "none", "-webkit-text-size-adjust": "100%" },
    body: { "overscroll-behavior": "none" },
    "::selection": { background: "rgba(47, 93, 138, 0.28)" },
    // Pictures fit inside one page instead of spilling over the text
    "img, svg, video": { "max-width": "100% !important", "max-height": "92vh !important", "object-fit": "contain", "break-inside": "avoid" },
    img: { height: "auto !important" },
  });
  rendition.hooks.content.register((contents: { addStylesheet: (u: string) => void }) => contents.addStylesheet(FONT_CSS));
}
