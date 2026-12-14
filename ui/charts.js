// Charts for the dashboard: plain SVG/HTML built with createElement, no libraries.
// Colors come from CSS variables (validated for color-blind separation in light and dark).

import { h, CATS, fmtTok, fmtNum, fmtMs, fmtTime, intentLabel, showTip, hideTip, tipRow } from "./dom.js";

const SVG = (tag, attrs, ...kids) => h(`svg:${tag}`, attrs, ...kids);

/** Rounds up to a "nice" axis maximum (1, 2, 2.5, 5 × 10^n). */
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

/** Axis scale with 3–5 round ticks that just covers `v`. */
function niceScale(v) {
  if (v <= 0) return { max: 1, step: 0.25 };
  const raw = v / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
  return { max: Math.ceil(v / step - 1e-9) * step, step };
}

/** Path for a bar with only its top corners rounded. */
function topRounded(x, y, w, hgt, r) {
  r = Math.max(0, Math.min(r, w / 2, hgt));
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}

/** Redraws `draw(width)` whenever the container's width changes. */
function responsive(container, draw) {
  let last = 0;
  const ro = new ResizeObserver(() => {
    const w = Math.floor(container.clientWidth);
    if (w && w !== last) {
      last = w;
      draw(w);
    }
  });
  ro.observe(container);
}

export function legend(series) {
  return h(
    "div",
    { class: "viz-legend" },
    series.map((s) => h("span", { class: "viz-key" }, h("span", { class: `viz-sw${s.pattern ? " hatch" : ""}`, style: { background: s.pattern ? undefined : s.color } }), s.label))
  );
}

/** A chart card: title, legend, optional note, and a Chart/Table switch for reading exact values. */
export function chartCard({ title, subtitle, series, chart, table, note }) {
  const body = h("div", { class: "viz-body" });
  let asTable = false;
  const btn = h("button", { type: "button", class: "linkish", onclick: () => { asTable = !asTable; draw(); } }, "");
  const draw = () => {
    btn.textContent = asTable ? "Show chart" : "Show table";
    body.replaceChildren(asTable ? table() : chart());
  };
  draw();
  return h(
    "section",
    { class: "viz-card" },
    h("div", { class: "viz-head" }, h("div", {}, h("div", { class: "viz-title" }, title), subtitle && h("div", { class: "viz-sub muted" }, subtitle)), table && btn),
    series && series.length > 1 ? legend(series) : null,
    body,
    note && h("div", { class: "viz-note muted" }, note)
  );
}

export function dataTable(columns, rows) {
  return h(
    "div",
    { class: "viz-table-wrap" },
    h(
      "table",
      { class: "viz-table" },
      h("thead", {}, h("tr", {}, columns.map((c) => h("th", { class: c.num ? "num" : "" }, c.label)))),
      h("tbody", {}, rows.map((r) => h("tr", {}, columns.map((c) => h("td", { class: c.num ? "num" : "" }, c.value(r))))))
    )
  );
}

/**
 * Stacked columns, one per row. series: [{key, label, color}], bottom of the stack first.
 * markers: [{index, label}] are drawn as small labels above a column.
 */
export function stackedColumns({ rows, series, value = (r, k) => r[k] ?? 0, xLabel, tipTitle, onClick, selected, markers = [], height = 220, yFormat = fmtTok, maxBar = 36 }) {
  const wrap = h("div", { class: "viz-plot" });
  const draw = (W) => {
    const M = { l: 44, r: 8, t: markers.length ? 22 : 10, b: 22 };
    const H = height;
    const iw = W - M.l - M.r;
    const ih = H - M.t - M.b;
    const totals = rows.map((r) => series.reduce((s, x) => s + value(r, x.key), 0));
    const scale = niceScale(Math.max(...totals, 1));
    const max = scale.max;
    const step = iw / Math.max(rows.length, 1);
    const bw = Math.max(2, Math.min(maxBar, step - Math.max(2, step * 0.25)));
    const y = (v) => M.t + ih - (v / max) * ih;
    const svg = SVG("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: "viz-svg", role: "img" });

    // Recessive grid and y labels.
    for (let v = 0; v <= max + 1e-9; v += scale.step) {
      svg.append(
        SVG("line", { x1: M.l, x2: W - M.r, y1: y(v), y2: y(v), class: v === 0 ? "viz-axis" : "viz-grid" }),
        SVG("text", { x: M.l - 6, y: y(v) + 4, "text-anchor": "end", class: "viz-tick" }, yFormat(v))
      );
    }

    // X labels: only as many as fit without colliding, always including the latest.
    if (xLabel) {
      const every = Math.max(1, Math.ceil(46 / step));
      const shown = [];
      for (let i = 0; i < rows.length; i += every) shown.push(i);
      const lastI = rows.length - 1;
      if (shown[shown.length - 1] !== lastI) {
        if (lastI - shown[shown.length - 1] < every) shown.pop();
        shown.push(lastI);
      }
      for (const i of shown) svg.append(SVG("text", { x: M.l + step * i + step / 2, y: H - 6, "text-anchor": "middle", class: "viz-tick" }, xLabel(rows[i], i)));
    }

    rows.forEach((r, i) => {
      const x = M.l + step * i + (step - bw) / 2;
      const g = SVG("g", { class: `viz-col${selected?.(r) ? " sel" : ""}` });
      let acc = 0;
      const visible = series.filter((s) => value(r, s.key) > 0);
      visible.forEach((s, si) => {
        const v = value(r, s.key);
        const top = y(acc + v);
        const bottom = y(acc);
        // 2px surface gap between stacked segments.
        const hgt = Math.max(0, bottom - top - (si > 0 ? 2 : 0));
        if (hgt > 0) {
          const isTop = si === visible.length - 1;
          g.append(SVG("path", { d: isTop ? topRounded(x, top, bw, hgt, 4) : `M${x},${top}h${bw}v${hgt}h${-bw}Z`, fill: s.color }));
        }
        acc += v;
      });
      // Hit target: the full column slot, larger than the mark.
      const hit = SVG("rect", { x: M.l + step * i, y: M.t, width: step, height: ih, class: "viz-hit" });
      hit.addEventListener("mousemove", (e) => {
        g.classList.add("hover");
        showTip(
          e,
          h("div", { class: "tip-title" }, tipTitle ? tipTitle(r, i) : xLabel?.(r, i)),
          [...series].reverse().filter((s) => value(r, s.key) > 0).map((s) => tipRow(s.color, s.label, fmtNum(value(r, s.key)))),
          series.length > 1 ? tipRow(null, "Total", fmtNum(totals[i])) : null,
          onClick ? h("div", { class: "tip-hint" }, "Click to open") : null
        );
      });
      hit.addEventListener("mouseleave", () => {
        g.classList.remove("hover");
        hideTip();
      });
      if (onClick) {
        hit.style.cursor = "pointer";
        hit.addEventListener("click", () => {
          hideTip();
          onClick(r, i);
        });
      }
      svg.append(g, hit);
    });

    for (const m of markers) {
      const cx = M.l + step * m.index + step / 2;
      const top = y(totals[m.index]);
      svg.append(
        SVG("line", { x1: cx, x2: cx, y1: M.t - 8, y2: top - 3, class: "viz-marker-line" }),
        SVG("text", { x: Math.min(Math.max(cx, M.l + 30), W - M.r - 30), y: M.t - 11, "text-anchor": "middle", class: "viz-marker" }, m.label)
      );
    }
    wrap.replaceChildren(svg);
  };
  responsive(wrap, draw);
  return wrap;
}

/** A single-series step line over time with a crosshair tooltip. points: [{x: ts, y, label}] */
export function stepLine({ points, color, yMax, yFormat = fmtNum, xFormat, tipLabel, height = 160 }) {
  const wrap = h("div", { class: "viz-plot" });
  const draw = (W) => {
    const M = { l: 44, r: 14, t: 10, b: 22 };
    const H = height;
    const iw = W - M.l - M.r;
    const ih = H - M.t - M.b;
    const x0 = points[0].x;
    const x1 = Math.max(points[points.length - 1].x, x0 + 1);
    const scale = niceScale(yMax ?? Math.max(...points.map((p) => p.y), 1));
    const max = scale.max;
    const X = (v) => M.l + ((v - x0) / (x1 - x0)) * iw;
    const Y = (v) => M.t + ih - (v / max) * ih;
    const svg = SVG("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: "viz-svg", role: "img" });
    for (let v = 0; v <= max + 1e-9; v += scale.step) {
      svg.append(SVG("line", { x1: M.l, x2: W - M.r, y1: Y(v), y2: Y(v), class: v === 0 ? "viz-axis" : "viz-grid" }), SVG("text", { x: M.l - 6, y: Y(v) + 4, "text-anchor": "end", class: "viz-tick" }, yFormat(v)));
    }
    svg.append(
      SVG("text", { x: M.l, y: H - 6, class: "viz-tick" }, xFormat(x0)),
      SVG("text", { x: W - M.r, y: H - 6, "text-anchor": "end", class: "viz-tick" }, xFormat(x1))
    );
    let d = `M${X(points[0].x)},${Y(points[0].y)}`;
    for (let i = 1; i < points.length; i++) d += `H${X(points[i].x)}V${Y(points[i].y)}`;
    svg.append(SVG("path", { d, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round" }));
    const last = points[points.length - 1];
    svg.append(SVG("circle", { cx: X(last.x), cy: Y(last.y), r: 4, fill: color, class: "viz-ring" }));
    const cross = SVG("line", { y1: M.t, y2: M.t + ih, class: "viz-cross", visibility: "hidden" });
    const dot = SVG("circle", { r: 4, fill: color, class: "viz-ring", visibility: "hidden" });
    const hit = SVG("rect", { x: M.l, y: M.t, width: iw, height: ih, class: "viz-hit" });
    hit.addEventListener("mousemove", (e) => {
      const px = e.offsetX;
      let best = points[0];
      for (const p of points) if (Math.abs(X(p.x) - px) < Math.abs(X(best.x) - px)) best = p;
      cross.setAttribute("x1", X(best.x));
      cross.setAttribute("x2", X(best.x));
      dot.setAttribute("cx", X(best.x));
      dot.setAttribute("cy", Y(best.y));
      cross.setAttribute("visibility", "visible");
      dot.setAttribute("visibility", "visible");
      showTip(e, h("div", { class: "tip-title" }, new Date(best.x).toLocaleString()), tipRow(color, tipLabel, best.label ?? yFormat(best.y)));
    });
    hit.addEventListener("mouseleave", () => {
      cross.setAttribute("visibility", "hidden");
      dot.setAttribute("visibility", "hidden");
      hideTip();
    });
    svg.append(cross, dot, hit);
    wrap.replaceChildren(svg);
  };
  responsive(wrap, draw);
  return wrap;
}

// ---------- context growth ----------

const CAT_SERIES = CATS.map(([key, label]) => ({ key, label, color: `var(--c-${key})` }));

/** How the context window fills up across a conversation, one stacked column per model call. */
export function contextGrowth(items, { onOpen, selectedId }) {
  const rows = items.filter((s) => s.kind === "chat" && s.breakdown);
  if (rows.length === 0) return h("div", { class: "notice" }, "No parsed model calls in this conversation yet.");
  const totals = rows.map((r) => Object.values(r.breakdown).reduce((a, b) => a + b, 0));
  // Call out where the context shrank noticeably: the harness trimmed or summarised history.
  const markers = [];
  for (let i = 1; i < rows.length; i++) {
    if (totals[i] < totals[i - 1] * 0.8 && totals[i - 1] - totals[i] > 1000) markers.push({ index: i, label: `−${fmtTok(totals[i - 1] - totals[i])}` });
  }
  const peak = Math.max(...totals);
  const estimated = rows.some((r) => r.tokensEstimated);
  const num = (r) => items.indexOf(r) + 1;
  return chartCard({
    title: "Context window, call by call",
    subtitle: `${rows.length} model call${rows.length === 1 ? "" : "s"} · now ${fmtTok(totals[totals.length - 1])} tokens · peak ${fmtTok(peak)}${estimated ? " · some sizes estimated" : ""}`,
    series: CAT_SERIES.filter((s) => rows.some((r) => r.breakdown[s.key] > 0)),
    note: markers.length ? "A drop (−) means the harness trimmed or summarised older turns before that call." : null,
    chart: () =>
      stackedColumns({
        rows,
        series: CAT_SERIES,
        value: (r, k) => r.breakdown[k] ?? 0,
        xLabel: (r) => `#${num(r)}`,
        tipTitle: (r) => `#${num(r)} · ${fmtTime(r.ts)} · ${r.model ?? ""}`,
        onClick: (r) => onOpen(r.id),
        selected: (r) => r.id === selectedId,
        markers,
        height: 240,
      }),
    table: () =>
      dataTable(
        [
          { label: "Call", value: (r) => `#${num(r)} ${fmtTime(r.ts)}` },
          ...CAT_SERIES.map((s) => ({ label: s.label, num: true, value: (r) => fmtNum(r.breakdown[s.key] ?? 0) })),
          { label: "Total", num: true, value: (r) => fmtNum(Object.values(r.breakdown).reduce((a, b) => a + b, 0)) },
        ],
        rows
      ),
  });
}

// ---------- turn timeline ----------

/** Groups a conversation's calls into turns: everything made in answer to one message from you. */
export function groupTurns(items) {
  const turns = [];
  const byKey = new Map();
  for (const s of items) {
    const key = s.turn ?? `solo:${s.id}`;
    let t = byKey.get(key);
    if (!t) {
      t = { key, items: [] };
      byKey.set(key, t);
      turns.push(t);
    }
    t.items.push(s);
  }
  return turns;
}

function endOf(s, now) {
  if (s.durationMs != null) return s.ts + s.durationMs;
  return s.live ? now : s.ts + (s.ttfbMs ?? 0);
}

/** A waterfall of every model call per turn: when it started, how long it waited, how long it streamed. */
export function turnTimeline(items, { onOpen, selectedId, isBackground }) {
  const now = Date.now();
  const turns = groupTurns(items);
  if (!turns.length) return h("div", { class: "notice" }, "Nothing to show yet.");
  const series = [
    { label: "Waiting for the first token", pattern: true },
    { label: "Writing the answer", color: "var(--viz-stream)" },
  ];
  const userTurns = turns.filter((t) => t.items.some((s) => !isBackground(s)));
  let n = 0;
  return h(
    "div",
    {},
    legend(series),
    turns.map((t) => {
      const t0 = Math.min(...t.items.map((s) => s.ts));
      const t1 = Math.max(...t.items.map((s) => endOf(s, now)));
      const span = Math.max(t1 - t0, 1);
      const pct = (v) => `${(v / span) * 100}%`;
      const tools = t.items.flatMap((s) => s.toolCalls ?? []);
      const tokIn = t.items.reduce((a, s) => a + (s.inputTokens ?? 0), 0);
      const tokOut = t.items.reduce((a, s) => a + (s.outputTokens ?? 0), 0);
      const bg = t.items.every((s) => isBackground(s));
      const label = bg ? intentLabel(t.items[0].intent) || t.items[0].kind : `Turn ${++n} of ${userTurns.length}`;
      const title = t.items.find((s) => s.title)?.title;

      // Axis ticks at nice intervals.
      const tickStep = niceMax(span / 4) / (niceMax(span / 4) / (span / 4) > 1.6 ? 2 : 1);
      const ticks = [];
      for (let v = 0; v <= span + 1; v += tickStep) ticks.push(v);

      return h(
        "section",
        { class: `turn${bg ? " bg" : ""}` },
        h(
          "div",
          { class: "turn-head" },
          h("div", { class: "turn-title" }, h("strong", {}, label), title && h("span", { class: "turn-q", title }, `“${title}”`)),
          h(
            "div",
            { class: "turn-stats muted" },
            [
              `${t.items.length} model call${t.items.length === 1 ? "" : "s"}`,
              t.items.some((s) => s.live) ? "in progress" : fmtMs(span),
              tools.length ? `${tools.length} tool call${tools.length === 1 ? "" : "s"}` : null,
              tokIn ? `${fmtTok(tokIn)} in · ${fmtTok(tokOut)} out` : null,
            ]
              .filter(Boolean)
              .join(" · ")
          )
        ),
        h(
          "div",
          { class: "wf" },
          h("div", { class: "wf-row wf-axis" }, h("div"), h("div", { class: "wf-track" }, ticks.map((v) => h("span", { class: "wf-tick", style: { left: pct(v) } }, v === 0 ? "0" : fmtMs(v)))), h("div")),
          t.items.map((s, i) => {
            const start = s.ts - t0;
            const end = endOf(s, now) - t0;
            const wait = Math.min(s.ttfbMs ?? end - start, end - start);
            const prev = t.items[i - 1];
            const gapFrom = prev ? endOf(prev, now) - t0 : null;
            const idx = items.indexOf(s) + 1;
            const row = h(
              "div",
              {
                class: `wf-row${s.id === selectedId ? " sel" : ""}${isBackground(s) ? " bg" : ""}`,
                onclick: () => {
                  hideTip();
                  onOpen(s.id);
                },
                onmousemove: (e) =>
                  showTip(
                    e,
                    h("div", { class: "tip-title" }, `#${idx} · ${s.model ?? s.kind}`),
                    tipRow(null, "Started", `+${fmtMs(start)}`),
                    tipRow(null, "First token after", s.ttfbMs != null ? fmtMs(s.ttfbMs) : "…"),
                    tipRow(null, "Total", s.live ? "streaming…" : fmtMs(s.durationMs)),
                    s.inputTokens != null ? tipRow(null, "Tokens in / out", `${fmtNum(s.inputTokens)} / ${fmtNum(s.outputTokens ?? 0)}`) : null,
                    prev && gapFrom != null && start - gapFrom > 30 ? tipRow(null, "Gap before (tools ran)", fmtMs(start - gapFrom)) : null,
                    s.toolCalls?.length ? h("div", { class: "tip-hint" }, `Asked for: ${s.toolCalls.join(", ")}`) : null,
                    h("div", { class: "tip-hint" }, "Click to open")
                  ),
                onmouseleave: hideTip,
              },
              h("div", { class: "wf-label" }, h("span", { class: "wf-num" }, `#${idx}`), h("span", { class: "wf-model" }, s.model ?? s.kind), s.status >= 400 || s.error ? h("span", { class: "badge err" }, "failed") : null),
              h(
                "div",
                { class: "wf-track" },
                gapFrom != null && start - gapFrom > 30 ? h("div", { class: "wf-gap", style: { left: pct(gapFrom), width: pct(start - gapFrom) } }) : null,
                h(
                  "div",
                  { class: `wf-bar${s.live ? " live" : ""}`, style: { left: pct(start), width: `max(4px, ${pct(end - start)})` } },
                  wait > 0 ? h("div", { class: "wf-wait", style: { width: `${(wait / Math.max(end - start, 1)) * 100}%` } }) : null,
                  h("div", { class: "wf-stream" })
                )
              ),
              h("div", { class: "wf-meta" }, s.live ? h("span", { class: "badge live" }, "streaming") : fmtMs(s.durationMs), s.toolCalls?.length ? h("span", { class: "chips" }, s.toolCalls.slice(0, 4).map((c) => h("span", { class: "chip" }, c)), s.toolCalls.length > 4 ? h("span", { class: "muted" }, ` +${s.toolCalls.length - 4}`) : null) : null)
            );
            return row;
          })
        )
      );
    })
  );
}
