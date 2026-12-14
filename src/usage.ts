import type { LogSummary } from "./types.js";

export interface UsageReport {
  since: number;
  totals: {
    requests: number;
    yourTurns: number;
    background: number;
    input: number;
    output: number;
    cached: number;
    errors: number;
    secrets: number;
    secretRequests: number;
    avgTtfbMs: number | null;
  };
  days: Array<{ day: string; requests: number; input: number; cached: number; output: number }>;
  models: Array<{ model: string; harness: string; requests: number; input: number; output: number; cached: number; avgTtfbMs: number | null; avgDurationMs: number | null; outputPerSec: number | null }>;
  harnesses: Array<{ harness: string; requests: number; input: number; output: number }>;
  quota: { points: Array<{ ts: number; used: number; entitlement: number; remainingPct: number }> };
}

const dayKey = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

/** Aggregates chat requests into totals, per-day and per-model numbers. */
export function usageReport(summaries: LogSummary[], since: number, isBackground: (s: LogSummary) => boolean): UsageReport {
  const chats = summaries.filter((s) => s.kind === "chat" && !s.live);
  const days = new Map<string, UsageReport["days"][number]>();
  const models = new Map<string, { model: string; harness: string; requests: number; input: number; output: number; cached: number; ttfb: number[]; dur: number[]; rate: number[] }>();
  const harnesses = new Map<string, UsageReport["harnesses"][number]>();

  // Fill every day in the range so gaps show as zero rather than disappearing.
  const start = new Date(Math.max(since, chats[0]?.ts ?? Date.now()));
  start.setHours(0, 0, 0, 0);
  for (let t = start.getTime(); t <= Date.now(); t += 86400000) {
    const k = dayKey(t);
    days.set(k, { day: k, requests: 0, input: 0, cached: 0, output: 0 });
  }

  for (const s of chats) {
    const input = s.inputTokens ?? 0;
    const output = s.outputTokens ?? 0;
    const cached = s.cachedTokens ?? 0;
    const d = days.get(dayKey(s.ts)) ?? { day: dayKey(s.ts), requests: 0, input: 0, cached: 0, output: 0 };
    d.requests++;
    d.input += input;
    d.cached += cached;
    d.output += output;
    days.set(d.day, d);

    const key = `${s.harness}\u0000${s.model ?? "unknown"}`;
    const m = models.get(key) ?? { model: s.model ?? "unknown", harness: s.harness, requests: 0, input: 0, output: 0, cached: 0, ttfb: [], dur: [], rate: [] };
    m.requests++;
    m.input += input;
    m.output += output;
    m.cached += cached;
    if (s.ttfbMs != null && !s.error) m.ttfb.push(s.ttfbMs);
    if (s.durationMs != null && !s.error) m.dur.push(s.durationMs);
    const genMs = (s.durationMs ?? 0) - (s.ttfbMs ?? 0);
    if (output >= 20 && genMs > 200) m.rate.push((output / genMs) * 1000);
    models.set(key, m);

    const h = harnesses.get(s.harness) ?? { harness: s.harness, requests: 0, input: 0, output: 0 };
    h.requests++;
    h.input += input;
    h.output += output;
    harnesses.set(s.harness, h);
  }

  return {
    since,
    totals: {
      requests: chats.length,
      yourTurns: chats.filter((s) => !isBackground(s)).length,
      background: chats.filter(isBackground).length,
      input: chats.reduce((a, s) => a + (s.inputTokens ?? 0), 0),
      output: chats.reduce((a, s) => a + (s.outputTokens ?? 0), 0),
      cached: chats.reduce((a, s) => a + (s.cachedTokens ?? 0), 0),
      errors: chats.filter((s) => s.error).length,
      secrets: new Set(chats.flatMap((s) => s.secretFps ?? [])).size,
      secretRequests: chats.filter((s) => s.secrets).length,
      avgTtfbMs: avg(chats.filter((s) => s.ttfbMs != null && !s.error).map((s) => s.ttfbMs!)),
    },
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
    models: [...models.values()]
      .map((m) => ({
        model: m.model,
        harness: m.harness,
        requests: m.requests,
        input: m.input,
        output: m.output,
        cached: m.cached,
        avgTtfbMs: avg(m.ttfb),
        avgDurationMs: avg(m.dur),
        outputPerSec: m.rate.length ? Math.round(m.rate.reduce((a, b) => a + b, 0) / m.rate.length) : null,
      }))
      .sort((a, b) => b.input - a.input),
    harnesses: [...harnesses.values()].sort((a, b) => b.requests - a.requests),
    quota: { points: summaries.filter((s) => s.quota).map((s) => ({ ts: s.ts, ...s.quota! })) },
  };
}
