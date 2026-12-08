// The cast picker for a desktop audiobook: every speaking character, and for each their choices of voice
// to hear and pick from. No descriptions (they give the story away), only the voices themselves.
import { castList, moreVoices, pickVoice, voiceChoice, type CastPerson } from "../desktop";
import { h, icon } from "../ui";
import { log } from "../log";

export function openCast(host: HTMLElement, bookId: string, onChange?: () => void) {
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
  const backBtn = h("button", { class: "icon-btn", "aria-label": "Back to the cast", hidden: true, onclick: () => showList() }, icon("back"));
  const sheet = h("div", { class: "cast-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Voices" },
    h("div", { class: "cast-bar" }, backBtn, title, h("button", { class: "icon-btn", "aria-label": "Close", onclick: close }, icon("close"))),
    body);
  host.append(sheet);

  async function showList() {
    stop();
    backBtn.hidden = true;
    title.textContent = "Your cast";
    body.replaceChildren(h("p", { class: "muted" }, "Loading the cast…"));
    let people: CastPerson[];
    try { people = await castList(bookId); }
    catch (e) { body.replaceChildren(h("p", { class: "muted" }, (e as Error).message)); return; }
    body.replaceChildren(
      h("p", { class: "muted small" }, people.length ? "Every speaking character so far. Tap one to change their voice." : "Nobody speaks yet. Characters appear here as the book is made."),
      h("div", { class: "cast-list" }, people.map((p) =>
        h("button", { class: "cast-row", onclick: () => showPerson(p) },
          h("div", {}, h("div", { class: "strong" }, p.name), h("div", { class: "muted small" },
            `${p.lines.toLocaleString()} ${p.lines === 1 ? "line" : "lines"} · ${p.picked >= 0 ? `voice ${p.picked + 1}` : "no voice yet: the narrator reads them"}`)),
          icon("chevronRight")))),
    );
  }

  function showPerson(p: CastPerson) {
    stop();
    backBtn.hidden = false;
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
          note.textContent = r.note ?? "";
          draw();
        } catch (err) { note.textContent = (err as Error).message; }
        more.disabled = false;
      },
    }, "Make 3 more");
    draw();
    body.replaceChildren(h("p", { class: "muted small" }, p.choices ? "Tap to hear each voice, then pick one." : "No voice yet: make some to choose from."), list, more, note);
  }

  void showList();
}
