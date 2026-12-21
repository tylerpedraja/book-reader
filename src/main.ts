import "./styles.css";
import { installAppFonts } from "./fonts";
import { copyLog, installLogging } from "./log";
import { h } from "./ui";

installLogging();
installAppFonts();
import { getSettings } from "./db";
import { libraryView } from "./views/library";
import { readerView } from "./views/reader";
import { spendingView } from "./views/spending";
import { settingsView } from "./views/settings";

const app = document.getElementById("app")!;
let cleanup: (() => void) | undefined;

async function route() {
  cleanup?.();
  cleanup = undefined;
  // each screen draws into its own slot: one still loading when you've moved on draws into a slot no longer shown
  const slot = document.createElement("div");
  slot.style.display = "contents";
  app.replaceChildren(slot);
  window.scrollTo(0, 0);
  const hash = location.hash.replace(/^#/, "") || "/";
  const [, page, arg] = hash.split("/");
  try {
    let done: void | (() => void) = undefined;
    if (page === "book" && arg) done = await readerView(slot, decodeURIComponent(arg));
    else if (page === "spending") await spendingView(slot);
    else if (page === "settings") await settingsView(slot);
    else await libraryView(slot);
    if (slot.isConnected) cleanup = done || undefined;
    else done?.(); // moved on while it loaded
  } catch (e) {
    console.error(`Opening ${hash} failed:`, e);
    slot.replaceChildren(
      h("div", { class: "page" },
        h("h1", { class: "serif" }, "Something went wrong"),
        h("p", {}, e instanceof Error ? e.message : String(e)),
        h("div", { class: "button-row two" },
          h("a", { class: "btn", href: "#/" }, "Back to library"),
          h("button", { class: "btn primary", onclick: () => copyLog() }, "Copy debug log"),
        ),
      ),
    );
  }
}

async function start() {
  const s = await getSettings();
  document.documentElement.dataset.theme = s.theme;
  // Ask the browser not to clear our books when space runs low.
  navigator.storage?.persist?.().catch(() => {});
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  window.addEventListener("hashchange", route);
  await route();
}

start();
