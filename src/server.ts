import http, { type IncomingMessage, type ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import type { Adapter } from "./adapters/types.js";
import { proxyRequest } from "./proxy.js";
import { Store } from "./store.js";
import type { LogRecord } from "./types.js";
import { summarize } from "./summary.js";
import { usageReport } from "./usage.js";
import type { LiveDelta } from "./live.js";
import { toMarkdown } from "./export.js";
import { runtimeStatus, supported as agentHostSupported, type RuntimeStatus } from "./agenthost.js";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");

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

  const backgroundIntents = new Map(adapters.map((a) => [a.id, new Set(a.backgroundIntents)]));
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

  const handleApi = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const p = url.pathname;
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
      return json(res, 200, store.list({ search: url.searchParams.get("search") ?? undefined }));
    }
    if (p === "/api/requests" && req.method === "DELETE") {
      store.clear();
      broadcast("cleared", {});
      return json(res, 200, { ok: true });
    }
    const m = /^\/api\/requests\/([\w-]+)$/.exec(p);
    if (m && req.method === "GET") {
      const r = store.get(m[1]);
      return r ? json(res, 200, r) : json(res, 404, { error: "Not found" });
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
        server.listen(opts.port, opts.host, () => resolve());
      }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.end();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
