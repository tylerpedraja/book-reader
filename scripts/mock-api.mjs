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
    const text = isSummary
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
