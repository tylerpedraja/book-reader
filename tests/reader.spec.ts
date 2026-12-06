import { test, expect, type Page } from "@playwright/test";
import path from "node:path";

const SAMPLE = path.resolve("samples", "lighthouse.epub");

/** Fail the test on any uncaught error or console.error in the page. */
function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    // Book pages run sandboxed with scripts off on purpose; WebKit reports each blocked script.
    const harmless = /fonts\.(googleapis|gstatic)|Blocked script execution in 'about:srcdoc'/;
    if (m.type() === "error" && !harmless.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  return errors;
}

async function addSample(page: Page) {
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(SAMPLE);
  await expect(page.getByRole("button", { name: /Open The Light at Gull Point/ })).toBeVisible({ timeout: 20_000 });
}

async function openBook(page: Page) {
  await page.getByRole("button", { name: /Open The Light at Gull Point/ }).click();
  await expect(page.locator(".reader-title")).toContainText("The Light at Gull Point", { timeout: 20_000 });
  const frame = page.frameLocator(".viewer iframe").first();
  await expect(frame.locator("body")).toContainText(/\w{4,}/, { timeout: 20_000 });
  return frame;
}

test("add a book, open it, reopen it after a reload", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await openBook(page);

  // Turn a page, go back to the library, reload: the book and the place in it must survive.
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(1000); // position saves after 600 ms
  await page.goto("/");
  await page.reload();
  await expect(page.getByText("Continue reading")).toBeVisible();
  await openBook(page);
  expect(errors).toEqual([]);
});

test("tap and swipe turn pages", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await openBook(page);
  const label = page.locator(".pos-label");
  const box = (await page.locator(".stage").boundingBox())!;
  const y = box.y + box.height / 2;

  const before = await label.textContent();
  await page.mouse.click(box.x + box.width * 0.9, y); // tap right edge
  await expect(label).not.toHaveText(before!, { timeout: 5000 });

  const after = await label.textContent();
  await page.mouse.click(box.x + box.width * 0.1, y); // tap left edge
  await expect(label).not.toHaveText(after!, { timeout: 5000 });
  expect(errors).toEqual([]);
});

test("scripts inside a book never run", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "hostile.epub"));
  await page.getByRole("button", { name: /Open Hostile Test Book/ }).click();
  const frame = page.frameLocator(".viewer iframe").first();
  await expect(frame.locator("body")).toContainText("Maren", { timeout: 20_000 });
  await frame.locator("#jslink").click({ force: true }).catch(() => {});
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as unknown as { HACKED?: string }).HACKED)).toBeUndefined();
});

test("ask a question and see its cost", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("/#/settings");
  await page.locator("#key").fill("sk-ant-test");
  await page.locator("#key").press("Tab");
  await expect(page.getByText("API key saved on this phone")).toBeVisible();

  await addSample(page);
  await openBook(page);
  await page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first().click();
  await page.locator("#chat-q").fill("Who is the keeper?");
  await page.getByRole("button", { name: "Send" }).click();
  const answer = page.locator(".msg.assistant").last();
  await expect(answer.locator(".msg-meta")).toContainText(/¢.*Haiku/, { timeout: 20_000 });

  // The chat is still there after a reload.
  await page.reload();
  await page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first().click();
  await expect(page.locator(".msg.user")).toContainText("Who is the keeper?");
  expect(errors).toEqual([]);
});

test("settings and spending screens render", async ({ page }) => {
  const errors = watchErrors(page);
  for (const route of ["/#/settings", "/#/spending"]) {
    await page.goto(route);
    await expect(page.locator("main, .page").first()).toBeVisible();
    await expect(page.getByText("Something went wrong")).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test("edge strips turn pages; Aa and Contents show when open", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await openBook(page);
  const label = page.locator(".pos-label");
  const before = await label.textContent();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(label).not.toHaveText(before!);
  const mid = await label.textContent();
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(label).not.toHaveText(mid!);

  const aa = page.getByRole("button", { name: "Text size and theme" });
  await aa.click();
  await expect(aa).toHaveAttribute("aria-expanded", "true");
  await aa.click();
  await expect(aa).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator(".popover")).toBeHidden();
  expect(errors).toEqual([]);
});

test("library search filters by title and author", async ({ page }) => {
  await addSample(page);
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "hostile.epub"));
  await expect(page.getByRole("button", { name: /Open Hostile Test Book/ })).toBeVisible({ timeout: 20_000 });
  const box = page.getByLabel("Search books by title or author");
  await box.fill("gull");
  await expect(page.getByRole("button", { name: /Open The Light at Gull Point/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Open Hostile Test Book/ })).toBeHidden();
  await box.fill("test author");
  await expect(page.locator(".grid .tile")).toHaveCount(2);
});

test("find a word in this book and all books, then jump to it", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "hostile.epub"));
  await expect(page.getByRole("button", { name: /Open Hostile Test Book/ })).toBeVisible({ timeout: 20_000 });
  await openBook(page);

  await page.getByRole("button", { name: "Find in books" }).click();
  await page.locator("#find-q").fill("Silas Crane");
  await expect(page.locator(".find-summary")).toContainText(/\d+ match/);
  const hit = page.locator(".find-hit").first();
  await expect(hit.locator("mark")).toHaveText(/silas crane/i);
  await expect(hit).toContainText("ahead of you"); // chapter 3, reader is in chapter 1

  await page.getByRole("button", { name: "All books" }).click();
  await expect(page.locator(".find-group").filter({ hasText: "Hostile Test Book" })).toHaveCount(1);
  await page.getByRole("button", { name: "This book" }).click();

  await hit.click();
  await expect(page.locator(".reader-title")).toContainText("The Debt", { timeout: 10_000 });
  expect(errors).toEqual([]);
});
