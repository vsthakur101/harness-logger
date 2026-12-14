// The Advisor page: context that costs tokens without helping, and how to change it in the harness.

import { h, fmtTok, fmtNum } from "./dom.js";
import { pageHead, loadJson, kpi } from "./catalog.js";
import { trimApi, trimPanel, makeRuleButton } from "./trim.js";

const PERIODS = [
  [7, "7 days"],
  [30, "30 days"],
  [90, "90 days"],
  [0, "All time"],
];
const SEVERITY = { high: "High", medium: "Medium", low: "Low", info: "Info" };
let period = 30;
const openFindings = new Set();

export async function renderAdvisor(root, opts) {
  const { harnesses, harness, onHarness, onOpenRequest, onCompare, requestGroups } = opts;
  const content = h("div", {}, h("div", { class: "muted" }, "Looking through your requests…"));
  const periodSel = h(
    "select",
    { "aria-label": "Period", onchange: (e) => { period = Number(e.target.value); renderAdvisor(root, opts); } },
    PERIODS.map(([v, label]) => h("option", { value: v, selected: v === period }, label))
  );
  root.replaceChildren(h("div", { class: "usage advisor" }, pageHead("Advisor", harnesses, harness, onHarness, periodSel), content));
  const a = await loadJson(`/api/advice?harness=${encodeURIComponent(harness)}&days=${period}`, content);
  if (!a) return;
  const t = await trimApi.state(harness).catch(() => ({ enabled: true, rules: [], stats: {} }));
  const onChanged = () => renderAdvisor(root, opts);
  const panel = trimPanel(t, harness, { onChanged, onCompare, requestGroups });
  if (!a.requests) {
    content.replaceChildren(h("div", { class: "notice" }, "No chat requests from this harness in this period yet. Use it for a while and come back."), panel);
    return;
  }

  const kpis = h(
    "div",
    { class: "kpis" },
    kpi("Could go from each request", a.perRequest ? `≈${fmtTok(a.perRequest)}` : "0", "tokens: unused tools, resent output, repeated files"),
    kpi(`Over ${a.days ? `${a.days} days` : "all time"}`, a.total ? `≈${fmtTok(a.total)}` : "0", `tokens in ${fmtNum(a.requests)} requests, ${fmtNum(a.conversations)} conversations`),
    kpi("Sent without the cache", a.uncached ? `≈${fmtTok(a.uncached)}` : "0", "tokens at full price after a cache miss"),
    kpi("Findings", fmtNum(a.findings.length), a.findings.length ? `${a.findings.filter((f) => f.severity === "high").length} high · ${a.findings.filter((f) => f.severity === "medium").length} medium` : "nothing to change")
  );

  const intro = h(
    "p",
    { class: "muted advisor-intro" },
    "Estimates from what was logged (about 4 characters per token). Findings only read your log, and each one says how to change it in the tool itself. Nothing sent to the model changes unless you turn a trim rule on."
  );

  if (!a.findings.length) {
    content.replaceChildren(kpis, h("div", { class: "notice ok" }, "Nothing worth changing in this period. The context looks lean."), panel);
    return;
  }
  const ruleButton = (f) => makeRuleButton(f, harness, t.rules, onChanged);
  content.replaceChildren(kpis, panel, intro, h("div", { class: "findings" }, a.findings.map((f) => findingCard(f, { onOpenRequest, onCompare, ruleButton }))));
}

function findingCard(f, { onOpenRequest, onCompare, ruleButton }) {
  const card = h("details", { class: `finding sev-${f.severity}`, open: openFindings.has(f.id) });
  card.addEventListener("toggle", () => (card.open ? openFindings.add(f.id) : openFindings.delete(f.id)));
  const numbers = [
    f.perRequest ? `≈${fmtTok(f.perRequest)} per request${AVERAGED.has(f.kind) ? " on average" : ""}` : null,
    f.total ? `≈${fmtTok(f.total)} in total` : null,
  ].filter(Boolean);
  card.append(
    h(
      "summary",
      {},
      h("span", { class: `sev sev-${f.severity}` }, SEVERITY[f.severity]),
      h("span", { class: "finding-title" }, f.title),
      h("span", { class: "finding-num muted" }, numbers.join(" · "))
    ),
    h(
      "div",
      { class: "finding-body" },
      h("p", {}, f.summary, f.mostlyCached ? h("span", { class: "muted" }, " Mostly read from the prompt cache, so these tokens cost less than full price, but they still take up the context window.") : null),
      h("div", { class: "finding-fix" }, h("div", { class: "glance-label" }, "How to change it"), h("ol", {}, f.fix.map((step) => h("li", {}, fixStep(step))))),
      ruleButton(f) ? h("div", { class: "finding-rule" }, h("span", { class: "muted" }, "Or let the logger leave it out for you: "), ruleButton(f)) : null,
      f.items.length ? itemsTable(f, { onOpenRequest, onCompare }) : null
    )
  );
  return card;
}

/** Shows commands (text after a colon that looks like a command) in code style, so they're easy to copy. */
function fixStep(step) {
  const m = /^(.*?:\s)((?:claude|code)\s.+)$/.exec(step);
  return m ? [m[1], h("code", {}, m[2])] : step;
}

/** Details may start with an ISO time ("2026-…Z|text"), shown in local time. */
function detailText(detail) {
  if (!detail) return "";
  const m = /^(\d{4}-\d\d-\d\dT[^|]+)\|(.*)$/.exec(detail);
  if (!m) return detail;
  const when = new Date(m[1]).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return `${when}, ${m[2]}`;
}

const AVERAGED = new Set(["resentResults", "duplicateAttachments"]);

function itemsTable(f, { onOpenRequest, onCompare }) {
  const showGroup = f.items.some((it) => it.group);
  const tokenHead = { unusedTools: "Per request", rareTools: "Per request", contextPressure: "Peak input", cacheBreaks: "Uncached" }[f.kind] ?? "Size";
  const countHead = { unusedTools: "Offered", rareTools: "Called", resentResults: "Sent again", duplicateAttachments: "Times", unusedAttachments: "Attached", instructionFiles: "Requests" }[f.kind];
  return h(
    "table",
    { class: "viz-table finding-items" },
    h(
      "thead",
      {},
      h("tr", {}, h("th", {}, "What"), showGroup ? h("th", {}, f.kind === "cacheBreaks" ? "Cause" : "MCP server") : null, h("th", {}, "Details"), h("th", { class: "num" }, tokenHead), countHead ? h("th", { class: "num" }, countHead) : null, h("th", {}, ""))
    ),
    h(
      "tbody",
      {},
      f.items.map((it) =>
        h(
          "tr",
          {},
          h("td", { class: "mono" }, it.label),
          showGroup ? h("td", { class: "muted" }, it.group ?? (f.kind === "cacheBreaks" ? "" : "built in")) : null,
          h("td", { class: "muted" }, detailText(it.detail)),
          h("td", { class: "num" }, it.tokens != null ? `≈${fmtTok(it.tokens)}` : "–"),
          countHead ? h("td", { class: "num" }, it.count != null ? fmtNum(it.count) : "–") : null,
          h(
            "td",
            { class: "finding-links" },
            it.compare ? h("button", { type: "button", class: "linkish", onclick: () => onCompare(it.compare[0], it.compare[1]) }, "Compare") : null,
            it.requests?.length && !it.compare ? h("button", { type: "button", class: "linkish", onclick: () => onOpenRequest(it.requests[0]) }, "Open") : null
          )
        )
      )
    )
  );
}
