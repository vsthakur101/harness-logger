import crypto from "node:crypto";
import type { LogRecord, LogSummary } from "./types.js";
import { turnKey } from "./parsers/index.js";

function premiumQuota(r: LogRecord): LogSummary["quota"] {
  const v = r.resHeaders?.["x-quota-snapshot-premium_interactions"];
  if (!v) return undefined;
  const q = new URLSearchParams(v);
  const ent = Number(q.get("ent"));
  if (!Number.isFinite(ent)) return undefined;
  return { entitlement: ent, used: Number(q.get("crUsed") ?? 0), remainingPct: Number(q.get("rem") ?? 0) };
}

function turnOf(r: LogRecord): string | undefined {
  const k = r.parsed ? turnKey(r.parsed) : undefined;
  return k ? crypto.createHash("sha1").update(`${r.conversation}\n${k}`).digest("hex").slice(0, 12) : undefined;
}

/** The small, list-friendly view of a request that the dashboard loads in bulk. */
export function summarize(r: LogRecord): LogSummary {
  const ex = r.parsed;
  return {
    id: r.id,
    ts: r.ts,
    harness: r.harness,
    conversation: r.conversation,
    interaction: r.interaction,
    kind: r.kind,
    intent: r.intent,
    model: r.model,
    status: r.status,
    title: r.title,
    inputTokens: ex?.usage?.input ?? null,
    outputTokens: ex?.usage?.output ?? null,
    cachedTokens: ex?.usage?.cached ?? null,
    durationMs: r.durationMs,
    ttfbMs: r.ttfbMs,
    error: !!(r.error || ex?.response?.error || (r.status && r.status >= 400)),
    toolCalls: ex?.response?.toolCalls.map((t) => t.name).filter(Boolean),
    breakdown: ex ? Object.fromEntries(Object.entries(ex.breakdown).map(([k, v]) => [k, v.tokens])) : undefined,
    tokensEstimated: ex?.tokensEstimated,
    secrets: r.secrets?.length || undefined,
    secretFps: r.secrets?.length ? r.secrets.map((s) => s.fp ?? `${s.type}:${s.masked}`) : undefined,
    quota: premiumQuota(r),
    turn: turnOf(r),
    replayOf: r.replayOf,
  };
}
