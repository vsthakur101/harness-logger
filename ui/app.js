// harness-logger dashboard. Plain JS, no build step. All logged content is rendered with
// textContent (never innerHTML), because prompts contain arbitrary code and markup.

import { renderMarkdown } from "./markdown.js";
import { h, CATS, fmtTok, fmtTime, fmtMs, intentLabel } from "./dom.js";
import { contextGrowth, turnTimeline } from "./charts.js";
import { renderUsage } from "./usage.js";
import { rawJsonPanel, rawResponsePanel } from "./rawview.js";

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
  secretsOnly: false,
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
  const q = state.search ? `?search=${encodeURIComponent(state.search)}` : "";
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

const harnessLabel = (id) => state.harnesses.find((x) => x.id === id)?.label ?? id;

function conversations() {
  const map = new Map();
  for (const s of state.summaries) {
    if (!state.showBackground && isBackground(s)) continue;
    if (state.harness && s.harness !== state.harness) continue;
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
  return list.filter((c) => !state.secretsOnly || c.secrets > 0).sort((a, b) => b.last.ts - a.last.ts);
}

// ---------- sidebar ----------

function renderSidebar(flashKey) {
  const list = conversations();
  $("conv-count").replaceChildren(
    state.secretsOnly ? h("button", { type: "button", class: "chip-btn", title: "Show all conversations", onclick: () => { state.secretsOnly = false; renderSidebar(); renderMain(); } }, "Only with secrets ×") : list.length ? String(list.length) : ""
  );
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
  } else if (state.search) {
    title.textContent = "No matches";
    status.replaceChildren("Nothing logged matches your search.");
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
    renderUsage(main, { harnesses: state.harnesses, harness: state.harness, onOpenSecrets: () => { state.secretsOnly = true; state.selectedConv = null; showPage("convs"); } });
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
  const header = (extra) => h("div", { class: "conv-header" }, h("div", { class: "conv-title-row" }, h("h1", {}, conv.title), views), extra);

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
      r.ttfbMs != null && h("span", { title: "Time to first byte" }, `first byte ${fmtMs(r.ttfbMs)}`)
    )
  );

  const notices = [];
  if (r.error) notices.push(h("div", { class: "notice err" }, r.error));
  if (ex?.response?.error) notices.push(h("div", { class: "notice err" }, ex.response.error));
  if (r.parseError) notices.push(h("div", { class: "notice" }, `Couldn't fully parse this request (${r.parseError}). The raw views still show everything.`));
  if (r.reqBodyTruncated || r.resBodyTruncated) notices.push(h("div", { class: "notice" }, "Very large body: only the first 25 MB was logged."));
  if (r.secrets?.length) notices.push(renderSecrets(r.secrets));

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

  return h("div", {}, head, notices, ex ? renderContextBar(ex) : null, tabBar, body);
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

function showPage(page) {
  state.page = page;
  document.body.classList.toggle("page-usage", page === "usage");
  $("nav-convs").classList.toggle("on", page === "convs");
  $("nav-usage").classList.toggle("on", page === "usage");
  if (page === "convs") renderSidebar();
  if (page === "convs" && !state.selectedConv) {
    const first = conversations()[0];
    if (first) return selectConv(first.key);
  }
  renderMain();
}
$("nav-convs").addEventListener("click", () => showPage("convs"));
$("nav-usage").addEventListener("click", () => showPage("usage"));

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
  connectEvents();
  // Keep the "is the Chat panel routed?" hint current while the page is empty.
  setInterval(async () => {
    if (!emptyEl.isConnected || emptyEl.hidden) return;
    await loadStatus().catch(() => {});
    renderEmpty();
  }, 5000);
})();
