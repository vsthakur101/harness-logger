// Small DOM helpers shared by the dashboard modules. Everything is built with
// createElement/textContent: logged prompts are untrusted and never parsed as HTML.

export function h(tag, attrs = {}, ...children) {
  const svg = tag.startsWith("svg:");
  const el = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag.slice(4)) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") svg ? el.setAttribute("class", v) : (el.className = v);
    else if (k === "style" && typeof v === "object") {
      for (const [sk, sv] of Object.entries(v)) sk.startsWith("--") ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
    } else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "open") el.open = !!v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const CATS = [
  ["system", "System prompt"],
  ["tools", "Tool definitions"],
  ["attachments", "Attached context"],
  ["history", "Earlier turns"],
  ["toolResults", "Tool results"],
  ["user", "Your message"],
];

export const fmtTok = (n) => (n == null ? "?" : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(Math.round(n)));
export const fmtNum = (n) => (n == null ? "?" : Math.round(n).toLocaleString());
export const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const fmtMs = (ms) => (ms == null ? "" : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
export const intentLabel = (i) => (i ? i.replace(/^conversation-/, "") : "");

/** One shared floating tooltip for all charts. Content is built from nodes, never HTML strings. */
let tip;
export function showTip(evt, ...content) {
  tip ??= document.body.appendChild(h("div", { class: "viz-tip", role: "tooltip" }));
  tip.replaceChildren(...content.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  tip.hidden = false;
  const pad = 14;
  const r = tip.getBoundingClientRect();
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 8) y = evt.clientY - r.height - pad;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
}
export function hideTip() {
  if (tip) tip.hidden = true;
}

/** A tooltip row: color swatch, label, value. */
export function tipRow(color, label, value) {
  return h("div", { class: "tip-row" }, color ? h("span", { class: "tip-sw", style: { background: color } }) : h("span"), h("span", {}, label), h("span", { class: "tip-val" }, value));
}
