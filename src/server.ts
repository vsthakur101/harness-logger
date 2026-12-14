import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import type { Adapter } from "./adapters/types.js";
import { proxyRequest, REPLAY_HEADER } from "./proxy.js";
import { toolCatalog, promptHistory } from "./catalog.js";
import { advise, requestHints, type Advice } from "./advisor.js";
import { cleanRule, trimRequest, trimWithRule, type Decisions, type TrimRule } from "./trim.js";
import { parseExchange } from "./parsers/index.js";
import { readPrefs, writePrefs } from "./prefs.js";
import { SCOPES, type SearchScope } from "./search.js";
import { Store } from "./store.js";
import type { LogRecord } from "./types.js";
import { summarize } from "./summary.js";
import { usageReport } from "./usage.js";
import type { LiveDelta } from "./live.js";
import { toMarkdown } from "./export.js";
import { runtimeStatus, supported as agentHostSupported, type RuntimeStatus } from "./agenthost.js";

// The published bundle keeps the dashboard in dist/ui next to the code; the dev build uses ui/ at the project root.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = [path.join(HERE, "ui"), path.resolve(HERE, "..", "ui")].find((d) => fs.existsSync(path.join(d, "index.html"))) ?? path.resolve(HERE, "..", "ui");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export interface ServerOptions {
  port: number;
  host: string;
  adapters: Adapter[];
  store: Store;
  /** Turn all trim rules off for this run (start --no-trim). */
  noTrim?: boolean;
}

export function createServer(opts: ServerOptions) {
  const { store, adapters } = opts;
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const clients = new Set<ServerResponse>();
  const stats = { webSocketsDeclined: 0, lastRequestAt: 0 as number, upstreams: {} as Record<string, string> };
  let paused = false;
  let runtimeCache: { at: number; value: RuntimeStatus } | undefined;
  const agentStatus = () => {
    if (!runtimeCache || Date.now() - runtimeCache.at > 5000) runtimeCache = { at: Date.now(), value: runtimeStatus() };
    const r = runtimeCache.value;
    const expected = `http://${opts.host}:${opts.port}/copilot`;
    return { supported: agentHostSupported, running: r.running, routed: r.apiUrl === expected, apiUrl: r.apiUrl };
  };

  const broadcast = (event: string, data: unknown) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(msg);
  };

  // Streaming deltas are batched so a fast model doesn't flood the dashboard.
  const pending = new Map<string, LiveDelta & { tools?: string[] }>();
  let flushTimer: NodeJS.Timeout | undefined;
  const flushLive = () => {
    flushTimer = undefined;
    for (const [id, d] of pending) broadcast("live-delta", { id, ...d });
    pending.clear();
  };

  const hooks = {
    isPaused: () => paused,
    onRecord: (r: LogRecord) => {
      if (pending.has(r.id)) flushLive();
      store.save(r);
      stats.lastRequestAt = r.ts;
      stats.upstreams[r.harness] = r.upstream;
      broadcast("request", summarize(r));
    },
    onLiveStart: (s: ReturnType<typeof summarize>) => broadcast("live-start", s),
    onLiveDelta: (id: string, d: LiveDelta) => {
      const p = pending.get(id) ?? {};
      p.text = (p.text ?? "") + (d.text ?? "");
      p.reasoning = (p.reasoning ?? "") + (d.reasoning ?? "");
      if (d.tool) (p.tools ??= []).push(d.tool.replace(/#\d+$/, ""));
      pending.set(id, p);
      flushTimer ??= setTimeout(flushLive, 80);
    },
  };

  // Trim rules live in prefs.json; decisions (which tools a conversation lost) in memory.
  let prefsCache = readPrefs();
  const decisions: Decisions = { removed: new Map() };
  const trimActive = () => prefsCache.trimEnabled && !opts.noTrim;
  Object.assign(hooks, {
    trim: {
      wants: (h: string) => trimActive() && prefsCache.trimRules.some((r) => r.harness === h && r.mode !== "off"),
      apply: (h: string, path: string, body: string) => (trimActive() ? trimRequest(h, path, body, prefsCache.trimRules, decisions) : undefined),
    },
  });
  const saveRules = (rules: TrimRule[]) => {
    prefsCache = writePrefs({ trimRules: rules });
    broadcast("trim", trimState());
  };
  const trimState = () => ({ enabled: prefsCache.trimEnabled, cliDisabled: !!opts.noTrim, rules: prefsCache.trimRules });
  const ruleStats = (h: string) => {
    const stats: Record<string, { requests: number; saved: number; dryRequests: number; wouldSave: number }> = {};
    const rules = prefsCache.trimRules.filter((r) => r.harness === h);
    if (!rules.length) return stats;
    const since = Math.min(...rules.map((r) => r.createdAt));
    for (const s of store.summariesSince(since)) {
      if (s.harness !== h || !s.trim) continue;
      for (const [id, v] of Object.entries(s.trim.rules)) {
        const st = (stats[id] ??= { requests: 0, saved: 0, dryRequests: 0, wouldSave: 0 });
        if (v.saved) (st.requests++, (st.saved += v.saved));
        if (v.wouldSave) (st.dryRequests++, (st.wouldSave += v.wouldSave));
      }
    }
    return stats;
  };

  // Newest credentials per harness, in memory only, so the dashboard can replay a request.
  const liveAuth = new Map<string, { headers: Record<string, string>; at: number }>();
  Object.assign(hooks, { onAuth: (harness: string, headers: Record<string, string>) => liveAuth.set(harness, { headers, at: Date.now() }) });

  const applyRetention = () => {
    const p = readPrefs();
    if (!p.retentionDays && !p.maxMB) return 0;
    const n = store.prune({ days: p.retentionDays, maxBytes: p.maxMB * 1024 * 1024 });
    if (n) broadcast("reload", { reason: "retention", deleted: n });
    return n;
  };
  const retentionTimer = setInterval(applyRetention, 3600_000);
  retentionTimer.unref();

  const backgroundIntents = new Map(adapters.map((a) => [a.id, new Set(a.backgroundIntents)]));
  // The last advice computed; reading every request again is only needed when the log changed.
  let adviceCache: { key: string; at: number; value: Advice } | undefined;
  const isBackground = (s: { harness: string; intent?: string }) => !!s.intent && !!backgroundIntents.get(s.harness)?.has(s.intent);

  /** Only accept dashboard/API calls addressed to localhost, which blocks DNS-rebinding from web pages. */
  const hostOk = (req: IncomingMessage) => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  /**
   * Changes must come from the dashboard itself: a JSON request (which browsers won't send
   * cross-site without permission) whose Origin, if any, is this server.
   */
  const changeOk = (req: IncomingMessage) => {
    if (req.method === "GET" || req.method === "HEAD") return true;
    const origin = req.headers.origin;
    if (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) return false;
    if (req.method === "POST" && !/application\/json/.test(req.headers["content-type"] ?? "")) return false;
    return true;
  };

  /** Re-sends a logged request through the proxy, so the new exchange is logged like any other. */
  const replay = async (id: string, editedBody: string | undefined) => {
    const r = store.get(id);
    if (!r) return { status: 404, body: { error: "That request isn't in the log any more." } };
    const adapter = byId.get(r.harness);
    if (!adapter) return { status: 400, body: { error: `No adapter for ${r.harness}.` } };
    const auth = liveAuth.get(r.harness);
    if (!auth) return { status: 409, body: { error: `No live ${adapter.label} token yet. Send any message in ${adapter.label}, then try again: the logger only keeps its token in memory.` } };
    const body = editedBody ?? r.reqBody;
    if (/json/.test(r.reqHeaders["content-type"] ?? "application/json")) {
      try {
        JSON.parse(body);
      } catch (e) {
        return { status: 400, body: { error: `The edited body isn't valid JSON: ${(e as Error).message}` } };
      }
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.reqHeaders)) {
      if (["host", "content-length", "accept-encoding", "connection", "transfer-encoding"].includes(k.toLowerCase()) || v.includes("[redacted]")) continue;
      headers[k] = v;
    }
    Object.assign(headers, auth.headers, { [REPLAY_HEADER]: r.id, "content-length": String(Buffer.byteLength(body)) });
    const result = await new Promise<{ status: number; id?: string; error?: string }>((resolve) => {
      const out = http.request({ host: opts.host, port: opts.port, method: r.method, path: `/${r.harness}${r.path}`, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, id: res.headers["x-harness-logger-id"] as string | undefined }));
      });
      out.on("error", (e) => resolve({ status: 0, error: e.message }));
      out.end(body);
    });
    if (result.error) return { status: 502, body: { error: result.error } };
    const hint = result.status === 401 || result.status === 403 ? ` The ${adapter.label} token from ${Math.round((Date.now() - auth.at) / 60000)} min ago may have expired; send a message in ${adapter.label} to refresh it.` : "";
    return { status: 200, body: { id: result.id, upstreamStatus: result.status, message: result.status >= 400 ? `The API answered ${result.status}.${hint}` : undefined } };
  };

  const handleApi = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const p = url.pathname;
    if (!changeOk(req)) return json(res, 403, { error: "Changes are only accepted from the dashboard." });
    if (p === "/api/health") return json(res, 200, { ok: true, app: "harness-logger" });
    if (p === "/api/status") {
      return json(res, 200, {
        paused,
        count: store.count(),
        port: opts.port,
        chatAgent: agentStatus(),
        harnesses: adapters.map((a) => ({ id: a.id, label: a.label, url: `http://${opts.host}:${opts.port}/${a.id}`, backgroundIntents: a.backgroundIntents })),
        ...stats,
      });
    }
    if (p === "/api/pause" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      paused = body.paused ?? !paused;
      broadcast("status", { paused });
      return json(res, 200, { paused });
    }
    if (p === "/api/requests" && req.method === "GET") {
      const scope = (url.searchParams.get("scope") ?? "all") as SearchScope;
      return json(res, 200, store.list({ search: url.searchParams.get("search") ?? undefined, scope: SCOPES.includes(scope) ? scope : "all" }));
    }
    if (p === "/api/requests" && req.method === "DELETE") {
      store.clear();
      broadcast("cleared", {});
      return json(res, 200, { ok: true });
    }
    const m = /^\/api\/requests\/([\w-]+)(~orig)?$/.exec(p);
    if (m && req.method === "GET") {
      const r = store.get(m[1]);
      if (!r) return json(res, 404, { error: "Not found" });
      if (!m[2]) return json(res, 200, { ...r, hints: requestHints(r) });
      if (!r.origBody) return json(res, 404, { error: "This request wasn't changed by a trim rule." });
      // The request as the harness sent it, before trim rules: for comparing with what the model got.
      const orig = { ...r, id: `${r.id}~orig`, reqBody: r.origBody, title: `${r.title ?? "Request"} (as sent by the harness)`, trim: undefined, origBody: undefined, hints: [] };
      try {
        orig.parsed = parseExchange(r.path, r.origBody, r.resBody, r.resHeaders?.["content-type"]);
        // The API counted the trimmed request; the original was bigger by about what was left out.
        const ex = orig.parsed;
        if (ex?.usage?.input && r.trim?.saved) {
          const total = Object.values(ex.breakdown).reduce((a, b) => a + b.tokens, 0) || 1;
          const target = ex.usage.input + r.trim.saved;
          for (const b of Object.values(ex.breakdown)) b.tokens = Math.round((b.tokens * target) / total);
          ex.usage = { ...ex.usage, input: target };
          ex.tokensEstimated = true;
        }
      } catch {
        delete orig.parsed;
      }
      return json(res, 200, orig);
    }
    const conv = /^\/api\/conversations\/([\w:-]+)$/.exec(p);
    if (conv && req.method === "DELETE") {
      const n = store.deleteConversation(conv[1]);
      broadcast("reload", { reason: "deleted", deleted: n });
      return json(res, 200, { deleted: n });
    }
    if (p === "/api/replay" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (typeof body.id !== "string") return json(res, 400, { error: "Missing request id." });
      const out = await replay(body.id, typeof body.body === "string" ? body.body : undefined);
      return json(res, out.status, out.body);
    }
    if (p === "/api/trim" && req.method === "GET") {
      const h = url.searchParams.get("harness");
      return json(res, 200, { ...trimState(), stats: h ? ruleStats(h) : {} });
    }
    if (p === "/api/trim/enabled" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (typeof body.enabled !== "boolean") return json(res, 400, { error: "Send {enabled: true|false}." });
      prefsCache = writePrefs({ trimEnabled: body.enabled });
      broadcast("trim", trimState());
      return json(res, 200, trimState());
    }
    if (p === "/api/trim/rules" && req.method === "POST") {
      const rule = cleanRule(JSON.parse((await readBody(req)) || "{}"), adapters.map((a) => a.id));
      if (typeof rule === "string") return json(res, 400, { error: rule });
      saveRules([...prefsCache.trimRules, rule]);
      return json(res, 200, rule);
    }
    const tr = /^\/api\/trim\/rules\/(\w+)$/.exec(p);
    if (tr && (req.method === "PUT" || req.method === "POST")) {
      const existing = prefsCache.trimRules.find((r) => r.id === tr[1]);
      if (!existing) return json(res, 404, { error: "No such rule." });
      const rule = cleanRule(JSON.parse((await readBody(req)) || "{}"), adapters.map((a) => a.id), existing);
      if (typeof rule === "string") return json(res, 400, { error: rule });
      // A changed rule starts fresh: earlier conversations' decisions were made under the old one.
      for (const k of [...decisions.removed.keys()]) if (k.startsWith(`${rule.id}:`)) decisions.removed.delete(k);
      saveRules(prefsCache.trimRules.map((r) => (r.id === rule.id ? rule : r)));
      return json(res, 200, rule);
    }
    if (tr && req.method === "DELETE") {
      if (!prefsCache.trimRules.some((r) => r.id === tr[1])) return json(res, 404, { error: "No such rule." });
      saveRules(prefsCache.trimRules.filter((r) => r.id !== tr[1]));
      return json(res, 200, { ok: true });
    }
    if (p === "/api/trim/test" && req.method === "POST") {
      // Replays a logged request with one rule applied, so you can compare the answers.
      const body = JSON.parse((await readBody(req)) || "{}");
      const rule = prefsCache.trimRules.find((r) => r.id === body.rule);
      const r = typeof body.id === "string" ? store.get(body.id) : undefined;
      if (!rule || !r) return json(res, 404, { error: "Rule or request not found." });
      if (r.harness !== rule.harness) return json(res, 400, { error: "That request is from another harness." });
      const original = r.origBody ?? r.reqBody;
      const out = trimWithRule(r.harness, r.path, original, rule);
      if (!out?.changed) return json(res, 200, { unchanged: true, message: "The rule doesn't change this request, so there's nothing to compare." });
      const sent = await replay(r.id, out.body);
      return json(res, sent.status, { ...sent.body, removed: out.info.applied, saved: out.info.saved });
    }
    if (p === "/api/auth") {
      // Only whether a live token is available, never the token.
      return json(res, 200, Object.fromEntries(adapters.map((a) => [a.id, liveAuth.has(a.id) ? { available: true, at: liveAuth.get(a.id)!.at } : { available: false }])));
    }
    const bg = (h: string) => [...(backgroundIntents.get(h) ?? [])];
    if (p === "/api/tools") {
      const h = url.searchParams.get("harness") ?? adapters[0].id;
      return json(res, 200, toolCatalog(store, h, bg(h)));
    }
    if (p === "/api/advice") {
      const h = url.searchParams.get("harness") ?? adapters[0].id;
      if (!adapters.some((a) => a.id === h)) return json(res, 400, { error: "Unknown harness." });
      const days = Math.max(0, Math.min(3650, Number(url.searchParams.get("days") ?? 30) || 0));
      const k = `${h}:${days}:${store.version()}`;
      if (adviceCache?.key !== k) adviceCache = { key: k, at: Date.now(), value: advise(store, h, { days, background: bg(h) }) };
      return json(res, 200, adviceCache.value);
    }
    if (p === "/api/prompts") {
      const h = url.searchParams.get("harness") ?? adapters[0].id;
      return json(res, 200, promptHistory(store, h, bg(h)));
    }
    const blob = /^\/api\/blobs\/([0-9a-f]+)$/.exec(p);
    if (blob) {
      const b = store.blob(blob[1]);
      return b ? json(res, 200, { ...b, example: store.exampleFor(b.hash) }) : json(res, 404, { error: "Not found" });
    }
    if (p === "/api/storage" && req.method === "GET") return json(res, 200, { ...store.storage(), prefs: readPrefs() });
    if (p === "/api/storage" && req.method === "POST") {
      const prefs = writePrefs(JSON.parse((await readBody(req)) || "{}"));
      const deleted = applyRetention();
      return json(res, 200, { ...store.storage(), prefs, deleted });
    }
    if (p === "/api/usage") {
      const days = Number(url.searchParams.get("days") ?? 30);
      const harness = url.searchParams.get("harness");
      const since = days > 0 ? Date.now() - days * 86400000 : 0;
      const rows = store.summariesSince(since).filter((s) => !harness || s.harness === harness);
      return json(res, 200, usageReport(rows, since, isBackground));
    }
    if (p === "/api/export") {
      const conv = url.searchParams.get("conversation");
      const format = url.searchParams.get("format") ?? "json";
      const records = store.all().filter((r) => !conv || r.conversation === conv);
      const name = `harness-logger-${conv ?? "all"}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;
      if (format === "md") {
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${name}.md"` });
        return res.end(toMarkdown(records));
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="${name}.json"` });
      return res.end(JSON.stringify(records, null, 2));
    }
    if (p === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: status\ndata: ${JSON.stringify({ paused })}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 20000);
      req.on("close", () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }
    return json(res, 404, { error: "Not found" });
  };

  const serveStatic = (res: ServerResponse, pathname: string) => {
    const rel = pathname === "/" ? "index.html" : pathname.slice(1);
    const file = path.resolve(UI_DIR, rel);
    if (!file.startsWith(UI_DIR + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${opts.host}`);
      const [, first] = url.pathname.split("/");
      const adapter = byId.get(first);
      if (adapter) {
        const sub = req.url!.slice(first.length + 1) || "/";
        return await proxyRequest(adapter, sub, req, res, hooks);
      }
      if (!hostOk(req)) {
        res.writeHead(403, { "content-type": "text/plain" });
        return res.end("Forbidden");
      }
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      return serveStatic(res, url.pathname);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: (e as Error).message });
      else res.end();
    }
  });

  // Copilot tries a stateful WebSocket for some models, which only sends the new messages each turn.
  // Declining it makes Copilot fall back to HTTP, which sends the full context on every request.
  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const first = (req.url ?? "/").split("/")[1]?.split("?")[0];
    const adapter = byId.get(first);
    if (adapter?.declineWebSockets) stats.webSocketsDeclined++;
    socket.end("HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });

  return {
    server,
    listen: () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port, opts.host, () => {
          applyRetention();
          resolve();
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(retentionTimer);
        for (const c of clients) c.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
