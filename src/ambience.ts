// Background sounds while reading: rain, a fire, waves, wind, a low hum. Made in the browser from noise
// (no recordings to download or license), so they work offline and loop without a seam.

export type Ambience = "off" | "rain" | "fire" | "waves" | "wind" | "hum";
export const AMBIENCES: [Ambience, string][] = [["off", "Off"], ["rain", "Rain"], ["fire", "Fire"], ["waves", "Beach"], ["wind", "Wind"], ["hum", "Hum"]];

type Kind = "white" | "pink" | "brown";
/** A few seconds of noise, looped. */
function noise(ctx: BaseAudioContext, kind: Kind, seconds = 4) {
  const n = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.random() * 2 - 1;
    if (kind === "white") d[i] = w * 0.5;
    else if (kind === "pink") {
      b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
      b6 = w * 0.115926;
    } else { last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; }
  }
  // fade the loop's ends into each other so it never clicks
  const f = Math.min(2000, n >> 4);
  for (let i = 0; i < f; i++) { const a = i / f; d[i] = d[i] * a + d[n - f + i] * (1 - a); }
  return buf;
}

interface Built { stop(): void; schedule?(from: number, to: number): void }
const rand = (a: number, b: number) => a + Math.random() * (b - a);

function loop(ctx: BaseAudioContext, buf: AudioBuffer, to: AudioNode) {
  const s = ctx.createBufferSource();
  s.buffer = buf; s.loop = true;
  s.loopStart = 0; s.loopEnd = buf.duration - 2000 / ctx.sampleRate;
  s.connect(to); s.start();
  return s;
}
function filter(ctx: BaseAudioContext, type: BiquadFilterType, freq: number, q = 0.7) {
  const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; return f;
}
function gain(ctx: BaseAudioContext, v: number) { const g = ctx.createGain(); g.gain.value = v; return g; }
/** A short burst of noise through a band: a drop, a crackle. */
function burst(ctx: BaseAudioContext, buf: AudioBuffer, to: AudioNode, t: number, freq: number, q: number, level: number, decay: number, attack = 0.002) {
  const s = ctx.createBufferSource(); s.buffer = buf;
  const f = filter(ctx, "bandpass", freq, q);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(level, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
  s.connect(f).connect(g).connect(to);
  s.start(t, Math.random() * (buf.duration - 0.5), decay + 0.05);
}

function build(ctx: BaseAudioContext, kind: Exclude<Ambience, "off">, out: AudioNode): Built {
  const sources: AudioScheduledSourceNode[] = [];
  const stop = () => sources.forEach((s) => { try { s.stop(); } catch { /* not started */ } });
  if (kind === "rain") {
    const white = noise(ctx, "white"), pink = noise(ctx, "pink");
    // the steady hiss of rain on everything, and close drops on top
    const bed = filter(ctx, "highpass", 450);
    sources.push(loop(ctx, pink, bed));
    bed.connect(filter(ctx, "lowpass", 6500)).connect(out);
    const drops = gain(ctx, 1);
    drops.connect(out);
    return { stop, schedule: (from, to) => { for (let t = from; t < to; t += rand(0.012, 0.05)) burst(ctx, white, drops, t, rand(1800, 6000), rand(1, 4), rand(0.02, 0.14), rand(0.015, 0.05)); } };
  }
  if (kind === "fire") {
    const white = noise(ctx, "white"), brown = noise(ctx, "brown");
    // mostly crackle: wood snapping in little clusters of clicks, the odd louder pop, a faint hiss,
    // and only a quiet, low bed of burning under it (a loud, swaying roar read as wind, not fire)
    const bed = gain(ctx, 0.22);
    const lp = filter(ctx, "lowpass", 220);
    sources.push(loop(ctx, brown, lp));
    lp.connect(bed).connect(out);
    const hiss = gain(ctx, 0.015);
    const hp = filter(ctx, "highpass", 4000);
    sources.push(loop(ctx, white, hp));
    hp.connect(hiss).connect(out);
    // clicks are sharp: a compressor takes the tops off the loudest so they can be heard without spiking
    const crackle = gain(ctx, 10);
    const squash = ctx.createDynamicsCompressor();
    squash.threshold.value = -24; squash.knee.value = 6; squash.ratio.value = 12; squash.attack.value = 0.0005; squash.release.value = 0.05;
    crackle.connect(squash).connect(out);
    let next = 0;
    return { stop, schedule: (from, to) => {
      if (next < from) next = from;
      while (next < to) {
        const t = next;
        // the bed and hiss drift a little, as the fire does
        bed.gain.setTargetAtTime(rand(0.14, 0.3), t, 0.6);
        hiss.gain.setTargetAtTime(rand(0.006, 0.025), t, 0.2);
        if (Math.random() < 0.06) {
          // a pop: a knot of sap bursting, lower and longer, with sparks after it
          burst(ctx, white, crackle, t, rand(500, 1400), rand(3, 6), rand(0.5, 0.9), rand(0.03, 0.07), 0.0005);
        }
        // a cluster of tiny clicks, the first the loudest
        const n = Math.random() < 0.5 ? 1 + Math.floor(rand(0, 3)) : 3 + Math.floor(rand(0, 8));
        let c = t, level = rand(0.25, 0.9);
        for (let k = 0; k < n; k++) {
          burst(ctx, white, crackle, c, rand(1500, 9000), rand(0.8, 3), level, rand(0.002, 0.009), 0.0004);
          c += rand(0.003, 0.03);
          level *= rand(0.55, 0.95);
        }
        // the next one: mostly soon, now and then a quiet moment
        next = c + (Math.random() < 0.85 ? -Math.log(1 - Math.random()) * 0.12 : rand(0.4, 1.2));
      }
    } };
  }
  if (kind === "waves") {
    const pink = noise(ctx, "pink"), brown = noise(ctx, "brown");
    // a wave comes in (louder, brighter), breaks, and drains back out; a quiet wash under it all
    const wash = gain(ctx, 0.12);
    sources.push(loop(ctx, pink, wash)); wash.connect(filter(ctx, "lowpass", 900)).connect(out);
    const lp = filter(ctx, "lowpass", 400);
    const swell = gain(ctx, 0.05);
    sources.push(loop(ctx, pink, lp)); sources.push(loop(ctx, brown, lp));
    lp.connect(swell).connect(out);
    let next = 0;
    return { stop, schedule: (from, to) => {
      if (next < from) next = from;
      while (next < to) {
        const t = next, rise = rand(2.5, 4), fall = rand(3.5, 6), peak = rand(0.6, 1);
        swell.gain.setTargetAtTime(0.05 + peak, t, rise / 3);
        lp.frequency.setTargetAtTime(rand(1400, 2400), t, rise / 3);
        swell.gain.setTargetAtTime(0.05, t + rise, fall / 3);
        lp.frequency.setTargetAtTime(350, t + rise, fall / 3);
        next = t + rise + fall + rand(0, 1.5);
      }
    } };
  }
  if (kind === "wind") {
    const pink = noise(ctx, "pink");
    // a band of noise whose pitch and strength wander slowly: gusts
    const bp = filter(ctx, "bandpass", 500, 1.2);
    const g = gain(ctx, 0.6);
    sources.push(loop(ctx, pink, bp)); bp.connect(g).connect(out);
    let next = 0;
    return { stop, schedule: (from, to) => {
      if (next < from) next = from;
      while (next < to) {
        const d = rand(2, 5);
        bp.frequency.setTargetAtTime(rand(250, 1100), next, d / 2);
        g.gain.setTargetAtTime(rand(0.3, 1.6), next, d / 2);
        next += d;
      }
    } };
  }
  // hum: soft brown noise, like a fan in another room
  const brown = noise(ctx, "brown");
  const lp = filter(ctx, "lowpass", 900);
  sources.push(loop(ctx, brown, lp)); lp.connect(out);
  return { stop };
}

/** How loud each one is made, so they come out about equally loud (measured by rendering each and comparing). */
// (rms above 200 Hz, 12 s each, before these: rain .124, waves .068, wind .060, hum .125; fire is sharp clicks, so set by its peak, 1.33)
/** The recordings, at -24 LUFS, against those. */
const REC_LEVEL = 1;
export const LEVEL: Record<Exclude<Ambience, "off">, number> = { rain: 0.65, fire: 0.7, waves: 1.17, wind: 1.33, hum: 0.64 };

/** Render a few seconds of one (for checking levels in tests); returns the samples. */
export async function render(kind: Exclude<Ambience, "off">, seconds = 8) {
  const ctx = new OfflineAudioContext(1, 44100 * seconds, 44100);
  const b = build(ctx, kind, ctx.destination);
  b.schedule?.(0, seconds);
  return (await ctx.startRendering()).getChannelData(0);
}

/* ---------- real recordings ---------- */

/** Recordings in the public domain (CC0, from Freesound: public/sounds/CREDITS.md), each brought to the same loudness.
 *  Hum has none: it stays made from noise. */
const RECORDED: Partial<Record<Ambience, string>> = {
  rain: "sounds/rain.mp3", fire: "sounds/fire.mp3", waves: "sounds/waves.mp3", wind: "sounds/wind.mp3",
};
const loaded = new Map<string, Promise<AudioBuffer>>();

/** A recording made to loop without a seam: its last seconds faded into its first (and the coder's silence cut). */
function loopable(ctx: BaseAudioContext, buf: AudioBuffer) {
  const sr = buf.sampleRate, cut = Math.floor(0.06 * sr);
  const len = buf.length - 2 * cut, fade = Math.min(Math.floor(3 * sr), len >> 2);
  const out = ctx.createBuffer(buf.numberOfChannels, len - fade, sr);
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const src = buf.getChannelData(ch).subarray(cut, cut + len), d = out.getChannelData(ch);
    d.set(src.subarray(fade, len), 0); // from after the fade to the end...
    for (let i = 0; i < fade; i++) { // ...then the end fading out while the start fades in
      const a = (i / fade) * Math.PI / 2;
      d[len - 2 * fade + i] = src[len - fade + i] * Math.cos(a) + src[i] * Math.sin(a);
    }
  }
  return out;
}

/** Play a recording on a loop; made from noise instead while it can't be had (offline before it was ever heard). */
function recorded(ctx: AudioContext, kind: Exclude<Ambience, "off">, url: string, out: AudioNode): Built {
  let src: AudioBufferSourceNode | undefined, made: Built | undefined, stopped = false;
  const full = new URL(url, document.baseURI).href;
  let p = loaded.get(full);
  if (!p) {
    p = fetch(full).then((r) => { if (!r.ok) throw new Error(`${r.status}`); return r.arrayBuffer(); })
      .then((b) => ctx.decodeAudioData(b)).then((b) => loopable(ctx, b));
    loaded.set(full, p);
    p.catch(() => loaded.delete(full));
  }
  p.then((buf) => {
    if (stopped) return;
    src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    src.connect(out); src.start();
  }, () => { if (!stopped) made = build(ctx, kind, out); });
  return {
    stop: () => { stopped = true; try { src?.stop(); } catch { /* */ } made?.stop(); },
    schedule: (from, to) => made?.schedule?.(from, to),
  };
}

/* ---------- the one that's playing ---------- */

let ctx: AudioContext | undefined;
let master: GainNode | undefined;
let playing: { kind: Ambience; built: Built; level: GainNode; timer: number } | undefined;

function context() {
  if (!ctx) {
    // play even with the iPhone's silent switch on, like music does
    const session = (navigator as { audioSession?: { type: string } }).audioSession;
    if (session) try { session.type = "playback"; } catch { /* older Safari */ }
    ctx = new AudioContext();
    master = ctx.createGain();
    master.connect(ctx.destination);
  }
  return ctx;
}

/** Play [kind] (or nothing), replacing what was playing. Call from a tap the first time: browsers start sound only then. */
export function playAmbience(kind: Ambience, volume: number) {
  if (playing?.kind === kind) { setAmbienceVolume(volume); void ctx?.resume(); return; }
  stopAmbience();
  if (kind === "off" || typeof AudioContext === "undefined") return;
  const c = context();
  void c.resume();
  setAmbienceVolume(volume);
  const level = c.createGain();
  level.gain.setValueAtTime(0, c.currentTime);
  const url = RECORDED[kind];
  level.gain.linearRampToValueAtTime(url ? REC_LEVEL : LEVEL[kind], c.currentTime + 1.5); // fade in
  level.connect(master!);
  const built = url ? recorded(c, kind, url, level) : build(c, kind, level);
  let until = c.currentTime;
  const tick = () => { const to = c.currentTime + 1; if (built.schedule && to > until) { built.schedule(Math.max(until, c.currentTime), to); until = to; } };
  tick();
  playing = { kind, built, level, timer: window.setInterval(tick, 250) };
}

export function stopAmbience() {
  if (!playing || !ctx) return;
  const { built, level, timer } = playing;
  playing = undefined;
  clearInterval(timer);
  level.gain.cancelScheduledValues(ctx.currentTime);
  level.gain.setTargetAtTime(0, ctx.currentTime, 0.15); // fade out, then stop
  setTimeout(() => { built.stop(); level.disconnect(); }, 800);
}

/** 0–1; heard as even steps (the ear hears loudness on a curve). */
export function setAmbienceVolume(v: number) {
  if (!master || !ctx) return;
  master.gain.setTargetAtTime(Math.pow(Math.max(0, Math.min(1, v)), 2), ctx.currentTime, 0.05);
}

export const ambiencePlaying = () => playing?.kind ?? "off";
/** Back from the lock screen or another app: carry on. */
export function resumeAmbience() { if (playing) void ctx?.resume(); }
