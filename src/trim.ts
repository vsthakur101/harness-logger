// Opt-in trim rules: the proxy can leave out context that the Advisor found wasteful.
// Rules are off until you create them, start in dry run (nothing changes, only an estimate is
// logged), and are built to keep the prompt cache working:
// - a conversation's tool removals are fixed at its first request
// - old tool output is shortened in blocks of turns, so the shortened part only grows now and then
// - a repeated file is replaced the same way in every request that carries it
// If anything goes wrong, the original request is sent unchanged.

import crypto from "node:crypto";
import { detectFormat, firstUserText, parseExchange } from "./parsers/index.js";
import type { ApiFormat } from "./types.js";

export type TrimKind = "removeTools" | "shortenResults" | "dropDuplicates";
export type TrimMode = "off" | "dry" | "on";

export interface TrimRule {
  id: string;
  harness: string;
  kind: TrimKind;
  mode: TrimMode;
  createdAt: number;
  /** removeTools: names to leave out. */
  tools?: string[];
  /** shortenResults: shorten tool output this many of your messages old, or older. */
  olderThanTurns?: number;
  /** shortenResults: only output at least this big (estimated tokens). */
  minTokens?: number;
}

export interface TrimChange {
  rule: string;
  kind: TrimKind;
  what: string;
  tokens: number;
}

export interface TrimInfo {
  /** What was left out of the request the model received. */
  applied: TrimChange[];
  /** What dry-run rules would have left out. */
  dry: TrimChange[];
  saved: number;
  wouldSave: number;
}

export interface TrimResult {
  /** The body to send: the original string when nothing changed. */
  body: string;
  changed: boolean;
  info: TrimInfo;
}

export const SHORTEN_DEFAULTS = { olderThanTurns: 8, minTokens: 1000 };
/** Old tool output is shortened in blocks of this many turns, so the cache resets only occasionally. */
const TURN_BLOCK = 4;

const est = (chars: number) => Math.max(1, Math.round(chars / 4));
const hash = (s: string) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
const asText = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.map((x: any) => (typeof x === "string" ? x : x?.text ?? "")).join("\n") : v == null ? "" : JSON.stringify(v));

// ---------- reading the raw request, per API format ----------

function toolName(api: ApiFormat, t: any): string | undefined {
  if (api === "openai-chat") return t?.function?.name ?? t?.name;
  return t?.name;
}

function messagesOf(api: ApiFormat, body: any): any[] {
  if (api === "openai-responses") return Array.isArray(body.input) ? body.input : [];
  return Array.isArray(body.messages) ? body.messages : [];
}

/** Tool names the conversation already used (calls in its history) or that the request forces. */
function toolsInUse(api: ApiFormat, body: any): Set<string> {
  const used = new Set<string>();
  for (const m of messagesOf(api, body)) {
    if (api === "openai-chat") for (const c of m?.tool_calls ?? []) c?.function?.name && used.add(c.function.name);
    else if (api === "openai-responses") m?.type === "function_call" && m.name && used.add(m.name);
    else if (Array.isArray(m?.content)) for (const b of m.content) b?.type === "tool_use" && b.name && used.add(b.name);
  }
  const choice = body.tool_choice;
  const forced = choice?.function?.name ?? choice?.name;
  if (typeof forced === "string") used.add(forced);
  return used;
}

/** Is this a message you wrote (as opposed to tool output sent back as a "user" message)? */
function isUserTurn(api: ApiFormat, m: any): boolean {
  if (api === "openai-responses") return m?.role === "user" && m?.type !== "function_call_output";
  if (m?.role !== "user") return false;
  if (api === "anthropic-messages" && Array.isArray(m.content)) return m.content.some((b: any) => b?.type !== "tool_result");
  return true;
}

interface ResultRef {
  turn: number;
  chars: number;
  label: string;
  replace(text: string): void;
}

/** Every tool result in the request, with the number of your messages that came before it. */
function toolResults(api: ApiFormat, body: any): { results: ResultRef[]; turns: number } {
  const msgs = messagesOf(api, body);
  const names = new Map<string, string>();
  for (const m of msgs) {
    if (api === "openai-chat") for (const c of m?.tool_calls ?? []) c?.id && names.set(c.id, c.function?.name);
    else if (api === "openai-responses") m?.type === "function_call" && names.set(m.call_id, m.name);
    else if (Array.isArray(m?.content)) for (const b of m.content) b?.type === "tool_use" && names.set(b.id, b.name);
  }
  const results: ResultRef[] = [];
  let turns = 0;
  for (const m of msgs) {
    if (isUserTurn(api, m)) turns++;
    const turn = turns;
    if (api === "openai-chat" && m?.role === "tool") {
      const text = asText(m.content);
      results.push({ turn, chars: text.length, label: names.get(m.tool_call_id) ?? "tool", replace: (t) => (m.content = t) });
    } else if (api === "openai-responses" && m?.type === "function_call_output") {
      const text = asText(m.output);
      results.push({ turn, chars: text.length, label: names.get(m.call_id) ?? "tool", replace: (t) => (m.output = t) });
    } else if (api === "anthropic-messages" && Array.isArray(m?.content)) {
      for (const b of m.content) {
        if (b?.type !== "tool_result") continue;
        const text = asText(b.content);
        // Only the content changes: the block keeps its id and any cache_control marker.
        results.push({ turn, chars: text.length, label: names.get(b.tool_use_id) ?? "tool", replace: (t) => (b.content = t) });
      }
    }
  }
  return { results, turns };
}

interface TextRef {
  get(): string;
  set(t: string): void;
}

/** The text pieces of your messages, in order. */
function userTexts(api: ApiFormat, body: any): TextRef[] {
  const out: TextRef[] = [];
  for (const m of messagesOf(api, body)) {
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") out.push({ get: () => m.content, set: (t) => (m.content = t) });
    else if (Array.isArray(m.content))
      for (const b of m.content)
        if (typeof b?.text === "string" && (b.type === "text" || b.type === "input_text")) out.push({ get: () => b.text, set: (t) => (b.text = t) });
  }
  return out;
}

// ---------- the transforms ----------

export interface Decisions {
  /** Tools removed for this conversation, fixed at its first request. */
  removed: Map<string, Set<string>>;
}

function removeTools(api: ApiFormat, body: any, rule: TrimRule, conv: string, decisions: Decisions | undefined, out: TrimChange[]) {
  if (!Array.isArray(body.tools) || !rule.tools?.length) return;
  const inUse = toolsInUse(api, body);
  const key = `${rule.id}:${conv}`;
  let set = decisions?.removed.get(key);
  if (!set) {
    set = new Set(rule.tools.filter((t) => !inUse.has(t)));
    if (decisions) {
      decisions.removed.set(key, set);
      if (decisions.removed.size > 5000) decisions.removed.delete(decisions.removed.keys().next().value!);
    }
  }
  const keep: any[] = [];
  for (const t of body.tools) {
    const name = toolName(api, t);
    // Never remove a tool the conversation used or the request asks for, even if the rule lists it.
    if (name && set.has(name) && !inUse.has(name)) out.push({ rule: rule.id, kind: "removeTools", what: name, tokens: est(JSON.stringify(t).length) });
    else keep.push(t);
  }
  if (keep.length !== body.tools.length) {
    body.tools = keep;
    // An empty list is rejected by some APIs; leave the field out instead.
    if (!keep.length) {
      delete body.tools;
      if (body.tool_choice === "auto" || body.tool_choice?.type === "auto") delete body.tool_choice;
    }
  }
}

function shortenResults(api: ApiFormat, body: any, rule: TrimRule, out: TrimChange[]) {
  const older = Math.max(1, rule.olderThanTurns ?? SHORTEN_DEFAULTS.olderThanTurns);
  const minChars = Math.max(1, rule.minTokens ?? SHORTEN_DEFAULTS.minTokens) * 4;
  const { results, turns } = toolResults(api, body);
  // Results from turns up to `cutoff` are shortened; cutoff moves in blocks, so it stays the same for several turns.
  const cutoff = Math.floor(Math.max(0, turns - older) / TURN_BLOCK) * TURN_BLOCK;
  if (!cutoff) return;
  for (const r of results) {
    if (r.turn > cutoff || r.chars < minChars) continue;
    r.replace(`[Output of ${r.label} shortened by harness-logger: about ${est(r.chars).toLocaleString("en-US")} tokens from an earlier turn. Run the tool again if you need it.]`);
    out.push({ rule: rule.id, kind: "shortenResults", what: `${r.label} output from turn ${r.turn}`, tokens: est(r.chars) - 30 });
  }
}

function dropDuplicates(api: ApiFormat, body: any, rule: TrimRule, out: TrimChange[]) {
  const seen = new Set<string>();
  for (const ref of userTexts(api, body)) {
    const text = ref.get();
    if (!text.includes("<attachment")) continue;
    let changed = false;
    const next = text.replace(/<attachment\b([^>]*)>([\s\S]*?)<\/attachment>/g, (all, attrs: string, inner: string) => {
      if (inner.trim().length < 200) return all;
      const k = hash(inner);
      if (!seen.has(k)) {
        seen.add(k);
        return all;
      }
      changed = true;
      const name = /(?:filePath|path|id)="([^"]+)"/.exec(attrs)?.[1] ?? "file";
      out.push({ rule: rule.id, kind: "dropDuplicates", what: name, tokens: est(inner.length) });
      return `<attachment${attrs}>[Same content as attached earlier in this conversation; left out by harness-logger.]</attachment>`;
    });
    if (changed) ref.set(next);
  }
}

function applyRule(api: ApiFormat, body: any, rule: TrimRule, conv: string, decisions: Decisions | undefined, out: TrimChange[]) {
  if (rule.kind === "removeTools") removeTools(api, body, rule, conv, decisions, out);
  else if (rule.kind === "shortenResults") shortenResults(api, body, rule, out);
  else if (rule.kind === "dropDuplicates") dropDuplicates(api, body, rule, out);
}

/** The conversation key the logger uses, so tool removals stay fixed per conversation. */
export function conversationKey(harness: string, path: string, raw: string): string | undefined {
  const ex = parseExchange(path, raw, "", undefined);
  const first = ex && firstUserText(ex);
  return first ? crypto.createHash("sha1").update(`${harness}\n${first}`).digest("hex").slice(0, 12) : undefined;
}

/**
 * Applies a harness's rules to a request body. "On" rules change what is sent; "dry" rules are
 * applied to a copy to estimate what they would leave out. Returns undefined for anything it
 * doesn't understand, so the caller sends the original.
 */
export function trimRequest(harness: string, path: string, raw: string, rules: TrimRule[], decisions?: Decisions): TrimResult | undefined {
  const active = rules.filter((r) => r.harness === harness && r.mode !== "off");
  if (!active.length) return undefined;
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const api = detectFormat(path, body);
  if (!api) return undefined;
  const conv = conversationKey(harness, path, raw) ?? "none";

  const applied: TrimChange[] = [];
  for (const rule of active.filter((r) => r.mode === "on")) applyRule(api, body, rule, conv, decisions, applied);
  const dry: TrimChange[] = [];
  const dryRules = active.filter((r) => r.mode === "dry");
  if (dryRules.length) {
    const copy = structuredClone(body);
    // Dry runs don't fix decisions, so turning a rule on later starts from a clean slate.
    for (const rule of dryRules) applyRule(api, copy, rule, conv, undefined, dry);
  }
  const sum = (xs: TrimChange[]) => xs.reduce((a, c) => a + Math.max(0, c.tokens), 0);
  const changed = applied.length > 0;
  return { body: changed ? JSON.stringify(body) : raw, changed, info: { applied, dry, saved: sum(applied), wouldSave: sum(dry) } };
}

/** Applies one rule as if it were on, for "Test this rule" (no decisions are kept). */
export function trimWithRule(harness: string, path: string, raw: string, rule: TrimRule): TrimResult | undefined {
  return trimRequest(harness, path, raw, [{ ...rule, harness, mode: "on" }]);
}

// ---------- validating rules from the dashboard ----------

const KINDS: TrimKind[] = ["removeTools", "shortenResults", "dropDuplicates"];
const MODES: TrimMode[] = ["off", "dry", "on"];

export function cleanRule(input: any, harnesses: string[], existing?: TrimRule): TrimRule | string {
  const kind = existing?.kind ?? input?.kind;
  if (!KINDS.includes(kind)) return "Unknown rule kind.";
  const harness = existing?.harness ?? input?.harness;
  if (!harnesses.includes(harness)) return "Unknown harness.";
  const mode = input?.mode ?? existing?.mode ?? "dry";
  if (!MODES.includes(mode)) return "Unknown mode.";
  const rule: TrimRule = { id: existing?.id ?? `r${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`, harness, kind, mode, createdAt: existing?.createdAt ?? Date.now() };
  if (kind === "removeTools") {
    const tools = input?.tools ?? existing?.tools;
    if (!Array.isArray(tools) || !tools.length || !tools.every((t) => typeof t === "string" && t.length > 0 && t.length < 200)) return "List at least one tool name.";
    rule.tools = [...new Set(tools as string[])].sort();
  }
  if (kind === "shortenResults") {
    rule.olderThanTurns = Math.min(100, Math.max(1, Math.floor(Number(input?.olderThanTurns ?? existing?.olderThanTurns ?? SHORTEN_DEFAULTS.olderThanTurns)) || SHORTEN_DEFAULTS.olderThanTurns));
    rule.minTokens = Math.min(1_000_000, Math.max(100, Math.floor(Number(input?.minTokens ?? existing?.minTokens ?? SHORTEN_DEFAULTS.minTokens)) || SHORTEN_DEFAULTS.minTokens));
  }
  return rule;
}
