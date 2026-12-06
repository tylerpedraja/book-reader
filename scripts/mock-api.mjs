// A stand-in for the Gemini API for local testing (no real calls, no cost).
// Run: npm run mock-api, then start the app with VITE_GEMINI_BASE=http://localhost:8787
import http from "node:http";

const PORT = 8787;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

http.createServer((req, res) => {
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    if (!req.url.startsWith("/v1beta/interactions")) return res.writeHead(404, cors).end();
    const p = JSON.parse(body || "{}");
    if (req.headers["x-goog-api-key"] === "bad") {
      res.writeHead(400, { ...cors, "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key." } }));
    }
    if (p.response_format?.type === "audio") return speech(res, p);
    return text(res, p);
  });
}).listen(PORT, () => console.log(`mock Gemini API on http://localhost:${PORT}`));

// Stand-in for Gemini text: answers, chapter summaries and tone marks, streamed as server-sent events.
async function text(res, p) {
  const turns = p.input ?? [];
  const last = turns.at(-1)?.content?.map((c) => c.text).join("") ?? "";
  const inputTokens = Math.ceil((JSON.stringify(turns).length + (p.system_instruction?.length ?? 0)) / 4);
  const isSummary = last.includes("Summarize this chapter in at most 120 words");
  const q = last.split("Question:").pop().trim().slice(0, 80);
  const isDirection = String(p.system_instruction ?? "").includes("audiobook narrator");
  // the cast the app sent; Maren gets a voice the first time anyone speaks, and only then
  const castKnown = /<cast>[\s\S]*Maren Holt:[\s\S]*<\/cast>/.test(last);
  let speaks = false;
  const reply = isDirection
    ? JSON.stringify({ p: [...last.matchAll(/<passage n="\d+">\n([\s\S]*?)\n<\/passage>/g)].map((m) => {
        const t = m[1];
        const first4 = (s) => s.split(" ").slice(0, 4).join(" ");
        const quote = t.match(/“[^”]*”/);
        if (quote) {
          // speech: Maren's voice for the quote, the narrator again after it
          speaks = true;
          const marks = [];
          if (quote.index > 0) marks.push({ at: first4(t), speaker: "narrator", style: "calm, even narration", level: 1 });
          marks.push({ at: first4(quote[0]), speaker: "Maren", style: "dry, quiet", level: 2 });
          const after = t.slice(quote.index + quote[0].length).trim();
          if (after) marks.push({ at: first4(after), speaker: "narrator", style: "calm, even narration", level: 1 });
          return marks;
        }
        // calm to start; tense, strongly, from the second sentence (if there is one)
        const marks = [{ at: first4(t), speaker: "narrator", style: "calm, even narration", level: 1 }];
        const second = t.match(/[.!?]["”’]?\s+(\S+(?:\s+\S+){0,3})/);
        if (second) marks.push({ at: second[1], speaker: "narrator", style: "hushed, tense", level: 4 });
        return marks;
      }), cast: [] })
    : isSummary
    ? "Mock summary: the keeper receives news, and things change."
    : `**Mock answer** (${p.model}). You asked: “${q}”. The context had ${inputTokens.toLocaleString()} tokens and ${(last.match(/<relevant_passages>/) ? "some" : "no")} matching passages.${last.includes('<passage id="1"') ? " The keeper keeps the light [1]." : ""}`;
  const out = isDirection && speaks && !castKnown
    ? reply.replace('"cast":[]', JSON.stringify({ cast: [{ name: "Maren Holt", voice: "woman in her forties, low weathered voice, dry and unhurried" }] }).slice(1, -1))
    : reply;
  const words = out.split(/(?<= )/);
  const interaction = { id: "int_mock", object: "interaction", model: p.model, status: "in_progress" };
  res.writeHead(200, { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (event, data) => res.write(`event: ${event}\r\ndata: ${JSON.stringify({ event_type: event, ...data })}\r\n\r\n`);
  send("interaction.created", { interaction });
  send("step.start", { index: 0, step: { type: "model_output" } });
  for (const w of words) {
    send("step.delta", { index: 0, delta: { type: "text", text: w } });
    await new Promise((r) => setTimeout(r, 25));
  }
  send("step.stop", { index: 0 });
  send("interaction.completed", { interaction: { ...interaction, status: "completed", usage: { total_input_tokens: inputTokens, total_cached_tokens: 0, total_output_tokens: words.length + 20, total_thought_tokens: 100 } } });
  res.write("event: done\r\ndata: [DONE]\r\n\r\n");
  res.end();
  console.log(new Date().toISOString().slice(11, 19), p.model, isDirection ? "directions" : isSummary ? "summary" : "question", `${inputTokens} in`);
}

// A quiet tone, 2.5 ms per character (0.3–1.2 s), as WAV.
function tone(texts) {
  // one beep per stretch (2.5 ms a character, 0.3–1.2 s), with 0.4 s of quiet between, like a voice pausing
  const rate = 8000, gap = Math.floor(rate * 0.4);
  const lens = texts.map((t) => Math.floor(rate * Math.min(1.2, Math.max(0.3, t.length * 0.0025))));
  const n = lens.reduce((a, b) => a + b, 0) + gap * (lens.length - 1);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  let at = 0;
  lens.forEach((len, k) => {
    for (let i = 0; i < len; i++) buf.writeInt16LE(Math.round(800 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + (at + i) * 2);
    at += len + gap;
  });
  return buf.toString("base64");
}

// Stand-in for Gemini text-to-speech (Interactions API): checks each sentence carries a style.
function speech(res, p) {
  const content = p.input?.[0]?.content ?? [];
  const ok = p.model && content.length && content.every((c) => c.type === "text" && c.text && c.annotations?.[0]?.style);
  if (!ok) {
    res.writeHead(400, { ...cors, "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { code: 400, message: "bad request: every sentence needs text and a style" } }));
  }
  res.writeHead(200, { ...cors, "content-type": "application/json" });
  res.end(JSON.stringify({ steps: [{ type: "model_output", content: [{ type: "audio", data: tone(content.map((c) => c.text)) }] }] }));
}
