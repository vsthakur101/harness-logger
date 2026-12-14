// Small Markdown renderer that builds DOM nodes directly. It never uses innerHTML, so
// model output (which can contain any HTML or script) is always shown as text.
// Supports: headings, paragraphs, bold/italic/strike, inline code, fenced code blocks,
// ordered/unordered/task lists (nested by indent), blockquotes, tables, rules, links.

function el(tag, cls, ...kids) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  for (const k of kids) if (k != null) n.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return n;
}

// ---------- inline ----------

const INLINE = [
  // code span: `code` or ``co`de``
  { re: /^(`+)([\s\S]*?[^`])\1(?!`)/, make: (m) => el("code", null, m[2].replace(/^ (.*) $/, "$1")) },
  // image: show as a link-ish label, never load remote images
  { re: /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/, make: (m) => el("span", "md-img", `[image: ${m[1] || m[2]}]`) },
  // link: [text](url)
  { re: /^\[((?:[^\[\]]|\[[^\]]*\])+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/, make: (m) => link(m[2], inline(m[1])) },
  // autolink <https://...>
  { re: /^<(https?:\/\/[^>\s]+)>/, make: (m) => link(m[1], [m[1]]) },
  // bare URL
  { re: /^https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/, make: (m) => link(m[0], [m[0]]) },
  { re: /^\*\*(?=\S)([\s\S]*?\S)\*\*/, make: (m) => el("strong", null, ...inline(m[1])) },
  { re: /^__(?=\S)([\s\S]*?\S)__(?!\w)/, make: (m) => el("strong", null, ...inline(m[1])) },
  { re: /^~~(?=\S)([\s\S]*?\S)~~/, make: (m) => el("del", null, ...inline(m[1])) },
  { re: /^\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)/, make: (m) => el("em", null, ...inline(m[1])) },
  { re: /^_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/, make: (m) => el("em", null, ...inline(m[1])) },
  // backslash escape
  { re: /^\\([\\`*_{}\[\]()#+\-.!~|>])/, make: (m) => m[1] },
];

function link(href, kids) {
  if (/^https?:\/\//i.test(href)) {
    const a = el("a", null, ...kids);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }
  // file:// and workspace links can't be opened from the browser; show them as a file reference.
  const s = el("span", "md-ref", ...kids);
  s.title = href;
  return s;
}

/** Parses inline Markdown into an array of nodes/strings. */
function inline(text) {
  const out = [];
  let buf = "";
  let i = 0;
  // Only stop scanning at characters that can start an inline token.
  const special = /[`!\[<h*_~\\]/;
  while (i < text.length) {
    const ch = text[i];
    if (special.test(ch)) {
      const prev = text[i - 1];
      const rest = text.slice(i);
      let matched = false;
      for (const rule of INLINE) {
        // Intraword underscores (snake_case) are not emphasis.
        if (ch === "_" && prev && /\w/.test(prev)) break;
        if (ch === "h" && prev && /\w/.test(prev)) break;
        const m = rule.re.exec(rest);
        if (m) {
          if (buf) out.push(buf), (buf = "");
          out.push(rule.make(m));
          i += m[0].length;
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }
    buf += ch;
    i++;
  }
  if (buf) out.push(buf);
  // Hard line breaks inside a paragraph.
  return out.flatMap((n) => (typeof n === "string" && n.includes("\n") ? n.split("\n").flatMap((s, j) => (j ? [el("br"), s] : [s])) : [n]));
}

// ---------- blocks ----------

const RE = {
  fence: /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/,
  heading: /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
  hr: /^ {0,3}([-*_])(\s*\1){2,}\s*$/,
  quote: /^ {0,3}>\s?(.*)$/,
  item: /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
};

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function startsBlock(line, next) {
  return (
    RE.fence.test(line) || RE.heading.test(line) || RE.hr.test(line) || RE.quote.test(line) || RE.item.test(line) ||
    (line.includes("|") && next !== undefined && RE.tableSep.test(next))
  );
}

function blocks(lines) {
  const frag = document.createDocumentFragment();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    let m;
    if ((m = RE.fence.exec(line))) {
      const marker = m[1];
      const lang = m[2];
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
      i++; // closing fence (or end of text while still streaming)
      const wrap = el("div", "md-code");
      if (lang) wrap.append(el("div", "md-lang", lang));
      wrap.append(el("pre", null, el("code", null, body.join("\n"))));
      frag.append(wrap);
      continue;
    }
    if ((m = RE.heading.exec(line))) {
      frag.append(el(`h${m[1].length}`, null, ...inline(m[2])));
      i++;
      continue;
    }
    if (RE.hr.test(line)) {
      frag.append(el("hr"));
      i++;
      continue;
    }
    if (RE.quote.test(line)) {
      const inner = [];
      while (i < lines.length && lines[i].trim() && (m = RE.quote.exec(lines[i]))) inner.push(m[1]), i++;
      const bq = el("blockquote");
      bq.append(blocks(inner));
      frag.append(bq);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && RE.tableSep.test(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      i += 2;
      const table = el("table");
      const thead = el("thead");
      const tr = el("tr");
      head.forEach((c, j) => {
        const th = el("th", null, ...inline(c));
        if (aligns[j]) th.style.textAlign = aligns[j];
        tr.append(th);
      });
      thead.append(tr);
      const tbody = el("tbody");
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        const row = el("tr");
        splitRow(lines[i]).forEach((c, j) => {
          const td = el("td", null, ...inline(c));
          if (aligns[j]) td.style.textAlign = aligns[j];
          row.append(td);
        });
        tbody.append(row);
        i++;
      }
      table.append(thead, tbody);
      frag.append(el("div", "md-table", table));
      continue;
    }
    if (RE.item.test(line)) {
      const [list, next] = parseList(lines, i);
      frag.append(list);
      i = next;
      continue;
    }

    // Paragraph: until a blank line or the start of another block.
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) para.push(lines[i++].trim());
    frag.append(el("p", null, ...inline(para.join("\n"))));
  }
  return frag;
}

function parseList(lines, start) {
  const first = RE.item.exec(lines[start]);
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const list = el(ordered ? "ol" : "ul");
  if (ordered && parseInt(first[2], 10) !== 1) list.start = parseInt(first[2], 10);
  let i = start;
  while (i < lines.length) {
    const m = RE.item.exec(lines[i]);
    if (!m || m[1].length < indent) {
      // Lazy continuation line, or the list ended.
      if (m || !lines[i].trim() || startsBlock(lines[i], lines[i + 1]) || lines[i].search(/\S/) <= indent) {
        if (!lines[i].trim() && i + 1 < lines.length && RE.item.test(lines[i + 1]) && RE.item.exec(lines[i + 1])[1].length >= indent) {
          i++; // blank line between items
          continue;
        }
        break;
      }
    }
    if (m && m[1].length > indent) {
      // Nested list belongs to the previous item.
      const [sub, next] = parseList(lines, i);
      (list.lastElementChild ?? list).append(sub);
      i = next;
      continue;
    }
    if (!m) {
      // Continuation text of the previous item.
      list.lastElementChild?.append(el("br"), ...inline(lines[i].trim()));
      i++;
      continue;
    }
    if (ordered !== /\d/.test(m[2])) break;
    const li = el("li");
    let text = m[3];
    const task = /^\[([ xX])\]\s+(.*)$/.exec(text);
    if (task) {
      const box = el("input");
      box.type = "checkbox";
      box.disabled = true;
      box.checked = task[1] !== " ";
      li.className = "md-task";
      li.append(box, " ");
      text = task[2];
    }
    li.append(...inline(text));
    // Fenced code inside a list item (indented).
    if (i + 1 < lines.length && RE.fence.test(lines[i + 1].trimStart()) && lines[i + 1].search(/\S/) > indent) {
      const body = [];
      let j = i + 1;
      const pad = lines[j].search(/\S/);
      const marker = RE.fence.exec(lines[j].trimStart())[1];
      j++;
      while (j < lines.length && !lines[j].trimStart().startsWith(marker)) body.push(lines[j++].slice(pad));
      li.append(blocks([lines[i + 1].trimStart(), ...body, marker]));
      i = j + 1;
      list.append(li);
      continue;
    }
    list.append(li);
    i++;
  }
  return [list, i];
}

/** Renders Markdown text into a container element with class "md". */
export function renderMarkdown(text) {
  const root = el("div", "md");
  root.append(blocks(String(text ?? "").replace(/\r\n?/g, "\n").split("\n")));
  return root;
}
