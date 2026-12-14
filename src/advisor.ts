// The Context Advisor: looks through logged requests for context that costs tokens without
// helping, and says how to change it in the harness itself. It only reads the log; it never
// changes what is sent to the model.

import crypto from "node:crypto";
import type { Store } from "./store.js";
import type { LogRecord, Part } from "./types.js";

export type FindingKind =
  | "unusedTools"
  | "rareTools"
  | "resentResults"
  | "duplicateAttachments"
  | "unusedAttachments"
  | "instructionFiles"
  | "contextPressure"
  | "cacheBreaks";

export interface FindingItem {
  label: string;
  detail?: string;
  /** Estimated tokens for this item (per request, or in total; see the finding). */
  tokens?: number;
  count?: number;
  /** MCP server, for tools. */
  group?: string;
  /** Requests where it happens, newest first (a few). */
  requests?: string[];
  /** Two requests to open side by side. */
  compare?: [string, string];
}

export interface Finding {
  id: string;
  kind: FindingKind;
  severity: "high" | "medium" | "low" | "info";
  title: string;
  summary: string;
  /** Estimated tokens it adds to each request. */
  perRequest?: number;
  /** Estimated tokens over the period. */
  total: number;
  /** Most of these tokens were probably read from the prompt cache, so they cost less than full price. */
  mostlyCached?: boolean;
  fix: string[];
  items: FindingItem[];
}

export interface Advice {
  harness: string;
  days: number;
  since: number;
  requests: number;
  conversations: number;
  /** Tokens per request that the findings say could go. */
  perRequest: number;
  /** Tokens over the period that could go (unused tools, resent results, duplicates). */
  total: number;
  /** Tokens sent at full price because the prompt cache wasn't reused. */
  uncached: number;
  findings: Finding[];
}

export interface RequestHint {
  kind: "resentResult" | "duplicateAttachment";
  text: string;
  tokens: number;
}

const est = (chars: number) => Math.max(1, Math.round(chars / 4));
const key = (s: string) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const severityFor = (total: number): Finding["severity"] => (total >= 100_000 ? "high" : total >= 20_000 ? "medium" : "low");

/** Cache entries usually live about 5 minutes after their last use (Anthropic's default; OpenAI is similar). */
const CACHE_TTL_MS = 5 * 60_000;
const INSTRUCTION_FILE = /(CLAUDE(?:\.local)?\.md|AGENTS\.md|copilot-instructions\.md|[\w.-]+\.instructions\.md|GEMINI\.md)/g;

// ---------- reading a request ----------

interface AttachmentItem {
  name: string;
  key: string;
  chars: number;
}

/** Splits a tagged context part into the files it carries (<attachment filePath=…>), or treats it as one item. */
function attachmentItems(p: Part): AttachmentItem[] {
  const text = p.text ?? "";
  const out: AttachmentItem[] = [];
  const re = /<attachment\b([^>]*)>([\s\S]*?)<\/attachment>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const attrs = m[1];
    const name = /(?:filePath|path|id)="([^"]+)"/.exec(attrs)?.[1] ?? "attachment";
    if (m[2].trim().length < 200) continue; // tiny items aren't worth reporting
    out.push({ name, key: key(m[2]), chars: m[2].length });
  }
  if (out.length || text.length < 400) return out;
  return [{ name: p.tag ? `<${p.tag}>` : "attached context", key: key(text), chars: text.length }];
}

const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const isUserText = (m: { role: string; parts: Part[] }) => m.role === "user" && m.parts.some((p) => p.type !== "toolResult");

interface ToolResultInfo {
  key: string;
  name: string;
  chars: number;
  /** How many of your messages came after it. */
  turnsAgo: number;
}

interface Digest {
  id: string;
  ts: number;
  end: number;
  conv: string;
  title?: string;
  model?: string;
  input?: number;
  cached?: number;
  tools: Array<{ name: string; chars: number }>;
  toolsKey: string;
  systemKey: string;
  systemChars: number;
  msgKeys: string[];
  calls: string[];
  results: ToolResultInfo[];
  attachments: AttachmentItem[];
  repeated: AttachmentItem[];
  instructionFiles: Array<{ name: string; chars: number }>;
  answer: string;
  contextLimit?: number;
}

function toolResults(r: LogRecord): ToolResultInfo[] {
  const msgs = r.parsed?.messages ?? [];
  const names = new Map<string, string>();
  for (const m of msgs) for (const p of m.parts) if (p.type === "toolCall" && p.callId) names.set(p.callId, p.name ?? "tool");
  const out: ToolResultInfo[] = [];
  let userAfter = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    for (const p of m.parts) {
      if (p.type !== "toolResult") continue;
      const text = p.text ?? "";
      out.push({ key: p.callId ?? key(text), name: (p.callId && names.get(p.callId)) || p.name || "tool", chars: text.length, turnsAgo: userAfter });
    }
    if (isUserText(m)) userAfter++;
  }
  return out;
}

function attachmentsOf(r: LogRecord): { latest: AttachmentItem[]; repeated: AttachmentItem[] } {
  const msgs = r.parsed?.messages ?? [];
  const latest: AttachmentItem[] = [];
  const earlier = new Set<string>();
  for (const m of msgs)
    for (const p of m.parts) {
      if (p.type !== "text" || !p.tag) continue;
      if (p.category === "attachments") latest.push(...attachmentItems(p));
      else if (p.category === "history") for (const it of attachmentItems(p)) earlier.add(it.key);
    }
  const seen = new Set<string>();
  const repeated: AttachmentItem[] = [];
  for (const it of latest) {
    if (earlier.has(it.key) || seen.has(it.key)) repeated.push(it);
    seen.add(it.key);
  }
  return { latest, repeated };
}

function instructionFilesOf(r: LogRecord): Array<{ name: string; chars: number }> {
  const ex = r.parsed;
  if (!ex) return [];
  // The first message usually carries the memory files (Claude Code) or instructions (Copilot).
  const first = ex.messages.find(isUserText);
  const parts = [...ex.system, ...(first?.parts ?? [])];
  const found = new Map<string, number>();
  for (const p of parts) {
    const text = p.text ?? "";
    const hits = [...text.matchAll(INSTRUCTION_FILE)];
    if (!hits.length) continue;
    // Give each file the text from where it's named until the next file is named.
    for (let i = 0; i < hits.length; i++) {
      const name = hits[i][1];
      const from = hits[i].index!;
      const to = i + 1 < hits.length ? hits[i + 1].index! : text.length;
      if (to - from < 200) continue;
      found.set(name, Math.max(found.get(name) ?? 0, to - from));
    }
  }
  return [...found].map(([name, chars]) => ({ name, chars }));
}

function digest(r: LogRecord, limits: Map<string, number>): Digest {
  const ex = r.parsed!;
  const tools = ex.tools.map((t) => ({ name: t.name, chars: JSON.stringify({ name: t.name, description: t.description, schema: t.schema }).length }));
  const systemText = ex.system.map((p) => p.text ?? "").join("\n");
  const { latest, repeated } = attachmentsOf(r);
  const answer = [ex.response?.text ?? "", ...(ex.response?.toolCalls ?? []).map((c) => c.args)].join("\n").slice(0, 200_000);
  return {
    id: r.id,
    ts: r.ts,
    end: r.ts + (r.durationMs ?? 0),
    conv: r.conversation ?? r.interaction ?? r.id,
    title: r.title,
    model: r.model ?? ex.model,
    input: ex.usage?.input,
    cached: ex.usage?.cached,
    tools,
    toolsKey: key(JSON.stringify(tools.map((t) => t.name)) + tools.map((t) => t.chars).join(",")),
    systemKey: key(systemText),
    systemChars: systemText.length,
    msgKeys: ex.messages.map((m) => key(JSON.stringify(m))),
    calls: (ex.response?.toolCalls ?? []).map((c) => c.name),
    results: toolResults(r),
    attachments: latest,
    repeated,
    instructionFiles: instructionFilesOf(r),
    answer,
    contextLimit: contextLimitFor(r, limits),
  };
}

// ---------- context limits ----------

/** Copilot lists each model's prompt limit in its /models response. */
export function copilotLimits(store: Store): Map<string, number> {
  const out = new Map<string, number>();
  const r = store.latestOfKind("copilot", "models");
  if (!r) return out;
  try {
    const data = JSON.parse(r.resBody)?.data;
    if (Array.isArray(data))
      for (const m of data) {
        const lim = m?.capabilities?.limits;
        const n = lim?.max_prompt_tokens ?? lim?.max_context_window_tokens;
        if (m?.id && typeof n === "number") out.set(m.id, n);
      }
  } catch {
    /* not JSON */
  }
  return out;
}

function contextLimitFor(r: LogRecord, limits: Map<string, number>): number | undefined {
  const model = r.model ?? r.parsed?.model;
  if (!model) return undefined;
  if (limits.has(model)) return limits.get(model);
  if (r.parsed?.api === "anthropic-messages" || /^claude/i.test(model)) {
    const beta = r.reqHeaders["anthropic-beta"] ?? "";
    return /context-1m/.test(beta) || /\[1m\]/.test(model) ? 1_000_000 : 200_000;
  }
  return undefined;
}

// ---------- how to fix, per harness ----------

function mcpServer(tool: string): string | undefined {
  // Claude Code: mcp__server__tool. Copilot: mcp_server_tool.
  const m = /^mcp__([^_].*?)__/.exec(tool) ?? /^mcp_([^_]+)_/.exec(tool);
  return m?.[1];
}

function fixFor(kind: FindingKind, harness: string, ctx: { tools?: string[]; servers?: string[] } = {}): string[] {
  const claude = harness === "claude";
  const tools = (ctx.tools ?? []).slice(0, 6);
  switch (kind) {
    case "unusedTools":
    case "rareTools":
      return claude
        ? [
            ...(tools.length ? [`Start Claude Code without them: claude --disallowedTools ${tools.map((t) => `"${t}"`).join(" ")}`] : []),
            ...(ctx.servers?.length ? [`For a whole MCP server you don't use, remove or disable it (claude mcp remove ${ctx.servers[0]}, or /mcp inside Claude Code).`] : []),
            "Keep any tool you might still need: a removed tool can't be used at all, so the model may take a longer route instead.",
          ]
        : [
            "In the Copilot Chat box, open the tools picker (the tools icon, or Configure Tools…) and untick the tools you don't use.",
            ...(ctx.servers?.length ? [`For a whole MCP server, stop or remove it (MCP: List Servers in the Command Palette, or edit mcp.json). Servers here: ${ctx.servers.join(", ")}.`] : []),
            "Keep any tool you might still need: an unticked tool can't be used at all.",
          ];
    case "resentResults":
      return claude
        ? [
            "Use /compact when a task is done, or /clear when you change topic: old tool output is otherwise sent again with every message.",
            "Ask for shorter output where you can, for example \"run the tests and show only failures\" or piping through tail.",
          ]
        : [
            "Start a new chat when you change topic: a chat sends its old tool output again with every message.",
            "Ask for shorter output where you can, for example \"run the tests and show only failures\".",
          ];
    case "duplicateAttachments":
      return claude
        ? ["Mention a file once: after Claude Code has read it, it's already in the conversation.", "Use /compact if a long conversation has picked up many copies of the same file."]
        : ["Remove files from the chat's attached context when they're already in the conversation, or start a new chat.", "Check whether the current editor file is attached automatically (the eye icon on the file chip) and turn that off if you don't need it."];
    case "unusedAttachments":
      return claude
        ? ["Mention only the files the task needs. Claude Code can read others itself when it needs them."]
        : ["Attach only the files the task needs. Copilot can search the workspace itself when it needs more.", "Turn off the automatically attached current file (the eye icon on its chip) if it's often unrelated."];
    case "instructionFiles":
      return claude
        ? ["Keep CLAUDE.md short: rules the model needs on every request. Move detail into separate files and say when to read them.", "Remove instructions that are out of date; every line is sent with every request."]
        : ["Keep .github/copilot-instructions.md and *.instructions.md short; they're sent with every request they apply to.", "Use applyTo patterns in *.instructions.md so a file is only included for the files it's about."];
    case "contextPressure":
      return claude
        ? ["Use /compact before the window fills, or /clear and start fresh with a short summary.", "Split long tasks into separate conversations."]
        : ["Start a new chat for a new task; long chats get summarised automatically and can lose detail.", "Split long tasks into separate chats."];
    case "cacheBreaks":
      return [
        "Idle gaps over about 5 minutes let the cache expire: the next message pays full price for the whole context.",
        claude
          ? "Changing tools or MCP servers mid-conversation (or switching model) changes the start of the request and resets the cache."
          : "Changing tools, MCP servers or the model mid-chat changes the start of the request and resets the cache.",
      ];
  }
}

// ---------- the checks ----------

export interface AdviceOptions {
  days: number;
  background: string[];
}

export function advise(store: Store, harness: string, { days, background }: AdviceOptions): Advice {
  const since = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const limits = harness === "copilot" ? copilotLimits(store) : new Map<string, number>();
  const ds: Digest[] = [];
  for (const r of store.chatRecords(harness, since)) {
    if (!r.parsed || (r.intent && background.includes(r.intent)) || r.replayOf) continue;
    ds.push(digest(r, limits));
  }
  const byConv = new Map<string, Digest[]>();
  for (const d of ds) byConv.set(d.conv, [...(byConv.get(d.conv) ?? []), d]);

  const findings: Finding[] = [];
  const newestFirst = (ids: string[]) => [...ids].reverse().slice(0, 5);

  // Tools: offered vs called, over requests that still offer the newest tool set.
  if (ds.length) {
    const stats = new Map<string, { offered: number; called: number; chars: number; requests: string[] }>();
    for (const d of ds) {
      for (const t of d.tools) {
        const s = stats.get(t.name) ?? { offered: 0, called: 0, chars: t.chars, requests: [] };
        s.offered++;
        s.chars = t.chars;
        s.requests.push(d.id);
        stats.set(t.name, s);
      }
      for (const c of d.calls) stats.get(c) && stats.get(c)!.called++;
    }
    // Tools still offered lately (not ones dropped in an earlier version of the harness).
    const current = new Set(ds.slice(-10).flatMap((d) => d.tools.map((t) => t.name)));
    const unused = [...stats].filter(([n, s]) => current.has(n) && s.called === 0 && s.offered >= 5);
    if (unused.length) {
      const perRequest = unused.reduce((a, [, s]) => a + est(s.chars), 0);
      const total = unused.reduce((a, [, s]) => a + est(s.chars) * s.offered, 0);
      const servers = [...new Set(unused.map(([n]) => mcpServer(n)).filter((x): x is string => !!x))];
      findings.push({
        id: `unusedTools:${harness}`,
        kind: "unusedTools",
        severity: severityFor(total),
        title: `${plural(unused.length, "tool")} offered but never called`,
        summary: `Their definitions add about ${fmt(perRequest)} tokens to every request, and the model didn't call them once in the ${plural(Math.max(...unused.map(([, s]) => s.offered)), "request")} that offered them.`,
        perRequest,
        total,
        mostlyCached: true,
        fix: fixFor("unusedTools", harness, { tools: unused.sort((a, b) => b[1].chars - a[1].chars).map(([n]) => n), servers }),
        items: unused
          .sort((a, b) => b[1].chars - a[1].chars)
          .map(([name, s]) => ({ label: name, group: mcpServer(name), tokens: est(s.chars), count: s.offered, detail: `offered ${plural(s.offered, "time")}, never called` })),
      });
    }
    const rare = [...stats].filter(([n, s]) => current.has(n) && s.called > 0 && s.offered >= 50 && s.called / s.offered < 0.02);
    if (rare.length) {
      const total = rare.reduce((a, [, s]) => a + est(s.chars) * s.offered, 0);
      findings.push({
        id: `rareTools:${harness}`,
        kind: "rareTools",
        severity: "low",
        title: `${plural(rare.length, "tool")} almost never called`,
        summary: "Called in under 2% of the requests that offered them. Worth keeping only if you need them when they are used.",
        perRequest: rare.reduce((a, [, s]) => a + est(s.chars), 0),
        total,
        mostlyCached: true,
        fix: fixFor("rareTools", harness, { tools: rare.map(([n]) => n), servers: [...new Set(rare.map(([n]) => mcpServer(n)).filter((x): x is string => !!x))] }),
        items: rare.map(([name, s]) => ({ label: name, group: mcpServer(name), tokens: est(s.chars), count: s.called, detail: `called ${plural(s.called, "time")} in ${plural(s.offered, "request")}` })),
      });
    }
  }

  // Tool results carried into later turns.
  {
    const carried = new Map<string, { name: string; chars: number; times: number; maxAgo: number; conv: string; title?: string; requests: string[] }>();
    for (const d of ds)
      for (const t of d.results) {
        if (t.turnsAgo < 1 || t.chars < 4000) continue;
        const k = `${d.conv}:${t.key}`;
        const c = carried.get(k) ?? { name: t.name, chars: t.chars, times: 0, maxAgo: 0, conv: d.conv, title: d.title, requests: [] };
        c.times++;
        c.maxAgo = Math.max(c.maxAgo, t.turnsAgo);
        c.requests.push(d.id);
        carried.set(k, c);
      }
    const heavy = [...carried.values()].filter((c) => c.times >= 3);
    if (heavy.length) {
      const total = heavy.reduce((a, c) => a + est(c.chars) * c.times, 0);
      findings.push({
        id: `resentResults:${harness}`,
        kind: "resentResults",
        severity: severityFor(total),
        title: `${plural(heavy.length, "large tool result")} sent again in later messages`,
        summary: `Tool output from earlier turns kept riding along: about ${fmt(total)} tokens in total. Usually cached, so cheaper, but it fills the context window and can distract the model.`,
        perRequest: Math.round(total / Math.max(1, ds.length)),
        total,
        mostlyCached: true,
        fix: fixFor("resentResults", harness),
        items: heavy
          .sort((a, b) => est(b.chars) * b.times - est(a.chars) * a.times)
          .slice(0, 30)
          .map((c) => ({ label: c.name, detail: `${c.title ? `“${c.title}” · ` : ""}sent again ${plural(c.times, "time")}, up to ${plural(c.maxAgo, "turn")} after it was made`, tokens: est(c.chars), count: c.times, requests: newestFirst(c.requests) })),
      });
    }
  }

  // The same file attached again.
  {
    const dup = new Map<string, { name: string; chars: number; times: number; requests: string[] }>();
    for (const d of ds)
      for (const it of d.repeated) {
        const c = dup.get(it.key) ?? { name: it.name, chars: it.chars, times: 0, requests: [] };
        c.times++;
        c.requests.push(d.id);
        dup.set(it.key, c);
      }
    if (dup.size) {
      const total = [...dup.values()].reduce((a, c) => a + est(c.chars) * c.times, 0);
      findings.push({
        id: `duplicateAttachments:${harness}`,
        kind: "duplicateAttachments",
        severity: severityFor(total),
        title: `${plural(dup.size, "file")} attached again while already in the conversation`,
        summary: `The same content was attached a second time, about ${fmt(total)} tokens that the model had already seen.`,
        perRequest: Math.round(total / Math.max(1, ds.length)),
        total,
        fix: fixFor("duplicateAttachments", harness),
        items: [...dup.values()].sort((a, b) => b.chars * b.times - a.chars * a.times).slice(0, 30).map((c) => ({ label: baseName(c.name), detail: c.name, tokens: est(c.chars), count: c.times, requests: newestFirst(c.requests) })),
      });
    }
  }

  // Files attached again and again but never mentioned in an answer or tool call.
  {
    const files = new Map<string, { path: string; chars: number; times: number; mentioned: boolean; requests: string[] }>();
    for (const [, list] of byConv) {
      const answers = list.map((d) => d.answer.toLowerCase()).join("\n");
      for (const d of list)
        for (const it of d.attachments) {
          if (!/[\\/.]/.test(it.name) || it.name.startsWith("<")) continue;
          const f = files.get(it.name) ?? { path: it.name, chars: it.chars, times: 0, mentioned: false, requests: [] };
          f.times++;
          f.chars = Math.max(f.chars, it.chars);
          f.requests.push(d.id);
          if (answers.includes(baseName(it.name).toLowerCase())) f.mentioned = true;
          files.set(it.name, f);
        }
    }
    const unused = [...files.values()].filter((f) => !f.mentioned && f.times >= 3 && f.chars >= 2000);
    if (unused.length) {
      const total = unused.reduce((a, f) => a + est(f.chars) * f.times, 0);
      findings.push({
        id: `unusedAttachments:${harness}`,
        kind: "unusedAttachments",
        severity: total >= 20_000 ? "medium" : "low",
        title: `${plural(unused.length, "file")} attached often but probably not used`,
        summary: "Attached at least 3 times, but never named in an answer or tool call. A guess: the model may still have read them.",
        total,
        fix: fixFor("unusedAttachments", harness),
        items: unused.sort((a, b) => b.chars * b.times - a.chars * a.times).slice(0, 30).map((f) => ({ label: baseName(f.path), detail: f.path, tokens: est(f.chars), count: f.times, requests: newestFirst(f.requests) })),
      });
    }
  }

  // Instruction and memory files, and how they grew.
  {
    const seen = new Map<string, { first: number; last: number; max: number; times: number; requests: string[] }>();
    for (const d of ds)
      for (const f of d.instructionFiles) {
        const s = seen.get(f.name) ?? { first: f.chars, last: f.chars, max: f.chars, times: 0, requests: [] };
        s.last = f.chars;
        s.max = Math.max(s.max, f.chars);
        s.times++;
        s.requests.push(d.id);
        seen.set(f.name, s);
      }
    const big = [...seen].filter(([, s]) => est(s.last) >= 1000 || s.last - s.first >= 2000);
    if (big.length) {
      const perRequest = big.reduce((a, [, s]) => a + est(s.last), 0);
      findings.push({
        id: `instructionFiles:${harness}`,
        kind: "instructionFiles",
        severity: perRequest >= 5000 ? "medium" : "info",
        title: `Instruction files add about ${fmt(perRequest)} tokens to each conversation`,
        summary: "These are sent at the start of every conversation. Fine when every line earns its place.",
        perRequest,
        total: big.reduce((a, [, s]) => a + est(s.last) * s.times, 0),
        mostlyCached: true,
        fix: fixFor("instructionFiles", harness),
        items: big.map(([name, s]) => ({
          label: name,
          tokens: est(s.last),
          count: s.times,
          detail: s.last > s.first * 1.1 ? `grew from about ${fmt(est(s.first))} to ${fmt(est(s.last))} tokens` : `in ${plural(s.times, "request")}`,
          requests: newestFirst(s.requests),
        })),
      });
    }
    // The system prompt itself.
    if (ds.length >= 2) {
      const first = ds[0].systemChars;
      const last = ds[ds.length - 1].systemChars;
      if (last - first >= 2000 && last > first * 1.1) {
        findings.push({
          id: `systemGrowth:${harness}`,
          kind: "instructionFiles",
          severity: "info",
          title: `The system prompt grew by about ${fmt(est(last - first))} tokens`,
          summary: `From about ${fmt(est(first))} to ${fmt(est(last))} tokens in this period, usually after an update or new settings. The Prompts page shows exactly what changed.`,
          perRequest: est(last - first),
          total: 0,
          fix: ["Open the Prompts page to see the diff between versions."],
          items: [],
        });
      }
    }
  }

  // Conversations close to the context window, and automatic summaries.
  {
    const items: FindingItem[] = [];
    for (const [, list] of byConv) {
      let peak = 0;
      let peakId = "";
      let compactions = 0;
      let limit: number | undefined;
      for (let i = 0; i < list.length; i++) {
        const d = list[i];
        limit = d.contextLimit ?? limit;
        if ((d.input ?? 0) > peak) {
          peak = d.input ?? 0;
          peakId = d.id;
        }
        const prev = list[i - 1];
        if (prev?.input && d.input && prev.input > 20_000 && d.input < prev.input * 0.6) compactions++;
      }
      const share = limit ? peak / limit : 0;
      if (share >= 0.8 || compactions > 0)
        items.push({
          label: list[list.length - 1].title ?? list[0].title ?? "Conversation",
          detail: [limit ? `peak ${Math.round(share * 100)}% of the ${fmt(limit)}-token window` : `peak ${fmt(peak)} tokens`, compactions ? `summarised ${plural(compactions, "time")}` : ""].filter(Boolean).join(" · "),
          tokens: peak,
          requests: [peakId],
        });
    }
    if (items.length)
      findings.push({
        id: `contextPressure:${harness}`,
        kind: "contextPressure",
        severity: items.length >= 3 ? "medium" : "low",
        title: `${plural(items.length, "conversation")} came close to the context limit`,
        summary: "Near the limit, the harness summarises or drops older context, and answers can lose detail from earlier in the conversation.",
        total: 0,
        fix: fixFor("contextPressure", harness),
        items: items.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0)).slice(0, 30),
      });
  }

  // The prompt cache not being reused between consecutive requests.
  let uncached = 0;
  if (ds.some((d) => (d.cached ?? 0) > 0)) {
    const items: FindingItem[] = [];
    const causes = new Map<string, number>();
    for (const [, list] of byConv)
      for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1];
        const d = list[i];
        if (!prev.input || !d.input || prev.input < 2048 || d.model !== prev.model) continue;
        if ((d.cached ?? 0) >= prev.input * 0.5) continue;
        if (d.input < prev.input * 0.6) continue; // summarised: a new prefix is expected
        const gap = d.ts - prev.end;
        let cause: string;
        const when = gap > CACHE_TTL_MS ? `${Math.round(gap / 60_000)} min after the previous request` : `${Math.max(0, Math.round(gap / 1000))} s after the previous request`;
        if (gap > CACHE_TTL_MS) cause = "idle long enough for the cache to expire";
        else if (d.toolsKey !== prev.toolsKey) cause = "the tool list or a tool definition changed";
        else if (d.systemKey !== prev.systemKey) cause = "the system prompt changed";
        else {
          const diverge = prev.msgKeys.findIndex((k, j) => d.msgKeys[j] !== k);
          cause = diverge >= 0 && diverge < prev.msgKeys.length - 1 ? `earlier messages changed (from message ${diverge + 1})` : "the provider didn't reuse the cache";
        }
        const lost = Math.max(0, prev.input - (d.cached ?? 0));
        uncached += lost;
        const group = cause.startsWith("idle") ? "Cache expired while idle" : cause.charAt(0).toUpperCase() + cause.slice(1);
        causes.set(cause.startsWith("idle") ? "the cache expired while idle" : cause, (causes.get(cause.startsWith("idle") ? "the cache expired while idle" : cause) ?? 0) + 1);
        items.push({ label: d.title ?? "Request", detail: `${new Date(d.ts).toISOString()}|${when}`, tokens: lost, group, compare: [prev.id, d.id], requests: [d.id] });
      }
    if (items.length)
      findings.push({
        id: `cacheBreaks:${harness}`,
        kind: "cacheBreaks",
        severity: severityFor(uncached),
        title: `The prompt cache was missed ${plural(items.length, "time")}`,
        summary: `About ${fmt(uncached)} tokens were sent at full price that could otherwise have come from the cache. Why: ${[...causes].map(([c, n]) => `${c} (${n})`).join(", ")}.`,
        total: uncached,
        fix: fixFor("cacheBreaks", harness),
        items: items.sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0)).slice(0, 30),
      });
  }

  const savable = findings.filter((f) => ["unusedTools", "resentResults", "duplicateAttachments"].includes(f.kind));
  const order: Record<Finding["severity"], number> = { high: 0, medium: 1, low: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || b.total - a.total);
  return {
    harness,
    days,
    since,
    requests: ds.length,
    conversations: byConv.size,
    perRequest: savable.reduce((a, f) => a + (f.perRequest ?? 0), 0),
    total: savable.reduce((a, f) => a + f.total, 0),
    uncached,
    findings,
  };
}

/** Notes for one request: what in it is probably not needed. */
export function requestHints(r: LogRecord): RequestHint[] {
  if (!r.parsed || r.kind !== "chat") return [];
  const hints: RequestHint[] = [];
  const old = toolResults(r).filter((t) => t.turnsAgo >= 1 && t.chars >= 4000);
  if (old.length) {
    const tokens = old.reduce((a, t) => a + est(t.chars), 0);
    const oldest = Math.max(...old.map((t) => t.turnsAgo));
    hints.push({
      kind: "resentResult",
      tokens,
      text: `${plural(old.length, "large tool result")} from earlier turns ${old.length === 1 ? "is" : "are"} sent again here (about ${fmt(tokens)} tokens, the oldest from ${plural(oldest, "turn")} ago): ${[...new Set(old.map((t) => t.name))].slice(0, 4).join(", ")}.`,
    });
  }
  const { repeated } = attachmentsOf(r);
  if (repeated.length) {
    const tokens = repeated.reduce((a, it) => a + est(it.chars), 0);
    hints.push({
      kind: "duplicateAttachment",
      tokens,
      text: `${repeated.map((it) => baseName(it.name)).slice(0, 4).join(", ")} ${repeated.length === 1 ? "is" : "are"} attached again although already in the conversation (about ${fmt(tokens)} tokens).`,
    });
  }
  return hints;
}
