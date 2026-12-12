import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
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

  const before = await label.getAttribute("data-cfi");
  await page.mouse.click(box.x + box.width * 0.9, y); // tap right edge
  await expect(label).not.toHaveAttribute("data-cfi", before!, { timeout: 5000 });

  const after = await label.getAttribute("data-cfi");
  await page.mouse.click(box.x + box.width * 0.1, y); // tap left edge
  await expect(label).not.toHaveAttribute("data-cfi", after!, { timeout: 5000 });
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
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await expect(page.getByText("Settings saved")).toBeVisible();

  await addSample(page);
  await openBook(page);
  await page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first().click();
  await page.locator("#chat-q").fill("Who is the keeper?");
  await page.getByRole("button", { name: "Send" }).click();
  const answer = page.locator(".msg.assistant").last();
  await expect(answer.locator(".msg-meta")).toContainText(/¢.*Flash-Lite/, { timeout: 20_000 });

  // The answer cites a passage; tapping the cite opens it in a preview.
  await answer.locator(".cite").first().click();
  await expect(page.locator(".peek")).toBeVisible();
  await expect(page.locator(".peek")).toContainText("Source");
  await page.locator(".peek").getByRole("button", { name: /close/i }).click();
  await expect(page.locator(".peek")).toHaveCount(0);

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
  const before = await label.getAttribute("data-cfi");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(label).not.toHaveAttribute("data-cfi", before!);
  const mid = await label.getAttribute("data-cfi");
  await page.getByRole("button", { name: "Previous page" }).click();
  await expect(label).not.toHaveAttribute("data-cfi", mid!);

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

  // All books: a card per book with the name in it, how often, and where it first appears...
  await page.getByRole("button", { name: "All books" }).click();
  const card = page.locator(".find-book").filter({ hasText: "Hostile Test Book" });
  await expect(card).toHaveCount(1);
  await expect(card.locator(".find-book-count")).toHaveText(/^\d+ match(es)?$/);
  await expect(card.locator("mark").first()).toHaveText(/silas crane/i);
  await expect(page.locator(".find-hit")).toHaveCount(0);
  // ...opening one lists that book's places, and Back goes to the cards again
  const n = Number((await card.locator(".find-book-count").textContent())!.split(" ")[0]);
  await card.click();
  await expect(page.locator(".find-hit")).toHaveCount(n);
  await expect(page.locator(".find-summary")).toContainText("Hostile Test Book");
  await page.locator(".find-back").click();
  await expect(card).toBeVisible();
  await expect(page.locator(".find-hit")).toHaveCount(0);
  await page.getByRole("button", { name: "This book" }).click();

  // A result opens in a temporary copy; your own place doesn't move.
  await hit.click();
  const peek = page.locator(".peek");
  await expect(peek).toBeVisible();
  await expect(peek.locator(".peek-where")).toContainText("The Debt");
  await expect(peek.frameLocator("iframe").first().locator("body")).toContainText("Silas Crane", { timeout: 10_000 });
  await expect(page.locator(".reader-title")).toContainText("The Keeper");
  await peek.getByRole("button", { name: "Close search result" }).click();
  await expect(peek).toHaveCount(0);
  await expect(page.locator(".reader-title")).toContainText("The Keeper");

  // "Read from here" moves your place to the result.
  await page.getByRole("button", { name: "Find in books" }).click();
  await page.locator(".find-hit").first().click();
  await page.locator(".peek").getByRole("button", { name: "Read from here" }).click();
  await expect(page.locator(".reader-title")).toContainText("The Debt", { timeout: 10_000 });
  expect(errors).toEqual([]);
});

test("links inside the book go to the right chapter", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  const frame = await openBook(page);
  await frame.locator("#to-debt").click();
  await expect(page.locator(".reader-title")).toContainText("The Debt", { timeout: 10_000 });
  expect(page.url()).toContain("#/book/");
  expect(errors).toEqual([]);
});

test("a picture bigger than the page fits on one page", async ({ page }) => {
  await addSample(page);
  const frame = await openBook(page);
  await frame.locator("#to-debt").click();
  await expect(page.locator(".reader-title")).toContainText("The Debt", { timeout: 10_000 });
  const fits = await page.locator(".viewer iframe").first().evaluate((iframe: HTMLIFrameElement) => {
    const img = iframe.contentDocument!.getElementById("map")!;
    const r = img.getBoundingClientRect();
    return { h: r.height, frameH: iframe.clientHeight, w: r.width };
  });
  expect(fits.h).toBeGreaterThan(50);
  expect(fits.h).toBeLessThanOrEqual(fits.frameH);
});

test("press and hold selects words with our bar, not the browser's", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "touch screens");
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  // where are the words "Maren" and "Holt" inside the page?
  const pts = await iframe.evaluate((f: HTMLIFrameElement) => {
    const doc = f.contentDocument!;
    const p = Array.from(doc.querySelectorAll("p")).find((x) => x.textContent!.startsWith("Maren Holt"))!;
    const t = p.firstChild as Text;
    const at = (i: number) => { const r = doc.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; };
    return { a: at(1), b: at(7) };
  });
  const fire = (type: string, x: number, y: number) => iframe.evaluate((f: HTMLIFrameElement, [type, x, y]) => {
    const doc = f.contentDocument!;
    (doc.elementFromPoint(x as number, y as number) ?? doc.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 7, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
  }, [type, x, y] as const);
  await fire("pointerdown", pts.a.x, pts.a.y);
  await page.waitForTimeout(800);
  await fire("pointermove", pts.b.x, pts.b.y);
  await fire("pointerup", pts.b.x, pts.b.y);
  await expect(page.locator(".sel-bar")).toBeVisible();
  await expect(page.locator(".sel-bar").getByRole("button", { name: "Ask about this" })).toBeVisible();
  // the bar sits beside the selected words, not on top of them
  const bar = (await page.locator(".sel-bar").boundingBox())!;
  const fb = (await iframe.boundingBox())!;
  const wordTop = fb.y + pts.a.y - 10, wordBottom = fb.y + pts.b.y + 10;
  expect(bar.y + bar.height <= wordTop || bar.y >= wordBottom).toBe(true);
  // the browser's own selection stays empty, so its Copy/Look Up menu never appears
  expect(await iframe.evaluate((f: HTMLIFrameElement) => f.contentWindow!.getSelection()!.toString())).toBe("");

  await page.locator(".sel-bar").getByRole("button", { name: /Find/ }).click();
  await page.locator(".sel-bar").getByRole("button", { name: "All books" }).click();
  await expect(page.locator("#find-q")).toHaveValue("Maren Holt");
  await expect(page.locator(".find-summary")).toContainText(/match/);
});

test("hold at the page edge to select across pages; prompts follow the selection", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "touch screens");
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  const fire = (type: string, x: number, y: number) => iframe.evaluate((f: HTMLIFrameElement, [type, x, y]) => {
    const doc = f.contentDocument!;
    (doc.elementFromPoint(x as number, y as number) ?? doc.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 7, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
  }, [type, x, y] as const);
  const start = await iframe.evaluate((f: HTMLIFrameElement) => {
    const doc = f.contentDocument!;
    const t = Array.from(doc.querySelectorAll("p")).find((x) => x.textContent!.startsWith("Maren Holt"))!.firstChild as Text;
    const r = doc.createRange(); r.setStart(t, 1); r.setEnd(t, 2); const b = r.getBoundingClientRect();
    return { x: b.left + 2, y: b.top + b.height / 2 };
  });

  // one word → "Tell me about"
  await fire("pointerdown", start.x, start.y);
  await page.waitForTimeout(800);
  await fire("pointerup", start.x, start.y);
  await page.locator(".sel-bar").getByRole("button", { name: /Ask about this/ }).click();
  await expect(page.locator(".quick")).toContainText("Tell me about Maren");
  await expect(page.locator(".quick .pill-var").first()).toHaveText("Maren");
  await expect(page.locator(".quick")).not.toContainText("Catch me up");
  await expect(page.locator(".quick")).toContainText("Summarize The Keeper");
  await page.getByRole("button", { name: "Close chat" }).first().click();

  // hold, drag to the right edge, wait: the page turns and the selection carries on
  const label = page.locator(".pos-label");
  const cfi = await label.getAttribute("data-cfi");
  const frameBox = (await iframe.boundingBox())!;
  const v = (await page.locator(".viewer").boundingBox())!;
  const edgeX = v.x + v.width - 12 - frameBox.x, midY = start.y + 200;
  await fire("pointerdown", start.x, start.y);
  await page.waitForTimeout(800);
  await fire("pointermove", edgeX, midY);
  await expect(label).not.toHaveAttribute("data-cfi", cfi!, { timeout: 3000 });
  await page.waitForTimeout(500);
  await fire("pointermove", edgeX - 120, midY);
  await fire("pointerup", edgeX - 120, midY);
  await page.locator(".sel-bar").getByRole("button", { name: /Ask about this/ }).click();
  await expect(page.locator(".quick")).toContainText("Summarize this passage");
  const quote = await page.locator(".quote-chip").textContent();
  expect(quote!.length).toBeGreaterThan(130);
});

test("uniform look evens out a book's own fonts; the switch brings them back", async ({ page }) => {
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  // give one paragraph its own odd font and size, as some books do
  const size = () => iframe.evaluate((f: HTMLIFrameElement) => {
    const doc = f.contentDocument!;
    const p = doc.querySelectorAll("p")[1] as HTMLElement;
    p.style.setProperty("font-size", "9px");
    p.style.setProperty("font-family", "Courier");
    const body = getComputedStyle(doc.body).fontSize;
    return { p: getComputedStyle(p).fontSize, body, family: getComputedStyle(p).fontFamily };
  });
  const on = await size();
  expect(on.p).toBe(on.body);
  expect(on.family).toContain("Literata");

  await page.getByRole("button", { name: "Text size and theme" }).click();
  await page.getByRole("switch", { name: /book’s own fonts/ }).click();
  await expect.poll(async () => (await size()).p).toBe("9px");
});

test("a quick tap after a selection clears it and never selects", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "touch screens");
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  const fire = (type: string, x: number, y: number) => iframe.evaluate((f: HTMLIFrameElement, [type, x, y]) => {
    const doc = f.contentDocument!;
    (doc.elementFromPoint(x as number, y as number) ?? doc.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 7, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
  }, [type, x, y] as const);
  const pts = await iframe.evaluate((f: HTMLIFrameElement) => {
    const doc = f.contentDocument!;
    const t = Array.from(doc.querySelectorAll("p")).find((x) => x.textContent!.startsWith("She read"))!.firstChild as Text;
    const at = (i: number) => { const r = doc.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; };
    return { a: at(5), b: at(30) };
  });
  const boxes = () => page.locator(".sel-layer > div").count();

  await fire("pointerdown", pts.a.x, pts.a.y);
  await page.waitForTimeout(800);
  await fire("pointerup", pts.a.x, pts.a.y);
  await expect(page.locator(".sel-bar")).toBeVisible();
  expect(await boxes()).toBeGreaterThan(0);

  // quick tap on another word
  await fire("pointerdown", pts.b.x, pts.b.y);
  await page.waitForTimeout(120);
  await fire("pointerup", pts.b.x, pts.b.y);
  await page.waitForTimeout(1000);
  await expect(page.locator(".sel-bar")).toBeHidden();
  expect(await boxes()).toBe(0);

  // even if the lift arrives only as a touchend, a tap still doesn't select
  await fire("pointerdown", pts.b.x, pts.b.y);
  await page.waitForTimeout(120);
  await iframe.evaluate((f: HTMLIFrameElement) => f.contentDocument!.dispatchEvent(Object.assign(new Event("touchend"), { touches: [] })));
  await page.waitForTimeout(1000);
  expect(await boxes()).toBe(0);

  // after a hold, the lift may come only as a touchend: the bar must show right away
  await fire("pointerdown", pts.a.x, pts.a.y);
  await page.waitForTimeout(800);
  await iframe.evaluate((f: HTMLIFrameElement) => f.contentDocument!.dispatchEvent(Object.assign(new Event("touchend"), { touches: [] })));
  await expect(page.locator(".sel-bar")).toBeVisible();

  // the tint is one see-through layer, so overlapping boxes (italics) don't darken
  const op = await page.locator(".sel-layer").evaluate((l) => getComputedStyle(l).opacity);
  expect(Number(op)).toBeLessThan(0.5);
});

test("layout menu switches between one and two pages", async ({ page }, info) => {
  test.skip(info.project.name !== "duo-open", "needs a wide screen");
  await addSample(page);
  await openBook(page);
  const widest = () => page.locator(".viewer iframe").first().evaluate((f: HTMLIFrameElement) => {
    const doc = f.contentDocument!;
    const fl = f.getBoundingClientRect().left;
    let w = 0;
    for (const p of Array.from(doc.querySelectorAll("p"))) for (const r of Array.from(p.getClientRects())) {
      const left = fl + r.left;
      if (left >= 0 && left < innerWidth) w = Math.max(w, r.width);
    }
    return w;
  });
  const viewerW = (await page.locator(".viewer").boundingBox())!.width;
  expect(await widest()).toBeLessThan(viewerW * 0.55); // Auto on a wide screen: two pages

  await page.getByRole("button", { name: "Text size and theme" }).click();
  await page.getByRole("group", { name: "Page layout" }).getByRole("button", { name: "One" }).click();
  await expect.poll(widest).toBeGreaterThan(viewerW * 0.6);

  await page.getByRole("group", { name: "Page layout" }).getByRole("button", { name: "Two" }).click();
  await expect.poll(widest).toBeLessThan(viewerW * 0.55);
});

test("slide the chat panel open and closed with a finger", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await openBook(page);
  const opener = page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first();
  const chat = page.locator(".chat:not(.search-panel)");
  const wide = (page.viewportSize()?.width ?? 0) >= 600;

  // Drag the opener inwards: the panel follows and stays open.
  const o = (await opener.boundingBox())!;
  await page.mouse.move(o.x + o.width / 2, o.y + o.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(o.x + o.width / 2 - (wide ? i * 40 : 0), o.y + o.height / 2 - (wide ? 0 : i * 60));
  }
  await page.waitForTimeout(150); // a slow release, not a flick
  await page.mouse.up();
  await expect(chat).toHaveAttribute("aria-hidden", "false");

  // Grab the handle and slide it away: it closes.
  await page.waitForTimeout(400);
  const hd = (await chat.locator(".chat-handle").boundingBox())!;
  await page.mouse.move(hd.x + hd.width / 2, hd.y + hd.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(hd.x + hd.width / 2 + (wide ? i * 30 : 0), hd.y + hd.height / 2 + (wide ? 0 : i * 40));
  }
  await page.mouse.up();
  await expect(chat).toHaveAttribute("aria-hidden", "true");

  // A short drag snaps back open.
  await opener.click();
  await expect(chat).toHaveAttribute("aria-hidden", "false");
  await page.waitForTimeout(400);
  const hd2 = (await chat.locator(".chat-handle").boundingBox())!;
  await page.mouse.move(hd2.x + hd2.width / 2, hd2.y + hd2.height / 2);
  await page.mouse.down();
  await page.mouse.move(hd2.x + hd2.width / 2 + (wide ? 30 : 0), hd2.y + hd2.height / 2 + (wide ? 0 : 30));
  await page.waitForTimeout(150);
  await page.mouse.up();
  await expect(chat).toHaveAttribute("aria-hidden", "false");
  expect(errors).toEqual([]);
});

test("chapter names follow the contents list when files and chapters don't line up", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "split.epub"));
  await page.getByRole("button", { name: /Open Split Chapters/ }).click({ timeout: 20_000 });
  const title = page.locator(".reader-title");
  const frame = page.frameLocator(".viewer iframe").first();
  await expect(frame.locator("body")).toContainText(/\w{4,}/, { timeout: 20_000 });

  const contents = page.getByRole("button", { name: "Contents" });
  const go = async (name: string) => {
    await contents.click();
    await page.locator(".toc-item", { hasText: name }).click();
  };
  await go("Chapter One");
  await expect(title).toContainText("Chapter One");
  // the second file of chapter one has no contents entry: it's still chapter one
  const turn = page.locator(".turn-edge").last();
  for (let i = 0; i < 40 && !(await frame.locator("body").textContent())!.includes("carries on"); i++) await turn.click();
  await expect(title).toContainText("Chapter One");
  // two chapters share a file: each is named where it starts
  await go("Chapter Three");
  await expect(title).toContainText("Chapter Three");
  await go("Chapter Two");
  await expect(title).toContainText("Chapter Two");
  await page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first().click();
  await expect(page.locator(".quick")).toContainText("Summarize Chapter Two");
  expect(errors).toEqual([]);
});

test("the ⋯ menu marks a book read (green check) and deletes it", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await expect(page.getByRole("button", { name: "Add EPUB from Files" })).toContainText("Add book");
  const tile = page.locator(".tile", { has: page.getByRole("button", { name: /Open The Light at Gull Point/ }) });
  await expect(tile.locator(".read-badge")).toHaveCount(0);
  await tile.getByRole("button", { name: /More options/ }).click();
  await page.getByRole("menuitem", { name: "Mark as read" }).click();
  await expect(tile.locator(".read-badge")).toBeVisible();
  await expect(tile).toContainText("Finished");

  // tapping elsewhere closes the menu without doing anything
  await tile.getByRole("button", { name: /More options/ }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.locator("h1").click();
  await expect(page.getByRole("menu")).toHaveCount(0);

  page.once("dialog", (d) => d.accept());
  await tile.getByRole("button", { name: /More options/ }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page.getByRole("button", { name: /Open The Light at Gull Point/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("tap the middle to fade the bars away; the page doesn't move; Ask stays", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  const tapAt = async (fx: number, fy: number) => {
    const s = (await page.locator(".viewer").boundingBox())!;
    const f = (await iframe.boundingBox())!;
    const x = s.x + s.width * fx - f.x, y = s.y + s.height * fy - f.y;
    await iframe.evaluate((fr: HTMLIFrameElement, [x, y]) => {
      const doc = fr.contentDocument!;
      (doc.elementFromPoint(x, y) ?? doc.body).dispatchEvent(new MouseEvent("click", { clientX: x, clientY: y, bubbles: true, view: fr.contentWindow }));
    }, [x, y] as const);
  };
  const label = page.locator(".pos-label");
  const cfi = await label.getAttribute("data-cfi");
  const box0 = await page.locator(".viewer").boundingBox();
  const ask = page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first();
  await expect(ask).toBeVisible();

  await tapAt(0.5, 0.5);
  await expect(page.locator(".bar.top")).toBeHidden();
  await expect(page.locator(".bar.bottom")).toBeHidden();
  await expect(page.locator(".reader.immersive .bar.top")).toHaveCSS("opacity", "0");
  await expect(ask).toBeVisible();
  await page.waitForTimeout(400);
  expect(await page.locator(".viewer").boundingBox()).toEqual(box0); // nothing re-laid out
  await expect(label).toHaveAttribute("data-cfi", cfi!);

  // a tap in the empty margin below the text brings them back
  const v = box0!;
  await page.mouse.click(v.x + v.width / 2, v.y + v.height + 20);
  await expect(page.locator(".bar.bottom")).toBeVisible();
  await expect(page.locator(".bar.top")).toBeVisible();
  expect(await page.locator(".viewer").boundingBox()).toEqual(box0);

  // and so does a tap at the very top of the text
  await tapAt(0.5, 0.5);
  await expect(page.locator(".bar.top")).toBeHidden();
  await page.waitForTimeout(300);
  await tapAt(0.5, 0.04);
  await expect(page.locator(".bar.top")).toBeVisible();
  await expect(label).toHaveAttribute("data-cfi", cfi!);
  expect(errors).toEqual([]);
});
test("back from a chapter's first page lands on its true last page, even when the font arrives late", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "single-page layout check");
  await addSample(page);
  await openBook(page);
  const label = page.locator(".pos-label");
  // forward until the next chapter starts
  const section = async () => Number((await label.getAttribute("data-cfi"))!.match(/^epubcfi\(\/6\/(\d+)/)![1]);
  const first = await section();
  for (let i = 0; i < 40 && (await section()) === first; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(150); }
  expect(await section()).toBeGreaterThan(first);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(section).toBe(first);
  // the book's font arrives late and is wider: the chapter now takes several more pages
  const frame = page.frameLocator(".viewer iframe").first();
  await frame.locator("body").evaluate((b) => {
    const d = b.ownerDocument;
    const last = [...d.querySelectorAll("p")].filter((p) => (p.textContent ?? "").trim()).pop()!;
    last.id = "the-end";
    const st = d.createElement("style");
    st.textContent = "html body p:not(#the-end) { padding-bottom: 60vh !important; }";
    d.head.appendChild(st);
    d.fonts.dispatchEvent(new Event("loadingdone"));
  });
  // still on the last page: the end of the chapter is what's showing
  await expect(frame.locator("#the-end")).toBeInViewport({ timeout: 4000 });
});

// Google's voice was taken out (our own voice replaces it); these come back with it.
test.skip("read aloud: plays paragraph by paragraph, follows along, and keeps the audio", async ({ page }) => {
  const errors = watchErrors(page);
  // Test browsers here can't play sound: stand in for the speaker, each clip "plays" for 1 s.
  await page.addInitScript(() => {
    type T = HTMLMediaElement & { _t?: number };
    HTMLMediaElement.prototype.play = function (this: T) {
      clearTimeout(this._t);
      this._t = window.setTimeout(() => this.dispatchEvent(new Event("ended")), 1000);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: T) { clearTimeout(this._t); };
  });
  const asked: string[] = [];
  let requests = 0;
  page.on("request", (r) => {
    if (!r.url().includes("/v1beta/interactions")) return;
    requests++;
    const content = JSON.parse(r.postData() ?? "{}").input[0].content as { text: string; annotations: { style: string }[] }[];
    // steady reading: one stretch per paragraph, read calmly; several paragraphs to a request
    for (const c of content) asked.push(c.annotations[0].style === "calm, even audiobook narration" ? c.text : "NOT STEADY");
  });
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await addSample(page);
  const frame = await openBook(page);

  await page.getByRole("button", { name: "Read aloud" }).click();
  const bar = page.getByRole("group", { name: "Reading aloud" });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("button", { name: "Back to the voice" })).toBeHidden();
  await expect(frame.locator(".tts-current")).toHaveText("The Keeper", { timeout: 10_000 });
  // the voice moves on by itself, and the page lights up what it's reading
  await expect(frame.locator(".tts-current")).toContainText("Maren Holt", { timeout: 15_000 });

  await bar.getByRole("button", { name: "Next paragraph" }).click();
  await expect(frame.locator(".tts-current")).toContainText("She read it standing", { timeout: 10_000 });
  // turning a page yourself stops the page following, but the light keeps up with the voice
  const lit = await frame.locator(".tts-current").textContent();
  await page.keyboard.press("ArrowRight");
  await expect(bar.getByRole("button", { name: "Back to the voice" })).toBeVisible();
  await expect(frame.locator(".tts-current")).not.toHaveText(lit!, { timeout: 15_000 });
  // ...and the place kept in the book is the voice's, not the page you turned to
  const shown = await page.locator(".pos-label").getAttribute("data-cfi");
  await page.waitForTimeout(1000);
  const kept = await page.evaluate(async () => {
    const { db } = await import("/src/db.ts");
    return (await (await db()).getAll("books"))[0].cfi as string;
  });
  expect(kept).not.toBe(shown);
  await bar.getByRole("button", { name: "Back to the voice" }).click();
  await bar.getByRole("button", { name: "Reading speed" }).click();
  await expect(bar.getByRole("button", { name: "Reading speed" })).toHaveText("1.15×");

  await bar.getByRole("button", { name: "Stop reading aloud" }).click();
  await expect(bar).toBeHidden();
  await expect(frame.locator(".tts-current")).toHaveCount(0);

  // nothing is ever made twice: played and made-ahead paragraphs come from the phone
  const before = asked.length;
  // play again on the same page: it carries on where it stopped, not from the top of the page...
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(frame.locator(".tts-current")).toHaveCount(1, { timeout: 10_000 });
  await expect(frame.locator(".tts-current")).not.toHaveText("The Keeper");
  // ...and going back paragraph by paragraph replays them from the phone's copy
  for (let n = 0; n < 20 && (await frame.locator(".tts-current").textContent().catch(() => "")) !== "The Keeper"; n++) {
    await bar.getByRole("button", { name: "Previous paragraph" }).click();
    await page.waitForTimeout(150);
  }
  await expect(frame.locator(".tts-current")).toHaveText("The Keeper", { timeout: 10_000 });
  await page.waitForTimeout(500);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked).not.toContain("NOT STEADY");
  // Google allows only so many requests: several paragraphs go in each one
  expect(requests).toBeLessThan(asked.length / 2);
  expect(new Set(asked).size).toBe(asked.length);
  expect(asked.slice(before)).not.toContain("The Keeper");
  // the page turns by itself when the voice reaches the next one
  const label = page.locator(".pos-label");
  const firstPage = await label.getAttribute("data-cfi");
  await expect(frame.locator(".tts-current")).toContainText("Skip ahead", { timeout: 20_000 });
  if (test.info().project.name === "iphone") await expect(label).not.toHaveAttribute("data-cfi", firstPage!);
  await expect(frame.locator(".tts-current")).toBeInViewport();
  await page.getByRole("button", { name: "Stop reading aloud" }).click();

  await page.goto("/#/spending");
  await expect(page.getByText("Read aloud").first()).toBeVisible();
  expect(errors).toEqual([]);
});

// Google's voice was taken out (our own voice replaces it); these come back with it.
test.skip("screen off while reading aloud: no page turns meanwhile, the right page at once when it's back", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "page turns are an iPhone-layout check");
  await page.addInitScript(() => {
    type T = HTMLMediaElement & { _t?: number };
    HTMLMediaElement.prototype.play = function (this: T) {
      clearTimeout(this._t);
      this._t = window.setTimeout(() => this.dispatchEvent(new Event("ended")), 300);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: T) { clearTimeout(this._t); };
    // the test can turn the "screen" off and on
    let hidden = false;
    Object.defineProperty(document, "visibilityState", { get: () => (hidden ? "hidden" : "visible") });
    (window as unknown as { screenOff(on: boolean): void }).screenOff = (on) => { hidden = on; document.dispatchEvent(new Event("visibilitychange")); };
  });
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await addSample(page);
  const frame = await openBook(page);
  const label = page.locator(".pos-label");
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(frame.locator(".tts-current")).toHaveText("The Keeper", { timeout: 10_000 });
  const firstPage = await label.getAttribute("data-cfi");
  await page.evaluate(() => (window as unknown as { screenOff(on: boolean): void }).screenOff(true));
  // the voice reads on to a later page (a dozen paragraphs); the page doesn't move while nobody looks
  await page.waitForTimeout(8000);
  await expect(label).toHaveAttribute("data-cfi", firstPage!);
  // …but the place in the book follows the voice, so the app opens there even after a reload
  const saved = await page.evaluate(async () => {
    const { db } = await import("/src/db.ts");
    const books = await (await db()).getAll("books");
    return books[0].cfi as string;
  });
  expect(saved).not.toBe(firstPage);
  await page.evaluate(() => (window as unknown as { screenOff(on: boolean): void }).screenOff(false));
  await expect(label).not.toHaveAttribute("data-cfi", firstPage!, { timeout: 5000 });
  await expect(frame.locator(".tts-current")).not.toHaveText("The Keeper");
  await expect(frame.locator(".tts-current")).toBeInViewport();
});

test("desktop audiobook: one yes generates it, a % beside the headphones, voices changed later; never sends the Gemini key", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "one layout is enough");
  await page.addInitScript(() => {
    type T = HTMLMediaElement & { _t?: number };
    HTMLMediaElement.prototype.play = function (this: T) {
      clearTimeout(this._t);
      this._t = window.setTimeout(() => this.dispatchEvent(new Event("ended")), 300);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: T) { clearTimeout(this._t); };
  });
  const sent: { chunks: { text: string; pause: number }[]; startAt: number; run: boolean }[] = [];
  const headers: Record<string, string>[] = [];
  let asks = 0, starts = 0, voicesAsked = 0, lists = 0, startQuery = "?";
  const more: string[] = [];
  const picks: [string, number][] = [];
  const people = [
    { name: "Maren Holt", about: "The lighthouse keeper at Gull Point", voice: "Female, about forty-five, from Cornwall, soft West Country accent. Low, weathered, dry and unhurried.", lines: 12, choices: 0, picked: -1, making: true },
    { name: "Tobias", about: "A boatman who brings the supplies", lines: 4, choices: 0, picked: -1, making: true },
    // someone whose voice changes partway: a tile (and voice) for the later stage too
    { name: "Tobias (old)", about: "Tobias, older", voice: "Male, about eighty, from Cornwall, broad Cornish accent. Thin and wheezy.", lines: 2, choices: 0, picked: -1, making: true },
    // a big cast: the list scrolls to the last of them
    ...[...Array(10).keys()].map((k) => ({ name: `Villager ${k + 1}`, about: "Someone from the village", lines: 2, choices: 0, picked: -1, making: true })),
  ];
  await page.route("https://desktop.test/**", async (route) => {
    const r = route.request();
    headers.push(r.headers());
    const url = new URL(r.url());
    // not started: nothing made; started: voicing a stretch, 6 of its 8 paragraphs done
    const progress = starts
      ? { id: "x", title: "t", total: 40, done: 3, made: 0.1, listen: { ready: false, at: 0.3, inMin: 12 }, readyFrom: 0, aheadCount: 3, running: true, stage: { step: "voice", done: 6, total: 8, since: Date.now() } }
      : { id: "x", title: "t", total: 40, done: 0, readyFrom: 0, aheadCount: 0, running: false };
    if (r.method() === "PUT") { sent.push(JSON.parse(r.postData()!)); return route.fulfill({ json: progress }); }
    if (url.pathname.endsWith("/cast/find")) return route.fulfill({ json: { people } });
    // a first voice each is made on the desktop; they arrive on the next look
    if (url.pathname.endsWith("/cast/voices")) { voicesAsked++; return route.fulfill({ json: { people } }); }
    if (url.pathname.endsWith("/cast")) {
      if (lists++ >= 0) people.forEach((p) => { if (!p.choices) Object.assign(p, { choices: 1, picked: 0, making: false }); });
      return route.fulfill({ json: { people } });
    }
    if (url.pathname.endsWith("/start")) { starts++; startQuery = url.search; return route.fulfill({ json: progress }); }
    const who = (n: string) => people.find((p) => p.name === decodeURIComponent(n))!;
    const m = url.pathname.match(/\/cast\/([^/]+)\/more$/);
    if (m) { const p = who(m[1]); more.push(`${p.name}:${url.searchParams.get("n")}`); p.choices++; return route.fulfill({ json: { person: p } }); }
    const pick = url.pathname.match(/\/cast\/([^/]+)\/pick\/(\d+)$/);
    if (pick) { const p = who(pick[1]); p.picked = Number(pick[2]); picks.push([p.name, p.picked]); return route.fulfill({ json: { person: p, redo: 0 } }); }
    const clip = url.pathname.match(/\/clip\/(\d+)$/) ?? url.pathname.match(/\/cast\/[^/]+\/(\d+)$/);
    if (clip) {
      // the first part asked for isn't ready the first time: the phone waits and asks again
      if (url.pathname.includes("/clip/") && asks++ === 0) return route.fulfill({ status: 202, json: { ready: false, ...progress } });
      const rate = 8000, n = rate / 4, b = Buffer.alloc(44 + n * 2);
      b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
      b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
      b.write("data", 36); b.writeUInt32LE(n * 2, 40);
      return route.fulfill({ status: 200, body: b, headers: { "content-type": "audio/wav" } });
    }
    return route.fulfill({ json: progress });
  });
  let google = 0;
  page.on("request", (r) => { if (r.url().includes("/v1beta/interactions") && /-tts"/.test(r.postData() ?? "")) google++; }); // Google's voice (a chapter summary may be asked meanwhile)
  await page.goto("/");
  await page.evaluate(async () => {
    const { saveSettings } = await import("/src/db.ts");
    await saveSettings({ geminiKey: "AIza-secret-key", desktopUrl: "https://desktop.test", desktopToken: "desk-code", voiceEngine: "chatterbox" });
  });
  await addSample(page);
  // ask again quickly when a part isn't ready (after the page has loaded for good)
  await page.evaluate(async () => (await import("/src/narrator.ts")).setDesktopWait(200));
  const frame = await openBook(page);

  // Chatterbox is the voice in Settings: the audiobook button asks first; Cancel does nothing
  page.once("dialog", (d) => d.dismiss());
  await page.getByRole("button", { name: "Read aloud" }).click();
  await page.waitForTimeout(300);
  expect(sent).toHaveLength(0);
  expect(starts).toBe(0);
  // yes: the book goes over and is started, a voice picked for everyone; how far it's got shows beside the headphones
  page.once("dialog", (d) => { expect(d.message()).toContain("Generate the audiobook"); void d.accept(); });
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect.poll(() => starts).toBe(1);
  expect(startQuery).toBe("");
  expect(sent).toHaveLength(1);
  expect(sent[0].run).toBe(false);
  expect(sent[0].startAt).toBe(0);
  expect(sent[0].chunks[0].text).toContain("The Keeper");
  expect(sent[0].chunks.length).toBeGreaterThan(10);
  // a new chapter starts after a longer quiet; the very first piece has none
  expect(sent[0].chunks[0].pause).toBe(0);
  expect(Math.max(...sent[0].chunks.map((c) => c.pause))).toBeGreaterThanOrEqual(2500);
  await expect(page.locator(".listen-badge")).toHaveText("10%");
  const setup = page.getByRole("dialog", { name: "Generate Audiobook" });
  await expect(setup).toHaveCount(0); // no setup on the way: voices are changed later, if one doesn't suit

  // the headphones again: it reads as it's made
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(page.getByText(/still making this part/)).toBeVisible();
  await expect(frame.locator(".tts-current")).toHaveText("The Keeper", { timeout: 10_000 });
  await expect(frame.locator(".tts-current")).toContainText("Maren Holt", { timeout: 10_000 });
  await expect(page.locator(".listen-bar").getByRole("button", { name: "Audiobook generated: 10%" })).toBeVisible();
  // the voices button on the read-aloud bar: the step it's on, and the character voices
  await page.locator(".listen-bar").getByRole("button", { name: "Voices" }).click();
  // one bar for the whole book, with a mark where listening can start
  await expect(page.getByRole("progressbar")).toHaveCount(1);
  await expect(page.getByRole("progressbar", { name: "Audiobook made" })).toHaveAttribute("aria-valuenow", "10");
  await expect(page.locator(".stage-mark")).toHaveAttribute("style", /left:\s*30%/);
  await expect(page.getByText("You can start listening in about 12 min (at the mark)")).toBeVisible();
  await page.getByRole("button", { name: "Character voices" }).click();

  // voices: the cast as a playbill, each tile with who they are, how they should sound in plain words, and a play button
  await expect(setup.locator(".bill").first()).toBeVisible();
  const maren = setup.locator(".bill").filter({ hasText: "Maren Holt" });
  await expect(maren.getByText("The lighthouse keeper at Gull Point")).toBeVisible();
  await expect(maren.locator(".chip-tag")).toHaveText(["Woman", "age 45", "from Cornwall", "Soft West Country accent"]);
  await expect(maren.getByText("Low, weathered, dry and unhurried.")).toBeVisible();
  await expect(setup.getByRole("button", { name: "Play Maren Holt’s voice" })).toBeEnabled({ timeout: 6000 });
  await expect(setup.locator(".bill").filter({ hasText: "Tobias (old)" }).locator(".chip-tag")).toHaveText(["Man", "age 80", "from Cornwall", "Broad Cornish accent"]);
  // a big cast scrolls to the last of them
  await setup.getByText("Villager 10").scrollIntoViewIfNeeded();
  await expect(setup.getByText("Villager 10")).toBeInViewport();
  await setup.getByRole("button", { name: "Play Tobias’s voice" }).click();
  // a tile opens its sheet: try another while the others can still be heard; then go back to the first take
  await maren.click();
  const sheet = setup.getByRole("dialog", { name: "Maren Holt" });
  await expect(sheet.locator(".chip-tag")).toHaveText(["Woman", "age 45", "from Cornwall", "Soft West Country accent"]);
  // no line counts; the sheet shows all of itself (it scrolls if it must, nothing squeezed or cut off)
  await expect(setup.getByText(/\d+ lines?\b/)).toHaveCount(0);
  expect(await sheet.locator(".person-scroll").evaluate((el) => [...el.children].every((k) => k.scrollHeight <= k.clientHeight + 1))).toBe(true);
  await sheet.getByRole("button", { name: "Done" }).scrollIntoViewIfNeeded();
  await expect(sheet.getByRole("button", { name: "Done" })).toBeInViewport();
  await sheet.getByRole("button", { name: "Try another" }).click();
  await expect(sheet.getByRole("group", { name: "Maren Holt’s voices" }).getByRole("button", { name: "Voice 2" })).toHaveAttribute("aria-pressed", "true");
  expect(more).toEqual(["Maren Holt:1"]);
  // one tap picks a take, marked at once, with nothing rebuilt under the finger (it flickered and took two taps)
  await sheet.evaluate((el) => { (el as HTMLElement).dataset.same = "1"; });
  await sheet.getByRole("group", { name: "Maren Holt’s voices" }).getByRole("button", { name: "Voice 1" }).click();
  await expect(setup.locator('[role="dialog"][data-same="1"]')).toHaveCount(1);
  await expect(sheet.getByRole("group", { name: "Maren Holt’s voices" }).getByRole("button", { name: "Voice 1" })).toHaveAttribute("aria-pressed", "true");
  expect(picks).toEqual([["Maren Holt", 1], ["Maren Holt", 0]]);
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(sheet).toBeHidden();
  // it also closes with its close button, and by dragging its top down
  await maren.click();
  await sheet.getByRole("button", { name: "Close Maren Holt" }).click();
  await expect(sheet).toBeHidden();
  await maren.click();
  const grab = (await sheet.locator(".person-top").boundingBox())!;
  await page.mouse.move(grab.x + 60, grab.y + 15);
  await page.mouse.down();
  for (const dy of [40, 100, 180, 260]) await page.mouse.move(grab.x + 60, grab.y + 15 + dy);
  await page.mouse.up();
  await expect(sheet).toBeHidden();
  // a small drag springs back
  await maren.click();
  const g2 = (await sheet.locator(".person-top").boundingBox())!;
  await page.mouse.move(g2.x + 60, g2.y + 15); await page.mouse.down(); await page.mouse.move(g2.x + 60, g2.y + 35); await page.mouse.up();
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(setup.getByRole("button", { name: "Done", exact: true })).toBeVisible();
  await setup.getByRole("button", { name: "Close" }).click();
  expect(sent).toHaveLength(1); // not sent again
  expect(starts).toBe(1);
  await page.getByRole("button", { name: "Stop reading aloud" }).click();
  expect(google).toBe(0);
  expect(headers.every((h) => h["x-desktop-token"] === "desk-code" && !("x-goog-api-key" in h))).toBe(true);
  expect(JSON.stringify(sent)).not.toContain("AIza");
});

test("read aloud without the desktop says where to set it up", async ({ page }) => {
  await addSample(page);
  await openBook(page);
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(page.getByText(/needs your desktop.*Settings/)).toBeVisible();
});

// Google's voice was taken out (our own voice replaces it); these come back with it.
test.skip("expressive reading: Claude marks tone changes, Gemini performs them, with pauses", async ({ page }) => {
  const errors = watchErrors(page);
  await page.addInitScript(() => {
    type T = HTMLMediaElement & { _t?: number };
    (window as unknown as { plays: number }).plays = 0;
    HTMLMediaElement.prototype.play = function (this: T) {
      (window as unknown as { plays: number }).plays++;
      clearTimeout(this._t);
      this._t = window.setTimeout(() => this.dispatchEvent(new Event("ended")), 300);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: T) { clearTimeout(this._t); };
  });
  const sent: { model: string; content: { text: string; annotations: { style: string }[] }[] }[] = [];
  const directions: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/v1beta/interactions")) {
      const b = JSON.parse(r.postData() ?? "{}");
      if (b.response_format?.type === "audio") sent.push({ model: b.model, content: b.input[0].content });
      else if (String(b.system_instruction).includes("audiobook narrator")) directions.push(b.input.at(-1).content[0].text);
    }
  });
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("group", { name: "Reading style" }).getByRole("button", { name: /Expressive/ }).click();
  await page.getByRole("button", { name: "Save", exact: true }).last().click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await expect(page.getByRole("group", { name: "Voice model" })).toContainText(/Flash-Lite ~\d+¢\/h/);

  await addSample(page);
  const frame = await openBook(page);
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(frame.locator(".tts-current")).toContainText("Maren Holt", { timeout: 15_000 });
  await expect(frame.locator(".tts-current")).toContainText("She read it standing", { timeout: 15_000 });
  await expect(frame.locator(".tts-current")).toContainText("A daughter", { timeout: 15_000 });
  await page.getByRole("button", { name: "Stop reading aloud" }).click();

  // a character's lines carry their voice profile; the narration around them goes back to the narrator
  const all = sent.flatMap((s) => s.content.map((c) => ({ text: c.text, style: c.annotations[0].style })));
  const at = (start: string) => all.findIndex((c) => c.text.startsWith(start));
  expect(all.slice(at("“A daughter,”"), at("“A daughter,”") + 2).map((c) => c.style)).toEqual([
    "as Maren Holt (woman in her forties, low weathered voice, dry and unhurried): dry, quiet, gently",
    "calm, even narration",
  ]);
  // once someone has a voice, later calls are told about them, so the voice stays the same
  const later = directions.slice(1);
  if (later.length) expect(later.every((d) => d.includes("Maren Holt: woman in her forties"))).toBe(true);

  // passages cut where the tone changes, each stretch with its direction and strength
  expect(sent[0].model).toBe("gemini-3.8-flash-lite-tts");
  const m = at("Maren Holt");
  expect(all.slice(m, m + 2).map((c) => c.style)).toEqual(["calm, even narration", "hushed, tense, strongly"]);
  expect(all[m].text).toMatch(/^Maren Holt.*arrived\.$/);
  expect(all[m + 1].text).toMatch(/^It came on the supply boat/);
  // several paragraphs to a request
  expect(sent.length).toBeLessThan(4);
  // quiet after the heading and between paragraphs: more plays than clips
  const plays = await page.evaluate(() => (window as unknown as { plays: number }).plays);
  expect(plays).toBeGreaterThan(3);

  await page.goto("/#/spending");
  await expect(page.getByText("Read aloud · directions")).toBeVisible();
  await expect(page.getByText("Read aloud · voice")).toBeVisible();
  await page.goto("/#/settings");
  await expect(page.getByText(/h read aloud · voice .* · directions/)).toBeVisible();
  expect(errors).toEqual([]);
});

test("settings change only when Save is tapped", async ({ page }) => {
  await page.goto("/#/settings");
  const saves = page.getByRole("button", { name: "Save", exact: true });
  await expect(saves).toHaveCount(2);
  await expect(saves.first()).toBeDisabled();
  await expect(page.getByText("Spending limits")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy debug log" })).toBeHidden();

  // a stray tap is forgotten on leaving
  await page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Dark" }).click();
  await expect(saves.first()).toBeEnabled();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("link", { name: "Back to library" }).click();
  await page.goto("/#/settings");
  await expect(page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "false");

  // tapped back to how it was: nothing to save
  await page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Dark" }).click();
  await page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Paper" }).click();
  await expect(saves.first()).toBeDisabled();

  // saved: it sticks
  await page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "White" }).click();
  await saves.last().click();
  await expect(page.getByText("Settings saved")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "White" })).toHaveAttribute("aria-pressed", "true");

  // the debug log tools are behind five taps on the build number
  for (let i = 0; i < 5; i++) await page.getByText(/^Build /).click();
  await expect(page.getByRole("button", { name: "Copy debug log" })).toBeVisible();
});

test("streamed replies survive being cut anywhere, even between \r and \n", async ({ page }) => {
  await page.goto("/");
  const texts = await page.evaluate(async () => {
    const { saveSettings } = await import("/src/db.ts");
    const { generate } = await import("/src/gemini.ts");
    await saveSettings({ geminiKey: "AIza-test" });
    const words = ['{"name":"Maren ', 'Holt","voice":"woman ', "in ", "her ", 'forties"}'];
    const ev = (e: object) => `event: x\r\ndata: ${JSON.stringify(e)}\r\n\r\n`;
    const body = words.map((w) => ev({ event_type: "step.delta", delta: { type: "text", text: w } })).join("")
      + ev({ event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 5, total_output_tokens: 5 } } });
    const out: string[] = [];
    // cut the stream into two pieces at every possible place
    for (let cut = 1; cut < body.length; cut++) {
      window.fetch = async () => new Response(new ReadableStream({
        start(c) { const enc = new TextEncoder(); c.enqueue(enc.encode(body.slice(0, cut))); c.enqueue(enc.encode(body.slice(cut))); c.close(); },
      }), { headers: { "content-type": "text/event-stream" } });
      out.push((await generate({ model: "m", system: "", turns: [{ role: "user", text: "hi" }], maxTokens: 10 })).text);
    }
    return [...new Set(out)];
  });
  expect(texts).toEqual(['{"name":"Maren Holt","voice":"woman in her forties"}']);
});

test("coming back to the app after iPhone emptied the page draws it again", async ({ page }) => {
  const errors = watchErrors(page);
  await addSample(page);
  const frame = await openBook(page);
  await expect(frame.locator("body")).toContainText("Maren", { timeout: 20_000 });
  const before = await page.locator(".pos-label").getAttribute("data-cfi");
  // what iOS can leave behind: the page's frame emptied while the app was away
  const setVisibility = (v: string) => page.evaluate((v) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => v });
    document.dispatchEvent(new Event("visibilitychange"));
  }, v);
  await setVisibility("hidden");
  await page.locator(".viewer iframe").first().evaluate((f: HTMLIFrameElement) => f.contentDocument!.body.replaceChildren());
  await setVisibility("visible");
  await expect(page.locator(".viewer iframe").first().contentFrame().locator("body")).toContainText("Maren", { timeout: 10_000 });
  await expect(page.locator(".pos-label")).toHaveAttribute("data-cfi", before!);
  expect(errors).toEqual([]);
});

test("one recording of several paragraphs is cut back at the pauses between them", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(async () => {
    const { splitWav, wavSeconds } = await import("/src/tts.ts");
    // three "paragraphs": 1.0 s, 0.5 s and 1.5 s of tone, with short pauses inside and 0.5 s between
    const rate = 8000;
    const parts: number[][] = [[1.0], [0.25, 0.25], [1.5]];
    const pcm: number[] = [];
    const sound = (s: number) => { for (let i = 0; i < rate * s; i++) pcm.push(Math.round(3000 * Math.sin(i / 3))); };
    const quiet = (s: number) => { for (let i = 0; i < rate * s; i++) pcm.push(0); };
    parts.forEach((p, k) => { if (k) quiet(0.5); p.forEach((s, j) => { if (j) quiet(0.15); sound(s); }); });
    const b = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(b);
    const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, pcm.length * 2, true);
    pcm.forEach((x, i) => v.setInt16(44 + i * 2, x, true));
    // text lengths roughly (not exactly) in proportion to the audio
    return splitWav(b, [90, 70, 140])!.map((x) => Math.round(wavSeconds(x) * 100) / 100);
  });
  // each cut lands in the middle of the 0.5 s pause
  expect(r).toEqual([1.25, 1.15, 1.75]);
});

test("a long recording is cut between the right sentences, not at a dramatic pause nearby", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(async () => {
    const { splitWav, wavSeconds } = await import("/src/tts.ts");
    // three paragraphs of sentences (text lengths); Gemini leaves the same pause between sentences
    // as between paragraphs, and one sentence has a long dramatic pause in its middle, a few
    // seconds before the second paragraph ends
    const paras = [[60, 80, 50, 70], [70, 90, 85], [40, 100, 60, 75]];
    const rate = 8000, gap = 0.3, pcm: number[] = [];
    const sound = (s: number) => { for (let i = 0; i < Math.round(rate * s); i++) pcm.push(Math.round(3000 * Math.sin(i / 3))); };
    const quiet = (s: number) => { for (let i = 0; i < Math.round(rate * s); i++) pcm.push(0); };
    const pace = [1.1, 0.9, 1.0, 1.15, 0.85, 1.05, 0.95, 1.1, 0.9, 1.0, 1.1];
    const ends: number[] = [];
    let n = 0;
    paras.forEach((p, k) => {
      p.forEach((chars, j) => {
        if (k || j) quiet(gap);
        const s = chars * 0.07 * pace[n++];
        if (k === 1 && j === 2) { sound(s / 2); quiet(1.0); sound(s / 2); } else sound(s);
      });
      ends.push(pcm.length / rate + gap / 2);
    });
    const b = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(b);
    const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, pcm.length * 2, true);
    pcm.forEach((x, i) => v.setInt16(44 + i * 2, x, true));
    const got = splitWav(b, paras.map((p) => p.reduce((a, x) => a + x, 0) + p.length - 1), paras)!.map((x) => wavSeconds(x));
    const want = [ends[0], ends[1] - ends[0], pcm.length / rate - ends[1]];
    return got.map((g, k) => Math.abs(g - want[k]));
  });
  // every cut within a tenth of a second of the real pause between the paragraphs
  for (const off of r) expect(off).toBeLessThan(0.1);
});

// Google's voice was taken out (our own voice replaces it); these come back with it.
test.skip("read aloud carries on where the voice stopped when the app is opened again, not from the top of the page", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "one layout is enough");
  // each clip "plays" for 8 s, so the first paragraph lit after pressing play is easy to see
  await page.addInitScript(() => {
    type T = HTMLMediaElement & { _t?: number };
    HTMLMediaElement.prototype.play = function (this: T) {
      clearTimeout(this._t);
      this._t = window.setTimeout(() => this.dispatchEvent(new Event("ended")), 8000);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: T) { clearTimeout(this._t); };
  });
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await addSample(page);
  let frame = await openBook(page);
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(frame.locator(".tts-current")).toHaveText("The Keeper", { timeout: 10_000 });
  await expect(frame.locator(".tts-current")).toContainText("Maren Holt", { timeout: 15_000 });
  await page.waitForTimeout(500);
  // the phone puts the app away; next day it's opened again on the same page, and play is pressed
  await page.goto("/");
  frame = await openBook(page);
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(frame.locator(".tts-current")).toContainText("Maren Holt", { timeout: 6000 });
});

// Google's voice was taken out (our own voice replaces it); these come back with it.
test.skip("paused, then reading on by eye: the place kept is the page you're on, not the voice's", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "one layout is enough");
  // a stand-in speaker that can be paused (clips "play" for 1 s)
  await page.addInitScript(() => {
    type T = HTMLMediaElement & { _t?: number };
    Object.defineProperty(HTMLMediaElement.prototype, "paused", { get(this: T) { return !this._t; } });
    HTMLMediaElement.prototype.play = function (this: T) {
      clearTimeout(this._t);
      this._t = window.setTimeout(() => { this._t = 0; this.dispatchEvent(new Event("ended")); }, 1000);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function (this: T) { clearTimeout(this._t); this._t = 0; };
  });
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  await addSample(page);
  const frame = await openBook(page);
  await page.getByRole("button", { name: "Read aloud" }).click();
  await expect(frame.locator(".tts-current")).toContainText("Maren Holt", { timeout: 15_000 });
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  const label = page.locator(".pos-label");
  let shown = await label.getAttribute("data-cfi");
  for (let n = 0; n < 2; n++) {
    const was = shown;
    await page.keyboard.press("ArrowRight");
    await expect(label).not.toHaveAttribute("data-cfi", was!);
    shown = await label.getAttribute("data-cfi");
  }
  await expect.poll(async () => page.evaluate(async () => {
    const { db } = await import("/src/db.ts");
    return (await (await db()).getAll("books"))[0].cfi as string;
  }), { timeout: 5000 }).toBe(shown);
});

test("a real Google recording of several paragraphs is cut where each paragraph ends", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "one browser is enough");
  // Gemini's steady voice pauses about as long between sentences as between paragraphs, so the
  // cut has to line up every sentence; cutting by paragraph lengths alone missed by up to 2 s here
  const fx = JSON.parse(fs.readFileSync(path.resolve("tests", "fixtures", "gemini-steady.json"), "utf8")) as { paras: string[]; ends: number[] };
  // the recording as 4 kHz µ-law samples (small, and needs no audio decoder in the test browser)
  const ulaw = fs.readFileSync(path.resolve("tests", "fixtures", "gemini-steady.ulaw")).toString("base64");
  await page.goto("/");
  const off = await page.evaluate(async ({ fx, ulaw }) => {
    const { splitWav, wavSeconds, everySentence } = await import("/src/tts.ts");
    const u = Uint8Array.from(atob(ulaw), (c) => c.charCodeAt(0)), rate = 4000, n = u.length;
    const expand = (x: number) => { x = ~x & 255; const e = (x >> 4) & 7, y = ((((x & 15) << 3) + 132) << e) - 132; return x & 128 ? -y : y; };
    const b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
    const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, expand(u[i]), true);
    let at = 0;
    return splitWav(b, fx.paras.map((p) => p.length), fx.paras.map((p) => everySentence(p).map((t) => t.length)))!
      .slice(0, -1).map((piece, k) => Math.abs((at += wavSeconds(piece)) - fx.ends[k]));
  }, { fx, ulaw });
  expect(off).toHaveLength(fx.ends.length);
  for (const o of off) expect(o).toBeLessThan(0.5);
});

test("gaps between paragraphs: quick turns in a conversation, a breath at a new subject", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(async () => {
    const { paragraphPause } = await import("/src/narrator.ts");
    const { tightWav, wavSeconds } = await import("/src/tts.ts");
    const said = "“Where were you?” she asked.", reply = "“Out.”", narr = "The ship came in at dawn.", next = "By noon the docks were empty.";
    // a clip with 0.6 s of quiet before and 0.8 s after 1 s of voice
    const rate = 8000, pcm: number[] = [];
    for (let i = 0; i < rate * 0.6; i++) pcm.push(0);
    for (let i = 0; i < rate * 1; i++) pcm.push(Math.round(3000 * Math.sin(i / 3)));
    for (let i = 0; i < rate * 0.8; i++) pcm.push(0);
    const b = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(b);
    const str = (o: number, t: string) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
    str(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, pcm.length * 2, true);
    pcm.forEach((x, i) => v.setInt16(44 + i * 2, x, true));
    return {
      turn: paragraphPause(said, reply), into: paragraphPause(narr, said), subject: paragraphPause(narr, next),
      tight: Math.round(wavSeconds(tightWav(b, 300)!) * 100) / 100,
    };
  });
  expect(r.turn).toBeLessThan(200);
  expect(r.into).toBeLessThan(r.subject);
  expect(r.subject).toBeGreaterThanOrEqual(600);
  // 0.3 s chosen + 0.04 s kept before + 1 s voice + 0.12 s kept after
  expect(r.tight).toBe(1.46);
});

test("Google says slow down: wait and try again", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(async () => {
    const { saveSettings } = await import("/src/db.ts");
    const { post, setRetryWait } = await import("/src/gemini.ts");
    await saveSettings({ geminiKey: "AIza-test" });
    setRetryWait(10);
    let calls = 0;
    const busy = () => new Response(JSON.stringify({ error: { code: 429, message: "Resource exhausted", details: [{ retryDelay: "0.02s" }] } }), { status: 429 });
    window.fetch = async () => (++calls < 3 ? busy() : new Response("{}", { status: 200 }));
    await post({});
    const ok = calls;
    // a used-up daily allowance says so at once
    calls = 0;
    window.fetch = async () => { calls++; return new Response(JSON.stringify({ error: { code: 429, message: "Quota exceeded", details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }] } }), { status: 429 }); };
    const msg = await post({}).then(() => "", (e: Error) => e.message);
    return { ok, daily: calls, msg };
  });
  expect(r.ok).toBe(3);
  expect(r.daily).toBe(1);
  expect(r.msg).toMatch(/daily limit/);
});

test("characters keep one voice: names match the cast, narrators don't get one", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(async () => {
    const { cutAtMarks, findCharacter } = await import("/src/director.ts");
    const cast = [{ name: "Maren Holt", voice: "woman in her forties, low weathered voice" }, { name: "Pip", voice: "girl of nine, high, quick" }];
    const cut = cutAtMarks("“If you stopped,” Pip asked, “would the ships crash?” Maren said that some might.", [
      { at: "“If you stopped,”", speaker: "Pip", style: "curious", level: 1 },
      { at: "Pip asked,", speaker: "narrator", style: "calm, even narration", level: 1 },
      { at: "“would the ships crash?”", speaker: "pip", style: "worried", level: 3 },
      { at: "Maren said that", speaker: "Narrator", style: "calm, even narration", level: 1 },
    ], cast);
    return { styles: cut.styles, maren: findCharacter(cast, "Maren")?.name, holt: findCharacter(cast, "holt")?.name, none: findCharacter(cast, "narrator") ?? null };
  });
  expect(r.styles).toEqual([
    "as Pip (girl of nine, high, quick): curious",
    "calm, even narration",
    "as Pip (girl of nine, high, quick): worried, clearly felt",
    "calm, even narration",
  ]);
  expect([r.maren, r.holt, r.none]).toEqual(["Maren Holt", "Maren Holt", null]);
});

test("tone marks cut a passage mid-sentence, through curly quotes, and drop marks they can't find", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(async () => {
    const { cutAtMarks } = await import("/src/director.ts");
    const text = "She opened the door slowly. “Who’s there?” she whispered, and then the lights went out all at once.";
    return cutAtMarks(text, [
      { at: "She opened the door", style: "calm, even narration", level: 1 },
      { at: "\"Who's there?\" she whispered", style: "hushed, afraid", level: 3 },
      { at: "not in the passage at all", style: "cheerful", level: 2 },
      { at: "the lights went out", style: "sudden, terrified", level: 5 },
    ]);
  });
  expect(r.styles).toEqual(["calm, even narration", "hushed, afraid, clearly felt", "sudden, terrified, with full force"]);
  expect(r.sentences).toEqual(["She opened the door slowly.", "“Who’s there?” she whispered, and then", "the lights went out all at once."]);
});

test("quick prompts: summarize the page and explain it simply; quote part of an answer", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "one screen size is enough");
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  const asked: string[] = [];
  await page.route("**/v1beta/interactions", async (route) => {
    asked.push(JSON.stringify(route.request().postDataJSON()));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: "In short: a keeper and a lighthouse." }) });
  });
  await addSample(page);
  await openBook(page);
  const onScreen = (await page.locator(".viewer iframe").first().evaluate((f: HTMLIFrameElement) => f.contentDocument!.querySelector("p")!.textContent!)).slice(0, 40);
  await page.getByRole("button", { name: "Ask about the book" }).first().click();
  await page.locator(".quick").getByRole("button", { name: "Summarize this page" }).click();
  await expect(page.locator(".msg.assistant").last()).toContainText("a keeper and a lighthouse");
  expect(asked[0]).toContain("<current_page>");
  expect(asked[0]).toContain(onScreen.replace(/\s+/g, " ").trim().slice(0, 20));
  await page.locator(".quick").getByRole("button", { name: "Explain it simply" }).click();
  await expect(page.locator(".msg.assistant")).toHaveCount(2);
  expect(asked[1]).toContain("like I'm 12");
  expect(asked[1]).toContain("<current_page>");

  // hold on a word of the answer: our own bar, not the iPhone's; quote it in a follow-up
  const answer = page.locator(".msg.assistant .msg-text").last();
  await expect(answer).toContainText("lighthouse");
  const at = await answer.evaluate((el) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let t = w.nextNode() as Text;
    while (t && !t.data.includes("lighthouse")) t = w.nextNode() as Text;
    const i = t.data.indexOf("lighthouse");
    const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 3); const b = r.getBoundingClientRect();
    return { x: b.left + 2, y: b.top + b.height / 2 };
  });
  const fire = (type: string) => page.evaluate(([type, x, y]) => {
    (document.elementFromPoint(x as number, y as number) ?? document.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 9, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
  }, [type, at.x, at.y] as const);
  await fire("pointerdown");
  await page.waitForTimeout(800);
  await fire("pointerup");
  const bar = page.locator(".chat-sel-bar");
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: /Ask about this/ }).click();
  await expect(page.locator(".chat .quote-chip")).toContainText("lighthouse");
  await page.locator("#chat-q").fill("Why?");
  await page.locator("#chat-q").press("Enter");
  await expect(page.locator(".msg.assistant")).toHaveCount(3);
  expect(asked[2]).toContain("<quoted_from_your_earlier_answer>");
  expect(asked[2]).toContain("lighthouse");
});

test("characters: read part by part (nothing later in a request), shown only up to where you are, and from a highlighted name", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "one screen size is enough");
  const errors = watchErrors(page);
  const bodies: string[] = [], summaries: string[] = [];
  let garbled = 0;
  await page.route("**/v1beta/interactions", async (route) => {
    const body = JSON.stringify(route.request().postDataJSON());
    // a character's story so far, written from the notes read up to here
    if (body.includes("For each character write")) {
      summaries.push(body);
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: JSON.stringify({ people: [
        { name: "Maren Holt", about: "The main character, keeper of the Gull Point light. She has just learned of her brother's death from a solicitor's letter, and is shaken." },
        { name: "Tobias", about: "A ferryman who brings Maren her letters." }] }) }) });
    }
    // the first reply about the second chapter is garbled (it once stopped the whole book): tried again
    if (body.includes("Pip") && garbled === 0 && ++garbled) return route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: "> not json" }) });
    bodies.push(body);
    const part = (/<part>\\n([\s\S]*?)\\n<\/part>/.exec(body)?.[1] ?? "");
    const people = [];
    if (part.includes("Maren")) people.push({ name: "Maren Holt", aliases: ["Maren"], now: "Keeper of the light at Gull Point", did: "Read a letter from a solicitor" });
    if (part.includes("Tobias")) people.push({ name: "Tobias", aliases: [], now: "The boatman who brings the supplies", did: "Brought the letter" });
    if (part.includes("Pip")) people.push({ name: "Pip", aliases: ["Philippa Holt"], now: "Edwin's daughter", did: "Arrived on the island" });
    if (part.includes("Silas Crane")) people.push({ name: "Silas Crane", aliases: [], now: "The man Edwin owed", did: "Came to collect the debt" });
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: JSON.stringify({ people }) }) });
  });
  await page.goto("/");
  await page.evaluate(async () => {
    await (await import("/src/db.ts")).saveSettings({ geminiKey: "AIza-test-key-000000000000000000" });
    (await import("/src/people.ts")).setPeopleAuto(true);
  });
  // added: read for its characters straight away, chapter by chapter
  await page.getByLabel("Choose EPUB files").setInputFiles(SAMPLE);
  await expect(page.getByRole("button", { name: /Open The Light at Gull Point/ })).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => bodies.length).toBe(3);
  const chapters = await page.evaluate(async () => (await (await import("/src/epub.ts")).getChapters((await (await import("/src/db.ts")).db()).getAll("books").then((b) => b[0].id) as unknown as string)).map((c) => c.text));
  // each request holds its own part and the names met before it: never a word of what comes later
  chapters.forEach((text, k) => {
    const mine = bodies.find((b) => b.includes(JSON.stringify(text.slice(0, 60)).slice(1, -1)))!;
    expect(mine).toBeTruthy();
    for (const later of chapters.slice(k + 1)) expect(mine).not.toContain(JSON.stringify(later.slice(0, 60)).slice(1, -1));
  });
  expect(bodies[0]).toContain("(nobody yet)");
  expect(bodies[1]).toContain("- Tobias");

  // just opened, nothing read yet: nobody
  await openBook(page);
  await page.getByRole("button", { name: "Contents" }).click();
  await page.getByRole("button", { name: "Characters" }).click();
  const sheet = page.getByRole("dialog", { name: "Characters" });
  await expect(sheet.getByText(/Nobody yet/)).toBeVisible();
  await sheet.getByRole("button", { name: "Close" }).click();
  // at the start of the second chapter: only who's been met in the first (no Pip, no Silas Crane, no "Philippa Holt")
  await page.getByRole("button", { name: "Contents" }).click();
  await page.locator(".toc-item").nth(1).click();
  await page.waitForTimeout(800);
  await page.getByRole("button", { name: "Contents" }).click();
  await page.getByRole("button", { name: "Characters" }).click();
  await expect(sheet.locator(".people-row")).toHaveCount(2);
  await expect(sheet.getByText("Tobias", { exact: true })).toBeVisible();
  for (const later of ["Pip", "Silas Crane", "Philippa", "Edwin's daughter", "debt"]) await expect(sheet.getByText(later)).toHaveCount(0);
  await sheet.getByRole("button", { name: /Maren Holt/ }).click();
  await expect(sheet.getByRole("heading", { name: "Maren Holt" })).toBeVisible();
  await expect(sheet.getByText("Also called Maren")).toBeVisible();
  // who she is in the story so far, written once for everyone from what's been read (and only that); no chapter-by-chapter list
  await expect(sheet.getByText(/The main character, keeper of the Gull Point light/)).toBeVisible();
  expect(summaries).toHaveLength(1);
  expect(summaries[0]).toContain("Read a letter from a solicitor");
  expect(summaries[0]).toMatch(/Maren Holt.*in \d+ of the \d+ parts read/);
  for (const later of ["Pip", "Silas", "Philippa"]) expect(summaries[0]).not.toContain(later);
  await expect(sheet.getByText("Chapter by chapter")).toHaveCount(0);
  // the list shows each one's first sentence
  await sheet.getByRole("button", { name: "All characters" }).click();
  await expect(sheet.getByText("A ferryman who brings Maren her letters.")).toBeVisible();
  expect(summaries).toHaveLength(1); // kept, not written again
  expect(garbled).toBe(1);
  await sheet.getByRole("button", { name: "Close" }).click();

  // hold on "Maren" in the book: Who's this opens her entry
  const iframe = page.locator(".viewer iframe").first();
  const fire = (type: string, x: number, y: number) => iframe.evaluate((f: HTMLIFrameElement, [type, x, y]) => {
    const doc = f.contentDocument!;
    (doc.elementFromPoint(x as number, y as number) ?? doc.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 7, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
  }, [type, x, y] as const);
  const start = await iframe.evaluate((f: HTMLIFrameElement) => {
    const doc = f.contentDocument!;
    // "Maren" somewhere on this page
    const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    let t = w.nextNode() as Text | null;
    while (t && !/\bMaren\b/.test(t.data)) t = w.nextNode() as Text | null;
    const at = t!.data.search(/\bMaren\b/);
    const r = doc.createRange(); r.setStart(t!, at + 1); r.setEnd(t!, at + 2); const b = r.getBoundingClientRect();
    return { x: b.left + 2, y: b.top + b.height / 2 };
  });
  await fire("pointerdown", start.x, start.y);
  await page.waitForTimeout(800);
  await fire("pointerup", start.x, start.y);
  await page.locator(".sel-bar").getByRole("button", { name: "Character" }).click();
  await expect(sheet.getByRole("heading", { name: "Maren Holt" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("pick the model per question, priced for it; Settings sets the usual one", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "one screen size is enough");
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.locator("select.model-select").selectOption("flash");
  await expect(page.locator("select.model-select")).toContainText("Gemini 4 Neon");
  await expect(page.locator("select.model-select")).not.toContainText("Carbon");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  const asked: { model: string; generation_config: { thinking_level?: string } }[] = [];
  await page.route("**/v1beta/interactions", async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: "A keeper." }) });
  });
  await addSample(page);
  await openBook(page);
  await page.getByRole("button", { name: "Ask about the book" }).first().click();
  const pick = page.locator("#chat-model");
  await expect(pick).toHaveValue("flash");
  await expect(page.locator(".chat-price")).toHaveText(/~\S+¢/);
  await pick.selectOption("neon");
  await expect(pick.locator("option[value=neon]")).toHaveText(/Gemini 4 Neon · ~\S+/);
  await page.locator("#chat-q").fill("Who keeps the light?");
  await page.locator("#chat-q").press("Enter");
  await expect(page.locator(".msg.assistant").last()).toContainText("A keeper");
  expect(asked.at(-1)!.model).toBe("gemini-4-neon");
  expect(asked.at(-1)!.generation_config.thinking_level).toBe("medium");
  await expect(pick).toHaveValue("flash"); // back to the usual one
});
