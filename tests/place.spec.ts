import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

// Your place is the words you were reading, not a page number: it must survive the screen changing
// shape (Duo folded ↔ open, one page ↔ two, rotation), swiping the app away and reopening, any number
// of times, without creeping backwards.

const SAMPLE = path.resolve("samples", "lighthouse.epub");

/** The words on screen now, in reading order (what a person would see). */
async function onScreen(page: Page) {
  const viewer = (await page.locator(".viewer").boundingBox())!;
  const frames = page.locator(".viewer iframe");
  let text = "";
  for (let i = 0; i < await frames.count(); i++) {
    text += await frames.nth(i).evaluate((f: HTMLIFrameElement, v) => {
      const fr = f.getBoundingClientRect();
      const doc = f.contentDocument!;
      const walk = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      const out: string[] = [];
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const t = n.textContent ?? "";
        for (let k = 0; k < t.length; k++) {
          if (!/\S/.test(t[k])) { out.push(" "); continue; }
          const r = doc.createRange(); r.setStart(n, k); r.setEnd(n, k + 1);
          const b = r.getBoundingClientRect();
          const x = fr.left + b.left + b.width / 2;
          if (b.width && x >= v.x && x <= v.x + v.width) out.push(t[k]);
        }
        out.push(" ");
      }
      return out.join("");
    }, viewer);
  }
  return text.replace(/\s+/g, " ").trim();
}

async function open(page: Page) {
  const book = page.getByRole("button", { name: /Open The Light at Gull Point/ });
  // the app may open straight back into the book
  await expect(book.or(page.locator(".reader-title"))).toBeVisible({ timeout: 20_000 });
  if (await book.isVisible()) await book.click();
  await expect(page.locator(".reader-title")).toContainText("The Light at Gull Point", { timeout: 20_000 });
  await expect(page.frameLocator(".viewer iframe").first().locator("body")).toContainText(/\w{4,}/, { timeout: 20_000 });
  await page.waitForTimeout(800);
}

test("your place stays put through folding, unfolding, rotating and reopening", async ({ page }, info) => {
  test.skip(info.project.name !== "duo-open", "drives the Duo's shapes itself");
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(SAMPLE);
  await expect(page.getByRole("button", { name: /Open The Light at Gull Point/ })).toBeVisible({ timeout: 20_000 });
  await open(page);
  for (let i = 0; i < 5; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(300); }
  await page.waitForTimeout(1000);
  // the first words of the page you're reading
  const words = (await onScreen(page)).split(" ").slice(0, 8).join(" ");
  expect(words.length).toBeGreaterThan(20);

  const shapes = [
    { width: 476, height: 669 },  // folded: one screen
    { width: 951, height: 669 },  // open: two pages
    { width: 669, height: 951 },  // open, turned upright
    { width: 476, height: 669 },
    { width: 951, height: 669 },
  ];
  const kept = () => page.evaluate(async () => {
    const d = await (await import("/src/db.ts")).db();
    return (await d.getAll("books"))[0].cfi as string;
  });
  const place = await kept();
  const seen: string[] = [];
  for (const [n, size] of [...shapes, ...shapes].entries()) {
    await page.setViewportSize(size);
    await page.waitForTimeout(800);
    expect(await onScreen(page), `after the screen became ${size.width}×${size.height}`).toContain(words);
    // swipe the app away and open it again (every other time from the library)
    if (n % 2) { await page.reload(); await open(page); }
    else { await page.goto("/"); await page.reload(); await open(page); }
    expect(await onScreen(page), `reopened at ${size.width}×${size.height}`).toContain(words);
    seen.push(await kept());
  }
  // the place kept never moved: only reading moves it
  expect(seen).toEqual(seen.map(() => place));
});
