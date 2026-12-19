import { db, getSettings, type SpendRec } from "../db";
import { coverColor, h, icon } from "../ui";
import { formatUsd, modelLabel, startOfMonth, totals } from "../cost";

function group<T>(items: T[], key: (t: T) => string) {
  const m = new Map<string, T[]>();
  for (const i of items) m.set(key(i), [...(m.get(key(i)) ?? []), i]);
  return m;
}
const sum = (rs: SpendRec[]) => rs.reduce((a, r) => a + r.usd, 0);

export async function spendingView(root: HTMLElement) {
  const s = await getSettings();
  const t = await totals();
  const month = t.monthRecs;
  const all = (await (await db()).getAll("spend")).sort((a, b) => b.ts - a.ts);
  const monthName = new Date().toLocaleString(undefined, { month: "long" });

  const tile = (label: string, value: number) =>
    h("div", { class: "card stat" },
      h("div", { class: "muted small" }, label),
      h("div", { class: "stat-value" }, formatUsd(value)),
    );

  const row = (title: string, sub: string, value: number) =>
    h("div", { class: "row" }, h("div", {}, h("div", {}, title), h("div", { class: "muted small" }, sub)), h("div", { class: "strong" }, formatUsd(value)));

  const questions = month.filter((r) => r.kind === "question");
  const byModel = group(questions, (r) => modelLabel(r.model));
  const lookups = month.filter((r) => r.kind === "who"), oldNotes = month.filter((r) => r.kind === "people");
  const summaries = month.filter((r) => r.kind === "summary");
  const audio = month.filter((r) => r.kind === "audio");
  const audioHours = audio.reduce((a, r) => a + (r.model.includes("Chirp") ? r.inputTokens / 50_000 : r.outputTokens / 25 / 3600), 0);
  const directions = month.filter((r) => r.kind === "direction");
  const byBook = [...group(month, (r) => r.bookTitle)].sort((a, b) => sum(b[1]) - sum(a[1]));

  const details = h("div", { class: "card list", hidden: true });
  const showEvery = () => {
    details.replaceChildren(
      ...(all.length
        ? all.slice(0, 200).map((r) =>
            row(
              r.kind === "audio" ? "Read aloud" : r.kind === "direction" ? "Read-aloud directions" : r.kind === "people" ? "Character notes" : r.kind === "who" ? "Who’s this" : `${r.kind === "summary" ? "Chapter summary" : "Question"} · ${modelLabel(r.model)}${r.estimatedPrice ? " (est.)" : ""}`,
              `${new Date(r.ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · ${r.bookTitle} · ${r.kind === "audio" && r.model.includes("Chirp") ? `${r.inputTokens.toLocaleString()} characters` : r.kind === "audio" ? `${Math.round(r.outputTokens / 25)} s of audio` : `${r.inputTokens.toLocaleString()} in / ${r.outputTokens.toLocaleString()} out`}`,
              r.usd,
            ))
        : [h("p", { class: "muted small pad" }, "Nothing spent yet.")]),
    );
    details.hidden = false;
  };
  const showMonths = () => {
    const months = group(all, (r) => new Date(startOfMonthTs(r.ts)).toLocaleString(undefined, { month: "long", year: "numeric" }));
    details.replaceChildren(
      ...([...months].map(([m, rs]) => row(m, `${rs.filter((r) => r.kind === "question").length} questions`, sum(rs)))),
    );
    if (!months.size) details.replaceChildren(h("p", { class: "muted small pad" }, "Nothing spent yet."));
    details.hidden = false;
  };

  root.replaceChildren(
    h("div", { class: "page" },
      h("header", { class: "page-head" },
        h("div", { class: "head-left" },
          h("a", { class: "icon-btn", href: "#/", "aria-label": "Back to library" }, icon("back", 22)),
          h("h1", { class: "serif" }, "Spending"),
        ),
      ),
      h("div", { class: "stats" }, tile("This week", t.week), tile(monthName, t.month)),
      h("section", { class: "section" },
        h("h2", { class: "label" }, "This month by kind"),
        h("div", { class: "card list" },
          [...byModel].map(([m, rs]) => row(`Questions · ${m}`, `${rs.length} question${rs.length === 1 ? "" : "s"} · avg ${formatUsd(sum(rs) / rs.length)}`, sum(rs))),
          lookups.length > 0 && row("Who’s this", `${lookups.length} lookup${lookups.length === 1 ? "" : "s"} · avg ${formatUsd(sum(lookups) / lookups.length)}`, sum(lookups)),
          oldNotes.length > 0 && row("Character notes", "from reading whole books · no longer made", sum(oldNotes)),
          summaries.length > 0 && row("Chapter summaries", `${summaries.length} chapter${summaries.length === 1 ? "" : "s"} · no longer made`, sum(summaries)),
          audio.length > 0 && row("Read aloud · voice", `about ${audioHours.toFixed(1)} h`, sum(audio)),
          directions.length > 0 && row("Read aloud · directions", `${directions.length} batch${directions.length === 1 ? "" : "es"} of passages given tone marks`, sum(directions)),
        ),
      ),
      byBook.length > 0 &&
        h("section", { class: "section" },
          h("h2", { class: "label" }, "This month by book"),
          h("div", { class: "card list" },
            byBook.map(([title, rs]) =>
              h("div", { class: "row" },
                h("div", { class: "row-left" }, h("span", { class: "swatch", style: `background:${coverColor(title)}` }), title),
                h("div", { class: "strong" }, formatUsd(sum(rs))),
              )),
          ),
        ),
      h("section", { class: "section" },
        h("div", { class: "button-row" },
          h("button", { class: "btn", onclick: showEvery }, "Every question"),
          h("button", { class: "btn", onclick: showMonths }, "Past months"),
          h("a", { class: "btn", href: "#/settings" }, "Limits"),
        ),
        details,
        h("p", { class: "muted small" }, "Worked out from token counts and Google’s list prices. Your Google Cloud billing page is the official total."),
      ),
    ),
  );
}

function startOfMonthTs(ts: number) {
  return startOfMonth(new Date(ts));
}
