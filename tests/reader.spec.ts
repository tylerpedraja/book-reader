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

test("reopening keeps your page, though the book font arrives after the page is drawn", async ({ page }) => {
  // the font comes later than the reader waits for it (3 s) and is much wider: the text reflows after it's shown
  await page.route("https://fonts.googleapis.com/**", async (route) => {
    await new Promise((ok) => setTimeout(ok, 4000));
    await route.fulfill({ contentType: "text/css", body: `@font-face { font-family: Literata; src: local("Courier New"), local("Liberation Mono"), local("DejaVu Sans Mono"); size-adjust: 150%; }` });
  }).catch(() => {});
  await addSample(page);
  await openBook(page);
  const label = page.locator(".pos-label");
  await page.waitForTimeout(5000); // font in
  for (let i = 0; i < 6; i++) {
    const was = await label.getAttribute("data-page");
    await page.keyboard.press("ArrowRight");
    await expect(label).not.toHaveAttribute("data-page", was!, { timeout: 5000 });
  }
  await page.waitForTimeout(1500);
  const before = await firstWords(page);
  expect(before).toMatch(/\w/);
  await page.reload();
  await expect(page.frameLocator(".viewer iframe").first().locator("body")).toContainText(/\w{4,}/, { timeout: 20_000 });
  await page.waitForTimeout(6000); // long after the font
  expect(await firstWords(page)).toBe(before);
  // and the next page turn moves on from there, not from an earlier page
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(1500);
  expect(await firstWords(page)).not.toBe(before);
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(1500);
  expect(await firstWords(page)).toBe(before);
});
/** The first few words showing at the top of the page. */
async function firstWords(page: Page) {
  const v = (await page.locator(".viewer").boundingBox())!;
  const frames = page.locator(".viewer iframe");
  for (let i = 0; i < (await frames.count()); i++) {
    const f = (await frames.nth(i).boundingBox())!;
    const words = await frames.nth(i).evaluate((fr: HTMLIFrameElement, [vx, vw, fx]) => {
      const doc = fr.contentDocument!; const left = vx - fx, right = left + vw;
      const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      const out: string[] = [];
      for (let n = w.nextNode(); n && out.length < 6; n = w.nextNode()) {
        const t = n.textContent!;
        for (const m of t.matchAll(/\S+/g)) {
          const r = doc.createRange(); r.setStart(n, m.index!); r.setEnd(n, m.index! + m[0].length);
          const b = r.getBoundingClientRect();
          if (b.width > 0 && b.left >= left - 1 && b.right <= right + 1) out.push(m[0]);
          if (out.length >= 6) break;
        }
      }
      return out.join(" ");
    }, [v.x, v.width, f.x] as const).catch(() => "");
    if (words) return words;
  }
  return "";
}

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

test("a cite marks the sentence the answer rests on, not the start of its passage", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("/#/settings");
  await page.locator("#key").fill("AIza-test-key-000000000000000000");
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  let target = "";
  await page.route("**/v1beta/interactions", async (route) => {
    const body = JSON.stringify(route.request().postDataJSON());
    // a later sentence of a passage, said in other words, cited to that passage
    const passages = [...body.matchAll(/<passage id=\\"(\d+)\\"[^>]*>\\n([\s\S]*?)\\n<\/passage>/g)]
      .map((m) => ({ id: m[1], sents: (JSON.parse(`"${m[2]}"`) as string).replace(/\s+/g, " ").match(/[^.!?]+[.!?]+["”’]*/g) ?? [] }));
    const p = passages.find((x) => x.sents.length >= 4);
    let text = "Nothing to cite.";
    if (p) {
      target = p.sents[3].trim();
      text = `It says that ${target.replace(/[.!?”"]+$/, "").split(" ").slice(1).reverse().join(" ")} [${p.id}].`;
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: text }) });
  });
  await addSample(page);
  await openBook(page);
  await page.locator(".ask-btn, .ask-tab").filter({ visible: true }).first().click();
  await page.locator("#chat-q").fill("What happened with the letter and the debt and Crane?");
  await page.getByRole("button", { name: "Send" }).click();
  const answer = page.locator(".msg.assistant").last();
  await answer.locator(".cite").first().click();
  await expect(page.locator(".peek")).toHaveAttribute("data-found", /\w/, { timeout: 10_000 });
  const found = (await page.locator(".peek").getAttribute("data-found"))!.replace(/\s+/g, " ").trim();
  expect(found).toBe(target);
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

test("the sound button picks a background sound and its volume, kept for next time", async ({ page }) => {
  const errors = watchErrors(page);
  // a stand-in for the browser's sound, which the test browser lacks: counts what's started
  await page.addInitScript(() => {
    const w = window as unknown as { started: string[]; AudioContext: unknown };
    w.started = [];
    const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {}, cancelScheduledValues() {} });
    const node = (extra = {}) => ({ connect: (n: unknown) => n, disconnect() {}, gain: param(), frequency: param(), Q: param(), type: "", ...extra });
    w.AudioContext = class {
      sampleRate = 8000; currentTime = 0; destination = node();
      resume() { return Promise.resolve(); }
      createGain() { return node(); }
      createBiquadFilter() { return node(); }
      createOscillator() { return node({ start() { w.started.push("osc"); }, stop() {} }); }
      createBuffer(c: number, n: number) { return { duration: n / 8000, length: n, sampleRate: 8000, numberOfChannels: c, getChannelData: () => new Float32Array(n) }; }
      decodeAudioData() { return Promise.resolve(this.createBuffer(2, 8000 * 20)); }
      createBufferSource() { return node({ buffer: null, loop: false, loopStart: 0, loopEnd: 0, start() { w.started.push("noise"); }, stop() {} }); }
    };
  });
  await addSample(page);
  await openBook(page);
  // not in Aa: a menu of its own
  await page.getByRole("button", { name: "Text size and theme" }).click();
  await expect(page.getByRole("group", { name: "Background sound" })).toHaveCount(0);
  await page.getByRole("button", { name: "Background sound" }).click();
  const picks = page.getByRole("group", { name: "Background sound" });
  await expect(picks.getByRole("button")).toHaveText(["Off", "Rain", "Fire", "Beach", "Wind", "Hum"]);
  await expect(picks.getByRole("button", { name: "Off" })).toHaveAttribute("aria-pressed", "true");
  const recording = page.waitForResponse((r) => r.url().endsWith("/sounds/waves.mp3"));
  await picks.getByRole("button", { name: "Beach" }).click();
  expect((await recording).status()).toBe(200); // a real recording, not one made from noise
  await expect(picks.getByRole("button", { name: "Beach" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => page.evaluate(() => (window as unknown as { started: string[] }).started.length)).toBeGreaterThan(0);
  const vol = page.getByRole("slider", { name: "Sound volume" });
  await vol.fill("30");
  await vol.dispatchEvent("change");
  await page.screenshot({ path: "test-results/sound-panel.png" });
  // kept: after a reload, the same sound and volume
  await page.reload();
  await page.getByRole("button", { name: "Background sound" }).click();
  await expect(page.getByRole("group", { name: "Background sound" }).getByRole("button", { name: "Beach" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("slider", { name: "Sound volume" })).toHaveValue("30");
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

test("a book being read for its characters shows a spinner and how far it has got on the library", async ({ page }) => {
  const errors = watchErrors(page);
  let release!: () => void;
  const gate = new Promise<void>((ok) => { release = ok; });
  let calls = 0;
  await page.route("**/v1beta/interactions", async (route) => {
    if (++calls > 1) await gate; // the first part answers, the rest wait
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ status: "completed", output_text: JSON.stringify({ people: [] }) }) });
  });
  await page.goto("/");
  await page.evaluate(async () => {
    await (await import("/src/db.ts")).saveSettings({ geminiKey: "AIza-test-key-000000000000000000" });
    (await import("/src/people.ts")).setPeopleAuto(true);
  });
  await page.getByLabel("Choose EPUB files").setInputFiles(SAMPLE);
  const status = page.locator(".tile .tile-status");
  await expect(status).toHaveText(/^Characters [1-9]\d?%$/, { timeout: 20_000 });
  await expect(status.locator(".spin")).toBeVisible();
  // the header's buttons stay on screen
  const w = page.viewportSize()!.width;
  const gear = (await page.getByRole("link", { name: "Settings", exact: true }).boundingBox())!;
  expect(gear.x + gear.width <= w).toBe(true);
  await expect(page.getByRole("button", { name: "Links" })).toHaveCount(0);
  release();
  await expect(status).toBeHidden({ timeout: 20_000 });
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

test("hold one word: its dictionary meaning shows at once, above the buttons", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "touch screens");
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  const at = (word: string) => iframe.evaluate((f: HTMLIFrameElement, word) => {
    const doc = f.contentDocument!;
    const p = Array.from(doc.querySelectorAll("p")).find((x) => x.textContent!.startsWith("Maren Holt"))!;
    const t = p.firstChild as Text, i = t.data.indexOf(word) + 2;
    const r = doc.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }, word);
  const hold = async (word: string) => {
    const pt = await at(word);
    const fire = (type: string) => iframe.evaluate((f: HTMLIFrameElement, [type, x, y]) => {
      const doc = f.contentDocument!;
      (doc.elementFromPoint(x as number, y as number) ?? doc.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 7, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
    }, [type, pt.x, pt.y] as const);
    await fire("pointerdown");
    await page.waitForTimeout(700);
    await fire("pointerup");
    return pt;
  };
  // "arrived" is found under its headword, "arrive"
  const pt = await hold("arrived");
  const def = page.locator(".sel-bar .sel-def");
  await expect(def).toBeVisible();
  await expect(def.locator(".sel-def-word")).toHaveText("arrive");
  await expect(def).toContainText("verb");
  await expect(def.locator(".sel-def-ipa")).toHaveText(/^\/.+\/$/);
  // the buttons are there with it, and the whole thing stays off the word
  await expect(page.locator(".sel-bar").getByRole("button", { name: "Ask about this" })).toBeVisible();
  const bar = (await page.locator(".sel-bar").boundingBox())!, fb = (await iframe.boundingBox())!;
  const y = fb.y + pt.y;
  expect(bar.y + bar.height <= y - 8 || bar.y >= y + 8).toBe(true);
  expect(bar.x >= 0 && bar.x + bar.width <= page.viewportSize()!.width).toBe(true);

  // another word replaces it, found under its headword too
  await hold("folded");
  await expect(def.locator(".sel-def-word")).toHaveText("fold");
  await expect(def).toContainText("verb");
  const off = page.locator(".sel-bar").getByRole("button", { name: "Character (no entry yet)" });
  await expect(off).toHaveCount(0); // not a name

  // a name with no character entry yet: Who's this shows greyed, and a tap says why
  await hold("Holt");
  await expect(off).toBeVisible();
  await expect(page.locator("#toast")).not.toContainText("Gemini key");
  await off.click();
  await expect(page.locator("#toast")).toContainText("Add your Gemini key");
});

test("a magnifier shows the words under the finger while selecting; phrases have meanings too", async ({ page }, info) => {
  test.skip(info.project.name !== "iphone", "touch screens");
  await addSample(page);
  await openBook(page);
  const iframe = page.locator(".viewer iframe").first();
  const at = (word: string) => iframe.evaluate((f: HTMLIFrameElement, word) => {
    const doc = f.contentDocument!;
    const p = Array.from(doc.querySelectorAll("p")).find((x) => x.textContent!.startsWith("Maren Holt"))!;
    const t = p.firstChild as Text, i = t.data.indexOf(word) + 1;
    const r = doc.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }, word);
  const fire = (type: string, pt: { x: number; y: number }) => iframe.evaluate((f: HTMLIFrameElement, [type, x, y]) => {
    const doc = f.contentDocument!;
    (doc.elementFromPoint(x as number, y as number) ?? doc.body).dispatchEvent(new PointerEvent(type as string, { pointerType: "touch", pointerId: 7, clientX: x as number, clientY: y as number, bubbles: true, cancelable: true }));
  }, [type, pt.x, pt.y] as const);
  const a = await at("Maren"), b = await at("Holt");
  await fire("pointerdown", a);
  await page.waitForTimeout(700);
  const lens = page.frameLocator(".viewer iframe").first().locator(".sel-lens");
  await expect(lens).toHaveCount(1);
  await fire("pointermove", b);
  // the lens sits clear of the finger (above it, or below on the first line), on the page, showing its words
  const lb = (await lens.boundingBox())!, fb = (await iframe.boundingBox())!;
  const fy = fb.y + b.y;
  expect(lb.y + lb.height < fy - 10 || lb.y > fy + 10).toBe(true);
  expect(lb.y).toBeGreaterThanOrEqual(fb.y);
  expect(lb.x).toBeGreaterThanOrEqual(0);
  expect(lb.x + lb.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await expect(lens).toContainText("Maren");
  // down the paragraph: the selection drawn over the page leaves the lens clear, and is whole again once the finger lifts
  await fire("pointermove", await at("sealed"));
  const selLayer = page.locator(".sel-layer").first();
  expect(await selLayer.evaluate((e) => getComputedStyle(e).clipPath)).toMatch(/path/);
  await page.screenshot({ path: test.info().outputPath("lens.png") });
  await fire("pointerup", b);
  await expect(lens).toHaveCount(0);
  expect(await selLayer.evaluate((e) => getComputedStyle(e).clipPath)).toBe("none");
  await expect(selLayer.locator("div").first()).toBeAttached();
  await expect(page.locator(".sel-bar")).toBeVisible();

  // a phrase is looked up whole, found from its plural too
  const e = await page.evaluate(async () => (await import("/src/dictionary.ts" as string)).lookup("Mason jars"));
  expect(e?.word).toBe("mason jar");
  expect(e?.senses[0].def).toMatch(/jar/);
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

  // a word chosen: the same two prompts (this page, the chapter so far)
  await fire("pointerdown", start.x, start.y);
  await page.waitForTimeout(800);
  await fire("pointerup", start.x, start.y);
  await page.locator(".sel-bar").getByRole("button", { name: /Ask about this/ }).click();
  await expect(page.locator(".quick .pill")).toHaveCount(3);
  await expect(page.locator(".quick")).toContainText("Summarize this page");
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
  await expect(page.locator(".quick")).toContainText("Summarize this page");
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
test("back from a chapter's first page lands on its last page in one move, though its font comes late and is wider", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "single-page layout check");
  // the book font arrives a second late, and is much wider than the stand-in: the chapter takes more pages with it
  await page.route("https://fonts.googleapis.com/**", async (route) => {
    await new Promise((ok) => setTimeout(ok, 1200));
    await route.fulfill({ contentType: "text/css", body: `@font-face { font-family: Literata; src: local("Courier New"), local("Liberation Mono"), local("DejaVu Sans Mono"); size-adjust: 150%; }` });
  });
  await addSample(page);
  await openBook(page);
  const label = page.locator(".pos-label");
  const section = async () => Number((await label.getAttribute("data-page"))!.split(".")[0]);
  const first = await section();
  // one page at a time: each turn waits for the page before
  for (let i = 0; i < 60 && (await section()) === first; i++) {
    const was = await label.getAttribute("data-page");
    await page.keyboard.press("ArrowRight");
    await expect(label).not.toHaveAttribute("data-page", was!, { timeout: 5000 });
  }
  await page.waitForTimeout(1500);
  const at = await section();
  expect(at).toBeGreaterThan(first);
  // on the new chapter's first page
  expect((await label.getAttribute("data-page"))!.split(".")[1]).toBe("1");
  // every page shown from here on
  await label.evaluate((el) => {
    const w = window as unknown as { shown: string[] };
    w.shown = [];
    new MutationObserver(() => w.shown.push(el.textContent ?? "")).observe(el, { childList: true, characterData: true, subtree: true });
  });
  await page.keyboard.press("ArrowLeft");
  await expect.poll(section).toBe(at - 1);
  await page.waitForTimeout(2500); // long after the font
  const shown = await page.evaluate(() => (window as unknown as { shown: string[] }).shown.map((t) => t.split(" ")[1]));
  // one move, straight to the chapter's last page
  expect(new Set(shown).size).toBe(1);
  const [here, total] = shown[0].split("/");
  expect(here.split(".")[1]).toBe(total);
  // and it is the end: the chapter's last words are what's showing, with the wide font in
  const lastWords = page.frameLocator(".viewer iframe").first().locator("p").filter({ hasText: /\S/ }).last();
  await expect(lastWords).toBeInViewport();
});

test("a picture opening a chapter never covers its text, however the book sizes it", async ({ page }) => {
  test.skip(test.info().project.name !== "iphone", "one screen size is enough");
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "openers.epub"));
  await page.getByRole("button", { name: /Open Openers/ }).click();
  const frame = page.frameLocator(".viewer iframe").first();
  await expect(frame.locator("body")).toContainText(/\w{4,}/, { timeout: 20_000 });
  for (const name of ["plain", "sized", "boxed", "floated", "svgwrap", "percent"]) {
    await page.getByRole("button", { name: "Contents" }).click();
    await page.locator(".toc").getByText(name, { exact: true }).click();
    await expect(frame.locator("h1")).toHaveText(name);
    await page.waitForTimeout(500);
    // lines of text the picture is drawn over
    const covered = await frame.locator("body").evaluate((b) => {
      const pic = (b.querySelector("img, svg") as Element).getBoundingClientRect();
      const d = b.ownerDocument, w = d.createTreeWalker(b, NodeFilter.SHOW_TEXT);
      let n = 0;
      for (let t = w.nextNode(); t; t = w.nextNode()) {
        if (!(t as Text).data.trim()) continue;
        const r = d.createRange(); r.selectNodeContents(t);
        for (const q of r.getClientRects()) {
          if (Math.min(pic.right, q.right) - Math.max(pic.left, q.left) > 4 && Math.min(pic.bottom, q.bottom) - Math.max(pic.top, q.top) > 4) n++;
        }
      }
      return n;
    });
    expect(covered, name).toBe(0);
  }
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

test("quick prompts: summarize the page or the chapter; quote part of an answer", async ({ page }, info) => {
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
  // every prompt in view at once, no sideways scrolling
  await expect(page.locator(".quick .pill")).toHaveCount(3);
  const w = page.viewportSize()!.width;
  for (const b of await page.locator(".quick .pill").all()) {
    const r = (await b.boundingBox())!;
    expect(r.x >= 0 && r.x + r.width <= w).toBe(true);
  }
  await page.screenshot({ path: "test-results/quick-prompts.png" });
  await page.locator(".quick").getByRole("button", { name: "Summarize this page" }).click();
  await expect(page.locator(".msg.assistant").last()).toContainText("a keeper and a lighthouse");
  expect(asked[0]).toContain("<current_page>");
  expect(asked[0]).toContain(onScreen.replace(/\s+/g, " ").trim().slice(0, 20));
  // three summaries: the page, the chapter so far, the whole chapter (its unread end too)
  await expect(page.locator(".quick .pill")).toHaveCount(3);
  await expect(page.locator(".quick")).not.toContainText("Explain");
  // a tap while the last answer is still being put away is ignored, so tap until it's taken
  const tapUntil = async (name: RegExp, n: number) => expect(async () => {
    if ((await page.locator(".msg.assistant").count()) < n) await page.locator(".quick").getByRole("button", { name }).click();
    await expect(page.locator(".msg.assistant")).toHaveCount(n, { timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  await tapUntil(/^Summarize .* so far$/, 2);
  expect(asked[1]).toContain("so far");
  await tapUntil(/^Summarize (?!this page)(?!.* so far$)/, 3);
  expect(asked[2]).toContain("to its end");

  // hold on a word of the answer: our own bar, not the iPhone's; quote it in a follow-up
  const answer = page.locator(".msg.assistant .msg-text").last();
  await expect(answer).toContainText("lighthouse");
  // the reply has finished (its cost shows) and the bubble is drawn for good
  await expect(page.locator(".msg.assistant").last().locator(".msg-meta")).toBeVisible({ timeout: 20_000 });
  await answer.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400); // the list has finished scrolling to it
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
  await expect(page.locator(".msg.assistant")).toHaveCount(4);
  expect(asked[3]).toContain("<quoted_from_your_earlier_answer>");
  expect(asked[3]).toContain("lighthouse");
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
