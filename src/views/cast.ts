// The cast picker for a desktop audiobook: every speaking character, and for each their choices of voice
// to hear and pick from. No descriptions (they give the story away), only the voices themselves.
import { bookProgress, castList, findCast, moreVoices, pickVoice, voiceChoice, type CastPerson } from "../desktop";
import { stageBar, stageOf } from "./progress";
import { h, icon } from "../ui";
import { log } from "../log";

/** [start]: before the audiobook is made. The whole book is read for its cast first, and the list ends with a
 *  button that starts it (anyone not picked gets their first voice). If everyone already has a voice it just starts. */
export function openCast(host: HTMLElement, bookId: string, onChange?: () => void, start?: () => Promise<void>) {
  let audio: HTMLAudioElement | undefined;
  let playing: HTMLElement | undefined;
  const stop = () => {
    audio?.pause();
    if (audio?.src) URL.revokeObjectURL(audio.src);
    audio = undefined;
    playing?.classList.remove("playing");
    playing = undefined;
  };
  const close = () => { stop(); sheet.remove(); };
  const body = h("div", { class: "cast-body" });
  const title = h("div", { class: "cast-title" });
  // back: from a character, the list as it was (with any new pick, without reading the book for its cast
  // again); from the list, the book
  let onPerson = false;
  const backBtn = h("button", { class: "icon-btn", "aria-label": "Back to the book", onclick: () => (onPerson ? showList(true) : close()) }, icon("back"));
  const sheet = h("div", { class: "cast-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Voices" },
    h("div", { class: "cast-bar" }, backBtn, title, h("button", { class: "icon-btn", "aria-label": "Close", onclick: close }, icon("close"))),
    body);
  host.append(sheet);

  let shown = false;
  let people: CastPerson[] | undefined;
  /** While the book is read for its cast (about a minute): what the desktop is doing, and how far. */
  function watchFinding(el: HTMLElement) {
    const since = Date.now();
    const tick = async () => {
      if (!el.isConnected) return;
      const p = await bookProgress(bookId).catch(() => undefined);
      const st = p && stageOf(p);
      el.replaceChildren(st ? stageBar(st.label, st.frac) : stageBar("Getting characters", Math.min(0.95, (Date.now() - since) / 60_000)));
      setTimeout(tick, 2000);
    };
    void tick();
  }
  async function showList(again = false) {
    stop();
    onPerson = false;
    backBtn.setAttribute("aria-label", "Back to the book");
    title.textContent = start ? "Pick voices" : "Your cast";
    if (!again || !people) {
      const wait = h("div", { class: "cast-wait" });
      body.replaceChildren(h("p", { class: "muted" }, start ? "Finding who speaks in the book (about a minute)…" : "Loading the cast…"), wait);
      if (start) watchFinding(wait);
      try { people = await (start ? findCast(bookId) : castList(bookId)); }
      catch (e) { body.replaceChildren(h("p", { class: "muted" }, (e as Error).message), startBtn()); return; }
    }
    if (start && !shown && people.every((p) => p.picked >= 0)) return begin(); // everyone has a voice already
    shown = true;
    body.replaceChildren(
      h("p", { class: "muted small" }, start
        ? "These characters speak in the book. Tap one to hear voices and pick; anyone you skip gets their first voice."
        : people.length ? "Every speaking character so far. Tap one to change their voice." : "Nobody speaks yet. Characters appear here as the book is made."),
      h("div", { class: "cast-list" }, people.map((p, k) =>
        h("button", { class: "cast-row", onclick: () => showPerson(p, (q) => { people![k] = q; }) },
          h("div", {}, h("div", { class: "strong" }, p.name), h("div", { class: "muted small" },
            `${p.lines.toLocaleString()} ${p.lines === 1 ? "line" : "lines"} · ${p.picked >= 0 ? `voice ${p.picked + 1}` : "no voice yet: the narrator reads them"}`)),
          icon("chevronRight")))),
      start ? startBtn() : "",
    );
  }
  async function begin() {
    body.replaceChildren(h("p", { class: "muted" }, "Starting the audiobook…"));
    try { await start!(); close(); }
    catch (e) { body.replaceChildren(h("p", { class: "muted" }, (e as Error).message), startBtn()); }
  }
  function startBtn() {
    return start ? h("button", { class: "btn primary block", style: "margin-top:12px", onclick: () => begin() }, "Start the audiobook") : "";
  }

  function showPerson(p: CastPerson, update: (p: CastPerson) => void) {
    stop();
    onPerson = true;
    backBtn.setAttribute("aria-label", "Back to the cast");
    title.textContent = p.name;
    const note = h("p", { class: "muted small" });
    const list = h("div", { class: "cast-list" });
    const draw = () => {
      list.replaceChildren(...[...Array(p.choices).keys()].map((n) =>
        h("div", { class: "cast-row" },
          h("button", {
            class: "btn small cast-play", "aria-label": `Play voice ${n + 1}`,
            onclick: async (e: Event) => {
              const b = e.currentTarget as HTMLElement;
              const was = playing === b;
              stop();
              if (was) return;
              try {
                audio = new Audio(URL.createObjectURL(await voiceChoice(bookId, p.name, n)));
                playing = b; b.classList.add("playing");
                audio.onended = stop;
                await audio.play();
              } catch (err) { stop(); note.textContent = (err as Error).message; }
            },
          }, icon("play", 16), `Voice ${n + 1}`),
          n === p.picked
            ? h("span", { class: "cast-picked" }, "Picked")
            : h("button", {
              class: "btn small", onclick: async () => {
                stop();
                note.textContent = "Picking…";
                try {
                  const r = await pickVoice(bookId, p.name, n);
                  p = r.person;
                  update(p);
                  note.textContent = r.redo ? `${r.redo.toLocaleString()} paragraphs with ${p.name} are being made again in this voice.` : "";
                  log("info", `cast: ${p.name} → voice ${n + 1} (${r.redo} to redo)`);
                  draw();
                  onChange?.();
                } catch (err) { note.textContent = (err as Error).message; }
              },
            }, "Pick"))));
    };
    const more = h("button", {
      class: "btn block", onclick: async () => {
        stop();
        more.disabled = true;
        note.textContent = "Making 3 more voices (about 20 seconds)…";
        try {
          const r = await moreVoices(bookId, p.name);
          p = r.person;
          update(p);
          note.textContent = r.note ?? "";
          draw();
        } catch (err) { note.textContent = (err as Error).message; }
        more.disabled = false;
      },
    }, "Make 3 more");
    draw();
    body.replaceChildren(h("p", { class: "muted small" }, p.choices ? "Tap to hear each voice, then pick one." : "No voice yet: make some to choose from."), list, more, note);
    if (!p.choices) more.click(); // nothing to hear yet: make the first three

  }

  void showList();
}
