import { test, expect } from "@playwright/test";
import path from "node:path";

// Fakes the Duo held like a book: Viewport Segments API reporting two side-by-side
// screens with a hinge, and Device Posture "folded". Safari only has these behind a flag.
const HINGE_X = 470, HINGE_W = 12;

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== "duo-open", "book pose is for the opened-out Duo");
  await page.addInitScript(([x, w]) => {
    const segs = () => [
      new DOMRect(0, 0, x, innerHeight),
      new DOMRect(x + w, 0, innerWidth - x - w, innerHeight),
    ];
    Object.defineProperty(window, "viewport", { value: { get segments() { return segs(); } } });
    const posture = Object.assign(new EventTarget(), { type: "folded" });
    Object.defineProperty(navigator, "devicePosture", { value: posture });
  }, [HINGE_X, HINGE_W]);
});

test("book pose puts one page each side of the hinge", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Choose EPUB files").setInputFiles(path.resolve("samples", "lighthouse.epub"));
  await page.getByRole("button", { name: /Open The Light at Gull Point/ }).click();
  const frame = page.frameLocator(".viewer iframe").first();
  await expect(frame.locator("body")).toContainText("Maren", { timeout: 20_000 });

  await expect(page.locator(".reader")).toHaveClass(/\bbook\b/);
  const hingeCenter = HINGE_X + HINGE_W / 2;

  // The two-page spread is centred on the hinge…
  const v = (await page.locator(".viewer").boundingBox())!;
  expect(Math.abs(v.x + v.width / 2 - hingeCenter)).toBeLessThan(2);

  // …and no text crosses it: every line box on the visible spread sits left or right of the hinge.
  const crossing = await page.locator(".viewer iframe").first().evaluate((iframe: HTMLIFrameElement, [x, w]) => {
    const doc = iframe.contentDocument!;
    const frameLeft = iframe.getBoundingClientRect().left;
    const out: string[] = [];
    for (const p of Array.from(doc.querySelectorAll("p, h1"))) {
      for (const r of Array.from(p.getClientRects())) {
        const left = frameLeft + r.left, right = frameLeft + r.right;
        const onScreen = right > 0 && left < innerWidth;
        if (onScreen && left < x + w && right > x) out.push(`${Math.round(left)}–${Math.round(right)}`);
      }
    }
    return out;
  }, [HINGE_X, HINGE_W]);
  expect(crossing).toEqual([]);

  // The chat drawer covers exactly the right-hand page.
  await page.locator(".ask-tab").click();
  await page.waitForTimeout(400);
  const c = (await page.locator(".chat:not(.search-panel)").boundingBox())!;
  expect(Math.abs(c.x - (HINGE_X + HINGE_W))).toBeLessThan(2);

  await page.screenshot({ path: "test-results/book-pose.png" });
});
