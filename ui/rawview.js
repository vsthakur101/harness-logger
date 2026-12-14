// Readable views of raw request and response bodies: a foldable JSON tree, colour-coded
// JSON text, and streamed (Server-Sent Events) responses split into events.
// Everything is built with textContent; bodies are never parsed as HTML.

import { h } from "./dom.js";

const LONG_STRING = 400;
const HIGHLIGHT_LIMIT = 600_000; // characters; above this the text view is shown without colours

export function fmtBytes(n) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

function tryJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

// ---------- JSON tree ----------

function scalar(v) {
  if (v === null) return h("span", { class: "j-lit" }, "null");
  if (typeof v === "boolean") return h("span", { class: "j-lit" }, String(v));
  if (typeof v === "number") return h("span", { class: "j-num" }, String(v));
  return stringNode(v);
}

/** A string shown with its real line breaks; long ones fold behind "Show all". */
function stringNode(s) {
  const wrap = h("span", { class: "j-str" });
  const draw = (full) => {
    const shown = full || s.length <= LONG_STRING ? s : s.slice(0, LONG_STRING);
    wrap.replaceChildren(`"${shown}${shown.length < s.length ? "…" : ""}"`);
    if (s.length > LONG_STRING) {
      wrap.append(h("button", { type: "button", class: "j-more", onclick: (e) => { e.stopPropagation(); draw(!full); } }, full ? "show less" : `show all (${s.length.toLocaleString()} chars)`));
    }
  };
  draw(false);
  return wrap;
}

/** One-line preview of a collapsed object or array, like browser dev tools. */
function preview(v) {
  if (Array.isArray(v)) {
    const kinds = [...new Set(v.map((x) => (x && typeof x === "object" ? (Array.isArray(x) ? "array" : x.role ?? x.type ?? "object") : typeof x)))];
    return `${v.length} item${v.length === 1 ? "" : "s"}${v.length && kinds.length <= 3 ? ` · ${kinds.join(", ")}` : ""}`;
  }
  const keys = Object.keys(v);
  const prims = keys
    .filter((k) => v[k] === null || typeof v[k] !== "object")
    .slice(0, 3)
    .map((k) => {
      const x = v[k];
      const s = typeof x === "string" ? `"${x.length > 40 ? x.slice(0, 40) + "…" : x}"` : String(x);
      return `${k}: ${s.replace(/\s+/g, " ")}`;
    });
  return prims.length ? `${prims.join(", ")}${keys.length > prims.length ? ", …" : ""}` : `${keys.length} key${keys.length === 1 ? "" : "s"}`;
}

/**
 * A foldable tree. Children are only built when a node is opened, so multi-megabyte
 * requests stay fast. `expandDepth` levels start open.
 */
export function jsonTree(value, { expandDepth = 2 } = {}) {
  const root = h("div", { class: "jtree" });
  const nodes = [];

  const build = (key, v, depth, path, last) => {
    const comma = last ? "" : ",";
    const keyEl = key === undefined ? null : h("span", { class: "j-key", title: path }, typeof key === "number" ? `${key}` : `"${key}"`, h("span", { class: "j-p" }, ": "));
    if (v === null || typeof v !== "object") return h("div", { class: "j-row" }, keyEl, scalar(v), h("span", { class: "j-p" }, comma));

    const isArr = Array.isArray(v);
    const entries = isArr ? v.map((x, i) => [i, x]) : Object.entries(v);
    const [open, close] = isArr ? ["[", "]"] : ["{", "}"];
    if (!entries.length) return h("div", { class: "j-row" }, keyEl, h("span", { class: "j-p" }, `${open}${close}${comma}`));

    const node = h("div", { class: "j-node" });
    const kids = h("div", { class: "j-kids" });
    const head = h("div", { class: "j-row j-head" }, h("span", { class: "j-tog", "aria-hidden": "true" }), keyEl, h("span", { class: "j-p" }, open), h("span", { class: "j-prev" }, preview(v)), h("span", { class: "j-p j-closed" }, `${close}${comma}`));
    const tail = h("div", { class: "j-row j-tail" }, h("span", { class: "j-p" }, `${close}${comma}`));
    let built = false;
    const state = {
      set(openIt) {
        if (openIt && !built) {
          built = true;
          kids.append(...entries.map(([k, x], i) => build(k, x, depth + 1, isArr ? `${path}[${k}]` : `${path}.${k}`, i === entries.length - 1)));
        }
        node.classList.toggle("open", openIt);
      },
      depth,
    };
    nodes.push(state);
    head.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      state.set(!node.classList.contains("open"));
    });
    node.append(head, kids, tail);
    state.set(depth < expandDepth);
    return node;
  };

  root.append(build(undefined, value, 0, "$", true));
  return {
    el: root,
    expandAll() {
      // Opening builds new nodes, so keep going until nothing is left closed (capped for huge bodies).
      for (let pass = 0; pass < 40; pass++) {
        const closed = nodes.filter((n) => !n.opened);
        if (!closed.length) break;
        for (const n of closed) {
          n.set(true);
          n.opened = true;
        }
      }
    },
    collapseAll() {
      for (const n of nodes) {
        n.set(n.depth < 1);
        n.opened = n.depth < 1;
      }
    },
  };
}

// ---------- highlighted text ----------

/** Pretty-printed JSON with colours for keys, strings, numbers and literals. */
export function jsonText(text) {
  const pre = h("pre", { class: "block tall jtext" });
  if (text.length > HIGHLIGHT_LIMIT) {
    pre.textContent = text;
    return pre;
  }
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;
  let last = 0;
  let m;
  const frag = document.createDocumentFragment();
  while ((m = re.exec(text))) {
    if (m.index > last) frag.append(text.slice(last, m.index));
    if (m[1]) {
      frag.append(h("span", { class: m[2] ? "j-key" : "j-str" }, m[1]));
      if (m[2]) frag.append(m[2]);
    } else if (m[3]) frag.append(h("span", { class: "j-num" }, m[3]));
    else frag.append(h("span", { class: "j-lit" }, m[4]));
    last = re.lastIndex;
  }
  frag.append(text.slice(last));
  pre.append(frag);
  return pre;
}

// ---------- toolbar ----------

function toolbar({ modes, mode, onMode, info, actions }) {
  return h(
    "div",
    { class: "raw-bar" },
    modes.length > 1 ? h("span", { class: "seg" }, modes.map(([id, label]) => h("button", { type: "button", class: id === mode ? "on" : "", onclick: () => onMode(id) }, label))) : null,
    h("span", { class: "raw-info muted" }, info),
    h("span", { class: "raw-actions" }, actions)
  );
}

function copyBtn(text, label = "Copy") {
  const b = h("button", { type: "button", onclick: () => navigator.clipboard.writeText(text).then(() => { b.textContent = "Copied"; setTimeout(() => (b.textContent = label), 1500); }) }, label);
  return b;
}

function downloadBtn(text, filename, type) {
  return h(
    "button",
    {
      type: "button",
      onclick: () => {
        const url = URL.createObjectURL(new Blob([text], { type }));
        const a = h("a", { href: url, download: filename });
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
    },
    "Download"
  );
}

const viewPrefs = { request: "tree", response: "events" };

/** The Raw request tab: a JSON body as a tree or colour-coded text. */
export function rawJsonPanel(text, { name, truncated, prefKey = "request" }) {
  const parsed = tryJson(text);
  const box = h("div", { class: "raw" });
  if (!parsed.ok) {
    box.append(
      toolbar({ modes: [], info: `${fmtBytes(text.length)}${truncated ? " · cut off at 25 MB" : ""} · not JSON`, actions: [copyBtn(text), downloadBtn(text, `${name}.txt`, "text/plain")] }),
      h("pre", { class: "block tall" }, text || "(empty)")
    );
    return box;
  }
  const pretty = JSON.stringify(parsed.value, null, 2);
  const draw = () => {
    const mode = viewPrefs[prefKey] === "text" ? "text" : "tree";
    let tree;
    const body = mode === "tree" ? (tree = jsonTree(parsed.value)).el : jsonText(pretty);
    const actions = [
      tree ? h("button", { type: "button", onclick: () => tree.expandAll() }, "Expand all") : null,
      tree ? h("button", { type: "button", onclick: () => tree.collapseAll() }, "Collapse all") : null,
      copyBtn(pretty),
      downloadBtn(pretty, `${name}.json`, "application/json"),
    ];
    box.replaceChildren(
      toolbar({
        modes: [["tree", "Tree"], ["text", "Text"]],
        mode,
        onMode: (m) => { viewPrefs[prefKey] = m; draw(); },
        info: `JSON · ${fmtBytes(text.length)}${truncated ? " · cut off at 25 MB" : ""}`,
        actions,
      }),
      h("div", { class: "raw-body" }, body)
    );
  };
  draw();
  return box;
}

// ---------- streamed responses ----------

/** Splits a Server-Sent Events body into events with their parsed data. */
export function parseEvents(text) {
  const out = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event;
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    const raw = data.join("\n");
    const json = raw && raw !== "[DONE]" ? tryJson(raw) : { ok: false };
    out.push({ event, raw, json: json.ok ? json.value : undefined, block });
  }
  return out;
}

/** A short label and one-line summary for an event, per API format. */
function describe(ev) {
  const j = ev.json;
  if (ev.raw === "[DONE]") return { type: "[DONE]", summary: "end of stream" };
  if (!j) return { type: ev.event ?? "data", summary: ev.raw.slice(0, 120) };
  // OpenAI Chat Completions chunks
  if (j.object === "chat.completion.chunk" || Array.isArray(j.choices)) {
    const c = j.choices?.[0];
    const d = c?.delta ?? {};
    if (d.tool_calls?.length) {
      const t = d.tool_calls[0];
      return { type: "tool call", summary: `${t.function?.name ? `${t.function.name} ` : ""}${t.function?.arguments ?? ""}`, text: undefined };
    }
    if (typeof d.content === "string" && d.content) return { type: "text", summary: d.content, text: d.content };
    if (d.reasoning_text || d.reasoning_content) return { type: "reasoning", summary: d.reasoning_text ?? d.reasoning_content };
    if (c?.finish_reason) return { type: "finish", summary: c.finish_reason };
    if (j.usage) return { type: "usage", summary: `${j.usage.prompt_tokens ?? "?"} in · ${j.usage.completion_tokens ?? "?"} out` };
    if (d.role) return { type: "start", summary: `role: ${d.role}` };
    return { type: "chunk", summary: "(empty)" };
  }
  const type = ev.event ?? j.type ?? "data";
  const short = type.replace(/^response\./, "");
  if (typeof j.delta === "string") return { type: short, summary: j.delta, text: /output_text/.test(type) ? j.delta : undefined };
  if (j.delta?.text) return { type: short, summary: j.delta.text, text: j.delta.text };
  if (j.delta?.thinking) return { type: short, summary: j.delta.thinking };
  if (j.delta?.partial_json) return { type: short, summary: j.delta.partial_json };
  if (j.delta?.stop_reason) return { type: short, summary: `stop: ${j.delta.stop_reason}${j.usage?.output_tokens != null ? ` · ${j.usage.output_tokens} out` : ""}` };
  if (j.content_block) return { type: short, summary: `${j.content_block.type}${j.content_block.name ? ` ${j.content_block.name}` : ""}` };
  if (j.item) return { type: short, summary: `${j.item.type}${j.item.name ? ` ${j.item.name}` : ""}` };
  if (j.message?.usage || j.response?.usage) {
    const u = j.message?.usage ?? j.response.usage;
    const cached = u.cache_read_input_tokens ?? u.input_tokens_details?.cached_tokens;
    return { type: short, summary: `${u.input_tokens ?? "?"} in${cached ? ` · ${cached} from cache` : ""}${u.output_tokens != null ? ` · ${u.output_tokens} out` : ""}` };
  }
  return { type: short, summary: "" };
}

/** Joins runs of small text deltas into one row, so a streamed answer reads as text. */
function mergeRuns(rows) {
  const out = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (prev && r.d.text !== undefined && prev.d.text !== undefined && prev.d.type === r.d.type) {
      prev.merged.push(r);
      prev.d = { ...prev.d, summary: prev.d.summary + r.d.text, text: prev.d.text + r.d.text };
    } else out.push({ ...r, merged: [r] });
  }
  return out;
}

const PAGE = 300;

/** The Raw response tab for streamed answers: events you can filter, merge and open. */
export function rawEventsPanel(text, { name, truncated }) {
  const events = parseEvents(text);
  const rows = events.map((ev, i) => ({ ev, i, d: describe(ev) }));
  const counts = new Map();
  for (const r of rows) counts.set(r.d.type, (counts.get(r.d.type) ?? 0) + 1);
  const hidden = new Set();
  let merge = true;
  let limit = PAGE;
  const box = h("div", { class: "raw" });

  const draw = () => {
    const mode = viewPrefs.response === "text" ? "text" : "events";
    const info = `${events.length.toLocaleString()} events · ${fmtBytes(text.length)}${truncated ? " · cut off at 25 MB" : ""}`;
    const bar = toolbar({
      modes: [["events", "Events"], ["text", "Text"]],
      mode,
      onMode: (m) => { viewPrefs.response = m; draw(); },
      info,
      actions: [copyBtn(text), downloadBtn(text, `${name}.txt`, "text/event-stream")],
    });
    if (mode === "text") {
      box.replaceChildren(bar, h("pre", { class: "block tall" }, text));
      return;
    }
    const filters = h(
      "div",
      { class: "ev-filters" },
      [...counts].map(([type, n]) =>
        h("button", { type: "button", class: `ev-chip${hidden.has(type) ? "" : " on"}`, "aria-pressed": String(!hidden.has(type)), title: hidden.has(type) ? "Show these events" : "Hide these events", onclick: () => { hidden.has(type) ? hidden.delete(type) : hidden.add(type); draw(); } }, type, h("span", { class: "ev-n" }, n.toLocaleString()))
      ),
      h("label", { class: "toggle ev-merge" }, h("input", { type: "checkbox", checked: merge, onchange: (e) => { merge = e.target.checked; draw(); } }), " Join text pieces")
    );
    let visible = rows.filter((r) => !hidden.has(r.d.type));
    if (merge) visible = mergeRuns(visible);
    const list = h(
      "div",
      { class: "ev-list" },
      visible.slice(0, limit).map((r) => {
        const many = r.merged && r.merged.length > 1;
        const row = h("details", { class: "ev" });
        row.append(
          h(
            "summary",
            {},
            h("span", { class: "ev-i" }, many ? `#${r.i + 1}–${r.merged[r.merged.length - 1].i + 1}` : `#${r.i + 1}`),
            h("span", { class: "ev-type" }, r.d.type),
            h("span", { class: `ev-sum${r.d.text !== undefined ? " ev-text" : ""}` }, r.d.summary || "")
          )
        );
        // Build the details only when opened.
        row.addEventListener(
          "toggle",
          () => {
            if (!row.open || row.dataset.built) return;
            row.dataset.built = "1";
            const parts = (many ? r.merged : [r]).slice(0, 50);
            row.append(
              h(
                "div",
                { class: "ev-body" },
                many ? h("div", { class: "muted ev-note" }, `${r.merged.length} events joined${r.merged.length > 50 ? "; the first 50 are shown" : ""}.`) : null,
                parts.map((p) => (p.ev.json !== undefined ? jsonTree(p.ev.json, { expandDepth: many ? 0 : 3 }).el : h("pre", { class: "block" }, p.ev.block)))
              )
            );
          }
        );
        return row;
      }),
      visible.length > limit ? h("button", { type: "button", class: "ev-more", onclick: () => { limit += PAGE * 3; draw(); } }, `Show more (${(visible.length - limit).toLocaleString()} left)`) : null
    );
    box.replaceChildren(bar, filters, list);
  };
  draw();
  return box;
}

/** Picks the right Raw response view for the body. */
export function rawResponsePanel(text, { name, truncated, contentType }) {
  if (!text) return h("div", { class: "notice" }, "No response body was received.");
  const sse = /event-stream/.test(contentType ?? "") || /^(event|data):/m.test(text.slice(0, 200));
  return sse ? rawEventsPanel(text, { name, truncated }) : rawJsonPanel(text, { name, truncated, prefKey: "response" });
}
