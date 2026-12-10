// The one AI service the app talks to: Google's Gemini API (Interactions), with the reader's own key.
// The key lives only on this phone and goes in a header, never in the address.
import { getSettings } from "./db";

export const GEMINI_BASE = (import.meta.env.VITE_GEMINI_BASE as string | undefined) || "https://generativelanguage.googleapis.com";

export class NoKeyError extends Error {
  constructor() { super("Add your Gemini API key in Settings first."); this.name = "NoKeyError"; }
}

export class GeminiError extends Error {
  constructor(public status: number, detail = "") {
    super(geminiMessage(status, detail));
    this.name = "GeminiError";
  }
}

function geminiMessage(status: number, detail: string) {
  if (/API key not valid|API_KEY_INVALID/i.test(detail)) return "Google didn't accept the Gemini API key. Check it in Settings.";
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(detail)) return "Turn on the Gemini API (Generative Language API) for this key's Google Cloud project, then try again.";
  if (detail.startsWith("PER_DAY"))
    return "Google's daily limit for this voice is used up (your account's tier allows only so many requests a day). It resets at midnight Pacific time; meanwhile try the Flash voice model in Settings.";
  if (/billing|quota|RESOURCE_EXHAUSTED/i.test(detail) || status === 429)
    return /billing/i.test(detail) ? "Google says this key's project is out of credit or needs billing: check ai.studio/projects." : "Google says too many requests or the quota is used up. Try again in a minute, or check billing.";
  if (status === 0) return "Couldn't reach Google. Check your connection.";
  return `Gemini error ${status || ""}${detail ? `: ${detail}` : ""}`.trim();
}

export function friendlyError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface Usage { input: number; cached: number; output: number }
export interface Turn { role: "user" | "assistant"; text: string }

export interface GenResult { text: string; model: string; usage: Usage; status: string }

/** POST to the Interactions API; returns the raw response (errors already turned into GeminiError). */
export async function post(body: object): Promise<Response> {
  const s = await getSettings();
  if (!s.geminiKey) throw new NoKeyError();
  // Google limits how many requests an account makes a minute: when it says "slow down", wait as
  // long as it asks (or a little longer each time) and try again, rather than failing.
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try {
      r = await fetch(`${GEMINI_BASE}/v1beta/interactions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": s.geminiKey },
        body: JSON.stringify(body),
      });
    } catch {
      throw new GeminiError(0);
    }
    if (r.ok) return r;
    let detail = "", wait = 0, perDay = false;
    try {
      const e = (await r.json()).error as { message?: string; details?: { retryDelay?: string; violations?: { quotaId?: string }[] }[] } | undefined;
      detail = e?.message ?? "";
      for (const d of e?.details ?? []) {
        if (d.retryDelay) wait = parseFloat(d.retryDelay) * 1000 || 0;
        if (d.violations?.some((v) => /PerDay/i.test(v.quotaId ?? ""))) perDay = true;
      }
    } catch { /* not JSON */ }
    if (r.status === 429 && (perDay || /per day/i.test(detail))) throw new GeminiError(429, "PER_DAY " + detail);
    const retryable = r.status === 429 || r.status === 500 || r.status === 503;
    if (!retryable || attempt >= RETRIES) throw new GeminiError(r.status, detail);
    await new Promise((ok) => setTimeout(ok, Math.min(60_000, Math.max(wait, RETRY_MS * 2 ** attempt))));
  }
}

const RETRIES = 5;
let RETRY_MS = 2000;
/** For tests: how long the first wait is. */
export function setRetryWait(ms: number) { RETRY_MS = ms; }

type RawUsage = { total_input_tokens?: number; total_cached_tokens?: number; total_output_tokens?: number; total_thought_tokens?: number };
const usageOf = (u: RawUsage | undefined): Usage => ({
  input: u?.total_input_tokens ?? 0,
  cached: u?.total_cached_tokens ?? 0,
  // thinking is billed as output
  output: (u?.total_output_tokens ?? 0) + (u?.total_thought_tokens ?? 0),
});

type Step = { type?: string; content?: { type?: string; text?: string }[] };
type Interaction = { model?: string; status?: string; usage?: RawUsage; steps?: Step[]; output_text?: string };

/** Text from Gemini, streamed piece by piece when `onText` is given. Nothing is stored at Google's end. */
export async function generate(o: {
  model: string;
  system: string;
  turns: Turn[];
  maxTokens: number;
  thinking?: "low" | "medium" | "high";
  json?: boolean;
  onText?: (t: string) => void;
}): Promise<GenResult> {
  const body = {
    model: o.model,
    system_instruction: o.system,
    input: o.turns.map((t) => ({ type: t.role === "user" ? "user_input" : "model_output", content: [{ type: "text", text: t.text }] })),
    generation_config: { max_output_tokens: o.maxTokens, ...(o.thinking ? { thinking_level: o.thinking } : {}) },
    ...(o.json ? { response_format: { type: "text", mime_type: "application/json" } } : {}),
    store: false,
    stream: true,
  };
  const r = await post(body);
  let text = "", model = o.model, status = "completed";
  let usage: Usage = { input: 0, cached: 0, output: 0 };

  const take = (it: Interaction | undefined) => {
    if (!it) return;
    if (it.model) model = it.model;
    if (it.status) status = it.status;
    if (it.usage) usage = usageOf(it.usage);
  };

  if (!(r.headers.get("content-type") ?? "").includes("event-stream")) {
    // answered all at once
    const it = (await r.json()) as Interaction;
    take(it);
    text = it.output_text ?? (it.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("");
    if (text) o.onText?.(text);
    return { text, model, usage, status };
  }

  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const handle = (data: string) => {
    if (!data || data === "[DONE]") return;
    let ev: { event_type?: string; delta?: { type?: string; text?: string }; interaction?: Interaction; status?: string; error?: { message?: string; code?: string } };
    try { ev = JSON.parse(data); } catch { return; }
    switch (ev.event_type) {
      case "step.delta":
        if (ev.delta?.type === "text" && ev.delta.text) { text += ev.delta.text; o.onText?.(ev.delta.text); }
        break;
      case "interaction.created":
      case "interaction.completed":
        take(ev.interaction);
        break;
      case "interaction.status_update":
        if (ev.status) status = ev.status;
        break;
      case "error":
        throw new GeminiError(500, ev.error?.message ?? ev.error?.code ?? "the reply broke off");
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    // Line breaks may be \r\n, and a piece can end between the \r and the \n: hold a trailing \r
    // back until the next piece, or two events run together and are lost.
    const hold = !done && buf.endsWith("\r") ? "\r" : "";
    buf = (hold ? buf.slice(0, -1) : buf).replace(/\r\n?/g, "\n");
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0 || (done && buf.trim())) {
      const block = i >= 0 ? buf.slice(0, i) : buf;
      buf = i >= 0 ? buf.slice(i + 2) : "";
      handle(block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n"));
    }
    buf += hold;
    if (done) break;
  }
  return { text, model, usage, status };
}
