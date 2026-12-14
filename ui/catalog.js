// The Tools page (what each tool costs and how often it's used) and the Prompts page
// (how a harness's system prompt and tool set changed over time).

import { h, fmtTok, fmtNum } from "./dom.js";
import { diffView } from "./diff.js";
import { jsonTree } from "./rawview.js";

const fmtDay = (ts) => (ts ? new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "–");
const fmtWhen = (ts) => (ts ? new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "–");
const blobCache = new Map();
async function getBlob(hash) {
  if (!blobCache.has(hash)) blobCache.set(hash, fetch(`/api/blobs/${hash}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status}`)))));
  return blobCache.get(hash);
}

export function harnessSwitch(harnesses, current, onChange) {
  return h("div", { class: "seg", role: "group", "aria-label": "Harness" }, harnesses.map((x) => h("button", { type: "button", class: x.id === current ? "on" : "", onclick: () => onChange(x.id) }, x.label)));
}

export function pageHead(title, harnesses, harness, onHarness, extra) {
  return h("div", { class: "usage-head" }, h("h1", {}, title), h("div", { class: "usage-filters" }, extra, harnesses.length > 1 ? harnessSwitch(harnesses, harness, onHarness) : null));
}

export async function loadJson(url, content) {
  try {
    const r = await fetch(url);
    if (r.status === 404) throw new Error("restart");
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } catch (e) {
    content.replaceChildren(h("div", { class: "notice" }, e.message === "restart" ? "The running logger is an older version. Stop it (Ctrl+C) and run harness-logger start again to see this page." : `Couldn't load this page (${e.message}).`));
    return null;
  }
}

// ---------- tools ----------

const toolSort = { key: "totalTokens", dir: -1 };

export async function renderTools(root, { harnesses, harness, onHarness, onOpenRequest }) {
  const content = h("div", {}, h("div", { class: "muted" }, "Loading…"));
  root.replaceChildren(h("div", { class: "usage" }, pageHead("Tools", harnesses, harness, onHarness), content));
  const cat = await loadJson(`/api/tools?harness=${encodeURIComponent(harness)}`, content);
  if (!cat) return;
  const offered = cat.tools.filter((t) => t.offered > 0);
  if (!offered.length) {
    content.replaceChildren(h("div", { class: "notice" }, "No tools seen yet for this harness. They appear after its first chat request with tools."));
    return;
  }
  const never = offered.filter((t) => t.called === 0);
  const perCall = offered.filter((t) => t.last === Math.max(...offered.map((x) => x.last))).reduce((a, t) => a + t.defTokens, 0);
  const spent = offered.reduce((a, t) => a + t.totalTokens, 0);
  const neverSpent = never.reduce((a, t) => a + t.totalTokens, 0);
  const maxSpent = Math.max(...cat.tools.map((t) => t.totalTokens), 1);

  const kpis = h(
    "div",
    { class: "kpis" },
    kpi("Tools offered", fmtNum(offered.length), `across ${fmtNum(cat.chatCalls)} of your model calls`),
    kpi("Definitions per call", `≈${fmtTok(perCall)}`, "tokens, for the newest tool set"),
    kpi("Spent on definitions", `≈${fmtTok(spent)}`, "tokens over all calls"),
    kpi("Never called", fmtNum(never.length), never.length ? `≈${fmtTok(neverSpent)} tokens spent offering them` : "every tool was used")
  );

  const cols = [
    ["name", "Tool"],
    ["defTokens", "Definition"],
    ["offered", "Offered"],
    ["called", "Called"],
    ["rate", "Use rate"],
    ["lastCalled", "Last called"],
    ["versions", "Versions"],
    ["totalTokens", "Spent on definition"],
  ];
  const val = (t, k) => (k === "rate" ? (t.offered ? t.called / t.offered : -1) : k === "versions" ? t.versions.length : t[k] ?? -1);
  const table = h("table", { class: "viz-table tools-table" });
  const draw = () => {
    const rows = [...cat.tools].sort((a, b) => {
      const x = val(a, toolSort.key);
      const y = val(b, toolSort.key);
      return (typeof x === "string" ? x.localeCompare(y) : x - y) * toolSort.dir;
    });
    table.replaceChildren(
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          cols.map(([k, label]) =>
            h(
              "th",
              { class: k === "name" ? "" : "num", "aria-sort": toolSort.key === k ? (toolSort.dir > 0 ? "ascending" : "descending") : undefined },
              h("button", { type: "button", class: "th-sort", onclick: () => { toolSort.dir = toolSort.key === k ? -toolSort.dir : k === "name" ? 1 : -1; toolSort.key = k; draw(); } }, label, toolSort.key === k ? (toolSort.dir > 0 ? " ↑" : " ↓") : "")
            )
          )
        )
      ),
      h(
        "tbody",
        {},
        rows.flatMap((t) => {
          const detail = h("tr", { class: "tool-detail", hidden: true }, h("td", { colspan: String(cols.length) }));
          const row = h(
            "tr",
            { class: "tool-row-click", tabindex: "0", onclick: () => toggle(), onkeydown: (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()) },
            h("td", { class: "mono" }, t.name, t.offered && !t.called ? h("span", { class: "badge warn tool-never" }, "never called") : null, !t.offered ? h("span", { class: "badge" }, "not in definitions") : null),
            h("td", { class: "num" }, t.offered ? `≈${fmtTok(t.defTokens)}` : "–"),
            h("td", { class: "num" }, fmtNum(t.offered)),
            h("td", { class: "num" }, fmtNum(t.called)),
            h("td", { class: "num" }, t.offered ? `${Math.round((t.called / t.offered) * 100)}%` : "–"),
            h("td", { class: "num" }, t.lastCalled ? fmtWhen(t.lastCalled) : "never"),
            h("td", { class: "num" }, t.versions.length || "–"),
            h("td", { class: "num spent" }, h("div", { class: "spent-cell" }, h("span", { class: "spent-track" }, h("span", { class: "spent-bar", style: { width: `${(t.totalTokens / maxSpent) * 100}%` } })), h("span", { class: "spent-val" }, t.totalTokens ? `≈${fmtTok(t.totalTokens)}` : "–")))
          );
          const toggle = () => {
            detail.hidden = !detail.hidden;
            row.classList.toggle("open", !detail.hidden);
            if (!detail.hidden && !detail.dataset.built) {
              detail.dataset.built = "1";
              toolDetail(t, detail.firstChild, onOpenRequest);
            }
          };
          return [row, detail];
        })
      )
    );
  };
  draw();
  content.replaceChildren(
    kpis,
    h(
      "section",
      { class: "viz-card" },
      h("div", { class: "viz-head" }, h("div", {}, h("div", { class: "viz-title" }, "Every tool offered to the model"), h("div", { class: "viz-sub muted" }, "Sizes are estimated at 4 characters per token. Click a tool for its definition and history."))),
      h("div", { class: "viz-table-wrap" }, table)
    )
  );
}

export function kpi(label, value, sub) {
  return h("div", { class: "kpi" }, h("div", { class: "kpi-label" }, label), h("div", { class: "kpi-value" }, value), sub && h("div", { class: "kpi-sub muted" }, sub));
}

async function toolDetail(t, cell, onOpenRequest) {
  if (!t.versions.length) {
    cell.append(h("div", { class: "muted" }, "The model called this tool, but it was never in the request's tool list (for example a server-side tool)."));
    return;
  }
  cell.append(h("div", { class: "muted" }, "Loading…"));
  const newest = t.versions[t.versions.length - 1];
  const blob = await getBlob(newest.hash);
  const def = JSON.parse(blob.content);
  const versions = h(
    "div",
    { class: "versions" },
    [...t.versions].reverse().map((v, i, arr) => versionRow(v, arr[i + 1], `v${arr.length - i}`, onOpenRequest, (x) => x))
  );
  cell.replaceChildren(
    h("div", { class: "tool-def" }, def.description ? h("div", { class: "tool-desc" }, def.description) : h("div", { class: "muted" }, "No description."), def.schema ? h("details", { class: "inner" }, h("summary", {}, "Parameters"), jsonTree(def.schema, { expandDepth: 3 }).el) : null),
    t.versions.length > 1 ? h("div", { class: "glance-label versions-title" }, `${t.versions.length} versions of this definition`) : null,
    t.versions.length > 1 ? versions : h("div", { class: "muted versions-title" }, `Unchanged since ${fmtDay(t.first)}.`)
  );
}

/** One version in a history list, with a diff against the version before it. */
function versionRow(v, prev, label, onOpenRequest, showText) {
  const box = h("div", { class: "ver-body", hidden: true });
  let built = false;
  const row = h(
    "details",
    { class: "ver" },
    h("summary", {}, h("strong", {}, label), h("span", { class: "muted" }, ` ${fmtWhen(v.first)} → ${fmtWhen(v.last)} · ${fmtNum(v.count)} call${v.count === 1 ? "" : "s"} · ≈${fmtTok(v.chars / 4)} tok`)),
    box
  );
  row.addEventListener("toggle", async () => {
    if (!row.open || built) return;
    built = true;
    box.hidden = false;
    box.append(h("div", { class: "muted" }, "Loading…"));
    const [cur, before] = await Promise.all([getBlob(v.hash), prev ? getBlob(prev.hash) : null]);
    box.replaceChildren(
      before ? diffView(showText(before.content), showText(cur.content), { labels: ["previous version", label] }) : h("pre", { class: "block" }, showText(cur.content)),
      ...(cur.example ? [h("button", { type: "button", class: "linkish", onclick: () => onOpenRequest(cur.example) }, "Open a request that sent this version")] : [])
    );
  });
  return row;
}

// ---------- prompts ----------

export async function renderPrompts(root, { harnesses, harness, onHarness, onOpenRequest }) {
  const content = h("div", {}, h("div", { class: "muted" }, "Loading…"));
  root.replaceChildren(h("div", { class: "usage" }, pageHead("Prompt history", harnesses, harness, onHarness), content));
  const hist = await loadJson(`/api/prompts?harness=${encodeURIComponent(harness)}`, content);
  if (!hist) return;
  if (!hist.system.length && !hist.toolsets.length) {
    content.replaceChildren(h("div", { class: "notice" }, "Nothing recorded yet for this harness. Versions appear after its first chat request."));
    return;
  }
  const sys = [...hist.system].reverse();
  const sets = [...hist.toolsets].reverse();
  content.replaceChildren(
    h(
      "section",
      { class: "viz-card" },
      h(
        "div",
        { class: "viz-head" },
        h(
          "div",
          {},
          h("div", { class: "viz-title" }, "System prompt versions"),
          h("div", { class: "viz-sub muted" }, `${hist.system.length} distinct version${hist.system.length === 1 ? "" : "s"} in your turns, newest first. Open one to see what changed from the version before it.`)
        )
      ),
      sys.length ? h("div", { class: "versions" }, sys.map((v, i) => versionRow(v, sys[i + 1], `v${sys.length - i}`, onOpenRequest, (x) => x))) : h("div", { class: "muted" }, "None yet.")
    ),
    h(
      "section",
      { class: "viz-card" },
      h("div", { class: "viz-head" }, h("div", {}, h("div", { class: "viz-title" }, "Tool set changes"), h("div", { class: "viz-sub muted" }, "Which tools were offered to the model, and when that list changed. Definition changes are on the Tools page."))),
      sets.length
        ? h(
            "div",
            { class: "versions" },
            sets.map((v, i) => {
              const prev = sets[i + 1];
              const added = prev ? v.tools.filter((t) => !prev.tools.includes(t)) : [];
              const removed = prev ? prev.tools.filter((t) => !v.tools.includes(t)) : [];
              return h(
                "details",
                { class: "ver" },
                h(
                  "summary",
                  {},
                  h("strong", {}, `v${sets.length - i}`),
                  h("span", { class: "muted" }, ` ${fmtWhen(v.first)} → ${fmtWhen(v.last)} · ${fmtNum(v.count)} call${v.count === 1 ? "" : "s"} · ${v.tools.length} tool${v.tools.length === 1 ? "" : "s"} `),
                  prev ? h("span", { class: "chips inline" }, added.map((t) => h("span", { class: "chip chip-add" }, `+ ${t}`)), removed.map((t) => h("span", { class: "chip chip-del" }, `− ${t}`)), !added.length && !removed.length ? h("span", { class: "muted" }, "same tools, different order") : null) : h("span", { class: "muted" }, "first seen")
                ),
                h("div", { class: "ver-body" }, h("span", { class: "chips" }, v.tools.map((t) => h("span", { class: `chip${added.includes(t) ? " chip-add" : ""}` }, t))))
              );
            })
          )
        : h("div", { class: "muted" }, "No tools offered yet.")
    )
  );
}
