/** A small on-phone debug log: errors, warnings and app events, kept in localStorage. */
import { toast } from "./ui";

const KEY = "reader-log";
const MAX = 300;

export interface LogEntry { t: number; level: "error" | "warn" | "info"; msg: string }

declare const __BUILD__: string;
export const BUILD = typeof __BUILD__ === "string" ? __BUILD__ : "dev";

function read(): LogEntry[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "[]");
  } catch {
    return [];
  }
}

/** Never let an API key reach the log. */
const scrub = (s: string) => s.replace(/sk-ant-[\w-]+/g, "sk-ant-…").replace(/AIza[\w-]{20,}/g, "AIza…");

function describe(x: unknown): string {
  if (x instanceof Error) return `${x.name}: ${x.message}${x.stack ? `\n${x.stack.split("\n").slice(0, 6).join("\n")}` : ""}`;
  if (typeof x === "string") return x;
  try {
    return JSON.stringify(x);
  } catch {
    return String(x);
  }
}

export function log(level: LogEntry["level"], ...parts: unknown[]) {
  const entries = read();
  entries.push({ t: Date.now(), level, msg: scrub(parts.map(describe).join(" ")).slice(0, 2000) });
  try {
    localStorage.setItem(KEY, JSON.stringify(entries.slice(-MAX)));
  } catch { /* storage full: drop it */ }
  forwardSoon();
}

/* The log also goes to the reader's own desktop (if one is set up), so problems can be read there.
   Only what's new since the last send; a failed send just waits for the next one. */
const SENT = "reader-log-sent";
let forwardTimer: ReturnType<typeof setTimeout> | undefined;
function forwardSoon() {
  if (forwardTimer) return;
  forwardTimer = setTimeout(() => { forwardTimer = undefined; void forward(); }, 4000);
}
async function forward() {
  try {
    const { getSettings } = await import("./db");
    const s = await getSettings();
    if (!s.desktopUrl || !s.desktopToken) return;
    const since = Number(localStorage.getItem(SENT) || 0);
    const entries = read().filter((e) => e.t > since);
    if (!entries.length) return;
    const r = await fetch(`${s.desktopUrl.replace(/\/+$/, "")}/log`, {
      method: "POST", headers: { "content-type": "application/json", "x-desktop-token": s.desktopToken },
      body: JSON.stringify({ build: BUILD, entries }),
    });
    if (r.ok) localStorage.setItem(SENT, String(entries[entries.length - 1].t));
  } catch { /* desktop off or unreachable: try with the next entry */ }
}

export function clearLog() {
  localStorage.removeItem(KEY);
}

/** Plain-text report to paste into a chat or bug report. */
export function logReport() {
  const lines = [
    `Reader build ${BUILD}`,
    `When: ${new Date().toISOString()}`,
    `Page: ${location.href.replace(location.search, "")}`,
    `Browser: ${navigator.userAgent}`,
    `Screen: ${innerWidth}×${innerHeight} @${devicePixelRatio}x, standalone=${matchMedia("(display-mode: standalone)").matches}`,
    "",
    ...read().map((e) => `${new Date(e.t).toISOString().slice(5, 19)} ${e.level.toUpperCase()} ${e.msg}`),
  ];
  return lines.join("\n");
}

/** Copy the report, or open the share sheet if the clipboard is blocked. */
export async function copyLog() {
  const text = logReport();

  try {
    await navigator.clipboard.writeText(text);
    toast("Debug log copied");
  } catch {
    try {
      await navigator.share?.({ title: "Reader debug log", text });
    } catch { /* cancelled */ }
  }
}

/** Catch everything that goes wrong, including console.error/warn calls. */
export function installLogging() {
  addEventListener("error", (e) => log("error", e.error ?? e.message, e.filename ? `@ ${e.filename}:${e.lineno}` : ""));
  addEventListener("unhandledrejection", (e) => log("error", "Unhandled:", e.reason));
  for (const level of ["error", "warn"] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      log(level, ...args);
      orig(...args);
    };
  }
  log("info", `App started, build ${BUILD}`);
}
