// harness-logger dashboard. Plain JS, no build step. All logged content is rendered with
// textContent (never innerHTML), because prompts contain arbitrary code and markup.

import { renderMarkdown } from "./markdown.js";
import { h, CATS, fmtTok, fmtTime, fmtMs, intentLabel } from "./dom.js";
import { contextGrowth, turnTimeline } from "./charts.js";
import { renderUsage } from "./usage.js";
import { rawJsonPanel, rawResponsePanel } from "./rawview.js";
import { renderCompare, pickRequest } from "./compare.js";
import { renderTools, renderPrompts } from "./catalog.js";
import { renderAdvisor } from "./advisor.js";
import { trimApi } from "./trim.js";

const state = {
  summaries: [],
  backgroundIntents: new Set(),
  showBackground: false,
  search: "",
  selectedConv: null,
  selectedId: null,
  tab: "parsed",
  cache: new Map(),
  paused: false,
  chatAgent: null,
  page: "convs", // or "usage"
  view: "detail", // detail | timeline | growth, for the selected conversation
  harness: "",
  harnesses: [],
  filters: { model: "", tool: "", failed: false, secrets: false, replays: false, days: 0 },
  scope: "all",
  compare: null, // { a, b } request ids while comparing
  live: new Map(), // id -> { text, reasoning, tools } while a response streams
};

const $ = (id) => document.getElementById(id);
// The empty state lives in <main> at load; keep a reference because rendering replaces it.
const emptyEl = $("empty");

const estTok = (s) => Math.round((s?.length ?? 0) / 4);

function prettyJson(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function isBackground(s) {
  return s.kind !== "chat" || state.backgroundIntents.has(s.intent);
}

function convKey(s) {
  return s.conversation ?? `other:${s.kind}`;
}

// ---------- data ----------

async function api(path, init) {
  const res = await fetch(path, init);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

async function loadStatus() {
  const s = await api("/api/status");
  state.backgroundIntents = new Set(s.harnesses.flatMap((h) => h.backgroundIntents));
  state.chatAgent = s.chatAgent ?? null;
  state.harnesses = s.harnesses.map((x) => ({ id: x.id, label: x.label }));
  const sel = $("harness");
  if (state.harnesses.length > 1 && sel.options.length === 1) {
    for (const x of state.harnesses) sel.append(h("option", { value: x.id }, x.label));
    sel.hidden = false;
  }
  setPaused(s.paused);
}

async function loadList() {
  const q = state.search ? `?search=${encodeURIComponent(state.search)}&scope=${state.scope}` : "";
  state.summaries = await api(`/api/requests${q}`);
  renderSidebar();
  if (!state.selectedConv) {
    const first = conversations()[0];
    if (first) selectConv(first.key);
  } else {
    renderMain();
  }
}

async function getRecord(id) {
  if (!state.cache.has(id)) state.cache.set(id, await api(`/api/requests/${id}`));
  return state.cache.get(id);
}

function passesFilters(s) {
  const f = state.filters;
  if (f.model && s.model !== f.model) return false;
  if (f.tool && !(s.toolCalls ?? []).includes(f.tool)) return false;
  if (f.failed && !(s.error || (s.status && s.status >= 400))) return false;
  if (f.secrets && !s.secrets) return false;
  if (f.replays && !s.replayOf) return false;
  if (f.days && s.ts < Date.now() - f.days * 86400000) return false;
  return true;
}

const harnessLabel = (id) => state.harnesses.find((x) => x.id === id)?.label ?? id;

function conversations() {
  const map = new Map();
  for (const s of state.summaries) {
    if (!state.showBackground && isBackground(s)) continue;
    if (state.harness && s.harness !== state.harness) continue;
    if (!passesFilters(s)) continue;
    const key = convKey(s);
    if (!map.has(key)) map.set(key, { key, items: [] });
    map.get(key).items.push(s);
  }
  const list = [...map.values()];
  for (const c of list) {
    c.items.sort((a, b) => a.ts - b.ts);
    c.last = c.items[c.items.length - 1];
    c.title = c.key.startsWith("other:")
      ? `Other API calls (${c.key.slice(6)})`
      : c.items.find((i) => i.title && !isBackground(i))?.title ?? c.items.find((i) => i.title)?.title ?? "Untitled conversation";
    c.secrets = new Set(c.items.flatMap((i) => i.secretFps ?? [])).size || Math.max(0, ...c.items.map((i) => i.secrets ?? 0));
    c.live = c.items.some((i) => i.live);
  }
  return list.sort((a, b) => b.last.ts - a.last.ts);
}

// ---------- sidebar ----------

function renderSidebar(flashKey) {
  const list = conversations();
  $("conv-count").textContent = list.length ? String(list.length) : "";
  renderFilterChips();
  const manyHarnesses = !state.harness && new Set(state.summaries.map((s) => s.harness)).size > 1;
  const ul = $("conversations");
  ul.replaceChildren(
    ...list.map((c) => {
      const errors = c.items.filter((i) => i.status && i.status >= 400).length;
      return h(
        "li",
        {
          class: [c.key === state.selectedConv ? "active" : "", c.key === flashKey ? "flash" : ""].join(" "),
          onclick: () => selectConv(c.key),
        },
        h("div", { class: "conv-title" }, h("span", { title: c.title }, c.title), h("span", { class: "muted" }, fmtTime(c.last.ts))),
        h(
          "div",
          { class: "conv-meta" },
          h("span", {}, c.last.model ?? c.last.kind),
          h("span", {}, `${c.items.length} req`),
          c.last.inputTokens != null && h("span", {}, `${fmtTok(c.last.inputTokens)} tok`),
          manyHarnesses && h("span", { class: "badge" }, harnessLabel(c.last.harness)),
          c.live && h("span", { class: "badge live" }, "streaming"),
          !c.live && c.last.intent && h("span", { class: "badge" }, intentLabel(c.last.intent)),
          errors > 0 && h("span", { class: "badge err" }, `${errors} failed`),
          c.secrets > 0 && h("span", { class: "badge warn", title: "Possible credentials were sent to the model" }, `⚠ ${c.secrets} secret${c.secrets === 1 ? "" : "s"}`)
        )
      );
    })
  );
  emptyEl.hidden = list.length > 0;
  if (!list.length) renderEmpty();
}

// ---------- filters ----------

const DAY_OPTIONS = [
  [0, "Any time"],
  [1, "Today"],
  [7, "Last 7 days"],
  [30, "Last 30 days"],
];

function filterLabels() {
  const f = state.filters;
  return [
    f.model && ["model", `Model: ${f.model}`],
    f.tool && ["tool", `Used: ${f.tool}`],
    f.failed && ["failed", "Failed calls"],
    f.secrets && ["secrets", "With secrets"],
    f.replays && ["replays", "Replays"],
    f.days && ["days", DAY_OPTIONS.find(([d]) => d === f.days)?.[1]],
  ].filter(Boolean);
}

function clearFilter(key) {
  state.filters[key] = typeof state.filters[key] === "boolean" ? false : key === "days" ? 0 : "";
  filtersChanged();
}

function filtersChanged() {
  state.selectedConv = null;
  renderSidebar();
  const first = conversations()[0];
  if (first) selectConv(first.key);
  else renderMain();
  if (!$("filters-panel").hidden) renderFilterPanel();
}

function renderFilterChips() {
  const labels = filterLabels();
  const box = $("filter-chips");
  box.hidden = !labels.length;
  $("filters-btn").textContent = labels.length ? `Filters · ${labels.length}` : "Filters";
  $("filters-btn").classList.toggle("on", labels.length > 0);
  box.replaceChildren(
    ...labels.map(([k, label]) => h("button", { type: "button", class: "chip-btn", title: "Remove this filter", onclick: () => clearFilter(k) }, `${label} ×`)),
    ...(labels.length > 1 ? [h("button", { type: "button", class: "linkish", onclick: () => { state.filters = { model: "", tool: "", failed: false, secrets: false, replays: false, days: 0 }; filtersChanged(); } }, "Clear all")] : [])
  );
}

function renderFilterPanel() {
  const f = state.filters;
  const pool = state.summaries.filter((s) => s.kind === "chat" && (!state.harness || s.harness === state.harness));
  const models = [...new Set(pool.map((s) => s.model).filter(Boolean))].sort();
  const tools = [...new Set(pool.flatMap((s) => s.toolCalls ?? []))].sort();
  const select = (label, key, options) =>
    h("label", { class: "f-row" }, h("span", {}, label), h("select", { onchange: (e) => { f[key] = key === "days" ? Number(e.target.value) : e.target.value; filtersChanged(); } }, options.map(([v, text]) => h("option", { value: v, selected: f[key] === v }, text))));
  const check = (label, key) => h("label", { class: "f-check" }, h("input", { type: "checkbox", checked: f[key], onchange: (e) => { f[key] = e.target.checked; filtersChanged(); } }), ` ${label}`);
  $("filters-panel").replaceChildren(
    select("Model", "model", [["", "Any model"], ...models.map((m) => [m, m])]),
    select("Tool used", "tool", [["", "Any tool"], ...tools.map((t) => [t, t])]),
    select("When", "days", DAY_OPTIONS),
    h("div", { class: "f-checks" }, check("Failed calls only", "failed"), check("With possible secrets", "secrets"), check("Replays only", "replays")),
    h("div", { class: "muted f-note" }, "Filters apply to single model calls: a conversation shows only its calls that match.")
  );
}

$("filters-btn").addEventListener("click", () => {
  const panel = $("filters-panel");
  panel.hidden = !panel.hidden;
  $("filters-btn").setAttribute("aria-expanded", String(!panel.hidden));
  if (!panel.hidden) renderFilterPanel();
});

$("scope").addEventListener("change", (e) => {
  state.scope = e.target.value;
  if (state.search) {
    state.selectedConv = null;
    loadList();
  }
});

/** Empty state that says whether Copilot is connected, based on the hidden background calls. */
function renderEmpty() {
  const hidden = state.summaries.filter(isBackground);
  const title = $("empty-title");
  const status = $("empty-status");
  if (!title || !status) return;
  const agent = state.chatAgent;
  if (!state.search && agent?.supported && agent.running && !agent.routed) {
    title.textContent = "Restart VS Code to capture chat";
    status.replaceChildren(
      h("span", { class: "pill pill-paused" }, "Not routed"),
      " The Chat panel's agent is still talking to GitHub directly. Quit VS Code completely (Cmd+Q) and open it again; it only picks up the logger when it starts."
    );
  } else if (state.search || filterLabels().length) {
    title.textContent = "No matches";
    status.replaceChildren(state.search ? "Nothing logged matches your search." : "No model calls match these filters.");
  } else if (hidden.length) {
    title.textContent = "Connected to Copilot";
    status.replaceChildren(
      h("span", { class: "pill pill-live" }, "Connected"),
      ` Copilot has made ${hidden.length} background call${hidden.length === 1 ? "" : "s"} through the logger (model lists and setup). Send a message in Copilot Chat to see the full request here. `,
      h("div", {}, h("button", { type: "button", onclick: () => { $("show-bg").checked = true; $("show-bg").dispatchEvent(new Event("change")); } }, "Show background calls"))
    );
  } else {
    title.textContent = state.harness === "claude" ? "Waiting for Claude Code" : "Waiting for Copilot";
    status.replaceChildren(
      state.harness === "claude"
        ? "Run harness-logger claude in a terminal and send a message. Every request it makes to the model shows up here as it happens."
        : "Send a message in Copilot Chat in VS Code. Every request it makes to the model shows up here as it happens."
    );
  }
}

function selectConv(key) {
  state.selectedConv = key;
  const conv = conversations().find((c) => c.key === key);
  state.selectedId = conv ? conv.last.id : null;
  renderSidebar();
  renderMain();
}

// ---------- main panel ----------

let renderToken = 0;

async function renderMain() {
  const token = ++renderToken;
  const main = $("main");
  liveView = null;
  if (state.page === "usage") {
    renderUsage(main, { harnesses: state.harnesses, harness: state.harness, onOpenSecrets: () => { state.filters.secrets = true; state.selectedConv = null; showPage("convs"); } });
    return;
  }
  if (state.page === "tools" || state.page === "prompts" || state.page === "advisor") {
    const harness = state.harness || pageHarness();
    const opts = { harnesses: state.harnesses, harness, onHarness: (id) => setHarness(id), onOpenRequest: openRequest, onCompare: openCompare, requestGroups: () => requestGroupsFor(harness) };
    ({ tools: renderTools, prompts: renderPrompts, advisor: renderAdvisor })[state.page](main, opts);
    return;
  }
  if (state.view === "compare" && state.compare) {
    const [a, b] = await Promise.all([getRecord(state.compare.a).catch(() => null), getRecord(state.compare.b).catch(() => null)]);
    if (token !== renderToken) return;
    if (!a || !b) {
      state.view = "detail";
      state.compare = null;
      return renderMain();
    }
    main.replaceChildren(
      renderCompare(a, b, {
        section,
        contextBar: renderContextBar,
        onOpen: (id) => openRequest(id.replace(/~orig$/, "")),
        onSwap: () => { state.compare = { a: state.compare.b, b: state.compare.a }; renderMain(); },
        onClose: () => { state.view = "detail"; state.compare = null; renderMain(); },
        onPick: () => chooseCompare(a.id),
      })
    );
    main.scrollTop = 0;
    return;
  }
  const conv = conversations().find((c) => c.key === state.selectedConv);
  if (!conv) {
    main.replaceChildren(emptyEl);
    return;
  }
  if (!conv.items.some((i) => i.id === state.selectedId)) state.selectedId = conv.last.id;
  const idx = conv.items.findIndex((i) => i.id === state.selectedId);

  const open = (id) => {
    state.selectedId = id;
    state.view = "detail";
    renderMain();
  };
  const views = h(
    "div",
    { class: "seg views", role: "tablist", "aria-label": "Conversation view" },
    [
      ["detail", "Request"],
      ["timeline", "Turn timeline"],
      ["growth", "Context growth"],
    ].map(([id, label]) => h("button", { type: "button", role: "tab", class: state.view === id ? "on" : "", onclick: () => { state.view = id; renderMain(); } }, label))
  );
  const del = conv.key.startsWith("other:")
    ? null
    : h("button", { type: "button", class: "danger small", title: "Delete this conversation from the log", onclick: () => deleteConversation(conv) }, "Delete");
  const header = (extra) => h("div", { class: "conv-header" }, h("div", { class: "conv-title-row" }, h("h1", {}, conv.title), h("div", { class: "conv-actions" }, views, del)), extra);

  if (state.view === "timeline") {
    main.replaceChildren(header(), turnTimeline(conv.items, { onOpen: open, selectedId: state.selectedId, isBackground }));
    main.querySelector(".wf-row.sel")?.scrollIntoView({ block: "nearest" });
    return;
  }
  if (state.view === "growth") {
    main.replaceChildren(header(), contextGrowth(conv.items, { onOpen: open, selectedId: state.selectedId }));
    return;
  }

  const selected = conv.items[idx];
  if (selected?.live) {
    main.replaceChildren(header(stepsStrip(conv)), renderLive(selected, idx, conv.items.length));
    return;
  }
  const rec = await getRecord(state.selectedId);
  const prevSummary = conv.items.slice(0, idx).reverse().find((i) => i.kind === "chat" && !isBackground(i)) ?? conv.items[idx - 1];
  const prev = prevSummary ? await getRecord(prevSummary.id) : undefined;
  if (token !== renderToken) return;

  main.replaceChildren(header(stepsStrip(conv)), renderRequest(rec, prev, idx, conv.items.length));
}

function stepsStrip(conv) {
  return h(
    "div",
    { class: "steps" },
    conv.items.map((s, i) =>
      h(
        "div",
        {
          class: ["step", s.id === state.selectedId ? "active" : "", isBackground(s) ? "bg" : "", s.live ? "live" : ""].join(" "),
          title: s.title ?? s.intent ?? s.kind,
          onclick: () => {
            state.selectedId = s.id;
            renderMain();
          },
        },
        h("span", { class: "s-top" }, `#${i + 1} ${intentLabel(s.intent) || s.kind}`, s.secrets ? h("span", { class: "s-warn", title: "Possible secrets" }, " ⚠") : null),
        h("span", { class: "s-sub" }, s.live ? `${fmtTime(s.ts)} · streaming` : `${fmtTime(s.ts)} · ${s.inputTokens != null ? fmtTok(s.inputTokens) : s.status ?? "…"}`)
      )
    )
  );
}

// ---------- live streaming ----------

let liveView = null; // { id, text, reasoning, tools, timer } nodes of the mounted live panel

function renderLive(s, idx, total) {
  const buf = state.live.get(s.id) ?? { text: "", reasoning: "", tools: [] };
  const elapsed = h("span", {}, "");
  const text = h("pre", { class: "block live-text" }, buf.text);
  const reasoning = h("pre", { class: "block live-text" }, buf.reasoning);
  const reasoningBox = h("details", { class: "inner", open: true, hidden: !buf.reasoning }, h("summary", {}, "reasoning"), reasoning);
  const tools = h("div", { class: "chips" }, buf.tools.map((t) => h("span", { class: "chip" }, `→ ${t}`)));
  const tick = () => (elapsed.textContent = fmtMs(Date.now() - s.ts));
  tick();
  const timer = setInterval(() => (elapsed.isConnected ? tick() : clearInterval(timer)), 200);
  liveView = { id: s.id, text, reasoning, reasoningBox, tools };
  const total$ = s.breakdown ? Object.values(s.breakdown).reduce((a, b) => a + b, 0) : 0;
  return h(
    "div",
    {},
    h(
      "div",
      { class: "req-head" },
      h("span", { class: "title" }, `Request ${idx + 1} of ${total}`),
      h("span", { class: "req-meta" }, s.model && h("span", {}, s.model), h("span", { class: "badge live" }, "streaming"), elapsed, s.ttfbMs != null && h("span", {}, `first byte ${fmtMs(s.ttfbMs)}`))
    ),
    s.secrets ? h("div", { class: "notice warn" }, `⚠ ${s.secrets} possible secret${s.secrets === 1 ? "" : "s"} in this request. Details appear when the answer finishes.`) : null,
    s.breakdown ? renderContextBar({ breakdown: Object.fromEntries(Object.entries(s.breakdown).map(([k, v]) => [k, { tokens: v }])), usage: { input: total$ }, tokensEstimated: true }) : null,
    section(
      "Response (live)",
      "updates as the model writes",
      null,
      true,
      reasoningBox,
      text,
      tools
    ),
    h("div", { class: "muted live-hint" }, "The full request, headers and token counts appear here as soon as the answer finishes.")
  );
}

function applyLiveDelta(d) {
  const buf = state.live.get(d.id);
  if (!buf) return;
  if (d.text) buf.text += d.text;
  if (d.reasoning) buf.reasoning += d.reasoning;
  if (d.tools) buf.tools.push(...d.tools);
  if (!liveView || liveView.id !== d.id || !liveView.text.isConnected) return;
  const pinned = Math.abs($("main").scrollHeight - $("main").scrollTop - $("main").clientHeight) < 40;
  if (d.text) liveView.text.append(d.text);
  if (d.reasoning) {
    liveView.reasoning.append(d.reasoning);
    liveView.reasoningBox.hidden = false;
  }
  for (const t of d.tools ?? []) liveView.tools.append(h("span", { class: "chip" }, `→ ${t}`));
  // Keep following the end of the answer, unless you scrolled up to read.
  if (pinned) $("main").scrollTop = $("main").scrollHeight;
}

function renderRequest(r, prev, idx, total) {
  const ex = r.parsed;
  const head = h(
    "div",
    { class: "req-head" },
    h("span", { class: "title" }, `Request ${idx + 1} of ${total} · ${r.method} ${r.path.split("?")[0]}`),
    h(
      "span",
      { class: "req-meta" },
      r.model && h("span", {}, r.model),
      r.intent && h("span", { class: "badge" }, intentLabel(r.intent)),
      r.initiator && h("span", { class: "badge" }, `by ${r.initiator}`),
      h("span", { class: r.status >= 400 ? "badge err" : "" }, r.status ?? "no response"),
      h("span", {}, fmtMs(r.durationMs)),
      r.ttfbMs != null && h("span", { title: "Time to first byte" }, `first byte ${fmtMs(r.ttfbMs)}`),
      r.replayOf && h("button", { type: "button", class: "badge linkbadge", title: "Compare with the request this replayed", onclick: () => { state.compare = { a: r.replayOf, b: r.id }; state.view = "compare"; renderMain(); } }, "replay · compare"),
      r.trim?.saved > 0 && r.origBody && h("button", { type: "button", class: "badge linkbadge trim-badge", title: "Compare what the harness sent with what the model received", onclick: () => openCompare(`${r.id}~orig`, r.id) }, `trimmed −${fmtTok(r.trim.saved)}`),
      r.trim?.wouldSave > 0 && h("span", { class: "badge", title: r.trim.dry.map((c) => `${c.what} (≈${fmtTok(c.tokens)})`).join("\n") }, `dry run −${fmtTok(r.trim.wouldSave)}`)
    ),
    h(
      "span",
      { class: "req-actions" },
      h("button", { type: "button", onclick: () => chooseCompare(r.id) }, "Compare…"),
      h("button", { type: "button", onclick: () => copyCurl(r) }, "Copy as curl"),
      r.method === "POST" && h("button", { type: "button", onclick: () => openReplay(r) }, "Replay…")
    )
  );

  const notices = [];
  if (r.error) notices.push(h("div", { class: "notice err" }, r.error));
  if (ex?.response?.error) notices.push(h("div", { class: "notice err" }, ex.response.error));
  if (r.parseError) notices.push(h("div", { class: "notice" }, `Couldn't fully parse this request (${r.parseError}). The raw views still show everything.`));
  if (r.reqBodyTruncated || r.resBodyTruncated) notices.push(h("div", { class: "notice" }, "Very large body: only the first 25 MB was logged."));
  if (r.secrets?.length) notices.push(renderSecrets(r.secrets));
  if (r.trim?.applied?.length)
    notices.push(
      h(
        "div",
        { class: "notice hint" },
        h("strong", {}, "Trim rules: "),
        `left out ${trimList(r.trim.applied)} (≈${fmtTok(r.trim.saved)} tokens). The views below show what the model received. `,
        r.origBody ? h("button", { type: "button", class: "linkish", onclick: () => openCompare(`${r.id}~orig`, r.id) }, "Compare with what the harness sent") : null
      )
    );
  if (r.trim?.dry?.length) notices.push(h("div", { class: "notice" }, h("strong", {}, "Dry run: "), `trim rules would have left out ${trimList(r.trim.dry)} (≈${fmtTok(r.trim.wouldSave)} tokens). Nothing was changed.`));
  if (r.hints?.length)
    notices.push(
      h(
        "div",
        { class: "notice hint" },
        h("strong", {}, "Advisor: "),
        r.hints.map((x, i) => [i ? " " : "", x.text]),
        " ",
        h("button", { type: "button", class: "linkish", onclick: () => showPage("advisor") }, "See all findings")
      )
    );

  const tabs = [
    ["parsed", "Context"],
    ["diff", "What changed"],
    ["request", "Raw request"],
    ["response", "Raw response"],
    ["headers", "Headers"],
  ].filter(([id]) => ex || !["parsed", "diff"].includes(id));
  if (!tabs.some(([id]) => id === state.tab)) state.tab = tabs[0][0];

  const body = h("div");
  const tabBar = h(
    "div",
    { class: "tabs", role: "tablist" },
    tabs.map(([id, label]) =>
      h("button", { type: "button", role: "tab", class: id === state.tab ? "active" : "", onclick: () => { state.tab = id; renderMain(); } }, label)
    )
  );

  if (state.tab === "parsed") body.append(...renderParsed(ex));
  else if (state.tab === "diff") body.append(...renderDiff(ex, prev?.parsed));
  else if (state.tab === "request") body.append(rawJsonPanel(r.reqBody, { name: `request-${r.id}`, truncated: r.reqBodyTruncated }));
  else if (state.tab === "response") body.append(rawResponsePanel(r.resBody, { name: `response-${r.id}`, truncated: r.resBodyTruncated, contentType: r.resHeaders?.["content-type"] }));
  else if (state.tab === "headers") body.append(...renderHeaders(r));

  const matchBar = state.search ? h("div", { class: "match-bar", hidden: true }) : null;
  if (state.search) queueMicrotask(() => highlightMatches(body, state.search, matchBar));
  return h("div", {}, head, notices, ex ? renderContextBar(ex) : null, tabBar, matchBar, body);
}

// ---------- search highlights ----------

/** Wraps every match of `term` in <mark>, opens the folded sections holding them, and adds Next/Previous. */
function highlightMatches(root, term, bar) {
  if (!term || !root.isConnected) return;
  const needle = term.toLowerCase();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const hits = [];
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    const lower = text.toLowerCase();
    let i = lower.indexOf(needle);
    if (i < 0 || node.parentElement?.closest("button, summary .muted")) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    while (i >= 0 && hits.length < 2000) {
      frag.append(text.slice(last, i));
      const m = h("mark", { class: "hit" }, text.slice(i, i + term.length));
      hits.push(m);
      frag.append(m);
      last = i + term.length;
      i = lower.indexOf(needle, last);
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
  for (const m of hits) for (let d = m.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
  if (!bar) return;
  bar.hidden = false;
  if (!hits.length) {
    bar.replaceChildren(h("span", { class: "muted" }, `No visible matches for “${term}” in this tab. Try another tab, or open folded parts.`));
    return;
  }
  let cur = -1;
  const pos = h("span", {});
  const go = (d) => {
    hits[cur]?.classList.remove("cur");
    cur = (cur + d + hits.length) % hits.length;
    hits[cur].classList.add("cur");
    hits[cur].scrollIntoView({ block: "center" });
    pos.textContent = `${cur + 1} of ${hits.length}${hits.length >= 2000 ? "+" : ""}`;
  };
  bar.replaceChildren(h("span", {}, `Matches for “${term}”: `), pos, h("button", { type: "button", onclick: () => go(-1) }, "Previous"), h("button", { type: "button", onclick: () => go(1) }, "Next"));
  pos.textContent = `${hits.length}${hits.length >= 2000 ? "+" : ""} found`;
}

// ---------- compare, curl, replay, delete ----------

/** Your recent chat requests of one harness, for "Test this rule on which request?". */
function requestGroupsFor(harness) {
  const items = state.summaries.filter((s) => s.harness === harness && s.kind === "chat" && !isBackground(s) && !s.replayOf).sort((a, b) => b.ts - a.ts);
  return [{ label: "Your requests, newest first", items }];
}

// ---------- trim rules switch ----------

function renderTrimSwitch() {
  const t = state.trim;
  const btn = $("trim-switch");
  const any = t?.rules?.some((r) => r.mode !== "off");
  btn.hidden = !any;
  if (!any) return;
  const on = t.enabled && !t.cliDisabled;
  const live = t.rules.some((r) => r.mode === "on");
  btn.textContent = t.cliDisabled ? "Trim rules off (--no-trim)" : !on ? "Trim rules off" : live ? "Trim rules on" : "Trim rules: dry run";
  btn.disabled = !!t.cliDisabled;
  btn.classList.toggle("trim-on", on);
  btn.title = on ? "Trim rules are active. Click to switch them all off." : "All trim rules are switched off. Click to switch them back on.";
}
async function loadTrim() {
  state.trim = await api("/api/trim").catch(() => null);
  renderTrimSwitch();
}
$("trim-switch").addEventListener("click", async () => {
  try {
    state.trim = { ...state.trim, ...(await trimApi.setEnabled(!state.trim.enabled)) };
    renderTrimSwitch();
    if (state.page === "advisor") renderMain();
  } catch (e) {
    toast(e.message);
  }
});

/** Opens two requests side by side, from anywhere in the dashboard. */
function openCompare(aId, bId) {
  const s = state.summaries.find((x) => x.id === bId);
  if (s) {
    state.selectedConv = convKey(s);
    state.selectedId = bId;
  }
  state.compare = { a: aId, b: bId };
  state.view = "compare";
  showPage("convs");
}

function openRequest(id) {
  const s = state.summaries.find((x) => x.id === id);
  if (!s) {
    toast("That request isn't in the current list (it may be filtered out).");
    return;
  }
  if (!state.showBackground && isBackground(s)) {
    state.showBackground = true;
    $("show-bg").checked = true;
  }
  state.selectedConv = convKey(s);
  state.selectedId = id;
  state.view = "detail";
  showPage("convs");
}

function chooseCompare(aId) {
  const a = state.summaries.find((s) => s.id === aId);
  const conv = a ? state.summaries.filter((s) => convKey(s) === convKey(a) && s.id !== aId).sort((x, y) => y.ts - x.ts) : [];
  const others = state.summaries.filter((s) => s.id !== aId && (!a || convKey(s) !== convKey(a)) && s.kind === "chat").sort((x, y) => y.ts - x.ts);
  const titles = new Map(conversations().map((c) => [c.key, c.title]));
  pickRequest({
    title: "Compare with…",
    groups: [
      { label: "In this conversation", items: conv.map((s) => ({ ...s, label: `#${state.summaries.filter((x) => convKey(x) === convKey(s) && x.ts <= s.ts).length} ${s.title ?? s.kind}` })) },
      { label: "Other conversations", items: others.map((s) => ({ ...s, label: titles.get(convKey(s)) ?? s.title ?? s.kind })) },
    ],
    onChoose: (bId) => {
      state.compare = { a: aId, b: bId };
      state.view = "compare";
      renderMain();
    },
  });
}

const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/** A curl command for a logged request. Credentials become shell variables you fill in. */
function curlFor(r) {
  const vars = { copilot: "COPILOT_TOKEN", claude: "ANTHROPIC_API_KEY" };
  const tokenVar = vars[r.harness] ?? "API_TOKEN";
  const lines = [`curl -N -X ${r.method} ${shq(r.upstream + r.path)}`];
  for (const [k, v] of Object.entries(r.reqHeaders ?? {})) {
    if (["host", "content-length", "accept-encoding", "connection", "transfer-encoding"].includes(k.toLowerCase())) continue;
    if (v.includes("[redacted]")) {
      const scheme = /^(\w+) \[redacted\]$/.exec(v)?.[1];
      lines.push(`-H "${k}: ${scheme ? `${scheme} ` : ""}$${tokenVar}"`);
    } else lines.push(`-H ${shq(`${k}: ${v}`)}`);
  }
  if (!r.reqBody) return lines.join(" \\\n  ");
  let tag = "BODY";
  while (r.reqBody.includes(tag)) tag += "_";
  return `${lines.join(" \\\n  ")} \\\n  --data-binary @- <<'${tag}'\n${r.reqBody}\n${tag}`;
}

function copyCurl(r) {
  const cmd = curlFor(r);
  const envVar = r.harness === "claude" ? "$ANTHROPIC_API_KEY" : r.harness === "copilot" ? "$COPILOT_TOKEN" : "$API_TOKEN";
  const showIt = () => {
    // Clipboard blocked (permissions, embedded browser): show the command to copy by hand.
    const area = h("textarea", { class: "curl-text", readonly: true, spellcheck: "false" });
    area.value = cmd;
    const dlg = h(
      "dialog",
      { class: "modal" },
      h("div", { class: "modal-head" }, h("strong", {}, "Copy as curl"), h("button", { type: "button", onclick: () => dlg.close() }, "Close")),
      h("p", { class: "muted" }, `The browser didn't allow copying, so select it here. Set ${envVar} before running it: tokens are never logged.`),
      area
    );
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    area.focus();
    area.select();
  };
  if (!navigator.clipboard?.writeText) return showIt();
  navigator.clipboard.writeText(cmd).then(() => toast(`Copied. Set ${envVar} before running it: tokens are never logged.`), showIt);
}

async function openReplay(r) {
  let auth = {};
  try {
    auth = (await api("/api/auth"))[r.harness] ?? {};
  } catch {
    auth = { unknown: true };
  }
  let body = r.reqBody;
  let parsed;
  try {
    parsed = JSON.parse(body);
    body = JSON.stringify(parsed, null, 2);
  } catch {
    parsed = undefined;
  }
  const dlg = h("dialog", { class: "modal replay" });
  const label = harnessLabel(r.harness);
  const model = h("input", { type: "text", value: parsed?.model ?? "", "aria-label": "Model", disabled: !parsed || parsed.model === undefined });
  const area = h("textarea", { class: "replay-body", spellcheck: "false", "aria-label": "Request body" }, body);
  const compare = h("input", { type: "checkbox", checked: true });
  const status = h("div", { class: "replay-status" });
  const send = h("button", { type: "button", class: "primary", disabled: !auth.available }, "Send");
  model.addEventListener("change", () => {
    try {
      const j = JSON.parse(area.value);
      j.model = model.value;
      area.value = JSON.stringify(j, null, 2);
    } catch {
      status.replaceChildren(h("span", { class: "err-text" }, "Fix the body's JSON before changing the model here."));
    }
  });
  send.addEventListener("click", async () => {
    send.disabled = true;
    status.replaceChildren(h("span", { class: "badge live" }, "sending"), " The answer streams into the log as it arrives…");
    let out;
    try {
      const res = await fetch("/api/replay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: r.id, body: area.value === body ? undefined : area.value }) });
      out = await res.json();
      if (!res.ok) throw new Error(out.error ?? `${res.status}`);
    } catch (e) {
      status.replaceChildren(h("span", { class: "err-text" }, e.message));
      send.disabled = false;
      return;
    }
    dlg.close();
    if (out.message) toast(out.message);
    if (!out.id) return;
    await loadList();
    if (compare.checked) {
      state.compare = { a: r.id, b: out.id };
      state.view = "compare";
      renderMain();
    } else openRequest(out.id);
  });
  dlg.append(
    h("div", { class: "modal-head" }, h("strong", {}, "Replay this request"), h("button", { type: "button", onclick: () => dlg.close() }, "Cancel")),
    h(
      "p",
      { class: "replay-note" },
      `Sends this request again to ${r.upstream}, as ${label} would. It uses your ${label} quota, and the new request and answer are logged like any other.`
    ),
    h(
      "div",
      { class: auth.available ? "notice" : "notice warn" },
      auth.available
        ? `Uses the ${label} token from its latest request (${ago(auth.at)}), kept in memory only. If it has expired, send a message in ${label} and try again.`
        : `No live ${label} token yet. Send any message in ${label} so the logger sees one, then try again. Tokens are kept in memory only and never saved.`
    ),
    h("label", { class: "f-row" }, h("span", {}, "Model"), model),
    h("details", { class: "inner" }, h("summary", {}, "Edit the request body"), area),
    h("label", { class: "f-check" }, compare, " Compare with the original when it finishes"),
    status,
    h("div", { class: "modal-foot" }, send)
  );
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

async function deleteConversation(conv) {
  if (!confirm(`Delete “${conv.title}” (${conv.items.length} request${conv.items.length === 1 ? "" : "s"}) from the log? This can't be undone.`)) return;
  try {
    const out = await api(`/api/conversations/${encodeURIComponent(conv.key)}`, { method: "DELETE" });
    toast(`Deleted ${out.deleted} request${out.deleted === 1 ? "" : "s"}.`);
  } catch (e) {
    toast(`Couldn't delete: ${e.message}`);
  }
}

function ago(ts) {
  const sec = Math.round((Date.now() - ts) / 1000);
  return sec < 60 ? "just now" : sec < 3600 ? `${Math.round(sec / 60)} min ago` : `${Math.round(sec / 3600)} h ago`;
}

let toastTimer;
function toast(text) {
  let el = document.querySelector(".toast");
  if (!el) el = document.body.appendChild(h("div", { class: "toast", role: "status" }));
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 5000);
}

function trimList(changes) {
  const names = [...new Set(changes.map((c) => c.what))];
  return names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");
}

function renderSecrets(list) {
  return h(
    "div",
    { class: "notice warn secrets" },
    h("div", { class: "secrets-title" }, h("span", { "aria-hidden": "true" }, "⚠ "), `${list.length} possible secret${list.length === 1 ? " was" : "s were"} sent to the model`),
    h(
      "table",
      { class: "secrets-table" },
      h("tbody", {}, list.map((f) => h("tr", {}, h("td", {}, f.type), h("td", { class: "mono" }, f.masked), h("td", { class: "muted" }, f.where))))
    ),
    h("div", { class: "muted" }, "Masked in this list; the raw request in your local log still contains them. If any are real, they left your machine with this request: consider rotating them.")
  );
}

/** Text with a Rendered (Markdown) / Raw switch and a Copy button. */
function mdView(text, rendered = true) {
  let mode = rendered;
  const body = h("div", { class: "mdv-body" });
  const btnR = h("button", { type: "button", onclick: () => { mode = true; draw(); } }, "Rendered");
  const btnS = h("button", { type: "button", onclick: () => { mode = false; draw(); } }, "Raw");
  const copy = h("button", { type: "button", onclick: () => navigator.clipboard.writeText(text).then(() => (copy.textContent = "Copied")) }, "Copy");
  const draw = () => {
    body.replaceChildren(mode ? renderMarkdown(text) : h("pre", { class: "block" }, text));
    btnR.classList.toggle("on", mode);
    btnS.classList.toggle("on", !mode);
  };
  draw();
  return h("div", { class: "mdv" }, h("div", { class: "mdv-bar" }, h("span", { class: "seg" }, btnR, btnS), copy), body);
}

function codeBlock(text, tall = false) {
  const pre = h("pre", { class: tall ? "block tall" : "block" }, text);
  const copy = h("button", { type: "button", class: "copy", onclick: () => navigator.clipboard.writeText(text).then(() => (copy.textContent = "Copied")) }, "Copy");
  return h("div", {}, copy, pre);
}

function renderContextBar(ex) {
  const total = Object.values(ex.breakdown).reduce((s, v) => s + v.tokens, 0);
  const u = ex.usage ?? {};
  return h(
    "div",
    { class: "ctx" },
    h(
      "div",
      { class: "ctx-top" },
      h("span", {}, h("strong", {}, `${fmtTok(u.input ?? total)} tokens in`), ex.tokensEstimated ? h("span", { class: "muted" }, " (estimated)") : null),
      h(
        "span",
        { class: "muted" },
        [u.cached ? `${fmtTok(u.cached)} cached` : null, u.output != null ? `${fmtTok(u.output)} out` : null, u.reasoning ? `${fmtTok(u.reasoning)} reasoning` : null]
          .filter(Boolean)
          .join(" · ")
      )
    ),
    h(
      "div",
      { class: "bar" },
      CATS.map(([k, label]) => {
        const t = ex.breakdown[k].tokens;
        return t > 0 ? h("div", { title: `${label}: ${fmtTok(t)}`, style: { width: `${(t / (total || 1)) * 100}%`, background: `var(--c-${k})` } }) : null;
      })
    ),
    h(
      "div",
      { class: "legend" },
      CATS.filter(([k]) => ex.breakdown[k].tokens > 0).map(([k, label]) =>
        h("span", { style: { "--sw": `var(--c-${k})` } }, `${label} ${fmtTok(ex.breakdown[k].tokens)}`)
      )
    )
  );
}

function section(title, right, color, open, ...content) {
  return h(
    "details",
    { class: "sec", open },
    h(
      "summary",
      {},
      h("span", { class: "lhs" }, color && h("span", { class: "swatch", style: { background: `var(--c-${color})` } }), title),
      h("span", { class: "rhs" }, right)
    ),
    h("div", { class: "sec-body" }, content)
  );
}

function renderPart(p, role) {
  if (p.type === "toolCall") {
    return h("div", { class: "part" }, h("div", { class: "part-label" }, `tool call → ${p.name}${p.callId ? `  (${p.callId})` : ""}`), h("pre", { class: "block" }, prettyJson(p.args ?? "")));
  }
  if (p.type === "toolResult") {
    return h(
      "details",
      { class: "inner part" },
      h("summary", {}, `tool result${p.callId ? ` (${p.callId})` : ""} · ~${fmtTok(estTok(p.text))} tok`),
      h("pre", { class: "block" }, p.text ?? "")
    );
  }
  if (p.type === "reasoning") {
    return h("details", { class: "inner part" }, h("summary", {}, `reasoning · ~${fmtTok(estTok(p.text))} tok`), h("pre", { class: "block" }, p.text ?? ""));
  }
  if (p.tag) {
    return h(
      "details",
      { class: "inner part", open: p.category === "user" },
      h("summary", {}, `<${p.tag}> · ~${fmtTok(estTok(p.text))} tok${p.category === "attachments" ? " · attached by Copilot" : ""}`),
      h("pre", { class: "block" }, p.text ?? "")
    );
  }
  if (p.type === "text" && (role === "assistant" || role === "user")) return h("div", { class: "part" }, mdView(p.text ?? "", true));
  return h("div", { class: "part" }, h("pre", { class: "block" }, p.text ?? ""));
}

function renderMessage(m, isNew) {
  return h("div", { class: `msg role-${m.role}${isNew ? " new" : ""}` }, h("div", { class: "role" }, m.role), m.parts.map((p) => renderPart(p, m.role)));
}

function renderParsed(ex) {
  const sysText = ex.system.map((p) => p.text).join("\n\n");
  const lastUser = (() => {
    for (let i = ex.messages.length - 1; i >= 0; i--) if (ex.messages[i].parts.some((p) => p.category === "user")) return i;
    return -1;
  })();
  const out = [];

  out.push(section("System prompt", `${fmtTok(ex.breakdown.system.tokens)} tok · ${ex.system.length} part(s)`, "system", false, sysText ? mdView(sysText, false) : h("div", { class: "muted" }, "(none)")));

  out.push(
    section(
      `Tools (${ex.tools.length})`,
      `${fmtTok(ex.breakdown.tools.tokens)} tok`,
      "tools",
      false,
      ex.tools.length
        ? ex.tools.map((t) =>
            h(
              "div",
              { class: "tool-row" },
              h("div", { class: "name" }, t.name),
              t.description && h("div", { class: "desc" }, t.description),
              t.schema && h("details", { class: "inner" }, h("summary", {}, "parameters"), h("pre", { class: "block" }, JSON.stringify(t.schema, null, 2)))
            )
          )
        : h("div", { class: "muted" }, "No tools sent.")
    )
  );

  const msgTok = ["attachments", "history", "toolResults", "user"].reduce((s, k) => s + ex.breakdown[k].tokens, 0);
  out.push(
    section(
      `Messages (${ex.messages.length})`,
      `${fmtTok(msgTok)} tok`,
      "user",
      true,
      ex.messages.length ? ex.messages.map((m, i) => renderMessage(m, i >= lastUser && lastUser >= 0)) : h("div", { class: "muted" }, "No messages.")
    )
  );

  const resp = ex.response;
  if (resp) {
    out.push(
      section(
        "Response",
        `${ex.usage?.output != null ? `${fmtTok(ex.usage.output)} tok · ` : ""}${resp.finishReason ?? ""}`,
        null,
        true,
        resp.reasoning && h("details", { class: "inner" }, h("summary", {}, "reasoning"), mdView(resp.reasoning, true)),
        resp.text ? mdView(resp.text, true) : !resp.toolCalls.length && h("div", { class: "muted" }, "(no text)"),
        resp.toolCalls.map((c) => h("div", { class: "part" }, h("div", { class: "part-label" }, `tool call → ${c.name}`), h("pre", { class: "block" }, prettyJson(c.args ?? ""))))
      )
    );
  }

  const params = Object.entries(ex.params ?? {});
  out.push(
    section(
      "Request settings",
      ex.api,
      null,
      false,
      h("dl", { class: "kv" }, params.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, typeof v === "string" ? v : JSON.stringify(v))]))
    )
  );
  return out;
}

function msgSig(m) {
  return m.role + "\u0000" + m.parts.map((p) => `${p.type}:${p.name ?? ""}:${p.text ?? ""}:${p.args ?? ""}`).join("\u0001");
}

function renderDiff(ex, prevEx) {
  if (!prevEx) return [h("div", { class: "notice" }, "This is the first request in the conversation, so everything in the Context tab is new.")];
  const a = prevEx.messages.map(msgSig);
  const b = ex.messages.map(msgSig);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  const dropped = a.length - same;
  const added = ex.messages.slice(same);

  const sysChanged = prevEx.system.map((p) => p.text).join("\n") !== ex.system.map((p) => p.text).join("\n");
  const prevTools = new Set(prevEx.tools.map((t) => t.name));
  const curTools = new Set(ex.tools.map((t) => t.name));
  const toolsAdded = [...curTools].filter((t) => !prevTools.has(t));
  const toolsRemoved = [...prevTools].filter((t) => !curTools.has(t));
  const dIn = (ex.usage?.input ?? 0) - (prevEx.usage?.input ?? 0);

  const summary = [
    `${same} message(s) carried over unchanged, ${added.length} new or changed.`,
    dropped > 0 ? `${dropped} message(s) from the previous request were changed or dropped (Copilot re-renders or summarises older turns).` : null,
    sysChanged ? "The system prompt changed." : "System prompt unchanged.",
    toolsAdded.length ? `Tools added: ${toolsAdded.join(", ")}.` : null,
    toolsRemoved.length ? `Tools removed: ${toolsRemoved.join(", ")}.` : null,
    ex.usage?.input && prevEx.usage?.input ? `Input tokens ${dIn >= 0 ? "+" : ""}${fmtTok(dIn)} vs the previous request.` : null,
  ].filter(Boolean);

  return [
    h("div", { class: "notice" }, summary.map((s) => h("div", {}, s))),
    added.length ? section(`New or changed messages (${added.length})`, "", "user", true, added.map((m) => renderMessage(m, false))) : null,
    sysChanged ? section("System prompt now", "", "system", false, codeBlock(ex.system.map((p) => p.text).join("\n\n"))) : null,
  ];
}

// ---------- headers ----------

const HEADER_INFO = {
  "openai-intent": "What kind of request Copilot says this is",
  "x-interaction-type": "Your turn (conversation-user) or a background call (conversation-background)",
  "x-initiator": "Who started it: you (user) or the agent (agent)",
  "x-interaction-id": "Groups the requests of one chat turn",
  "x-agent-task-id": "Id of the agent task this request belongs to",
  "x-request-id": "Unique id of this request",
  "x-github-api-version": "Copilot API version the client speaks",
  "copilot-integration-id": "Which Copilot client this is",
  "copilot-harness-id": "Agent harness that built the prompt",
  "copilot-harness-version": "Version of that harness",
  "editor-version": "Editor and version",
  "editor-plugin-version": "Copilot extension version",
  "x-client-session-id": "Your editor session",
  "x-client-machine-id": "Anonymous id of this machine",
  "x-github-repository-nwo": "Repository the chat is about (owner/name)",
  "x-github-repository-host": "Host of that repository",
  "x-copilot-client-exp-assignment-context": "Experiments (A/B flags) this client is enrolled in",
  "x-copilot-api-exp-assignment-context": "Experiments the API applied to this request",
  "x-stainless-helper-method": "SDK helper used (stream or not)",
  authorization: "Your Copilot token (never stored)",
  "user-agent": "Client software and version",
  "content-type": "Format of the body",
  "content-length": "Body size in bytes",
  accept: "Formats the client accepts",
  "accept-encoding": "Compression the client accepts",
  host: "Server the request was addressed to",
  "x-github-request-id": "GitHub's id for this request (useful for support)",
  "x-copilot-service-request-id": "Copilot service's id for this request",
  "x-github-edge-region": "GitHub edge region that served it",
  "x-github-backend": "GitHub backend that served it",
  "copilot-edits-session": "Edit session id for this response",
  "x-github-copilot-request-te": "Server-side flag for this request",
  date: "When the server answered",
  server: "Server software",
  "cache-control": "Caching rules",
  "strict-transport-security": "HTTPS-only policy",
  "content-security-policy": "Content security policy",
  "transfer-encoding": "How the body was streamed",
  "anthropic-version": "Anthropic API version",
  "anthropic-beta": "Beta features this request turns on",
  "x-app": "Which Anthropic client sent it",
  "x-api-key": "Your Anthropic API key (never stored)",
  "x-claude-code-session-id": "Your Claude Code session",
  "request-id": "Anthropic's id for this request (useful for support)",
  "anthropic-organization-id": "Organization the request was billed to",
};

function headerGroup(name, value) {
  const n = name.toLowerCase();
  if (value.includes("[redacted]")) return "auth";
  if (n.startsWith("x-quota-snapshot-")) return "quota";
  if (/^(x-|copilot-|openai-|editor-|vscode-|anthropic-)/.test(n)) return "copilot";
  return "http";
}

function parseQuota(value) {
  const q = Object.fromEntries(new URLSearchParams(value));
  const num = (k) => (q[k] === undefined ? undefined : Number(q[k]));
  return { entitlement: num("ent"), used: num("crUsed"), remainingPct: num("rem"), overage: num("ov"), resets: q.rst ? new Date(q.rst) : undefined };
}

function quotaTile(name, value) {
  const q = parseQuota(value);
  const label = name.replace("x-quota-snapshot-", "").replace(/_/g, " ");
  const unlimited = q.entitlement === -1;
  const pctLeft = Math.max(0, Math.min(100, q.remainingPct ?? 0));
  return h(
    "div",
    { class: "quota" },
    h("div", { class: "quota-top" }, h("span", { class: "quota-name" }, label), h("span", { class: "muted" }, unlimited ? "Unlimited" : q.entitlement === 0 ? "Not included" : `${pctLeft.toFixed(1)}% left`)),
    !unlimited && q.entitlement > 0 && h("div", { class: "quota-bar" }, h("div", { style: { width: `${pctLeft}%` } })),
    h(
      "div",
      { class: "quota-sub muted" },
      [
        !unlimited && q.entitlement > 0 ? `${q.used ?? 0} of ${q.entitlement} used` : null,
        q.overage ? `${q.overage} over` : null,
        q.resets && !isNaN(q.resets) ? `resets ${q.resets.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` : null,
      ]
        .filter(Boolean)
        .join(" · ")
    )
  );
}

function glanceTile(label, value, title) {
  if (!value) return null;
  return h("div", { class: "glance-tile", title: title ?? value }, h("div", { class: "glance-label" }, label), h("div", { class: "glance-value" }, value));
}

function headerValue(name, value) {
  const LONG = 140;
  const isList = value.length > LONG && (value.match(/;/g) ?? []).length > 5;
  if (value.includes("[redacted]")) return h("span", { class: "redacted" }, value.replace("[redacted]", "").trim(), h("span", { class: "badge" }, "redacted"));
  if (value.length <= LONG) return h("span", {}, value);
  const box = h("span", {});
  let open = false;
  const toggle = h("button", { type: "button", class: "linkish" }, "");
  const draw = () => {
    toggle.textContent = open ? "Show less" : `Show all (${isList ? `${value.split(";").filter(Boolean).length} items` : `${value.length} chars`})`;
    box.replaceChildren(
      open
        ? isList
          ? h("span", { class: "chips" }, value.split(";").filter(Boolean).map((v) => h("span", { class: "chip" }, v)))
          : h("span", {}, value)
        : h("span", {}, value.slice(0, LONG) + "…"),
      " ",
      toggle
    );
  };
  toggle.addEventListener("click", () => {
    open = !open;
    draw();
  });
  draw();
  return box;
}

function headerTable(title, headers, filter, harness) {
  const entries = Object.entries(headers ?? {}).filter(([k, v]) => !filter || k.toLowerCase().includes(filter) || String(v).toLowerCase().includes(filter));
  const groups = [
    ["copilot", harnessLabel(harness)],
    ["auth", "Authentication"],
    ["http", "Standard HTTP"],
  ];
  const copy = h(
    "button",
    {
      type: "button",
      onclick: (e) => {
        e.preventDefault();
        navigator.clipboard.writeText(JSON.stringify(headers, null, 2)).then(() => (copy.textContent = "Copied"));
      },
    },
    "Copy as JSON"
  );
  const body = groups.flatMap(([g, label]) => {
    const rows = entries.filter(([k, v]) => headerGroup(k, v) === g).sort(([a], [b]) => a.localeCompare(b));
    if (!rows.length) return [];
    return [
      h("tr", { class: "hdr-group" }, h("td", { colspan: "2" }, label, h("span", { class: "muted" }, ` ${rows.length}`))),
      ...rows.map(([k, v]) =>
        h(
          "tr",
          {},
          h("td", { class: "hdr-name" }, h("div", {}, k), HEADER_INFO[k.toLowerCase()] && h("div", { class: "hdr-desc" }, HEADER_INFO[k.toLowerCase()])),
          h("td", { class: "hdr-value" }, headerValue(k, String(v)))
        )
      ),
    ];
  });
  const count = Object.keys(headers ?? {}).length;
  return section(
    title,
    filter ? `${entries.length} of ${count}` : `${count} headers`,
    null,
    true,
    h("div", { class: "hdr-actions" }, copy),
    body.length ? h("table", { class: "hdr-table" }, h("tbody", {}, body)) : h("div", { class: "muted" }, "No headers match.")
  );
}

let headerFilter = "";

function renderHeaders(r) {
  const q = r.reqHeaders ?? {};
  const s = r.resHeaders ?? {};
  const client = [q["copilot-harness-id"] ?? q["copilot-integration-id"], q["copilot-harness-version"]].filter(Boolean).join(" ") || q["user-agent"];
  const turn = r.harness === "claude" ? (r.intent === "background" ? "Background call" : "Your turn") : q["x-interaction-type"] === "conversation-user" ? "Your turn" : q["x-interaction-type"] === "conversation-background" ? "Background call" : intentLabel(q["x-interaction-type"] ?? q["openai-intent"]);
  const quotas = Object.entries(s).filter(([k]) => k.startsWith("x-quota-snapshot-"));
  const repo = q["x-github-repository-nwo"] && q["x-github-repository-nwo"] !== "__no_repository__" ? q["x-github-repository-nwo"] : undefined;

  const glance = h(
    "div",
    { class: "sec glance" },
    h(
      "div",
      { class: "glance-grid" },
      glanceTile("Request", turn),
      glanceTile("Started by", q["x-initiator"]),
      glanceTile("Client", client),
      glanceTile("Editor", q["editor-version"]),
      glanceTile("API version", q["x-github-api-version"] ?? q["anthropic-version"]),
      glanceTile("Beta features", q["anthropic-beta"]),
      glanceTile("Repository", repo),
      glanceTile("Status", r.status ? String(r.status) : "No response"),
      glanceTile("Response type", s["content-type"]?.split(";")[0]),
      glanceTile("Served from", [s["x-github-edge-region"], s["server"]].filter(Boolean).join(" · ")),
      glanceTile("GitHub request id", s["x-github-request-id"]),
      glanceTile("Request id", s["request-id"])
    ),
    quotas.length ? h("div", { class: "glance-label quota-title" }, "Your Copilot quota (from this response)") : null,
    quotas.length ? h("div", { class: "quota-grid" }, quotas.sort(([a], [b]) => (a.includes("premium") ? -1 : b.includes("premium") ? 1 : a.localeCompare(b))).map(([k, v]) => quotaTile(k, v))) : null
  );

  const filterInput = h("input", { type: "search", class: "hdr-filter", placeholder: "Filter headers", value: headerFilter, "aria-label": "Filter headers" });
  const tables = h("div");
  const drawTables = () => {
    const f = headerFilter.trim().toLowerCase();
    const resOnly = Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith("x-quota-snapshot-")));
    tables.replaceChildren(
      headerTable("Request headers", q, f, r.harness),
      headerTable("Response headers", resOnly, f, r.harness),
      section(
        "Routing",
        "",
        null,
        false,
        h("dl", { class: "kv" }, Object.entries({ upstream: r.upstream, path: r.path, id: r.id, conversation: r.conversation ?? "", interaction: r.interaction ?? "" }).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))
      )
    );
  };
  filterInput.addEventListener("input", () => {
    headerFilter = filterInput.value;
    drawTables();
  });
  drawTables();
  return [glance, h("div", { class: "hdr-toolbar" }, filterInput), tables];
}

// ---------- controls ----------

function setPaused(p) {
  state.paused = p;
  const pill = $("capture");
  pill.textContent = p ? "Paused" : "Capturing";
  pill.className = `pill ${p ? "pill-paused" : "pill-live"}`;
  $("pause").textContent = p ? "Resume" : "Pause";
}

$("pause").addEventListener("click", async () => {
  const r = await api("/api/pause", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paused: !state.paused }) });
  setPaused(r.paused);
});

$("clear").addEventListener("click", async () => {
  if (!confirm("Delete all logged requests? This can't be undone.")) return;
  await api("/api/requests", { method: "DELETE" });
});

const PAGES = ["convs", "usage", "tools", "prompts", "advisor"];

/** Tools and Prompts are per harness: with "All harnesses" picked, use the one with the newest request. */
function pageHarness() {
  return state.summaries.find((s) => s.kind === "chat")?.harness ?? state.harnesses[0]?.id ?? "copilot";
}

function setHarness(id) {
  state.harness = id;
  $("harness").value = id;
  state.selectedConv = null;
  showPage(state.page);
}

function showPage(page) {
  state.page = page;
  document.body.classList.toggle("page-full", page !== "convs");
  for (const p of PAGES) $(`nav-${p}`).classList.toggle("on", p === page);
  if (page === "convs") renderSidebar();
  if (page === "convs" && !state.selectedConv) {
    const first = conversations()[0];
    if (first) return selectConv(first.key);
  }
  renderMain();
}
$("nav-convs").addEventListener("click", () => showPage("convs"));
$("nav-usage").addEventListener("click", () => showPage("usage"));
$("nav-tools").addEventListener("click", () => showPage("tools"));
$("nav-prompts").addEventListener("click", () => showPage("prompts"));
$("nav-advisor").addEventListener("click", () => showPage("advisor"));

$("harness").addEventListener("change", (e) => {
  state.harness = e.target.value;
  state.selectedConv = null;
  showPage(state.page);
});

$("show-bg").addEventListener("change", (e) => {
  state.showBackground = e.target.checked;
  renderSidebar();
  renderMain();
});

let searchTimer;
$("search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = e.target.value.trim();
    state.selectedConv = null;
    loadList();
  }, 250);
});

$("export-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  $("export-menu").hidden = !$("export-menu").hidden;
});
document.addEventListener("click", () => ($("export-menu").hidden = true));
for (const [id, fmt] of [["export-conv-json", "json"], ["export-conv-md", "md"]]) {
  $(id).addEventListener("click", (e) => {
    if (!state.selectedConv || state.selectedConv.startsWith("other:")) {
      e.preventDefault();
      alert("Select a conversation first.");
      return;
    }
    e.currentTarget.href = `/api/export?format=${fmt}&conversation=${encodeURIComponent(state.selectedConv)}`;
  });
}

document.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement) {
    if (e.key === "Escape") e.target.blur();
    return;
  }
  if (e.key === "/") {
    e.preventDefault();
    $("search").focus();
    return;
  }
  if (state.page !== "convs" || e.metaKey || e.ctrlKey || e.altKey) return;
  const conv = conversations().find((c) => c.key === state.selectedConv);
  if (!conv) return;
  const i = conv.items.findIndex((s) => s.id === state.selectedId);
  if (e.key === "j" || e.key === "ArrowRight") {
    if (i < conv.items.length - 1) { state.selectedId = conv.items[i + 1].id; renderMain(); }
  } else if (e.key === "k" || e.key === "ArrowLeft") {
    if (i > 0) { state.selectedId = conv.items[i - 1].id; renderMain(); }
  } else if (e.key === "J" || e.key === "K") {
    const list = conversations();
    const ci = list.findIndex((c) => c.key === state.selectedConv);
    const next = list[ci + (e.key === "J" ? 1 : -1)];
    if (next) selectConv(next.key);
  }
});

// ---------- live updates ----------

function connectEvents() {
  const es = new EventSource("/api/events");
  const onSummary = (s) => {
    if (state.search) return; // keep search results stable; new requests appear when the search is cleared
    // A finished request replaces its streaming placeholder in place.
    const existing = state.summaries.findIndex((x) => x.id === s.id);
    if (existing >= 0) {
      const wasLive = state.summaries[existing].live;
      state.summaries[existing] = s;
      if (wasLive && !s.live) state.live.delete(s.id);
      if (state.page !== "convs") return;
      renderSidebar();
      if (state.selectedId === s.id || conversations().find((c) => c.key === state.selectedConv)?.items.some((i) => i.id === s.id)) renderMain();
      return;
    }
    state.summaries.unshift(s);
    if (state.page !== "convs") return;
    const key = convKey(s);
    const visible = state.showBackground || !isBackground(s);
    // Follow the conversation you're looking at; start following if nothing is selected.
    const following = state.selectedConv === key;
    if (visible && (!state.selectedConv || following)) {
      const conv = conversations().find((c) => c.key === key);
      const wasOnLast = following && conv && conv.items[conv.items.length - 2]?.id === state.selectedId;
      state.selectedConv = key;
      if (!following || wasOnLast) state.selectedId = s.id;
    }
    renderSidebar(visible ? key : undefined);
    if (following || state.selectedConv === key) renderMain();
  };
  es.addEventListener("request", (e) => onSummary(JSON.parse(e.data)));
  es.addEventListener("live-start", (e) => {
    const s = JSON.parse(e.data);
    state.live.set(s.id, { text: "", reasoning: "", tools: [] });
    onSummary(s);
  });
  es.addEventListener("live-delta", (e) => applyLiveDelta(JSON.parse(e.data)));
  es.addEventListener("trim", (e) => {
    state.trim = { ...state.trim, ...JSON.parse(e.data) };
    renderTrimSwitch();
  });
  es.addEventListener("reload", async (e) => {
    const info = JSON.parse(e.data);
    state.cache.clear();
    state.selectedConv = null;
    await loadList();
    if (state.page !== "convs") renderMain();
    if (info.reason === "retention" && info.deleted) toast(`Removed ${info.deleted} old request${info.deleted === 1 ? "" : "s"} (storage settings).`);
  });
  es.addEventListener("status", (e) => setPaused(JSON.parse(e.data).paused));
  es.addEventListener("cleared", () => {
    state.summaries = [];
    state.cache.clear();
    state.live.clear();
    state.selectedConv = null;
    renderSidebar();
    $("main").replaceChildren(emptyEl);
  });
}

(async () => {
  await loadStatus();
  await loadList();
  await loadTrim();
  connectEvents();
  // Keep the "is the Chat panel routed?" hint current while the page is empty.
  setInterval(async () => {
    if (!emptyEl.isConnected || emptyEl.hidden) return;
    await loadStatus().catch(() => {});
    renderEmpty();
  }, 5000);
})();
