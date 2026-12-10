// Characters: everyone met so far, who they are and what they've done, as of where the reader is (nothing later).
// Opened from Contents, or from a highlighted name (straight to that person, or a choice if the name fits several).
import type { ChapterRec, PeopleRec } from "../db";
import type { Position } from "../ai";
import { discovering, peopleAt, type Person } from "../people";
import { h, icon } from "../ui";

export function openPeople(host: HTMLElement, o: {
  chapters: ChapterRec[];
  recs: () => Map<number, PeopleRec>;     // what's been read for characters so far (it grows while this is open)
  pos: Position;
  bookId: string;
  hasKey: boolean;
  only?: string[];                       // names to show (from a highlight): one opens straight to them
}) {
  const body = h("div", { class: "cast-body people-body" });
  const back = h("button", { class: "icon-btn", "aria-label": "All characters", hidden: true, onclick: () => list() }, icon("back", 20));
  const title = h("div", { class: "cast-title" }, "Characters");
  const close = () => sheet.remove();
  const sheet = h("div", { class: "cast-sheet people", role: "dialog", "aria-modal": "true", "aria-label": "Characters" },
    h("div", { class: "cast-bar" }, back, title, h("button", { class: "icon-btn", "aria-label": "Close", onclick: close }, icon("close"))),
    body);
  host.append(sheet);

  const now = () => peopleAt(o.chapters, o.recs(), o.pos);
  // how far the book has been read for characters, when that's short of where the reader is
  function behind() {
    const recs = o.recs();
    const upTo = o.chapters.filter((c) => c.index <= o.pos.chapterIndex);
    const missing = upTo.filter((c) => !recs.has(c.index)).length;
    if (!missing) return "";
    if (!o.hasKey) return "Characters are found with your Gemini key: add one in Settings.";
    return discovering(o.bookId)
      ? `Still reading the book for characters: ${upTo.length - missing} of ${upTo.length} chapters up to here.`
      : "Not read for characters up to here yet.";
  }

  let at: string | undefined; // whose entry is open
  function list() {
    at = undefined;
    back.hidden = true;
    title.textContent = "Characters";
    const { people } = now();
    const shown = o.only ? people.filter((p) => o.only!.includes(p.name)) : people;
    const note = behind();
    body.replaceChildren(
      note ? h("p", { class: "muted small" }, note) : "",
      o.only ? h("p", { class: "muted small" }, "That name fits more than one character so far.") : "",
      !shown.length && !note ? h("p", { class: "muted" }, "Nobody yet: characters show here as you meet them.") : "",
      shown.length ? h("div", { class: "cast-list people-list" }, shown.map((p) =>
        h("button", { class: "people-row", onclick: () => entry(p.name) },
          h("div", { class: "people-name" }, p.name),
          p.now ? h("div", { class: "muted small" }, p.now) : ""))) : "",
    );
  }

  function entry(name: string) {
    const p = now().people.find((x) => x.name === name);
    if (!p) return list();
    at = name;
    back.hidden = !!o.only && o.only.length === 1;
    title.textContent = p.name;
    body.replaceChildren(...entryView(p));
  }

  function entryView(p: Person) {
    // what they've done, a heading per chapter
    const groups: { chapter: string; items: string[] }[] = [];
    for (const d of p.did) {
      const g = groups.at(-1);
      if (g?.chapter === d.chapter) g.items.push(d.text);
      else groups.push({ chapter: d.chapter, items: [d.text] });
    }
    return [
      h("div", { class: "people-entry" },
        h("h2", { class: "people-title" }, p.name),
        p.aliases.length ? h("div", { class: "muted small" }, `Also called ${p.aliases.join(", ")}`) : "",
        p.now ? h("p", { class: "people-now" }, p.now) : "",
        groups.length ? h("h3", { class: "people-h" }, "So far") : "",
        ...groups.map((g) => h("section", { class: "people-chapter" },
          h("div", { class: "muted small" }, g.chapter),
          h("ul", {}, g.items.map((t) => h("li", {}, t))))),
        h("p", { class: "muted small" }, "Only what you’ve read so far."),
      ),
    ];
  }

  if (o.only?.length === 1) entry(o.only[0]); else list();
  // while the book is still being read for characters, what's here grows
  const tick = () => {
    if (!sheet.isConnected) return;
    if (discovering(o.bookId) && !at) list();
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 3000);
  return { close };
}
