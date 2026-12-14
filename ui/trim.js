// Trim rules in the dashboard: the panel on the Advisor page, "Make a rule" buttons on findings,
// and the calls to the logger's /api/trim endpoints.

import { h, fmtTok, fmtNum } from "./dom.js";
import { pickRequest } from "./compare.js";

const KIND_TITLE = {
  removeTools: "Leave out tools",
  shortenResults: "Shorten old tool output",
  dropDuplicates: "Leave out repeated files",
};
const ON_WARNING = {
  removeTools: "The model won't be able to use these tools at all in new conversations. Tools a conversation already used are always kept.",
  shortenResults: "Old tool output is replaced by a one-line note. If the model needs it again, it has to run the tool again.",
  dropDuplicates: "A file that's already in the conversation is replaced by a note the second time it's attached.",
};

async function send(method, url, body) {
  const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `${res.status} ${res.statusText}`);
  return out;
}

export const trimApi = {
  state: (harness) => fetch(`/api/trim?harness=${encodeURIComponent(harness)}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))),
  create: (rule) => send("POST", "/api/trim/rules", rule),
  update: (id, patch) => send("PUT", `/api/trim/rules/${id}`, patch),
  remove: (id) => send("DELETE", `/api/trim/rules/${id}`),
  setEnabled: (enabled) => send("POST", "/api/trim/enabled", { enabled }),
  test: (rule, id) => send("POST", "/api/trim/test", { rule, id }),
};

/** The button on an Advisor finding that turns it into a rule (in dry run). */
export function makeRuleButton(f, harness, rules, onChanged) {
  const kind = { unusedTools: "removeTools", rareTools: "removeTools", resentResults: "shortenResults", duplicateAttachments: "dropDuplicates" }[f.kind];
  if (!kind) return null;
  const existing = rules.find((r) => r.harness === harness && r.kind === kind);
  const fail = (e) => alert(`Couldn't save the rule: ${e.message}`);
  if (kind === "removeTools") {
    const names = f.items.map((it) => it.label);
    const missing = existing ? names.filter((n) => !existing.tools.includes(n)) : names;
    if (!missing.length) return h("span", { class: "muted small" }, "All of these are in your “Leave out tools” rule.");
    return h(
      "button",
      {
        type: "button",
        class: "small",
        onclick: () =>
          (existing ? trimApi.update(existing.id, { tools: [...existing.tools, ...missing] }) : trimApi.create({ harness, kind, tools: missing, mode: "dry" })).then(onChanged, fail),
      },
      existing ? `Add ${missing.length === 1 ? "it" : `these ${missing.length}`} to the trim rule` : "Make a trim rule (dry run)"
    );
  }
  if (existing) return h("span", { class: "muted small" }, `You have a “${KIND_TITLE[kind]}” rule.`);
  return h("button", { type: "button", class: "small", onclick: () => trimApi.create({ harness, kind, mode: "dry" }).then(onChanged, fail) }, "Make a trim rule (dry run)");
}

/** The "Trim rules" panel for one harness. */
export function trimPanel(t, harness, { onChanged, onCompare, requestGroups }) {
  const rules = t.rules.filter((r) => r.harness === harness);
  const box = h("section", { class: "viz-card trim-panel" });
  const head = h(
    "div",
    { class: "viz-head" },
    h(
      "div",
      {},
      h("div", { class: "viz-title" }, "Trim rules"),
      h("div", { class: "viz-sub muted" }, "Optional. The logger leaves out what a rule describes before the request reaches the model. New rules start in dry run, which changes nothing and only shows what would have gone. The log keeps the request as the harness sent it.")
    )
  );
  box.append(head);
  if (t.cliDisabled) box.append(h("div", { class: "notice" }, "Trim rules are off for this run (started with --no-trim)."));
  else if (!t.enabled && rules.some((r) => r.mode !== "off"))
    box.append(h("div", { class: "notice" }, "All trim rules are switched off. ", h("button", { type: "button", class: "linkish", onclick: () => trimApi.setEnabled(true).then(onChanged) }, "Switch them back on")));
  if (!rules.length) {
    box.append(h("div", { class: "muted trim-empty" }, "No rules yet. Use “Make a trim rule” on a finding below."));
    return box;
  }
  box.append(h("div", { class: "trim-rules" }, rules.map((r) => ruleRow(r, t.stats?.[r.id], { onChanged, onCompare, requestGroups }))));
  return box;
}

function ruleRow(r, st, { onChanged, onCompare, requestGroups }) {
  const fail = (e) => alert(e.message);
  const update = (patch) => trimApi.update(r.id, patch).then(onChanged, fail);
  const setMode = (mode) => {
    if (mode === r.mode) return;
    if (mode === "on" && !confirm(`Turn on “${KIND_TITLE[r.kind]}”?\n\n${ON_WARNING[r.kind]}\n\nYou can switch it off at any time, and every changed request can be compared with the original.`)) return;
    update({ mode });
  };

  let detail;
  if (r.kind === "removeTools") {
    detail = h(
      "div",
      { class: "trim-tools" },
      r.tools.map((name) =>
        h(
          "span",
          { class: "chip" },
          name,
          h("button", { type: "button", class: "chip-x", title: `Keep ${name}`, "aria-label": `Keep ${name}`, onclick: () => (r.tools.length > 1 ? update({ tools: r.tools.filter((x) => x !== name) }) : confirm("Remove the last tool and delete this rule?") && trimApi.remove(r.id).then(onChanged, fail)) }, "×")
        )
      )
    );
  } else if (r.kind === "shortenResults") {
    const num = (value, min, field, label) =>
      h("input", { type: "number", min, value, class: "trim-num", "aria-label": label, onchange: (e) => update({ [field]: Number(e.target.value) }) });
    detail = h("div", { class: "trim-settings" }, "Tool output of at least ", num(r.minTokens, 100, "minTokens", "Minimum size in tokens"), " tokens, once ", num(r.olderThanTurns, 1, "olderThanTurns", "Messages old"), " or more of your messages old. It's shortened in blocks of 4 turns, so the prompt cache keeps working.");
  } else {
    detail = h("div", { class: "trim-settings" }, "When a file is attached again with the same content, the second copy is replaced by a short note.");
  }

  const stats = [];
  if (st?.dryRequests) stats.push(`Dry run: would have left out ≈${fmtTok(st.wouldSave)} tokens in ${fmtNum(st.dryRequests)} request${st.dryRequests === 1 ? "" : "s"}`);
  if (st?.requests) stats.push(`Left out ≈${fmtTok(st.saved)} tokens in ${fmtNum(st.requests)} request${st.requests === 1 ? "" : "s"}`);
  if (!stats.length) stats.push(r.mode === "off" ? "Off" : "Nothing matched yet");

  const test = () =>
    pickRequest({
      title: "Test this rule on which request?",
      groups: requestGroups(),
      onChoose: async (id) => {
        if (!confirm("This sends the request to the model again with the rule applied, using your quota, then compares the two answers. Continue?")) return;
        try {
          const out = await trimApi.test(r.id, id);
          if (out.unchanged) return alert(out.message);
          if (!out.id) return alert(out.message ?? out.error ?? "The replay didn't come back.");
          onCompare(id, out.id);
        } catch (e) {
          alert(e.message);
        }
      },
    });

  return h(
    "div",
    { class: `trim-rule mode-${r.mode}` },
    h(
      "div",
      { class: "trim-rule-head" },
      h("strong", {}, KIND_TITLE[r.kind]),
      h(
        "div",
        { class: "seg trim-mode", role: "group", "aria-label": "Mode" },
        [["off", "Off"], ["dry", "Dry run"], ["on", "On"]].map(([m, label]) => h("button", { type: "button", class: m === r.mode ? "on" : "", onclick: () => setMode(m) }, label))
      )
    ),
    detail,
    h(
      "div",
      { class: "trim-rule-foot" },
      h("span", { class: "muted" }, stats.join(" · ")),
      h(
        "span",
        { class: "trim-actions" },
        h("button", { type: "button", class: "small", onclick: test }, "Test on a request…"),
        h("button", { type: "button", class: "small", onclick: () => confirm(`Delete the “${KIND_TITLE[r.kind]}” rule?`) && trimApi.remove(r.id).then(onChanged, fail) }, "Delete")
      )
    )
  );
}
