import { getSettings, saveSettings, type Settings } from "../db";
import { makeBackup, restoreBackup, shareOrDownload } from "../backup";
import { h, icon, timeAgo, toast } from "../ui";
import { BUILD, clearLog, copyLog } from "../log";
import { audioType, CHIRP_HOURLY, clearSavedAudio, GEMINI_MODELS, geminiHourly, geminiVoice, savedAudioSize, synthesize, synthesizeGemini, VOICES } from "../tts";
import { formatUsd, spendSince, startOfMonth } from "../cost";

export async function settingsView(root: HTMLElement) {
  const s = await getSettings();
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  const usedMb = est?.usage ? Math.round(est.usage / 1e6) : undefined;

  const save = async (patch: Partial<Settings>) => {
    await saveSettings(patch);
  };

  const keyInput = h("input", {
    id: "key",
    type: "password",
    autocomplete: "off",
    spellcheck: false,
    placeholder: "sk-ant-…",
    value: s.apiKey,
    onchange: async () => {
      await save({ apiKey: keyInput.value.trim() });
      toast(keyInput.value.trim() ? "API key saved on this phone" : "API key removed");
    },
  }) as HTMLInputElement;

  const ttsKeyInput = h("input", {
    id: "tts-key",
    type: "password",
    autocomplete: "off",
    spellcheck: false,
    placeholder: "AIza…",
    value: s.ttsKey,
    onchange: async () => {
      await save({ ttsKey: ttsKeyInput.value.trim() });
      toast(ttsKeyInput.value.trim() ? "Read-aloud key saved on this phone" : "Read-aloud key removed");
    },
  }) as HTMLInputElement;

  const known = VOICES.some(([v]) => v === s.ttsVoice);
  const voiceSelect = h("select", {
    id: "tts-voice",
    onchange: () => save({ ttsVoice: voiceSelect.value }),
  }, ...(known ? [] : [[s.ttsVoice, s.ttsVoice] as [string, string]]).concat(VOICES).map(([v, label]) =>
    h("option", { value: v, ...(v === s.ttsVoice ? { selected: true } : {}) }, label))) as HTMLSelectElement;

  let sample: HTMLAudioElement | undefined;
  const previewBtn = h("button", {
    class: "icon-btn",
    "aria-label": "Hear this voice",
    onclick: async () => {
      const key = (await getSettings()).ttsKey;
      if (!key) return toast("Add the read-aloud key first");
      try {
        const cur = await getSettings();
        const bytes = cur.ttsEngine === "gemini"
          ? await synthesizeGemini(["The beam swept the water every nine seconds, as it always had.", "And then, out in the dark, something answered it."], ["calm, even narration", "hushed, uneasy, strongly"], geminiVoice(voiceSelect.value), cur.ttsGeminiModel, key)
          : await synthesize("The beam swept the water every nine seconds, as it always had.", voiceSelect.value, key);
        sample?.pause();
        sample = new Audio(URL.createObjectURL(new Blob([bytes], { type: audioType(bytes) })));
        await sample.play();
      } catch (e) {
        toast(e instanceof Error ? e.message : "Couldn't play the sample", 6000);
      }
    },
  }, icon("play", 18));

  const audioMb = (await savedAudioSize()) / 1e6;

  // what reading aloud has cost this month (voice and Claude's directions)
  const monthRecs = (await spendSince(startOfMonth())).recs;
  const voiceRecs = monthRecs.filter((r) => r.kind === "audio");
  const dirRecs = monthRecs.filter((r) => r.kind === "direction");
  const hours = voiceRecs.reduce((a, r) => a + (r.model.includes("Chirp") ? r.inputTokens / 50_000 : r.outputTokens / 25 / 3600), 0);
  const voiceUsd = voiceRecs.reduce((a, r) => a + r.usd, 0);
  const dirUsd = dirRecs.reduce((a, r) => a + r.usd, 0);
  const perHour = (usd: number) => `~${formatUsd(usd)}/h`;
  const modelRow = h("div", { class: "row", hidden: s.ttsEngine !== "gemini" },
    h("span", {}, "Expressive model"),
    segmented("Expressive model", GEMINI_MODELS.map(([id, label]) => [id, `${label} ${perHour(geminiHourly(id))}`] as [string, string]), s.ttsGeminiModel, (v) => save({ ttsGeminiModel: v })),
  );
  const clearAudioBtn = h("button", {
    class: "btn",
    onclick: async () => {
      if (!confirm("Delete all saved read-aloud audio? Hearing it again will cost the same as the first time.")) return;
      await clearSavedAudio();
      toast("Saved audio deleted");
      settingsView(root);
    },
  }, `Delete saved audio · ${audioMb < 0.1 ? "0" : audioMb.toFixed(1)} MB`);

  const money = (id: string, label: string, field: "weeklyLimit" | "monthlyLimit" | "askOver") =>
    h("div", { class: "row" },
      h("label", { for: id }, label),
      h("div", { class: "money" },
        h("span", { class: "muted" }, "$"),
        h("input", {
          id,
          type: "number",
          inputmode: "decimal",
          min: 0,
          step: 0.01,
          value: s[field].toFixed(2),
          onchange: (e: Event) => {
            const v = Number((e.target as HTMLInputElement).value);
            if (Number.isFinite(v) && v >= 0) save({ [field]: v });
          },
        }),
      ),
    );

  function segmented<T extends string>(name: string, options: [T, string][], current: T, onPick: (v: T) => void) {
    const wrap = h("div", { class: "segmented", role: "group", "aria-label": name });
    const render = (cur: T) =>
      wrap.replaceChildren(...options.map(([v, label]) =>
        h("button", { type: "button", "aria-pressed": String(v === cur), onclick: () => { onPick(v); render(v); } }, label)));
    render(current);
    return wrap;
  }

  const spoiler = h("button", {
    class: "switch",
    role: "switch",
    "aria-checked": String(s.spoilerSafe),
    "aria-label": "Spoiler-safe answers",
    onclick: async () => {
      const v = spoiler.getAttribute("aria-checked") !== "true";
      spoiler.setAttribute("aria-checked", String(v));
      await save({ spoilerSafe: v });
    },
  }, h("span"));

  const restoreInput = h("input", {
    type: "file",
    accept: ".json,application/json",
    class: "visually-hidden",
    "aria-label": "Choose a backup file",
    onchange: async () => {
      const f = restoreInput.files?.[0];
      restoreInput.value = "";
      if (!f) return;
      try {
        const n = await restoreBackup(f);
        toast(`Restored ${n} book${n === 1 ? "" : "s"}`);
        settingsView(root);
      } catch (e) {
        toast(e instanceof Error ? e.message : "Restore failed", 6000);
      }
    },
  }) as HTMLInputElement;

  root.replaceChildren(
    h("div", { class: "page" },
      h("header", { class: "page-head" },
        h("div", { class: "head-left" },
          h("a", { class: "icon-btn", href: "#/", "aria-label": "Back to library" }, icon("back", 22)),
          h("h1", { class: "serif" }, "Settings"),
        ),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, "AI"),
        h("div", { class: "card list" },
          h("div", { class: "row stack" },
            h("label", { for: "key" }, "Anthropic API key"),
            keyInput,
            h("p", { class: "muted small" }, "Create one at console.anthropic.com → API keys, and set a monthly spend limit there too. The key stays on this phone and is never included in backups."),
          ),
          h("div", { class: "row" },
            h("span", {}, "Answers from"),
            segmented("Default model", [["haiku", "Haiku ~0.2¢"], ["sonnet", "Sonnet ~2¢"]], s.defaultModel, (v) => save({ defaultModel: v })),
          ),
        ),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, "Read aloud"),
        h("div", { class: "card list" },
          h("div", { class: "row stack" },
            h("label", { for: "tts-key" }, "Google Text-to-Speech API key"),
            ttsKeyInput,
            h("p", { class: "muted small" }, "Google Cloud console → APIs & Services: turn on Cloud Text-to-Speech API, then Credentials → Create API key, restricted to that API. About 20 hours a month free, then roughly $1.50 an hour. Kept on this phone, never in backups."),
          ),
          h("div", { class: "row" },
            h("span", {}, "Reading style"),
            segmented("Reading style", [["chirp", `Steady ${perHour(CHIRP_HOURLY)}`], ["gemini", "Expressive"]], s.ttsEngine, (v) => {
              save({ ttsEngine: v });
              modelRow.hidden = v !== "gemini";
            }),
          ),
          modelRow,
          h("div", { class: "row" },
            h("label", { for: "tts-voice" }, "Voice"),
            h("div", { class: "voice-pick" }, voiceSelect, previewBtn),
          ),
          h("div", { class: "row" },
            h("div", {}, h("div", {}, "This month"), h("div", { class: "muted small" }, `${hours.toFixed(1)} h read aloud · voice ${formatUsd(voiceUsd)}${dirRecs.length ? ` · directions ${formatUsd(dirUsd)}` : ""}`)),
            h("div", { class: "strong" }, formatUsd(voiceUsd + dirUsd)),
          ),
        ),
        h("p", { class: "muted small" }, "Steady: Google Chirp voices, first ~20 hours a month free. Expressive: Claude writes a direction for every sentence (hushed, tense, amused…) and a Gemini voice performs it; needs the Generative Language API turned on for the same key, and saved audio takes about 170 MB an hour (oldest is cleared past 1.5 GB)."),
        h("div", { class: "button-row" }, clearAudioBtn),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, "Spending limits"),
        h("div", { class: "card list" },
          money("wk", "Warn me past, per week", "weeklyLimit"),
          money("mo", "Warn me past, per month", "monthlyLimit"),
          money("one", "Ask first if one question costs over", "askOver"),
        ),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, "Reading"),
        h("div", { class: "card list" },
          h("div", { class: "row" },
            h("div", {}, h("div", {}, "Spoiler-safe answers"), h("div", { class: "muted small" }, "AI only sees what you’ve read")),
            spoiler,
          ),
          h("div", { class: "row" },
            h("span", {}, "Theme"),
            segmented("Theme", [["paper", "Paper"], ["white", "White"], ["dark", "Dark"]], s.theme, (v) => save({ theme: v })),
          ),
        ),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, `Backup${usedMb !== undefined ? ` · ${usedMb} MB on this phone` : ""}`),
        h("div", { class: "button-row two" },
          h("button", {
            class: "btn",
            onclick: async () => {
              try {
                toast("Preparing backup…", 0);
                await shareOrDownload(await makeBackup());
                await save({ lastBackup: Date.now() });
                toast("Backup ready. Save it to Files or iCloud Drive.");
              } catch (e) {
                if ((e as Error).name !== "AbortError") toast("Backup failed", 5000);
                else toast("Backup cancelled");
              }
            },
          }, "Back up to Files"),
          h("button", { class: "btn", onclick: () => restoreInput.click() }, "Restore"),
          restoreInput,
        ),
        h("p", { class: "muted small" },
          `Books, places, chats, summaries and spending. Deleting the Home Screen icon erases them, so back up now and then. ${s.lastBackup ? `Last backup: ${timeAgo(s.lastBackup)}.` : "No backup yet."}`),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, `Troubleshooting · build ${BUILD}`),
        h("div", { class: "button-row two" },
          h("button", { class: "btn", onclick: () => copyLog() }, "Copy debug log"),
          h("button", { class: "btn", onclick: () => { clearLog(); toast("Log cleared"); } }, "Clear log"),
        ),
        h("p", { class: "muted small" }, "Errors and warnings from this phone, plus phone model and screen size. No API key or book text. Paste it to Claude when something breaks."),
      ),
    ),
  );
}
