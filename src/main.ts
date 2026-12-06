import "./styles.css";
import { copyLog, installLogging } from "./log";
import { h } from "./ui";

installLogging();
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
  app.replaceChildren();
  window.scrollTo(0, 0);
  const hash = location.hash.replace(/^#/, "") || "/";
  const [, page, arg] = hash.split("/");
  try {
    let done: void | (() => void) = undefined;
    if (page === "book" && arg) done = await readerView(app, decodeURIComponent(arg));
    else if (page === "spending") await spendingView(app);
    else if (page === "settings") await settingsView(app);
    else await libraryView(app);
    cleanup = done || undefined;
  } catch (e) {
    console.error(`Opening ${hash} failed:`, e);
    app.replaceChildren(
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
