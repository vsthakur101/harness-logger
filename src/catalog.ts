import type { BlobVersion, Store } from "./store.js";

export interface ToolEntry {
  name: string;
  /** Size of the newest definition, in estimated tokens (characters / 4). */
  defTokens: number;
  /** How many model calls offered this tool. */
  offered: number;
  /** How many times the model called it. */
  called: number;
  lastCalled: number | null;
  first: number | null;
  last: number | null;
  /** Estimated tokens spent sending this definition, over all calls that offered it. */
  totalTokens: number;
  versions: Array<BlobVersion & { tokens: number }>;
}

export interface ToolCatalog {
  harness: string;
  chatCalls: number;
  tools: ToolEntry[];
}

const est = (chars: number) => Math.max(1, Math.round(chars / 4));

/** Every tool a harness offered the model: what its definition costs and how often it was used. */
export function toolCatalog(store: Store, harness: string, background: string[]): ToolCatalog {
  const versions = store.versions(harness, "tool", background);
  const byName = new Map<string, ToolEntry>();
  for (const v of versions) {
    const name = v.name ?? "(unnamed)";
    const e = byName.get(name) ?? { name, defTokens: 0, offered: 0, called: 0, lastCalled: null, first: null, last: null, totalTokens: 0, versions: [] };
    e.versions.push({ ...v, tokens: est(v.chars) });
    e.offered += v.count;
    e.totalTokens += est(v.chars) * v.count;
    e.first = e.first == null ? v.first : Math.min(e.first, v.first);
    e.last = e.last == null ? v.last : Math.max(e.last, v.last);
    byName.set(name, e);
  }
  for (const e of byName.values()) {
    const newest = e.versions.reduce((a, b) => (b.last > a.last ? b : a));
    e.defTokens = newest.tokens;
  }

  const summaries = store.summariesSince(0).filter((s) => s.harness === harness && s.kind === "chat" && !(s.intent && background.includes(s.intent)));
  for (const s of summaries) {
    for (const name of s.toolCalls ?? []) {
      const e = byName.get(name) ?? { name, defTokens: 0, offered: 0, called: 0, lastCalled: null, first: null, last: null, totalTokens: 0, versions: [] };
      e.called++;
      e.lastCalled = Math.max(e.lastCalled ?? 0, s.ts);
      byName.set(name, e);
    }
  }
  return { harness, chatCalls: summaries.length, tools: [...byName.values()].sort((a, b) => b.totalTokens - a.totalTokens) };
}

export interface PromptHistory {
  harness: string;
  system: BlobVersion[];
  toolsets: Array<BlobVersion & { tools: string[] }>;
}

/** Each distinct system prompt and tool set a harness sent in your turns, oldest first. */
export function promptHistory(store: Store, harness: string, background: string[]): PromptHistory {
  return {
    harness,
    system: store.versions(harness, "system", background),
    toolsets: store.versions(harness, "toolset", background).map((v) => ({ ...v, tools: JSON.parse(store.blob(v.hash)?.content ?? "[]") })),
  };
}
