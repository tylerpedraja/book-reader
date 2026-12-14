import { test, expect, type Page } from "@playwright/test";
import path from "node:path";
// Chapters ending in empty paragraphs or line breaks used to leave a blank screen before the next
// chapter. Turn through every page (with the book font on time, and late and narrower) and check
// each one shows something.
const FONTS: Record<string, string | null> = {
  normal: null,
  narrowLate: `@font-face { font-family: Literata; src: local("Arial Narrow"), local("Liberation Sans Narrow"), local("Arial"); size-adjust: 60%; }`,
};
for (const book of ["endings.epub"]) for (const [fname, css] of Object.entries(FONTS)) for (const delay of css ? [1200] : [0])
test(`no blank page at a chapter's end: ${book}, font ${fname}`, async ({ page }) => {
  if (css) await page.route("https://fonts.googleapis.com/**", async (r) => { await new Promise((ok) => setTimeout(ok, delay)); await r.fulfill({ contentType: "text/css", body: css }); });
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", book));
  await page.locator(".tile-open").first().click();
  const label = page.locator(".pos-label");
  await expect(label).toHaveAttribute("data-page", /\d/, { timeout: 20000 });
  const blanks: string[] = [];
  let last = "";
  for (let i = 0; i < 80; i++) {
    await page.waitForTimeout(250);
    const at = (await label.getAttribute("data-page"))!;
    const vis = await visible(page);
    if (!vis) { await page.waitForTimeout(1500); if (!(await visible(page))) blanks.push(at); }
    if (at === last && i > 0) break;
    last = at;
    await page.keyboard.press("ArrowRight");
    await expect(label).not.toHaveAttribute("data-page", at, { timeout: 6000 }).catch(() => {});
    if ((await label.getAttribute("data-page")) === at) break;
  }
  expect(blanks).toEqual([]);
});
async function visible(page: Page) {
  const v = (await page.locator(".viewer").boundingBox())!;
  const frames = page.locator(".viewer iframe");
  for (let i = 0; i < (await frames.count()); i++) {
    const f = (await frames.nth(i).boundingBox())!;
    const ok = await frames.nth(i).evaluate((fr: HTMLIFrameElement, [vx, vw, fx]) => {
      const doc = fr.contentDocument!; const left = vx - fx, right = left + vw;
      const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!n.textContent!.trim()) continue;
        const r = doc.createRange(); r.selectNodeContents(n);
        for (const b of r.getClientRects()) if (b.width > 0 && b.right > left + 2 && b.left < right - 2) return true;
      }
      for (const im of doc.querySelectorAll("img, svg, image")) { const b = im.getBoundingClientRect(); if (b.width > 0 && b.right > left && b.left < right) return true; }
      return false;
    }, [v.x, v.width, f.x] as const).catch(() => false);
    if (ok) return true;
  }
  return false;
}
