// Line diffs (Myers' algorithm) and a readable unified diff view with folded unchanged runs.

import { h } from "./dom.js";

/**
 * Diffs two arrays of strings. Returns [{op: "eq"|"del"|"add", a?, b?}] where a/b are values.
 * Falls back to "replace everything" when the inputs differ too much to diff cheaply.
 */
export function diffArrays(A, B, maxD = 4000) {
  // Trim the common prefix and suffix first: most prompts differ in a small part.
  let start = 0;
  while (start < A.length && start < B.length && A[start] === B[start]) start++;
  let endA = A.length;
  let endB = B.length;
  while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) {
    endA--;
    endB--;
  }
  const a = A.slice(start, endA);
  const b = B.slice(start, endB);
  const head = A.slice(0, start).map((x) => ({ op: "eq", a: x, b: x }));
  const tail = A.slice(endA).map((x) => ({ op: "eq", a: x, b: x }));

  const n = a.length;
  const m = b.length;
  const max = n + m;
  // The trace keeps one array per step: bound its memory (about 80 MB at most).
  maxD = Math.min(maxD, Math.floor(2e7 / (2 * max + 2)));
  const off = max;
  const v = new Int32Array(2 * max + 2);
  const trace = [];
  let found = false;
  for (let d = 0; d <= Math.min(max, maxD) && !found; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return [...head, ...a.map((x) => ({ op: "del", a: x })), ...b.map((x) => ({ op: "add", b: x })), ...tail];

  // Walk the trace back to recover the edit script.
  const mid = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vv = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1]) ? k + 1 : k - 1;
    const prevX = vv[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      mid.push({ op: "eq", a: a[x - 1], b: b[y - 1] });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) mid.push({ op: "add", b: b[y - 1] });
      else mid.push({ op: "del", a: a[x - 1] });
    }
    x = prevX;
    y = prevY;
  }
  return [...head, ...mid.reverse(), ...tail];
}

export function diffStats(ops) {
  return { added: ops.filter((o) => o.op === "add").length, removed: ops.filter((o) => o.op === "del").length };
}

/** A unified line diff of two texts. Unchanged runs longer than 2×context fold away. */
export function diffView(aText, bText, { context = 3, labels = ["before", "after"] } = {}) {
  const ops = diffArrays((aText ?? "").split("\n"), (bText ?? "").split("\n"));
  const { added, removed } = diffStats(ops);
  if (!added && !removed) return h("div", { class: "diff-same muted" }, "Identical.");

  const body = h("div", { class: "diff" });
  const line = (o, nA, nB) =>
    h(
      "div",
      { class: `dl dl-${o.op}` },
      h("span", { class: "dl-n" }, o.op === "add" ? "" : nA),
      h("span", { class: "dl-n" }, o.op === "del" ? "" : nB),
      h("span", { class: "dl-s" }, o.op === "add" ? "+" : o.op === "del" ? "−" : " "),
      h("span", { class: "dl-t" }, (o.op === "add" ? o.b : o.a) || " ")
    );

  // Line numbers for each op.
  let nA = 0;
  let nB = 0;
  const rows = ops.map((o) => {
    if (o.op !== "add") nA++;
    if (o.op !== "del") nB++;
    return { o, nA, nB };
  });

  // A changed line shown with the changed words marked, so a small edit in a long paragraph stands out.
  const wordLine = (r, parts) =>
    h(
      "div",
      { class: `dl dl-${r.o.op}` },
      h("span", { class: "dl-n" }, r.o.op === "add" ? "" : r.nA),
      h("span", { class: "dl-n" }, r.o.op === "del" ? "" : r.nB),
      h("span", { class: "dl-s" }, r.o.op === "add" ? "+" : "−"),
      h("span", { class: "dl-t" }, parts)
    );
  // Word-level diff of a whole changed block (its removed lines against its added lines), so an
  // insertion that splits a paragraph marks just the inserted words. Null when the block is
  // mostly rewritten, where plain red and green lines read better.
  const blockWords = (dels, adds) => {
    const split = (t) => t.split(/(\n|[^\S\n]+)/).filter((x) => x !== "");
    const ta = split(dels.map((r) => r.o.a).join("\n"));
    const tb = split(adds.map((r) => r.o.b).join("\n"));
    const ops = diffArrays(ta, tb, 1500);
    const same = ops.filter((o) => o.op === "eq").length;
    if (same < Math.min(ta.length, tb.length) * 0.3) return null;
    const side = (rows, skip, mark, key, cls) => {
      const lines = [[]];
      for (const o of ops) {
        if (o.op === skip) continue;
        const text = o[o.op === "eq" ? "a" : key];
        if (text === "\n") { lines.push([]); continue; }
        const cur = lines[lines.length - 1];
        const marked = o.op === mark;
        const last = cur[cur.length - 1];
        if (last && last.marked === marked) last.text += text;
        else cur.push({ marked, text });
      }
      return rows.map((r, k) => wordLine(r, (lines[k] ?? []).map((x) => (x.marked ? h("span", { class: cls }, x.text) : x.text))));
    };
    return [...side(dels, "add", "del", "a", "dw-del"), ...side(adds, "del", "add", "b", "dw-add")];
  };

  let i = 0;
  while (i < rows.length) {
    if (rows[i].o.op !== "eq") {
      let j = i;
      while (j < rows.length && rows[j].o.op !== "eq") j++;
      const dels = rows.slice(i, j).filter((r) => r.o.op === "del");
      const adds = rows.slice(i, j).filter((r) => r.o.op === "add");
      const words = dels.length && adds.length ? blockWords(dels, adds) : null;
      body.append(...(words ?? [...dels, ...adds].map((r) => line(r.o, r.nA, r.nB))));
      i = j;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].o.op === "eq") j++;
    const run = rows.slice(i, j);
    const keepStart = i === 0 ? 0 : context;
    const keepEnd = j === rows.length ? 0 : context;
    if (run.length > keepStart + keepEnd + 1) {
      for (const r of run.slice(0, keepStart)) body.append(line(r.o, r.nA, r.nB));
      const hidden = run.slice(keepStart, run.length - keepEnd);
      const fold = h("button", { type: "button", class: "dl-fold" }, `⋯ ${hidden.length.toLocaleString()} unchanged line${hidden.length === 1 ? "" : "s"}`);
      fold.addEventListener("click", () => fold.replaceWith(...hidden.map((r) => line(r.o, r.nA, r.nB))));
      body.append(fold);
      for (const r of run.slice(run.length - keepEnd)) body.append(line(r.o, r.nA, r.nB));
    } else {
      for (const r of run) body.append(line(r.o, r.nA, r.nB));
    }
    i = j;
  }
  return h(
    "div",
    { class: "diff-wrap" },
    h("div", { class: "diff-stats" }, h("span", { class: "d-add" }, `+${added}`), " ", h("span", { class: "d-del" }, `−${removed}`), h("span", { class: "muted" }, ` lines · ${labels[0]} → ${labels[1]}`)),
    body
  );
}
