// How an audiobook passage is directed: the instructions to the model, reading its reply, and
// cutting a passage where its tone changes. No browser or network code here: the phone and the
// desktop audiobook maker both use this one copy.

export const DIRECTOR = `You direct an audiobook narrator who gives every character a voice of their own. Read the passages, then mark the places where the delivery should change: a character starting to speak, narration resuming after speech, a shift in mood, rising tension, a release. A change can start mid-sentence.
For each change give:
- "at": the first 3 to 6 words where it starts, copied exactly from the passage (for speech, start at the opening quote mark's first words)
- "speaker": "narrator", or the name of the character speaking, exactly as it appears in the cast
- "style": 2 to 6 words on the mood (for example "calm, even narration", "hushed, tense", "light and amused", "slow, heavy with grief", "sharp, urgent, rising")
- "level": how strongly to perform it, 1 to 5. 1 = barely coloured, 2 = gentle, 3 = clearly felt, 4 = strong, 5 = full force (terror, sobbing, shouting). Plain description is 1. Keep 4 and 5 for the most intense moments.
Every passage's first change starts at its first words. Narration after a line of speech ("she said, turning away") is a new change back to "narrator".
The cast lists the characters already given a voice, by name. Always reuse those names (never a second name for the same person). For anyone who speaks and isn't in the cast yet, add them under "cast" with "name" (their usual name in the book) and "voice": 8 to 15 words fixing how they always sound: gender, age, pitch, pace, accent, texture (for example "woman in her thirties, low warm voice, unhurried, faint Scottish lilt"). Base it on what the book says about them; keep it believable.
Reply with JSON only: {"cast":[{"name":"…","voice":"…"}],"p":[[{"at":"…","speaker":"narrator","style":"…","level":1}],[…]]}, one array per passage, in order. "cast" holds only new characters.`;

export interface ToneMark { at: string; style: string; level: number; speaker?: string; pace?: Pace; pause?: Pause; sound?: string }
/** Extra direction the desktop voice can follow (the cloud voice ignores them). */
export type Pace = "slow" | "normal" | "fast";
export type Pause = "none" | "beat" | "long";
/** Non-verbal sounds the desktop voice can make before a line. */
export const SOUNDS = ["sigh", "chuckle", "laugh", "gasp", "groan", "sniff", "clear throat"];
/** How a character always sounds, so their lines are voiced the same way every time. */
export interface Character { name: string; voice: string }

/** Where the tone changes in each passage, who is speaking, how it should sound and how strongly; plus any new characters. */

/** The message sent with the instructions above. */
export function directionRequest(bookTitle: string, chapterTitle: string, passages: string[], cast: Character[]) {
  const body = passages.map((t, i) => `<passage n="${i + 1}">\n${t}\n</passage>`).join("\n");
  const castText = cast.length ? cast.map((c) => `- ${c.name}: ${c.voice}`).join("\n") : "(nobody yet)";
  return {
    text: `Book: ${bookTitle}${chapterTitle ? `\nChapter: ${chapterTitle}` : ""}\n\n<cast>\n${castText}\n</cast>\n\n${body}`,
    maxTokens: 400 + passages.reduce((a, t) => a + 60 + Math.ceil(t.length / 20), 0),
  };
}

/** The marks for each passage and any new characters, from the model's reply (whatever shape it's in). */
export function parseDirections(reply: string, passages: string[]): { marks: ToneMark[][]; newCast: Character[] } {
  let parsed: unknown[] = [];
  let newCast: Character[] = [];
  try {
    const j = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)) as { p?: unknown; cast?: unknown };
    if (Array.isArray(j.p)) parsed = j.p;
    if (Array.isArray(j.cast))
      newCast = (j.cast as Record<string, unknown>[])
        .filter((c) => c && typeof c.name === "string" && typeof c.voice === "string" && c.name.trim() && c.voice.trim())
        .map((c) => ({ name: String(c.name).trim().slice(0, 60), voice: String(c.voice).trim().slice(0, 400) }));
  } catch { /* fall back below */ }
  const marks = passages.map((_, i) => {
    const list = Array.isArray(parsed[i]) ? (parsed[i] as Record<string, unknown>[]) : [];
    return list
      .filter((m) => m && typeof m === "object")
      .map((m) => ({
        at: String(m.at ?? "").slice(0, 120),
        style: String(m.style ?? "calm, even narration").slice(0, 80),
        level: Math.min(5, Math.max(1, Math.round(Number(m.level) || 1))),
        speaker: typeof m.speaker === "string" ? m.speaker.trim().slice(0, 60) : undefined,
        pace: (["slow", "normal", "fast"] as const).find((x) => x === m.pace),
        pause: (["none", "beat", "long"] as const).find((x) => x === m.pause_after),
        sound: SOUNDS.find((x) => x === m.sound),
      }));
  });
  return { marks, newCast };
}

/** A passage cut where its tone changes: the stretches of text, and how each should sound. */
export interface Directed { sentences: string[]; styles: string[] }

const STRENGTH = ["", "barely coloured", "gently", "clearly felt", "strongly", "with full force"];

/** The cast entry for a speaker's name ("Maren" finds "Maren Holt"). A shorter name finds a longer one only when
 *  just one fits, and a longer name never finds a shorter one ("Other Mommy" is not "Mommy"). */
export function findCharacter(cast: Character[], name?: string) {
  if (!name || /^narrat/i.test(name)) return undefined;
  const n = name.toLowerCase().trim();
  const exact = cast.find((c) => c.name.toLowerCase() === n);
  if (exact || /\s/.test(n)) return exact;
  const fits = cast.filter((c) => c.name.toLowerCase().split(/\s+/).includes(n));
  return fits.length === 1 ? fits[0] : undefined;
}

/** How a stretch should sound, as the voice is told it: the character's fixed voice, then the mood. */
export function styleText(m: ToneMark, cast: Character[] = []) {
  const mood = m.level <= 1 ? m.style : `${m.style}, ${STRENGTH[m.level]}`;
  if (!m.speaker || /^narrat/i.test(m.speaker)) return mood;
  const who = findCharacter(cast, m.speaker);
  return who ? `as ${who.name} (${who.voice}): ${mood}` : `as ${m.speaker}: ${mood}`;
}

const norm = (s: string) => s.toLowerCase().replace(/[“”"‘’'`]/g, "'").replace(/[—–]/g, "-").replace(/\s/g, " ");

/** Cut a passage at each mark's opening words (found in order; marks that can't be found are dropped). */
/** One stretch of a passage and how it's read: who speaks it (a cast name, or "narrator"), the mood,
 *  and the whole direction as the cloud voice is told it. */
export interface Stretch { text: string; speaker: string; mood: string; style: string; level?: number; pace?: Pace; pause?: Pause; sound?: string; said?: boolean /* words spoken aloud (the desktop marks these) */ }

const moodOf = (m: ToneMark) => (m.level <= 1 ? m.style : `${m.style}, ${STRENGTH[m.level]}`);
const speakerOf = (m: ToneMark, cast: Character[]) =>
  !m.speaker || /^narrat/i.test(m.speaker) ? "narrator" : findCharacter(cast, m.speaker)?.name ?? m.speaker;

/** Cut a passage at each mark's opening words (found in order; marks that can't be found are dropped). */
export function cutIntoStretches(text: string, marks: ToneMark[], cast: Character[] = []): Stretch[] {
  const hay = norm(text); // same length as text: every replacement above is one character for one
  const cuts: { at: number; m: ToneMark }[] = [];
  let from = 0;
  for (const m of marks) {
    const words = norm(m.at).trim().split(" ").filter(Boolean);
    let at = -1;
    for (let n = Math.min(words.length, 6); n >= 2 && at < 0; n--) at = hay.indexOf(words.slice(0, n).join(" "), from);
    if (at < 0 && cuts.length === 0) at = 0; // the first direction always covers the start
    if (at < 0) continue;
    // start at the beginning of the word
    while (at > 0 && /\S/.test(text[at - 1])) at--;
    if (cuts.length && at <= cuts[cuts.length - 1].at) { cuts[cuts.length - 1].m = m; continue; }
    cuts.push({ at: cuts.length ? at : 0, m });
    from = at + 1;
  }
  if (!cuts.length) cuts.push({ at: 0, m: { at: "", style: "calm, even narration", level: 1, speaker: "narrator" } });
  const out: Stretch[] = [];
  cuts.forEach((c, i) => {
    const piece = text.slice(c.at, cuts[i + 1]?.at ?? text.length).trim();
    if (!piece) return;
    const speaker = speakerOf(c.m, cast);
    // a stretch of a word or two joins the one before, unless someone else is speaking it
    // ("Pip asked," between two of Pip's lines stays the narrator's)
    const last = out[out.length - 1];
    if (last && piece.split(" ").length < 3 && last.speaker === speaker) { last.text += ` ${piece}`; return; }
    out.push({ text: piece, speaker, mood: moodOf(c.m), style: styleText(c.m, cast), level: c.m.level, pace: c.m.pace, pause: c.m.pause, sound: c.m.sound });
  });
  return out;
}

/** The same cut, as the cloud voice takes it: the stretches, and how each should sound. */
export function cutAtMarks(text: string, marks: ToneMark[], cast: Character[] = []): Directed {
  const st = cutIntoStretches(text, marks, cast);
  return { sentences: st.map((x) => x.text), styles: st.map((x) => x.style) };
}

