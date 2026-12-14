// The Usage page: tokens, cache, speed and quota over time, across every harness.

import { h, fmtTok, fmtNum, fmtMs } from "./dom.js";
import { chartCard, dataTable, stackedColumns, stepLine } from "./charts.js";

const RANGES = [
  [1, "Today"],
  [7, "7 days"],
  [30, "30 days"],
  [90, "90 days"],
  [0, "All time"],
];

const view = { days: 30 };

const shortDay = (day) => new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "–");

function tile(label, value, sub, opts = {}) {
  return h("div", { class: `kpi${opts.warn ? " warn" : ""}` }, h("div", { class: "kpi-label" }, label), h("div", { class: "kpi-value" }, opts.warn ? h("span", { "aria-hidden": "true" }, "⚠ ") : null, value), sub && h("div", { class: "kpi-sub muted" }, sub));
}

/** Renders the usage page into `root`. `harnesses` is [{id, label}]; `harness` filters to one of them. */
export async function renderUsage(root, opts) {
  const { harnesses, harness, onOpenSecrets } = opts;
  const filters = h(
    "div",
    { class: "usage-filters" },
    h(
      "div",
      { class: "seg", role: "group", "aria-label": "Time range" },
      RANGES.map(([d, label]) => h("button", { type: "button", class: view.days === d ? "on" : "", onclick: () => { view.days = d; renderUsage(root, opts); } }, label))
    )
  );
  const content = h("div", { class: "usage-content" }, h("div", { class: "muted" }, "Loading…"));
  const label = harness ? harnesses.find((x) => x.id === harness)?.label ?? harness : null;
  root.replaceChildren(h("div", { class: "usage" }, h("div", { class: "usage-head" }, h("h1", {}, label ? `Usage · ${label}` : "Usage"), filters), content));

  let u;
  try {
    const res = await fetch(`/api/usage?days=${view.days}${harness ? `&harness=${encodeURIComponent(harness)}` : ""}`);
    if (res.status === 404) throw new Error("restart");
    if (!res.ok) throw new Error(`${res.status}`);
    u = await res.json();
  } catch (e) {
    content.replaceChildren(
      h("div", { class: "notice" }, e.message === "restart" ? "The running logger is an older version. Stop it (Ctrl+C) and run harness-logger start again to see usage." : `Couldn't load usage (${e.message}).`)
    );
    return;
  }

  const t = u.totals;
  if (!t.requests) {
    content.replaceChildren(h("div", { class: "notice" }, "No model calls in this range yet."));
    return;
  }

  const kpis = h(
    "div",
    { class: "kpis" },
    tile("Model calls", fmtNum(t.requests), `${fmtNum(t.yourTurns)} yours · ${fmtNum(t.background)} background`),
    tile("Tokens sent", fmtTok(t.input), `${pct(t.cached, t.input)} served from cache`),
    tile("Tokens received", fmtTok(t.output), t.requests ? `${fmtTok(t.output / t.requests)} per call on average` : null),
    tile("Time to first token", t.avgTtfbMs != null ? fmtMs(t.avgTtfbMs) : "–", "average"),
    tile("Failed calls", fmtNum(t.errors), t.errors ? pct(t.errors, t.requests) + " of calls" : "none", { warn: t.errors > 0 }),
    t.secrets ? h("div", { class: "kpi-click", onclick: onOpenSecrets, title: "Show conversations with possible secrets" }, tile("Possible secrets sent", fmtNum(t.secrets), `in ${fmtNum(t.secretRequests)} call${t.secretRequests === 1 ? "" : "s"} · click to review`, { warn: true })) : tile("Possible secrets sent", "0", "none found")
  );

  const days = u.days;
  const inputSeries = [
    { key: "fresh", label: "Not cached", color: "var(--viz-1)" },
    { key: "cached", label: "Served from cache", color: "var(--viz-2)" },
  ];
  const dayRows = days.map((d) => ({ ...d, fresh: Math.max(0, d.input - d.cached) }));
  const dayTitle = (d) => new Date(`${d.day}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

  const inputCard = chartCard({
    title: "Tokens sent per day",
    subtitle: `${fmtTok(t.input)} in total · ${pct(t.cached, t.input)} from cache`,
    series: inputSeries,
    chart: () => stackedColumns({ rows: dayRows, series: inputSeries, xLabel: (d) => shortDay(d.day), tipTitle: dayTitle }),
    table: () =>
      dataTable(
        [
          { label: "Day", value: (d) => dayTitle(d) },
          { label: "Calls", num: true, value: (d) => fmtNum(d.requests) },
          { label: "Not cached", num: true, value: (d) => fmtNum(d.fresh) },
          { label: "Cached", num: true, value: (d) => fmtNum(d.cached) },
          { label: "Received", num: true, value: (d) => fmtNum(d.output) },
        ],
        [...dayRows].reverse()
      ),
  });

  const outSeries = [{ key: "output", label: "Tokens received", color: "var(--viz-3)" }];
  const outputCard = chartCard({
    title: "Tokens received per day",
    subtitle: `${fmtTok(t.output)} in total`,
    series: outSeries,
    chart: () => stackedColumns({ rows: dayRows, series: outSeries, xLabel: (d) => shortDay(d.day), tipTitle: dayTitle, height: 160 }),
    table: () => dataTable([{ label: "Day", value: (d) => dayTitle(d) }, { label: "Received", num: true, value: (d) => fmtNum(d.output) }], [...dayRows].reverse()),
  });

  const q = u.quota.points;
  const lastQ = q[q.length - 1];
  const quotaCard =
    q.length > 0
      ? chartCard({
          title: "Copilot premium requests used",
          subtitle: `${fmtNum(lastQ.used)} of ${fmtNum(lastQ.entitlement)} this period · ${lastQ.remainingPct.toFixed(1)}% left`,
          chart: () =>
            q.length > 1
              ? stepLine({
                  points: q.map((p) => ({ x: p.ts, y: p.used, label: `${fmtNum(p.used)} of ${fmtNum(p.entitlement)}` })),
                  color: "var(--viz-5)",
                  yMax: Math.max(...q.map((p) => p.used), 1),
                  xFormat: (ts) => new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" }),
                  tipLabel: "Used",
                })
              : h("div", { class: "muted" }, "One reading so far. The line appears after your next Copilot request."),
          table: () =>
            dataTable(
              [
                { label: "When", value: (p) => new Date(p.ts).toLocaleString() },
                { label: "Used", num: true, value: (p) => fmtNum(p.used) },
                { label: "Of", num: true, value: (p) => fmtNum(p.entitlement) },
                { label: "Left", num: true, value: (p) => `${p.remainingPct.toFixed(1)}%` },
              ],
              [...q].reverse()
            ),
          note: "Read from the quota headers Copilot sends back with each answer.",
        })
      : null;

  const models = u.models;
  const multiHarness = new Set(models.map((m) => m.harness)).size > 1;
  const harnessLabel = (id) => harnesses.find((x) => x.id === id)?.label ?? id;
  const modelTable = h(
    "section",
    { class: "viz-card" },
    h("div", { class: "viz-head" }, h("div", {}, h("div", { class: "viz-title" }, "By model"), h("div", { class: "viz-sub muted" }, "Speed is measured from your machine, so it includes network time."))),
    dataTable(
      [
        { label: "Model", value: (m) => (multiHarness ? `${m.model} · ${harnessLabel(m.harness)}` : m.model) },
        { label: "Calls", num: true, value: (m) => fmtNum(m.requests) },
        { label: "Sent", num: true, value: (m) => fmtTok(m.input) },
        { label: "Cached", num: true, value: (m) => pct(m.cached, m.input) },
        { label: "Received", num: true, value: (m) => fmtTok(m.output) },
        { label: "First token", num: true, value: (m) => (m.avgTtfbMs != null ? fmtMs(m.avgTtfbMs) : "–") },
        { label: "Whole call", num: true, value: (m) => (m.avgDurationMs != null ? fmtMs(m.avgDurationMs) : "–") },
        { label: "Tokens/sec", num: true, value: (m) => (m.outputPerSec != null ? fmtNum(m.outputPerSec) : "–") },
      ],
      models
    )
  );

  content.replaceChildren(kpis, h("div", { class: "usage-grid" }, inputCard, outputCard), quotaCard, modelTable, storageCard());
}

const KEEP = [
  [0, "Forever"],
  [7, "7 days"],
  [30, "30 days"],
  [90, "90 days"],
  [365, "1 year"],
];
const SIZE = [
  [0, "No limit"],
  [100, "100 MB"],
  [500, "500 MB"],
  [1024, "1 GB"],
  [5120, "5 GB"],
];
const fmtSize = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Log size and automatic clean-up settings. */
function storageCard() {
  const card = h("section", { class: "viz-card" }, h("div", { class: "viz-title" }, "Storage"), h("div", { class: "muted" }, "Loading…"));
  const draw = (st, note) => {
    const sel = (label, key, options) => {
      const current = st.prefs[key];
      const opts = options.some(([v]) => v === current) ? options : [...options, [current, `${current}`]];
      return h(
        "label",
        { class: "f-row" },
        h("span", {}, label),
        h(
          "select",
          {
            onchange: async (e) => {
              const v = Number(e.target.value);
              if (v && !confirm(key === "retentionDays" ? `Delete requests older than ${v} days now and from now on?` : `Delete the oldest requests whenever the log grows past ${fmtSize(v * 1048576)}?`)) return draw(st);
              const res = await fetch("/api/storage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ [key]: v }) });
              const next = await res.json();
              draw(next, next.deleted ? `Deleted ${next.deleted.toLocaleString()} old request${next.deleted === 1 ? "" : "s"}.` : "Saved.");
            },
          },
          opts.map(([v, text]) => h("option", { value: v, selected: v === current }, text))
        )
      );
    };
    card.replaceChildren(
      h("div", { class: "viz-head" }, h("div", {}, h("div", { class: "viz-title" }, "Storage"), h("div", { class: "viz-sub muted" }, "Everything is stored on this machine only. Clean-up runs when you change a setting and then every hour."))),
      h(
        "div",
        { class: "storage-row" },
        h("div", { class: "storage-facts" }, h("div", { class: "kpi-value" }, fmtSize(st.fileBytes)), h("div", { class: "muted" }, `${fmtNum(st.requests)} requests${st.oldest ? ` · oldest ${new Date(st.oldest).toLocaleDateString()}` : ""}`)),
        h("div", { class: "storage-prefs" }, sel("Keep requests for", "retentionDays", KEEP), sel("Size limit", "maxMB", SIZE))
      ),
      ...(note ? [h("div", { class: "muted viz-note" }, note)] : [])
    );
  };
  fetch("/api/storage")
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((st) => draw(st))
    .catch(() => card.replaceChildren(h("div", { class: "viz-title" }, "Storage"), h("div", { class: "muted" }, "Restart the logger to see storage settings.")));
  return card;
}
