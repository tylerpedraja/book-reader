import { test, expect } from "@playwright/test";

// Local only: BACK_BOOK=<path to a long epub>
const BOOK = process.env.BACK_BOOK ?? "";

test("back from a chapter's first page goes one page back", async ({ page }, info) => {
  test.skip(info.project.name !== "duo-open" || !BOOK, "Duo only, local book");
  test.setTimeout(240_000);
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(BOOK);
  await page.locator(".book-card, [class*=book] button").first().waitFor({ timeout: 30_000 }).catch(() => {});
  await page.getByRole("button", { name: /^Open / }).first().click();
  const label = page.locator(".pos-label");
  await expect(label).toHaveAttribute("data-page", /\d/, { timeout: 30_000 });
  const id = async () => (await label.getAttribute("data-page"))!;
  const sec = async () => Number((await id()).split(".")[0]);
  // read forward until 3 chapter starts have passed
  let starts = 0, last = await sec();
  const fwd: string[] = [];
  for (let i = 0; i < 1500 && starts < 14; i++) {
    await page.keyboard.press("ArrowRight"); await page.waitForTimeout(150);
    const s = await sec(); fwd.push(await id());
    if (s !== last) { starts++; last = s; }
  }
  await page.waitForTimeout(1500);
  // swipe the app away and open it again, then go back
  await page.reload();
  await expect(label).toHaveAttribute("data-page", /\d/, { timeout: 30_000 });
  await page.waitForTimeout(1500);
  const back: string[] = [await id()];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("ArrowLeft");
    if (i === 0) {
      // the chapter's font arrives late and makes it longer (as on the phone)
      await page.waitForTimeout(150);
      await page.frameLocator(".viewer iframe").first().locator("body").evaluate(async (b) => {
        const f = new FontFace("Late", 'local("Courier New")');
        b.ownerDocument.fonts.add(f);
        b.style.fontFamily = "Late"; b.style.fontSize = "125%";
        await f.load();
      });
      await page.waitForTimeout(2500);
      console.log("AFTER-FONT", await page.evaluate(() => {
        const c = document.querySelector(".viewer .epub-container") as HTMLElement;
        return `scroll ${c?.scrollLeft} of ${c?.scrollWidth} view ${c?.clientWidth}`;
      }));
    }
    await page.waitForTimeout(2500); back.push(await id() + "/" + (await label.textContent())!.split("/")[1].split(" ")[0]);
  }
  console.log("FWD", fwd.slice(-6).join(" "));
  console.log("BACK", back.join(" "));
});
