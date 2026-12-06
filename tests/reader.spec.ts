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
