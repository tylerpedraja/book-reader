/**
 * Book pose on a foldable (iPhone Duo held open and slightly bent, hinge running top to bottom):
 * one page each side of the hinge.
 *
 * Uses the web's foldable APIs: the Viewport Segments API (window.viewport.segments, where the
 * hinge is) and the Device Posture API (navigator.devicePosture.type "folded" | "continuous").
 * In Safari 27.1 both are a preview behind Settings › Apps › Safari › Advanced › Feature Flags.
 */

export interface Hinge {
  x: number;      // left edge of the hinge, px from the viewport's left
  width: number;  // 0 for a seamless fold
  source: "segments" | "posture";
}

interface Viewportish { segments?: ReadonlyArray<DOMRectReadOnly> | null }
interface Postureish extends EventTarget { type?: "folded" | "continuous" }

const posture = () => (navigator as Navigator & { devicePosture?: Postureish }).devicePosture;

export function currentHinge(): Hinge | null {
  const segs = (window as Window & { viewport?: Viewportish }).viewport?.segments;
  if (segs && segs.length === 2) {
    const [a, b] = [...segs].sort((p, q) => p.left - q.left);
    // side by side (hinge runs top to bottom), not stacked
    if (Math.abs(a.top - b.top) < 2 && b.left >= a.right) return { x: a.right, width: b.left - a.right, source: "segments" };
    return null;
  }
  // Seamless screen that reports no segments: bent like a book and wider than tall → fold down the middle.
  if (posture()?.type === "folded" && innerWidth > innerHeight && innerWidth >= 600) {
    return { x: innerWidth / 2, width: 0, source: "posture" };
  }
  return null;
}

/** Calls back whenever the hinge may have moved: posture change, rotation, resize. */
export function watchHinge(cb: () => void) {
  const p = posture();
  const mq = matchMedia("(horizontal-viewport-segments: 2)");
  p?.addEventListener("change", cb);
  mq.addEventListener?.("change", cb);
  addEventListener("resize", cb);
  return () => {
    p?.removeEventListener("change", cb);
    mq.removeEventListener?.("change", cb);
    removeEventListener("resize", cb);
  };
}
