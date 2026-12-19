// Who's this: one character, as of where the reader is (nothing later). Opened from a highlighted name.
import type { BookRec, ChapterRec } from "../db";
import type { Position } from "../ai";
import { friendlyError } from "../gemini";
import { log } from "../log";
import { asName, mentionsOf, whoIs } from "../who";
import { h, icon } from "../ui";

export function openWho(host: HTMLElement, o: { book: BookRec; chapters: ChapterRec[]; pos: Position; held: string }) {
  const name = asName(o.held) ?? o.held.trim();
  const body = h("div", { class: "cast-body" });
  const sheet = h("div", { class: "cast-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Who’s this" },
    h("div", { class: "cast-bar" }, h("div", { class: "cast-title" }, "Who’s this"),
      h("button", { class: "icon-btn", "aria-label": "Close", onclick: () => sheet.remove() }, icon("close"))),
    body);
  const show = (...what: (Node | string)[]) => body.replaceChildren(h("div", { class: "who" }, h("h2", { class: "who-name" }, name), ...what));
  const note = (...t: (Node | string)[]) => h("p", { class: "muted small" }, ...t);
  const m = mentionsOf(name, o.chapters, o.pos);
  async function ask() {
    if (m.count < 2) return show(h("p", { class: "who-text" }, `This is the first time ${name} comes up.`));
    show(note(h("span", { class: "spin" }), "Looking back through what you’ve read…"));
    try { show(h("p", { class: "who-text" }, await whoIs(o.book, name, m, o.pos)), note("Only what you’ve read so far.")); }
    catch (e) {
      log("warn", "who's this:", e);
      show(h("p", {}, friendlyError(e)), h("button", { class: "btn small", onclick: () => void ask() }, "Try again"));
    }
  }
  host.append(sheet);
  void ask();
}
