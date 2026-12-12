import { getSettings, saveSettings, type Settings } from "../db";
import { makeBackup, restoreBackup, shareOrDownload } from "../backup";
import { h, icon, timeAgo, toast } from "../ui";
import { BUILD, clearLog, copyLog } from "../log";
import { clearSavedAudio, savedAudioSize } from "../tts";
import { ANSWER_MODELS, estimate, formatUsd, MODELS } from "../cost";

export async function settingsView(root: HTMLElement) {
  const s = await getSettings();
  const est = await navigator.storage?.estimate?.().catch(() => undefined);
  const usedMb = est?.usage ? Math.round(est.usage / 1e6) : undefined;

  // Changes wait here until Save is tapped, so a stray tap changes nothing.
  let draft: Partial<Settings> = {};
  const saveBtns: HTMLButtonElement[] = [];
  const dirty = () => Object.keys(draft).some((k) => draft[k as keyof Settings] !== s[k as keyof Settings]);
  const save = (patch: Partial<Settings>) => {
    Object.assign(draft, patch);
    for (const b of saveBtns) b.disabled = !dirty();
  };
  const commit = async () => {
    if (!dirty()) return;
    await saveSettings(draft);
    Object.assign(s, draft);
    draft = {};
    for (const b of saveBtns) b.disabled = true;
    toast("Settings saved");
  };
  const saveButton = (cls: string) => {
    const b = h("button", { class: cls, type: "button", disabled: true, onclick: commit }, "Save") as HTMLButtonElement;
    saveBtns.push(b);
    return b;
  };

  const keyInput = h("input", {
    id: "key",
    type: "password",
    autocomplete: "off",
    spellcheck: false,
    placeholder: "AIza…",
    value: s.geminiKey,
    oninput: () => save({ geminiKey: keyInput.value.trim() }),
  }) as HTMLInputElement;

  const deskUrl = h("input", {
    id: "desktop-url", type: "url", autocomplete: "off", spellcheck: false, placeholder: "https://your-pc.your-tailnet.ts.net",
    value: s.desktopUrl, oninput: () => save({ desktopUrl: deskUrl.value.trim() }),
  }) as HTMLInputElement;
  const deskCode = h("input", {
    id: "desktop-code", type: "password", autocomplete: "off", spellcheck: false,
    value: s.desktopToken, oninput: () => save({ desktopToken: deskCode.value.trim() }),
  }) as HTMLInputElement;

  const audioMb = (await savedAudioSize()) / 1e6;

  const clearAudioBtn = h("button", {
    class: "btn",
    onclick: async () => {
      if (!confirm("Delete all saved read-aloud audio? Hearing it again will cost the same as the first time.")) return;
      await clearSavedAudio();
      toast("Saved audio deleted");
      settingsView(root);
    },
  }, `Delete saved audio · ${audioMb < 0.1 ? "0" : audioMb.toFixed(1)} MB`);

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
    onclick: () => {
      const v = spoiler.getAttribute("aria-checked") !== "true";
      spoiler.setAttribute("aria-checked", String(v));
      save({ spoilerSafe: v });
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

  // Debug log tools stay out of the way: tap the build number five times to show them.
  const tools = h("div", { hidden: true },
    h("div", { class: "button-row two" },
      h("button", { class: "btn", onclick: () => copyLog() }, "Copy debug log"),
      h("button", { class: "btn", onclick: () => { clearLog(); toast("Log cleared"); } }, "Clear log"),
    ),
    h("p", { class: "muted small" }, "Errors and warnings from this phone, plus phone model and screen size. No API key or book text."),
  );
  let taps = 0;
  const troubleshooting = h("section", { class: "section" },
    h("p", { class: "muted small build", onclick: () => { if (++taps >= 5) tools.hidden = false; } }, `Build ${BUILD}`),
    tools,
  );

  root.replaceChildren(
    h("div", { class: "page" },
      h("header", { class: "page-head" },
        h("div", { class: "head-left" },
          h("a", {
            class: "icon-btn", href: "#/", "aria-label": "Back to library",
            onclick: (e: Event) => { if (dirty() && !confirm("Leave without saving your changes?")) e.preventDefault(); },
          }, icon("back", 22)),
          h("h1", { class: "serif" }, "Settings"),
        ),
        saveButton("btn primary small save-top"),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, "AI"),
        h("div", { class: "card list" },
          h("div", { class: "row stack" },
            h("label", { for: "key" }, "Gemini API key"),
            keyInput,
            h("p", { class: "muted small" }, "For answers and summaries. Create one at aistudio.google.com → Get API key (billing must be on for its project). The key stays on this phone and is never included in backups."),
          ),
          h("div", { class: "row" },
            h("span", {}, "Answers from"),
            (() => {
              // Rough price of a typical question; the question box shows the price of each one.
              const sel = h("select", { class: "model-select", "aria-label": "Default model", onchange: () => save({ defaultModel: sel.value as Settings["defaultModel"] }) },
                ...ANSWER_MODELS.map((m) => h("option", { value: m.key }, `${m.label} ~${formatUsd(estimate(MODELS[m.key], 36_000, m.output))}`))) as HTMLSelectElement;
              sel.value = s.defaultModel;
              return sel;
            })(),
          ),
        ),
      ),

      h("section", { class: "section" },
        h("h2", { class: "label" }, "Chatterbox"),
        h("div", { class: "card list" },
          h("div", { class: "row stack" }, h("label", { for: "desktop-url" }, "Desktop address"), deskUrl),
          h("div", { class: "row stack" }, h("label", { for: "desktop-code" }, "Desktop code"), deskCode),
        ),
        h("p", { class: "muted small" }, "Your always-on computer makes a book’s whole audiobook, with a voice for every character, on rented RunPod GPUs: about $2–6 a book. Each book asks before it starts; you can listen while it’s still being made. The code is in the desktop’s config.json and stays on this phone."),
        h("div", { class: "button-row" }, clearAudioBtn),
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
                await saveSettings({ lastBackup: Date.now() });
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

      h("div", { class: "button-row" }, saveButton("btn primary")),

      troubleshooting,
    ),
  );
}
