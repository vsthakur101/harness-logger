// Side-by-side comparison of any two logged requests.

import { h, CATS, fmtTok, fmtNum, fmtMs, fmtTime } from "./dom.js";
import { diffArrays, diffView } from "./diff.js";

const msgText = (m) =>
  m.parts
    .map((p) => (p.type === "toolCall" ? `[tool call ${p.name}] ${p.args ?? ""}` : p.type === "toolResult" ? `[tool result] ${p.text ?? ""}` : p.tag ? `<${p.tag}>\n${p.text ?? ""}` : p.text ?? ""))
    .join("\n");
const msgSig = (m) => `${m.role}\u0000${msgText(m)}`;
const toolJson = (t) => JSON.stringify({ description: t.description, schema: t.schema }, null, 2);
const total = (ex) => Object.values(ex?.breakdown ?? {}).reduce((a, v) => a + v.tokens, 0);

function card(r, label, onOpen) {
  const ex = r.parsed;
  return h(
    "div",
    { class: "cmp-card" },
    h("div", { class: "cmp-tag" }, label),
    h("div", { class: "cmp-title", title: r.title ?? "" }, r.title ?? r.path),
    h(
      "div",
      { class: "cmp-meta muted" },
      [r.model, fmtTime(r.ts), new Date(r.ts).toLocaleDateString(), r.status ?? "no response", fmtMs(r.durationMs), r.replayOf ? "replay" : null].filter(Boolean).join(" · ")
    ),
    h("div", { class: "cmp-meta" }, ex ? `${fmtTok(ex.usage?.input ?? total(ex))} in · ${fmtTok(ex.usage?.output ?? 0)} out${ex.usage?.cached ? ` · ${fmtTok(ex.usage.cached)} cached` : ""}` : "not a chat request"),
    h("button", { type: "button", class: "linkish", onclick: () => onOpen(r.id) }, "Open this request")
  );
}

function breakdownTable(a, b) {
  const rows = CATS.filter(([k]) => a.breakdown[k].tokens || b.breakdown[k].tokens);
  const delta = (x, y) => {
    const d = y - x;
    return h("span", { class: d > 0 ? "d-add" : d < 0 ? "d-del" : "muted" }, d === 0 ? "same" : `${d > 0 ? "+" : "−"}${fmtNum(Math.abs(d))}`);
  };
  return h(
    "table",
    { class: "viz-table cmp-table" },
    h("thead", {}, h("tr", {}, h("th", {}, "Part of the context"), h("th", { class: "num" }, "A"), h("th", { class: "num" }, "B"), h("th", { class: "num" }, "Change"))),
    h(
      "tbody",
      {},
      rows.map(([k, label]) =>
        h("tr", {}, h("td", {}, h("span", { class: "swatch", style: { background: `var(--c-${k})` } }), label), h("td", { class: "num" }, fmtNum(a.breakdown[k].tokens)), h("td", { class: "num" }, fmtNum(b.breakdown[k].tokens)), h("td", { class: "num" }, delta(a.breakdown[k].tokens, b.breakdown[k].tokens)))
      ),
      h("tr", { class: "cmp-total" }, h("td", {}, "Total"), h("td", { class: "num" }, fmtNum(total(a))), h("td", { class: "num" }, fmtNum(total(b))), h("td", { class: "num" }, delta(total(a), total(b))))
    )
  );
}

function toolsDiff(a, b) {
  const A = new Map(a.tools.map((t) => [t.name, t]));
  const B = new Map(b.tools.map((t) => [t.name, t]));
  const added = [...B.keys()].filter((n) => !A.has(n));
  const removed = [...A.keys()].filter((n) => !B.has(n));
  const changed = [...A.keys()].filter((n) => B.has(n) && toolJson(A.get(n)) !== toolJson(B.get(n)));
  const same = [...A.keys()].filter((n) => B.has(n) && !changed.includes(n));
  return {
    summary: !added.length && !removed.length && !changed.length ? `identical · ${same.length} tools` : [added.length && `+${added.length} added`, removed.length && `−${removed.length} removed`, changed.length && `${changed.length} changed`].filter(Boolean).join(" · "),
    open: !!(added.length || removed.length || changed.length),
    body: [
      added.length ? h("div", { class: "cmp-line" }, h("span", { class: "muted" }, "Only in B: "), h("span", { class: "chips" }, added.map((n) => h("span", { class: "chip chip-add" }, n)))) : null,
      removed.length ? h("div", { class: "cmp-line" }, h("span", { class: "muted" }, "Only in A: "), h("span", { class: "chips" }, removed.map((n) => h("span", { class: "chip chip-del" }, n)))) : null,
      changed.map((n) => h("details", { class: "inner" }, h("summary", {}, `${n}: definition changed`), diffView(toolJson(A.get(n)), toolJson(B.get(n)), { labels: ["A", "B"] }))),
      same.length ? h("div", { class: "muted cmp-line" }, `${same.length} tool${same.length === 1 ? "" : "s"} identical in both.`) : null,
    ],
  };
}

function messagesDiff(a, b) {
  const ops = diffArrays(a.messages.map(msgSig), b.messages.map(msgSig));
  const out = [];
  let iA = 0;
  let iB = 0;
  let k = 0;
  const msgBox = (m, cls, label) =>
    h("details", { class: `inner cmp-msg ${cls}` }, h("summary", {}, h("span", { class: "cmp-badge" }, label), ` ${m.role} · ~${fmtTok(msgText(m).length / 4)} tok · `, h("span", { class: "muted" }, msgText(m).replace(/\s+/g, " ").slice(0, 90))), h("pre", { class: "block" }, msgText(m)));
  while (k < ops.length) {
    if (ops[k].op === "eq") {
      let n = 0;
      while (k < ops.length && ops[k].op === "eq") {
        n++;
        k++;
        iA++;
        iB++;
      }
      out.push(h("div", { class: "cmp-same muted" }, `${n} identical message${n === 1 ? "" : "s"}`));
      continue;
    }
    const dels = [];
    const adds = [];
    while (k < ops.length && ops[k].op !== "eq") {
      if (ops[k].op === "del") dels.push(a.messages[iA++]);
      else adds.push(b.messages[iB++]);
      k++;
    }
    // Pair up removed and added messages with the same role as "changed" and show a text diff.
    while (dels.length && adds.length && dels[0].role === adds[0].role) {
      const x = dels.shift();
      const y = adds.shift();
      out.push(h("details", { class: "inner cmp-msg cmp-chg" }, h("summary", {}, h("span", { class: "cmp-badge" }, "changed"), ` ${x.role} message`), diffView(msgText(x), msgText(y), { labels: ["A", "B"] })));
    }
    for (const x of dels) out.push(msgBox(x, "cmp-del", "only in A"));
    for (const y of adds) out.push(msgBox(y, "cmp-add", "only in B"));
  }
  const changes = ops.filter((o) => o.op !== "eq").length;
  return { summary: changes ? `${a.messages.length} → ${b.messages.length} messages` : `identical · ${a.messages.length} messages`, body: out };
}

function settingsTable(a, b) {
  const keys = [...new Set([...Object.keys(a.params ?? {}), ...Object.keys(b.params ?? {}), "model"])].sort();
  const val = (ex, k) => (k === "model" ? ex.model : ex.params?.[k]);
  const fmt = (v) => (v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v));
  const diffKeys = keys.filter((k) => fmt(val(a, k)) !== fmt(val(b, k)));
  return {
    summary: diffKeys.length ? `${diffKeys.length} different` : "identical",
    body: h(
      "table",
      { class: "viz-table cmp-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "Setting"), h("th", {}, "A"), h("th", {}, "B"))),
      h("tbody", {}, keys.map((k) => h("tr", { class: diffKeys.includes(k) ? "cmp-diff" : "" }, h("td", { class: "mono" }, k), h("td", { class: "mono" }, fmt(val(a, k))), h("td", { class: "mono" }, fmt(val(b, k))))))
    ),
  };
}

function responseText(ex) {
  const r = ex.response;
  if (!r) return "";
  return [r.text ?? "", ...r.toolCalls.map((c) => `[tool call ${c.name}] ${c.args ?? ""}`)].filter(Boolean).join("\n");
}

/**
 * Renders the comparison. helpers: { section, contextBar, onOpen, onSwap, onClose, onPick }.
 */
export function renderCompare(a, b, helpers) {
  const { section, contextBar, onOpen, onSwap, onClose, onPick } = helpers;
  const head = h(
    "div",
    { class: "cmp-head" },
    h("h1", {}, "Compare requests"),
    h("div", { class: "cmp-actions" }, h("button", { type: "button", onclick: onSwap }, "Swap A and B"), h("button", { type: "button", onclick: onPick }, "Pick another B…"), h("button", { type: "button", onclick: onClose }, "Done"))
  );
  const cards = h("div", { class: "cmp-cards" }, card(a, "A", onOpen), card(b, "B", onOpen));
  if (!a.parsed || !b.parsed) {
    return h("div", { class: "cmp" }, head, cards, h("div", { class: "notice" }, "Both requests need to be chat requests to compare their contents. Use the Raw tabs of each to compare them by hand."));
  }
  const A = a.parsed;
  const B = b.parsed;
  const sysA = A.system.map((p) => p.text).join("\n\n");
  const sysB = B.system.map((p) => p.text).join("\n\n");
  const tools = toolsDiff(A, B);
  const msgs = messagesDiff(A, B);
  const settings = settingsTable(A, B);
  const respA = responseText(A);
  const respB = responseText(B);
  return h(
    "div",
    { class: "cmp" },
    head,
    cards,
    h("div", { class: "cmp-bars" }, h("div", {}, h("div", { class: "cmp-tag" }, "A"), contextBar(A)), h("div", {}, h("div", { class: "cmp-tag" }, "B"), contextBar(B))),
    section("Where the tokens went", "", null, true, breakdownTable(A, B)),
    section("System prompt", sysA === sysB ? `identical · ~${fmtTok(sysA.length / 4)} tok` : "changed", "system", sysA !== sysB, sysA === sysB ? h("div", { class: "muted" }, "Identical in both.") : diffView(sysA, sysB, { labels: ["A", "B"] })),
    section("Tools", tools.summary, "tools", tools.open, tools.body),
    section("Messages", msgs.summary, "user", true, msgs.body),
    section("Settings", settings.summary, null, settings.summary !== "identical", settings.body),
    section("Response", respA === respB ? "identical" : "different", null, true, respA === respB ? h("div", { class: "muted" }, "Identical answers.") : diffView(respA, respB, { labels: ["A", "B"] }))
  );
}

/** A dialog to choose request B. `groups`: [{label, items: [summary]}]. */
export function pickRequest({ title, groups, onChoose }) {
  const dlg = h("dialog", { class: "modal" });
  const input = h("input", { type: "search", placeholder: "Filter by title, model or time", class: "modal-search", "aria-label": "Filter requests" });
  const list = h("div", { class: "pick-list" });
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    list.replaceChildren(
      ...groups.flatMap((g) => {
        const items = g.items.filter((s) => !q || `${s.title ?? ""} ${s.model ?? ""} ${fmtTime(s.ts)}`.toLowerCase().includes(q)).slice(0, 200);
        if (!items.length) return [];
        return [
          h("div", { class: "pick-group" }, g.label),
          ...items.map((s) =>
            h(
              "button",
              { type: "button", class: "pick-item", onclick: () => { dlg.close(); onChoose(s.id); } },
              h("span", { class: "pick-title" }, s.label ?? s.title ?? s.kind),
              h("span", { class: "muted" }, [s.model, `${fmtTime(s.ts)} ${new Date(s.ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`, s.inputTokens != null ? `${fmtTok(s.inputTokens)} tok` : null, s.replayOf ? "replay" : null].filter(Boolean).join(" · "))
            )
          ),
        ];
      })
    );
    if (!list.childElementCount) list.append(h("div", { class: "muted pick-empty" }, "No requests match."));
  };
  input.addEventListener("input", draw);
  dlg.append(h("div", { class: "modal-head" }, h("strong", {}, title), h("button", { type: "button", onclick: () => dlg.close() }, "Cancel")), input, list);
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  draw();
  dlg.showModal();
  input.focus();
}
