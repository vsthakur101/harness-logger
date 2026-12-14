import type { IncomingHttpHeaders } from "node:http";
import type { Adapter } from "./types.js";

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Claude Code (the CLI, and the IDE extensions that run it).
 *
 * Claude Code reads ANTHROPIC_BASE_URL, so pointing it at http://127.0.0.1:<port>/claude
 * is enough: `harness-logger claude` does that for you. Requests are forwarded to the
 * Anthropic API unchanged, including your API key or subscription login.
 */
export function createClaudeAdapter(opts: { upstream?: string } = {}): Adapter {
  const upstream = (opts.upstream ?? process.env.HARNESS_LOGGER_CLAUDE_UPSTREAM ?? "https://api.anthropic.com").replace(/\/$/, "");
  return {
    id: "claude",
    label: "Claude Code",
    declineWebSockets: false,
    backgroundIntents: ["background"],

    upstreamFor: () => upstream,

    meta(headers) {
      return {
        initiator: header(headers, "x-app"),
        interaction: header(headers, "x-claude-code-session-id"),
      };
    },

    classify(path, method) {
      const p = path.split("?")[0];
      if (method === "POST" && /\/v1\/messages$/.test(p)) return "chat";
      if (/\/models(\/|$)/.test(p)) return "models";
      return "other";
    },

    // Claude Code's own turns always offer tools; small helper calls (titles, topic checks,
    // quota probes) don't, so those count as background.
    refine(record) {
      record.intent = record.parsed && record.parsed.tools.length > 0 ? "main" : "background";
    },
  };
}
