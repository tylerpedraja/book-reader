import { test, expect } from "@playwright/test";
import path from "node:path";

// Books bring their own styling; whatever it is, holding a word must highlight that word.
for (const css of ["", "body{transform:translateZ(0)}", "body{position:relative;left:40px;top:30px}", "html{zoom:1.2}", "body{zoom:1.2}", "p{will-change:transform}", "body{margin:0 8%;font-size:120%}"])
  test(`held word is the highlighted word: ${css || "plain"}`, async ({ page }, info) => {
    test.skip(info.project.name !== "iphone", "touch screens");
    await page.goto("/");
    await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "lighthouse.epub"));
    await page.getByRole("button", { name: /Open The Light/ }).click();
    const f = page.locator(".viewer iframe").first();
    await expect(page.frameLocator(".viewer iframe").first().locator("body")).toContainText("She read", { timeout: 20_000 });
    const target = await f.evaluate(async (fr: HTMLIFrameElement, css) => {
      const d = fr.contentDocument!;
      const st = d.createElement("style"); st.textContent = css; d.head.append(st);
      await new Promise((r) => setTimeout(r, 300));
      const t = [...d.querySelectorAll("p")].find((x) => x.textContent!.startsWith("She read"))!.firstChild as Text;
      const r = d.createRange(); r.setStart(t, 12); r.setEnd(t, 20); // "standing"
      const b = r.getBoundingClientRect();
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      const ev = (ty: string) => d.elementFromPoint(x, y)!.dispatchEvent(new PointerEvent(ty, { pointerType: "touch", pointerId: 4, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      ev("pointerdown"); await new Promise((r) => setTimeout(r, 800)); ev("pointerup");
      const fb = fr.getBoundingClientRect();
      return { x: fb.left + b.left, y: fb.top + b.top, w: b.width, h: b.height };
    }, css);
    const box = (await page.locator(".sel-layer > div").first().boundingBox())!;
    expect(Math.abs(box.x - target.x)).toBeLessThan(3);
    expect(Math.abs(box.y - target.y)).toBeLessThan(3);
    expect(Math.abs(box.width - target.w)).toBeLessThan(3);
    await page.locator(".sel-bar").getByRole("button", { name: /Find/ }).click();
    await page.locator(".sel-bar").getByRole("button", { name: "This book" }).click();
    await expect(page.locator("#find-q")).toHaveValue("standing");
  });
