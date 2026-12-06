// A stand-in for the Anthropic API for local testing (no real calls, no cost).
// Run: npm run mock-api, then start the app with VITE_API_BASE=http://localhost:8787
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
    if (req.url.startsWith("/v1/text:synthesize")) return synthesize(req, res, body);
    if (req.url.startsWith("/v1beta/interactions")) return interactions(req, res, body);
    if (!req.url.startsWith("/v1/messages")) return res.writeHead(404, cors).end();
    const p = JSON.parse(body || "{}");
    if (req.headers["x-api-key"] === "bad") {
      res.writeHead(401, { ...cors, "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
    }
    const inputTokens = Math.ceil(JSON.stringify(p.messages ?? []).length / 4 + (p.system?.length ?? 0) / 4);
    const last = p.messages?.at(-1)?.content ?? "";
    const isSummary = String(last).includes("Summarize this chapter in at most 120 words");
    const q = String(last).split("Question:").pop().trim().slice(0, 80);
    const isDirection = String(p.system ?? "").includes("audiobook narrator");
    const text = isDirection
      ? JSON.stringify({ p: [...String(last).matchAll(/<passage n="\d+">\n([\s\S]*?)\n<\/passage>/g)].map((m) => {
          // calm to start; tense, strongly, from the second sentence (if there is one)
          const t = m[1];
          const marks = [{ at: t.split(" ").slice(0, 4).join(" "), style: "calm, even narration", level: 1 }];
          const second = t.match(/[.!?]["”’]?\s+(\S+(?:\s+\S+){0,3})/);
          if (second) marks.push({ at: second[1], style: "hushed, tense", level: 4 });
          return marks;
        }) })
      : isSummary
      ? "Mock summary: the keeper receives news, and things change."
      : `**Mock answer** (${p.model}). You asked: “${q}”. The context had ${inputTokens.toLocaleString()} tokens and ${(String(last).match(/<relevant_passages>/) ? "some" : "no")} matching passages.${String(last).includes('<passage id="1"') ? " The keeper keeps the light [1]." : ""}`;
    const words = text.split(/(?<= )/);
    res.writeHead(200, { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    send("message_start", { message: { id: "msg_mock", type: "message", role: "assistant", model: p.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const w of words) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text: w } });
      await new Promise((r) => setTimeout(r, 25));
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 180 + words.length } });
    send("message_stop", {});
    res.end();
    console.log(new Date().toISOString().slice(11, 19), p.model, isSummary ? "summary" : "question", `${inputTokens} in`);
  });
}).listen(PORT, () => console.log(`mock Anthropic API on http://localhost:${PORT}`));


// Stand-in for Google Text-to-Speech: a quiet tone, 25 ms per character (capped), as WAV.
let ttsCalls = 0;
function tone(text) {
  const rate = 8000, secs = Math.min(1.2, Math.max(0.3, text.length * 0.0025));
  const n = Math.floor(rate * secs);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8); buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(800 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return buf.toString("base64");
}

function synthesize(req, res, body) {
  ttsCalls++;
  const p = JSON.parse(body || "{}");
  if (req.headers["x-goog-api-key"] === "bad") {
    res.writeHead(400, { ...cors, "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key." } }));
  }
  res.writeHead(200, { ...cors, "content-type": "application/json" });
  res.end(JSON.stringify({ audioContent: tone(p.input?.text ?? "") }));
}

// Stand-in for Gemini text-to-speech (Interactions API): checks each sentence carries a style.
function interactions(req, res, body) {
  const p = JSON.parse(body || "{}");
  const content = p.input?.[0]?.content ?? [];
  const ok = p.model && content.length && content.every((c) => c.type === "text" && c.text && c.annotations?.[0]?.style);
  if (!ok) {
    res.writeHead(400, { ...cors, "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { code: 400, message: "bad request: every sentence needs text and a style" } }));
  }
  const text = content.map((c) => c.text).join(" ");
  res.writeHead(200, { ...cors, "content-type": "application/json" });
  res.end(JSON.stringify({ steps: [{ type: "model_output", content: [{ type: "audio", data: tone(text) }] }] }));
}
