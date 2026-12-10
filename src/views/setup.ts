// Generate Audiobook, for a book read with Chatterbox: one page. A bar while the book is read for its characters,
// then the cast as a playbill, a voice made for each: tap a tile's play button to hear it, or the tile for who they are, how they should
// sound, their takes and Try another. Generate Audiobook starts it; how far it's got shows in the read-aloud bar.
// It can be closed at any step: the desktop carries on, and opening it again picks up where things are.
import { bookProgress, castList, findCast, firstVoices, moreVoices, pickVoice, startBook, voiceChoice, type CastPerson } from "../desktop";
import { h, icon } from "../ui";
import { log } from "../log";
import { stageBar, stageOf } from "./progress";

type Step = "characters" | "voices";

const NUMBERS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
/** "about forty-five" → 45 (words or digits). */
function ageOf(text: string) {
  const m = /\b(?:about|around|aged|age|roughly)\s+(\d+|[a-z]+(?:-[a-z]+)?)/i.exec(text);
  if (!m) return undefined;
  if (/^\d+$/.test(m[1])) return Number(m[1]);
  const [a, b] = m[1].toLowerCase().split("-");
  const t = TENS.indexOf(a), u = NUMBERS.indexOf(b ?? a);
  return t > 1 ? t * 10 + (b ? Math.max(0, NUMBERS.indexOf(b)) : 0) : u >= 0 ? u : undefined;
}

/** The facts to check a voice by, from the start of its description ("Female, about forty-five, from Cornwall, soft
 *  West Country accent. Low, weathered…"): tags for sex, age, where from and accent, and the rest as it's written. */
export function profile(voice = "") {
  const [first, ...more] = voice.split(/(?<=\.)\s+/);
  const parts = first.replace(/\.$/, "").split(/,\s*/);
  const age = ageOf(first);
  const tags: string[] = [];
  for (const p of parts) {
    const t = p.trim();
    if (/^(fe)?male$/i.test(t)) {
      const female = /^fe/i.test(t);
      tags.push(age !== undefined && age < 13 ? (female ? "Girl" : "Boy") : age !== undefined && age < 18 ? (female ? "Teenage girl" : "Teenage boy") : female ? "Woman" : "Man");
    } else if (/\b(about|around|aged|age|roughly)\b/i.test(t) && age !== undefined) tags.push(`age ${age}`);
    else if (/^from\b/i.test(t)) tags.push(t);
    else if (/accent/i.test(t)) tags.push(t.replace(/^./, (c) => c.toUpperCase()));
    else if (t) tags.push(t);
  }
  return { tags, rest: more.join(" ") };
}

export function openSetup(host: HTMLElement, bookId: string, opts: { prepare?: () => Promise<void>; onListen: () => void; step?: Step }) {
  let audio: HTMLAudioElement | undefined;
  let playingName = "";
  const onPlaying: (() => void)[] = []; // redraw what shows a play button when what's playing changes
  const changed = () => onPlaying.forEach((f) => f());
  const stop = () => {
    audio?.pause();
    if (audio?.src) URL.revokeObjectURL(audio.src);
    audio = undefined;
    if (playingName) { playingName = ""; changed(); }
  };
  async function play(p: CastPerson, n = p.picked) {
    const was = playingName === p.name;
    stop();
    if (was || n < 0) return;
    try {
      audio = new Audio(URL.createObjectURL(await voiceChoice(bookId, p.name, n)));
      playingName = p.name; changed();
      audio.onended = stop;
      await audio.play();
    } catch (err) { stop(); log("warn", "voice sample:", err); }
  }
  const close = () => { stop(); sheet.remove(); };
  const body = h("div", { class: "cast-body" });
  const foot = h("div", { class: "setup-foot", hidden: true });
  const sheet = h("div", { class: "cast-sheet setup", role: "dialog", "aria-modal": "true", "aria-label": "Generate Audiobook" },
    h("div", { class: "cast-bar" }, h("div", { class: "cast-title" }, "Generate Audiobook"),
      h("button", { class: "icon-btn", "aria-label": "Close", onclick: close }, icon("close"))),
    body, foot);
  host.append(sheet);

  let at: Step = "characters";
  let started = false; // the audiobook is being made (or was): the voices step ends in Done
  let sampled = false; // only a sample was made: next is the rest of the book
  function show(step: Step) {
    at = step;
    stop();
    foot.hidden = step !== "voices";
    sheet.dataset.step = step;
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
      sampled = !!p?.sample && !p.running;
      started = !!p && (p.running || p.done > 0) && !sampled;
      await findCast(bookId); // quick once it's been read (it's only read again if that reading is out of date)
      if (sheet.isConnected) void voices();
    } catch (e) { if (sheet.isConnected) fail(e, () => void characters()); }
  }

  /* ---------- 2: the cast, a voice each ---------- */
  async function voices() {
    show("voices");
    let people: CastPerson[];
    try { people = await firstVoices(bookId); }
    catch (e) { return fail(e, () => void voices()); }
    const cast = new Map<string, { p: CastPerson; busy: boolean; tile: HTMLElement }>();
    const grid = h("div", { class: "playbill" });
    let open: string | undefined; // whose sheet is up
    const detail = h("div", { class: "person-sheet-wrap", hidden: true });

    /** A play button; its state changes in place when what's playing changes (nothing is rebuilt under the finger). */
    const playState = (b: HTMLElement) => {
      const name = b.dataset.name!, on = playingName === name;
      if (b.classList.contains("on") === on && b.firstChild) return;
      b.classList.toggle("on", on);
      b.setAttribute("aria-label", `${on ? "Stop" : "Play"} ${name}’s voice`);
      b.replaceChildren(icon(on ? "pause" : "play", b.classList.contains("big") ? 20 : 14));
    };
    const playBtn = (q: CastPerson, big = false) => {
      const b = h("button", {
        class: `play-dot${big ? " big" : ""}`, "data-name": q.name, disabled: q.picked < 0,
        onclick: (e: Event) => { e.stopPropagation(); void play(cast.get(q.name)?.p ?? q); },
      });
      playState(b);
      return b;
    };
    const tags = (q: CastPerson) => h("div", { class: "chips" }, profile(q.voice).tags.map((t) => h("span", { class: "chip-tag" }, t)));

    function tile(name: string) {
      const c = cast.get(name)!, q = c.p;
      const ready = q.picked >= 0 && !c.busy;
      const el = h("div", {
        class: `bill${open === name ? " on" : ""}${ready ? "" : " dim"}`, role: "button", tabindex: "0", "aria-label": `${q.name}: details and voices`,
        onclick: () => openPerson(name),
      },
        ready ? playBtn(q) : "",
        h("div", { class: "bill-name" }, q.name),
        tags(q),
        q.about ? h("div", { class: "bill-about" }, q.about) : "",
        profile(q.voice).rest ? h("div", { class: "bill-desc" }, profile(q.voice).rest) : "",
        ready ? "" : h("div", { class: "muted small" }, h("span", { class: "spin" }), c.busy ? "Making…" : "Making a voice…"),
      );
      c.tile.replaceWith(el);
      c.tile = el;
    }

    /** One tap: that take is marked and heard at once; the desktop is told meanwhile (nothing is redrawn). */
    async function pick(name: string, n: number) {
      const c = cast.get(name)!;
      c.p = { ...c.p, picked: n };
      if (open === name) detail.querySelectorAll<HTMLElement>(".take").forEach((b, k) => b.setAttribute("aria-pressed", String(k === n)));
      void play(c.p, n);
      try { const r = (await pickVoice(bookId, name, n)).person; c.p = { ...r, picked: cast.get(name)!.p.picked }; }
      catch (err) { log("warn", "pick:", err); }
    }
    async function another(name: string) {
      const c = cast.get(name)!;
      stop(); c.busy = true; redraw(name);
      try { c.p = (await moreVoices(bookId, name, 1)).person; c.busy = false; redraw(name); return await pick(name, c.p.choices - 1); }
      catch (err) { log("warn", "another voice:", err); }
      c.busy = false; redraw(name);
    }

    let dragging = false; // the sheet being dragged: it isn't redrawn under the finger
    function drawPerson() {
      if (!open) { detail.hidden = true; return; }
      if (dragging) return;
      const c = cast.get(open)!, q = c.p;
      const { rest } = profile(q.voice);
      detail.hidden = false;
      const shut = () => openPerson(undefined);
      // the handle and the top drag it down and away; the middle scrolls; Done and the close button always show
      const top = h("div", { class: "person-top" },
        h("div", { class: "grab" }),
        h("button", { class: "icon-btn person-close", "aria-label": `Close ${q.name}`, onclick: shut }, icon("close", 18)));
      const panel = h("div", { class: "person-sheet", role: "dialog", "aria-label": q.name },
        top,
        h("div", { class: "person-scroll" },
          h("div", { class: "person-head" },
            q.picked >= 0 && !c.busy ? playBtn(q, true) : "",
            h("div", {}, h("div", { class: "person-name" }, q.name),
              q.about ? h("div", { class: "muted small" }, q.about) : "")),
          tags(q),
          rest ? h("div", { class: "person-desc" }, rest) : "",
          c.busy || q.picked < 0
            ? h("div", { class: "muted small" }, h("span", { class: "spin" }), "Making a voice…")
            : h("div", { class: "takes" },
              h("span", { class: "muted small" }, "Takes"),
              h("div", { class: "takes-list", role: "group", "aria-label": `${q.name}’s voices` },
                [...Array(q.choices).keys()].map((n) => h("button", {
                  class: "take", "aria-pressed": String(n === q.picked), "aria-label": `Voice ${n + 1}`,
                  // what's picked now (not when this was drawn): else a tap on a take only played it
                  onclick: () => { const now = cast.get(q.name)!.p; return n === now.picked ? play(now, n) : pick(q.name, n); },
                }, String(n + 1)))),
              h("button", { class: "btn small", onclick: () => another(q.name) }, "↻ Try another"))),
        h("div", { class: "person-foot" }, h("button", { class: "btn primary block", onclick: shut }, "Done")),
      );
      let y0 = -1, dy = 0;
      top.addEventListener("pointerdown", (e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        y0 = e.clientY; dy = 0; dragging = true; top.setPointerCapture(e.pointerId); panel.style.transition = "none";
      });
      top.addEventListener("pointermove", (e) => {
        if (y0 < 0) return;
        dy = Math.max(0, e.clientY - y0);
        panel.style.transform = `translateY(${dy}px)`;
      });
      const let_go = () => {
        if (y0 < 0) return;
        y0 = -1; dragging = false;
        panel.style.transition = "transform 0.18s ease-out";
        if (dy > Math.min(120, panel.offsetHeight / 4)) { panel.style.transform = "translateY(100%)"; setTimeout(shut, 170); }
        else panel.style.transform = "";
      };
      top.addEventListener("pointerup", let_go);
      top.addEventListener("pointercancel", let_go);
      detail.replaceChildren(h("div", { class: "scrim", onclick: shut }), panel);
    }

    function openPerson(name: string | undefined) {
      const was = open;
      open = name;
      if (was && cast.has(was)) tile(was);
      if (name) tile(name);
      drawPerson();
    }
    function redraw(name: string) { tile(name); if (open === name) drawPerson(); }
    onPlaying.length = 0;
    onPlaying.push(() => sheet.querySelectorAll<HTMLElement>(".play-dot").forEach(playState));

    for (const p of people) { cast.set(p.name, { p, busy: false, tile: h("div") }); grid.append(cast.get(p.name)!.tile); tile(p.name); }
    body.replaceChildren(
      h("p", { class: "muted small" }, `${people.length} ${people.length === 1 ? "character" : "characters"}. Tap ▶ to hear a voice, or a character for more and to try another.`),
      grid);
    // over the whole window, not inside the scrolling list (Safari sends a swipe on it to the list behind)
    sheet.querySelector(".person-sheet-wrap")?.remove();
    sheet.append(detail);
    const note = h("p", { class: "muted small" }, started
      ? "A new voice remakes that character’s lines."
      : "Makes the audiobook on your desktop: about $2–6. Its progress shows in the read-aloud bar.");
    const begin = (sample: boolean) => async () => {
      stop();
      if (started) return close();
      go.disabled = trySample.disabled = true;
      try { await startBook(bookId, sample); log("info", `audiobook: generating${sample ? " a sample" : ""}`); close(); opts.onListen(); }
      catch (e) { go.disabled = trySample.disabled = false; note.textContent = (e as Error).message; }
    };
    const go = h("button", { class: "btn primary block", onclick: begin(false) }, started ? "Done" : sampled ? "Generate the rest" : "Generate Audiobook");
    // a try first: about 10 minutes from where you are, to hear the voices and who says what before paying for the book
    const trySample = h("button", { class: "btn block", onclick: begin(true) }, "Try 10 minutes first");
    foot.replaceChildren(note, ...(started || sampled ? [] : [trySample]), go);

    // voices still being made arrive as they're done
    const refresh = async () => {
      if (!grid.isConnected || at !== "voices") return;
      if ([...cast.values()].some((c) => !c.busy && (c.p.making || c.p.choices === 0))) {
        const now = await castList(bookId).catch(() => undefined);
        for (const p of now ?? []) {
          const c = cast.get(p.name);
          if (!c) { cast.set(p.name, { p, busy: false, tile: h("div") }); grid.append(cast.get(p.name)!.tile); tile(p.name); }
          else if (!c.busy && (c.p.choices !== p.choices || c.p.picked !== p.picked || c.p.making !== p.making)) { c.p = p; redraw(p.name); }
        }
      }
      setTimeout(refresh, 2000);
    };
    setTimeout(refresh, 2000);
  }

  void characters();
  return { close };
}
