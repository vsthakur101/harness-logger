import type { ContextCategory, LogRecord } from "./types.js";

/** Which part of a request a search looks in. */
export type SearchScope = "all" | "user" | "attachments" | "toolResults" | "history" | "system" | "tools" | "response";

export const SCOPES: SearchScope[] = ["all", "user", "attachments", "toolResults", "history", "system", "tools", "response"];

/** Is `term` (case-insensitive) in the chosen part of this request? */
export function matchesScope(r: LogRecord, term: string, scope: SearchScope): boolean {
  const t = term.toLowerCase();
  const has = (s: string | undefined) => !!s && s.toLowerCase().includes(t);
  const ex = r.parsed;
  if (!ex) return false;
  if (scope === "system") return ex.system.some((p) => has(p.text));
  if (scope === "tools") return ex.tools.some((x) => has(x.name) || has(x.description) || has(JSON.stringify(x.schema ?? "")));
  if (scope === "response") return has(ex.response?.text) || has(ex.response?.reasoning) || !!ex.response?.toolCalls.some((c) => has(c.name) || has(c.args));
  const cat = scope as ContextCategory;
  return ex.messages.some((m) => m.parts.some((p) => p.category === cat && (has(p.text) || has(p.args) || has(p.name))));
}
