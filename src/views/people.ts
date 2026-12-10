// Characters: everyone met so far and who they are in the story, as of where the reader is (nothing later).
// Opened from Contents, or from a highlighted name (straight to that person, or a choice if the name fits several).
import type { BookRec, ChapterRec, PeopleRec } from "../db";
import type { Position } from "../ai";
import { discovering, peopleAt, peopleStopped, portraitsFresh, portraitsKept, writePortraits, type Person } from "../people";
import { log } from "../log";
import { h, icon } from "../ui";

export function openPeople(host: HTMLElement, o: {
  book: BookRec;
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
    const read = `${upTo.length - missing} of ${upTo.length} chapters up to here`;
    if (discovering(o.bookId)) return `Still reading the book for characters: ${read}.`;
    const why = peopleStopped(o.bookId);
    return why ? `Reading for characters stopped at ${read}: ${why}` : `Read for characters: ${read} so far.`;
  }

  let at: string | undefined; // whose entry is open
  // who each one is so far: kept ones at once, written again if the reader has got well past them
  let about: Record<string, string> = {};
  let writingNow = false;
  async function portraits() {
    const here = now();
    const kept = await portraitsKept(o.bookId, here);
    about = kept?.who ?? {};
    if (!portraitsFresh(kept, here) && here.people.length && o.hasKey && !behind()) {
      writingNow = true; redraw();
      try { about = (await writePortraits(o.book, here)).who; }
      catch (e) { log("warn", "character portraits:", e); }
      writingNow = false;
    }
    redraw();
  }
  const redraw = () => { if (!sheet.isConnected) return; if (at) entry(at); else list(); };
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
          h("div", { class: "muted small" }, firstSentence(about[p.name] ?? p.now))))) : "",
    );
  }

  function entry(name: string) {
    const p = now().people.find((x) => x.name === name);
    if (!p) return list();
    at = name;
    back.hidden = !!o.only && o.only.length === 1;
    title.textContent = p.name;
    body.replaceChildren(
      h("div", { class: "people-entry" },
        h("h2", { class: "people-title" }, p.name),
        p.aliases.length ? h("div", { class: "muted small" }, `Also called ${p.aliases.join(", ")}`) : "",
        about[p.name] ? h("p", { class: "people-story" }, about[p.name])
          : writingNow ? h("p", { class: "muted small" }, h("span", { class: "spin" }), "Writing who they are so far…")
          : p.now ? h("p", { class: "people-story" }, p.now) : "",
        h("p", { class: "muted small" }, "Only what you’ve read so far.")));
  }
  const firstSentence = (t: string) => /^.*?[.!?](\s|$)/.exec(t)?.[0].trim() ?? t;

  if (o.only?.length === 1) entry(o.only[0]); else list();
  void portraits();
  // while the book is still being read for characters, what's here grows
  const tick = () => {
    if (!sheet.isConnected) return;
    if (discovering(o.bookId) && !at) list();
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 3000);
  return { close };
}
