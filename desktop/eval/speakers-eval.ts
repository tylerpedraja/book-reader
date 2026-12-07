// Scores the speaker pass (desktop/speakers.ts) against hand labels: every quote's true speaker.
// Needs a llama-server running the director's model:
//   & "$env:USERPROFILE\book-reader-local\llama\llama-server.exe" -m "$env:USERPROFILE\book-reader-local\models\llm\Qwen3-14B-Q4_K_M.gguf" -ngl 99 -c 8192 --port 8799
// Run: node desktop/eval/speakers-eval.ts [dev|held]   (LLAMA_URL to point elsewhere; THINK=1 lets Qwen3 think)
import fs from "node:fs";
import path from "node:path";
import { attribute, quotesIn } from "../speakers.ts";

const set = process.argv[2] ?? "dev";
const dir = import.meta.dirname;
const chapters = JSON.parse(fs.readFileSync(path.join(dir, `${set}-text.json`), "utf8")) as string[][];
const labels = JSON.parse(fs.readFileSync(path.join(dir, `${set}-labels.json`), "utf8")) as { book: string; chapters: string[][]; aliases?: Record<string, string> };
const URL = process.env.LLAMA_URL ?? "http://127.0.0.1:8799";
const think = process.env.THINK === "1";

let tokens = 0;
async function chat(system: string, user: string, maxTokens: number, schema: object) {
  const r = await fetch(`${URL}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: think ? maxTokens + 1500 : maxTokens, temperature: 0.2, chat_template_kwargs: { enable_thinking: think },
      response_format: { type: "json_object", schema },
    }),
  });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  const j = (await r.json()) as { choices: { message: { content: string } }[]; usage?: { completion_tokens: number } };
  tokens += j.usage?.completion_tokens ?? 0;
  return j.choices[0].message.content;
}

// names a reader would accept as the same person
const alias: Record<string, string> = { lizzy: "Elizabeth", "elizabeth bennet": "Elizabeth", "lizzy bennet": "Elizabeth", "mrs bennet": "Mrs. Bennet", "mr bennet": "Mr. Bennet", "catherine": "Kitty", "kitty bennet": "Kitty", "lydia bennet": "Lydia", ...labels.aliases };
const norm = (s: string) => alias[s.toLowerCase().replace(/\./g, "").trim()] ?? alias[s.toLowerCase().trim()] ?? s;

const paras = chapters.flat();
const truth = labels.chapters.flat();
const cast = [...new Set(truth)].map((name) => ({ name, voice: "" }));
const t0 = Date.now();
const got = await attribute(chat, { title: labels.book, paras, from: 0, to: paras.length, cast, known: new Map(), log: console.log });
const qs = paras.flatMap((t, p) => quotesIn(t, p));
if (qs.length !== truth.length) throw new Error(`${qs.length} quotes in the text, ${truth.length} labels`);
let right = 0;
qs.forEach((q, n) => {
  const g = got.get(`${q.p}:${q.start}`) ?? "(none)";
  if (norm(g) === truth[n]) right++;
  else console.log(`  ✗ p${q.p} ${q.text.slice(0, 60)}  → ${g}, truly ${truth[n]}`);
});
console.log(`${set}: ${right}/${qs.length} right (${Math.round((100 * right) / qs.length)}%), ${tokens} tokens out, ${Math.round((Date.now() - t0) / 1000)} s${think ? ", thinking" : ""}`);
