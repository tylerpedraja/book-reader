// The audiobook's setup, for a book read with Chatterbox: (1) the book is read for its characters, (2) each gets a
// voice to hear, with a few words on who they are (nothing that gives the story away), and any can be tried again
// while the others are heard, (3) Next makes the audiobook, with one bar for it. It can be closed at any step: the
// desktop carries on, and opening it again picks up where things are.
import { bookProgress, castList, findCast, firstVoices, moreVoices, pickVoice, startBook, voiceChoice, type CastPerson, type DesktopBook } from "../desktop";
import { h, icon } from "../ui";
import { log } from "../log";
import { overallText, stageBar, stageOf } from "./progress";

type Step = "characters" | "voices" | "making";

/** One bar for making the audiobook (the whole book), and a line on the part in hand: working out its performance
 *  is the first half of each part, its audio the second. */
export function makingBar(p: DesktopBook) {
  const st = p.stage;
  const f = st?.total ? st.done / st.total : 0;
  const part = !st || st.step === "cast" ? ""
    : st.step === "gpu" ? `Now: ${stageOf(p)!.label.toLowerCase()}`
    : `Now: performing the next part, ${Math.round((st.step === "direct" ? f / 2 : 0.5 + f / 2) * 100)}% done`;
  return [stageBar("Making the audiobook", p.total ? p.done / p.total : 0), part ? h("div", { class: "muted small" }, part) : ""];
}

export function openSetup(host: HTMLElement, bookId: string, opts: { prepare?: () => Promise<void>; onListen: () => void; step?: Step }) {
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
  const steps = h("ol", { class: "setup-steps", "aria-label": "Steps" });
  const body = h("div", { class: "cast-body" });
  const sheet = h("div", { class: "cast-sheet setup", role: "dialog", "aria-modal": "true", "aria-label": "Audiobook setup" },
    h("div", { class: "cast-bar" }, h("div", { class: "cast-title" }, "Audiobook"),
      h("button", { class: "icon-btn", "aria-label": "Close", onclick: close }, icon("close"))),
    steps, body);
  host.append(sheet);

  let at: Step = "characters";
  let started = false; // the audiobook is being made (or was): the voices step ends in Done, not Next
  function show(step: Step) {
    at = step;
    stop();
    const names: [Step, string][] = [["characters", "Characters"], ["voices", "Voices"], ["making", "Making"]];
    steps.replaceChildren(...names.map(([s, label], i) =>
      h("li", { class: s === step ? "current" : "", "aria-current": s === step ? "step" : "false" }, `${i + 1} ${label}`)));
  }
  const fail = (e: unknown, retry: () => void) =>
    body.replaceChildren(h("p", { class: "muted" }, (e as Error).message), h("button", { class: "btn", onclick: retry }, "Try again"));

  /* ---------- 1: who speaks ---------- */
  async function characters() {
    show("characters");
    const bar = h("div", {});
    body.replaceChildren(h("p", { class: "muted" }, "Reading the book for who speaks in it (about a minute). You can close this and read meanwhile."), bar);
    const since = Date.now();
    const tick = async () => {
      if (!bar.isConnected || at !== "characters") return;
      const p = await bookProgress(bookId).catch(() => undefined);
      const st = p?.stage?.step === "cast" ? stageOf(p) : undefined;
      bar.replaceChildren(stageBar("Getting characters", st?.frac ?? Math.min(0.95, (Date.now() - since) / 60_000)));
      setTimeout(tick, 2000);
    };
    void tick();
    try {
      await opts.prepare?.();
      const p = await bookProgress(bookId);
      started = !!p && (p.running || p.done > 0);
      if (started && opts.step !== "voices") return making();
      await findCast(bookId);
      if (sheet.isConnected) void voices();
    } catch (e) { if (sheet.isConnected) fail(e, () => void characters()); }
  }

  /* ---------- 2: a voice for each ---------- */
  async function voices() {
    show("voices");
    body.replaceChildren(h("p", { class: "muted" }, "Making a voice for each character…"));
    let people: CastPerson[];
    try { people = await firstVoices(bookId); }
    catch (e) { return fail(e, () => void voices()); }
    const cards = new Map<string, { el: HTMLElement; p: CastPerson; busy: boolean }>();
    const list = h("div", { class: "cast-list" });
    const card = (p: CastPerson) => {
      const c = cards.get(p.name) ?? { el: h("div"), p, busy: false };
      c.p = p;
      const play = (n: number, b?: HTMLElement) => async () => {
        const was = playing === b;
        stop();
        if (was) return;
        try {
          audio = new Audio(URL.createObjectURL(await voiceChoice(bookId, p.name, n)));
          if (b) { playing = b; b.classList.add("playing"); }
          audio.onended = stop;
          await audio.play();
        } catch (err) { stop(); log("warn", "voice sample:", err); }
      };
      const pick = async (n: number) => {
        c.busy = true; draw();
        try { c.p = (await pickVoice(bookId, p.name, n)).person; } catch (err) { log("warn", "pick:", err); }
        c.busy = false; draw();
        void play(n)();
      };
      const draw = () => {
        const q = c.p;
        const ready = q.choices > 0 && q.picked >= 0;
        const playBtn = h("button", { class: "btn small cast-play", "aria-label": `Play ${q.name}’s voice`, disabled: !ready }, icon("play", 16), "Play");
        playBtn.onclick = play(q.picked, playBtn);
        const next = c.el.cloneNode(false) as HTMLElement;
        next.className = "setup-person";
        next.replaceChildren(
          h("div", { class: "setup-who" },
            h("div", {}, h("span", { class: "strong" }, q.name), h("span", { class: "muted small" }, ` · ${q.lines.toLocaleString()} ${q.lines === 1 ? "line" : "lines"}`)),
            q.about ? h("div", { class: "setup-about" }, q.about) : "",
            // how they should sound (sex, age, where from and accent, pitch, texture, habits of speech): to check the voice by
            q.voice ? h("div", { class: "muted small setup-voice" }, q.voice) : ""),
          !ready || c.busy
            ? h("div", { class: "muted small setup-making" }, c.busy ? "Making…" : "Making a voice…")
            : h("div", { class: "setup-actions" },
              playBtn,
              h("button", {
                class: "btn small", onclick: async () => {
                  stop(); c.busy = true; draw();
                  try { const r = await moreVoices(bookId, q.name, 1); c.p = r.person; await pick(c.p.choices - 1); return; }
                  catch (err) { log("warn", "another voice:", err); }
                  c.busy = false; draw();
                },
              }, "Try another"),
              // earlier voices, to go back to
              q.choices > 1 ? h("div", { class: "setup-earlier", role: "group", "aria-label": `${q.name}’s voices` },
                [...Array(q.choices).keys()].map((n) => h("button", {
                  class: "chip", "aria-pressed": String(n === q.picked), "aria-label": `Voice ${n + 1}`,
                  onclick: () => (n === q.picked ? play(n)() : pick(n)),
                }, String(n + 1)))) : ""),
        );
        c.el.replaceWith(next);
        c.el = next;
      };
      cards.set(p.name, c);
      draw();
      return c.el;
    };
    const nextBtn = h("button", {
      class: "btn primary block", onclick: async () => {
        stop();
        if (started) return making();
        nextBtn.disabled = true;
        try { await startBook(bookId); started = true; log("info", "audiobook: started after setup"); making(); }
        catch (e) { nextBtn.disabled = false; note.textContent = (e as Error).message; }
      },
    }, started ? "Done" : "Next");
    const note = h("p", { class: "muted small" }, started
      ? "A new voice remakes that character’s lines."
      : "Next makes the audiobook on your desktop: about $2–6. You can close this and read meanwhile.");
    list.replaceChildren(...people.map(card));
    body.replaceChildren(
      h("p", { class: "muted small" }, "Hear each voice; Try another makes a new one while you listen to the rest."),
      list, note, nextBtn);
    // voices still being made arrive as they're done
    const refresh = async () => {
      if (!list.isConnected || at !== "voices") return;
      if ([...cards.values()].some((c) => !c.busy && (c.p.making || c.p.choices === 0))) {
        const now = await castList(bookId).catch(() => undefined);
        for (const p of now ?? []) {
          const c = cards.get(p.name);
          if (!c) list.append(card(p));
          else if (!c.busy && (c.p.choices !== p.choices || c.p.picked !== p.picked || c.p.making !== p.making)) { c.p = p; card(p); }
        }
      }
      setTimeout(refresh, 2000);
    };
    setTimeout(refresh, 2000);
  }

  /* ---------- 3: making it ---------- */
  function making() {
    show("making");
    const bar = h("div", {});
    const text = h("div", { class: "muted small" });
    body.replaceChildren(
      bar, text,
      h("p", { class: "muted small" }, "You can close this and read; it keeps going on your desktop. Listening can start as soon as the first part is ready."),
      h("button", { class: "btn primary block", onclick: () => { close(); opts.onListen(); } }, "Listen"),
      h("button", { class: "btn block", onclick: () => { started = true; void voices(); } }, "Change voices"),
    );
    const tick = async () => {
      if (!bar.isConnected || at !== "making") return;
      try {
        const p = await bookProgress(bookId);
        bar.replaceChildren(...(p ? makingBar(p) : []));
        text.textContent = p ? overallText(p) : "";
      } catch (e) { text.textContent = (e as Error).message; }
      setTimeout(tick, 3000);
    };
    void tick();
  }

  if (opts.step === "voices") { started = true; void voices(); }
  else void characters();
  return { close };
}
