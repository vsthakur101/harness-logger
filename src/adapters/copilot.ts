import type { IncomingHttpHeaders } from "node:http";
import type { Adapter } from "./types.js";

const DEFAULT_UPSTREAM = "https://api.githubcopilot.com";
const COPILOT_HOST = /^api\.([a-z0-9-]+\.)*githubcopilot\.com$/i;

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

function validUpstream(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && COPILOT_HOST.test(u.hostname) ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * GitHub Copilot in VS Code.
 *
 * Two paths reach the logger:
 * - The Copilot extension (inline chat, some features) reads
 *   `github.copilot.advanced.debug.overrideCapiUrl` from user settings.
 * - The Chat panel's agent (VS Code's agent host + Copilot runtime) reads
 *   VSCODE_AGENT_HOST_CAPI_URL_OVERRIDE / COPILOT_API_URL from its environment.
 *
 * Both normally talk to `api.<plan>.githubcopilot.com`, which we have to forward to.
 * We learn it from a Copilot session token (`proxy-ep=proxy.<plan>.githubcopilot.com`),
 * or by asking GitHub (`/copilot_internal/user`) with the GitHub token the request carries.
 */
export function createCopilotAdapter(
  opts: { upstream?: string; learned?: string; onLearn?: (url: string) => void } = {}
): Adapter {
  let learned = validUpstream(opts.learned);
  let discovery: Promise<string | undefined> | undefined;

  const learn = (url: string | undefined) => {
    const v = validUpstream(url);
    if (v && v !== learned) {
      learned = v;
      opts.onLearn?.(v);
    }
  };

  const discover = (auth: string) =>
    (discovery ??= fetch("https://api.github.com/copilot_internal/user", {
      headers: { authorization: auth, accept: "application/json", "user-agent": "harness-logger" },
      signal: AbortSignal.timeout(5000),
    })
      .then(async (r) => (r.ok ? validUpstream(((await r.json()) as any)?.endpoints?.api) : undefined))
      .catch(() => undefined)
      .then((v) => {
        learn(v);
        if (!v) discovery = undefined; // try again on a later request
        return v;
      }));

  return {
    id: "copilot",
    label: "GitHub Copilot",
    declineWebSockets: true,
    backgroundIntents: ["conversation-other", "conversation-background", "conversation-compaction", "conversation-summary"],

    async upstreamFor(headers) {
      if (opts.upstream) return opts.upstream.replace(/\/$/, "");
      const auth = header(headers, "authorization") ?? "";
      const ep = /proxy-ep=([^;,\s]+)/.exec(auth)?.[1];
      if (ep && /^proxy\.[a-z0-9.-]*githubcopilot\.com$/i.test(ep)) learn(`https://${ep.replace(/^proxy\./i, "api.")}`);
      if (!learned && /^(bearer|token)\s+(gh[oupsr]_|github_pat_)/i.test(auth)) await discover(auth);
      return learned ?? DEFAULT_UPSTREAM;
    },

    meta(headers) {
      return {
        // The Chat agent sends openai-intent: conversation-agent on everything; x-interaction-type
        // says whether it's your turn (conversation-user) or a background call (conversation-background).
        intent: header(headers, "x-interaction-type") ?? header(headers, "openai-intent"),
        initiator: header(headers, "x-initiator"),
        interaction: header(headers, "x-interaction-id") ?? header(headers, "x-agent-task-id"),
      };
    },

    classify(path, method) {
      const p = path.split("?")[0];
      if (method === "POST" && /\/(chat\/completions|responses|v1\/messages)$/.test(p)) return "chat";
      if (/\/models(\/|$)/.test(p)) return "models";
      return "other";
    },
  };
}
