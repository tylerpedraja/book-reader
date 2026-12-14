// Builds the offline dictionary (public/dict/) from WordNet 3.1 (meanings) and the CMU Pronouncing
// Dictionary (how words sound). One small file per first two letters, fetched as words are looked up
// and kept for offline reading. Skips the work when the files are already there for this version.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { dictionary as cmu } from "cmu-pronouncing-dictionary";

const VERSION = 3; // bump when the format below changes (and DICT_VERSION in src/dictionary.ts)
const OUT = path.resolve("public", "dict");
const stamp = path.join(OUT, "version.json");
if (fs.existsSync(stamp) && JSON.parse(fs.readFileSync(stamp, "utf8")).v === VERSION) process.exit(0);

const require = createRequire(import.meta.url);
const WN = path.join(path.dirname(require.resolve("wordnet-db/package.json")), "dict");
const POS = [["noun", "n"], ["verb", "v"], ["adj", "a"], ["adv", "r"]];
const MAX_PER_POS = 4, MAX = 7;

// synset offset → its definition (the part before any quoted examples)
function glosses(file) {
  const out = new Map();
  for (const line of fs.readFileSync(path.join(WN, file), "utf8").split("\n")) {
    if (!line || line.startsWith("  ")) continue;
    const bar = line.indexOf(" | ");
    if (bar < 0) continue;
    const def = line.slice(bar + 3).split(/;\s*"/)[0].trim().replace(/;$/, "");
    out.set(line.slice(0, 8), def);
  }
  return out;
}

// ARPAbet → IPA, near enough for a reader
const IPA = { AA: "ɑ", AE: "æ", AH: "ʌ", AO: "ɔ", AW: "aʊ", AY: "aɪ", B: "b", CH: "tʃ", D: "d", DH: "ð", EH: "ɛ", ER: "ɜr", EY: "eɪ", F: "f", G: "ɡ", HH: "h", IH: "ɪ", IY: "i", JH: "dʒ", K: "k", L: "l", M: "m", N: "n", NG: "ŋ", OW: "oʊ", OY: "ɔɪ", P: "p", R: "r", S: "s", SH: "ʃ", T: "t", TH: "θ", UH: "ʊ", UW: "u", V: "v", W: "w", Y: "j", Z: "z", ZH: "ʒ" };
const VOWEL = /^(AA|AE|AH|AO|AW|AY|EH|ER|EY|IH|IY|OW|OY|UH|UW)$/;
function ipa(arpa) {
  const out = [];
  for (const ph of arpa.split(" ")) {
    const m = /^([A-Z]+)([012])?$/.exec(ph);
    if (!m) continue;
    let sound = IPA[m[1]] ?? "";
    if (m[1] === "AH" && m[2] === "0") sound = "ə";
    if (m[1] === "ER" && m[2] === "0") sound = "ər";
    if (m[2] === "1") {
      // the stress mark goes before the syllable: before the consonant that opens it, if there is one
      const prev = out.length - 1;
      if (prev > 0 && !out[prev].vowel && out[prev - 1].vowel) out.splice(prev, 0, { s: "ˈ" });
      else if (prev === 0 && !out[0].vowel) out.unshift({ s: "ˈ" });
      else out.push({ s: "ˈ" });
    }
    out.push({ s: sound, vowel: VOWEL.test(m[1]) });
  }
  return `/${out.map((x) => x.s).join("")}/`;
}

const entries = new Map(); // word → { p?, s: [[pos, def]] }
for (const [name, tag] of POS) {
  const defs = glosses(`data.${name}`);
  for (const line of fs.readFileSync(path.join(WN, `index.${name}`), "utf8").split("\n")) {
    if (!line || line.startsWith("  ")) continue;
    const f = line.split(" ");
    const word = f[0].replace(/_/g, " "); // phrases too: "mason jar"
    const pCnt = Number(f[3]);
    const offsets = f.slice(6 + pCnt).filter((x) => /^\d{8}$/.test(x)); // most common sense first
    const e = entries.get(word) ?? { s: [] };
    for (const o of offsets.slice(0, MAX_PER_POS)) {
      const d = defs.get(o);
      if (d && e.s.length < MAX) e.s.push([tag, d]);
    }
    entries.set(word, e);
  }
}
for (const [word, e] of entries) {
  if (cmu[word]) e.p = ipa(cmu[word]);
  else if (word.includes(" ") && word.split(" ").every((w) => cmu[w])) e.p = `/${word.split(" ").map((w) => ipa(cmu[w]).slice(1, -1)).join(" ")}/`;
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const shards = new Map();
for (const [word, e] of entries) {
  const key = shardOf(word);
  if (!shards.has(key)) shards.set(key, {});
  shards.get(key)[word] = e;
}
function shardOf(w) { return (w.slice(0, 2).replace(/[^a-z]/g, "_") || "_").padEnd(2, "_"); }
let bytes = 0;
for (const [key, data] of shards) {
  const s = JSON.stringify(data);
  bytes += s.length;
  fs.writeFileSync(path.join(OUT, `${key}.json`), s);
}
fs.writeFileSync(stamp, JSON.stringify({ v: VERSION, shards: [...shards.keys()].sort(), words: entries.size }));
console.log(`dictionary: ${entries.size} words in ${shards.size} files, ${(bytes / 1e6).toFixed(1)} MB`);
