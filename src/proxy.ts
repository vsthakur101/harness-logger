import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import zlib from "node:zlib";
import type { Adapter } from "./adapters/types.js";
import { redactHeaders, SECRET_HEADERS } from "./redact.js";

/** Header the dashboard adds to a replayed request. Stripped before forwarding. */
export const REPLAY_HEADER = "x-harness-logger-replay";
import { firstUserText, parseExchange, titleFor } from "./parsers/index.js";
import type { LogRecord, LogSummary } from "./types.js";
import { detectFormat } from "./parsers/index.js";
import { scanExchange } from "./secrets.js";
import { summarize } from "./summary.js";
import { LiveStream, type LiveDelta } from "./live.js";
import type { TrimResult } from "./trim.js";

const MAX_CAPTURE = 25 * 1024 * 1024;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
]);

function decode(buf: Buffer, encoding: string | undefined): string {
  try {
    switch ((encoding ?? "").toLowerCase().trim()) {
      case "gzip":
      case "x-gzip":
        return zlib.gunzipSync(buf).toString("utf8");
      case "br":
        return zlib.brotliDecompressSync(buf).toString("utf8");
      case "deflate":
        return zlib.inflateSync(buf).toString("utf8");
      case "zstd":
        return (zlib as any).zstdDecompressSync ? (zlib as any).zstdDecompressSync(buf).toString("utf8") : `[zstd body, ${buf.length} bytes]`;
      default:
        return buf.toString("utf8");
    }
  } catch {
    return buf.toString("utf8");
  }
}

class Capture {
  chunks: Buffer[] = [];
  size = 0;
  truncated = false;
  push(c: Buffer) {
    if (this.size >= MAX_CAPTURE) {
      this.truncated = true;
      return;
    }
    this.chunks.push(c);
    this.size += c.length;
  }
  buffer() {
    return Buffer.concat(this.chunks);
  }
}

export const PARSER_VERSION = 6;

/** Derives everything we show from the raw request/response. Used live and to re-parse old records. */
export function analyse(record: LogRecord, adapter: Adapter, contentType = record.resHeaders?.["content-type"]): void {
  record.parserVersion = PARSER_VERSION;
  record.kind = adapter.classify(record.path, record.method);
  Object.assign(record, adapter.meta(record.reqHeaders));
  delete record.parsed;
  delete record.parseError;
  delete record.secrets;
  if (record.kind !== "chat") return;
  try {
    const parsed = parseExchange(record.path, record.reqBody, record.resBody, contentType);
    if (!parsed) return;
    record.parsed = parsed;
    record.model = parsed.model;
    record.title = titleFor(parsed);
    const first = firstUserText(parsed);
    record.conversation = first
      ? crypto.createHash("sha1").update(`${adapter.id}\n${first}`).digest("hex").slice(0, 12)
      : record.interaction ?? record.id;
    adapter.refine?.(record);
  } catch (e) {
    record.parseError = (e as Error).message;
  }
  try {
    const secrets = scanExchange(record.parsed, record.reqBody);
    if (secrets.length) record.secrets = secrets;
  } catch {
    /* scanning is best-effort */
  }
}

/** Re-parses stored records saved by an older version of the parser. Returns how many changed. */
export function reanalyseStore(store: { ids(): string[]; get(id: string): LogRecord | undefined; save(r: LogRecord): void }, adapters: Adapter[]): number {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  let n = 0;
  for (const id of store.ids()) {
    const r = store.get(id);
    if (!r) continue;
    const adapter = byId.get(r.harness);
    if (!adapter || r.parserVersion === PARSER_VERSION) continue;
    analyse(r, adapter);
    store.save(r);
    n++;
  }
  return n;
}

export interface ProxyHooks {
  isPaused(): boolean;
  onRecord(r: LogRecord): void;
  /** A chat response started streaming: a provisional summary of the request. */
  onLiveStart?(s: LogSummary): void;
  onLiveDelta?(id: string, d: LiveDelta): void;
  /** The newest credentials a harness sent. Kept in memory only, for replays; never written. */
  onAuth?(harness: string, headers: Record<string, string>): void;
  /** Trim rules: whether any could apply to this harness, and applying them to a body. */
  trim?: { wants(harness: string): boolean; apply(harness: string, path: string, body: string): TrimResult | undefined };
}

/** Forwards `req` (path already stripped of the /<adapter> prefix) to the real API and logs the exchange. */
export async function proxyRequest(adapter: Adapter, subPath: string, req: IncomingMessage, res: ServerResponse, hooks: ProxyHooks): Promise<void> {
  const started = Date.now();
  // The request body stays buffered (paused) until we attach a "data" listener below.
  const upstreamBase = await adapter.upstreamFor(req.headers);
  const target = new URL(upstreamBase + subPath);
  const reqCap = new Capture();

  const replayOf = req.headers[REPLAY_HEADER] as string | undefined;
  delete req.headers[REPLAY_HEADER];
  const headers: Record<string, string | string[]> = {};
  const auth: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
    if (v !== undefined && SECRET_HEADERS.has(k.toLowerCase())) auth[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  }
  if (!replayOf && Object.keys(auth).length) hooks.onAuth?.(adapter.id, auth);
  headers["host"] = target.host;
  // Ask for an uncompressed response so we can log it while streaming it through unchanged.
  headers["accept-encoding"] = "identity";

  const client = target.protocol === "http:" ? http : https;
  let upstreamReq: http.ClientRequest | undefined;
  const openUpstream = () => {
    const r = client.request(target, { method: req.method, headers });
    r.on("response", onResponse);
    r.on("error", onUpstreamError);
    upstreamReq = r;
    return r;
  };

  const record: LogRecord = {
    id: `${started.toString(36)}-${crypto.randomBytes(4).toString("hex")}`,
    ts: started,
    harness: adapter.id,
    method: req.method ?? "GET",
    path: subPath,
    upstream: upstreamBase,
    kind: adapter.classify(subPath, req.method ?? "GET"),
    ...adapter.meta(req.headers),
    reqHeaders: redactHeaders(req.headers),
    reqBody: "",
    resBody: "",
    replayOf,
  };

  let resCap: Capture | undefined;
  let resEncoding: string | undefined;
  let resType: string | undefined;
  let finished = false;
  const finish = (resCap: Capture | undefined, contentEncoding?: string, contentType?: string) => {
    if (finished) return;
    finished = true;
    if (hooks.isPaused()) return;
    record.durationMs = Date.now() - started;
    record.reqBody = decode(reqCap.buffer(), req.headers["content-encoding"] as string | undefined);
    record.reqBodyTruncated = reqCap.truncated || undefined;
    if (resCap) {
      record.resBody = decode(resCap.buffer(), contentEncoding);
      record.resBodyTruncated = resCap.truncated || undefined;
    }
    analyse(record, adapter, contentType);
    try {
      hooks.onRecord(record);
    } catch (e) {
      console.error("harness-logger: failed to save a request:", (e as Error).message);
    }
  };

  const onResponse = (upRes: http.IncomingMessage) => {
    record.status = upRes.statusCode;
    record.ttfbMs = Date.now() - started;
    record.resHeaders = redactHeaders(upRes.headers);
    const outHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upRes.headers)) {
      if (v !== undefined && !HOP_BY_HOP.has(k.toLowerCase())) outHeaders[k] = v;
    }
    if (replayOf) outHeaders["x-harness-logger-id"] = record.id;
    res.writeHead(upRes.statusCode ?? 502, outHeaders);
    res.flushHeaders();
    const cap = (resCap = new Capture());
    resEncoding = upRes.headers["content-encoding"] as string | undefined;
    resType = upRes.headers["content-type"] as string | undefined;

    // Live view: tell the dashboard a chat answer is streaming, then forward readable deltas.
    let live: LiveStream | undefined;
    if (record.kind === "chat" && !hooks.isPaused() && hooks.onLiveStart && (upRes.statusCode ?? 500) < 400 && /event-stream/.test(resType ?? "") && !resEncoding) {
      try {
        const preview: LogRecord = { ...record, reqBody: decode(reqCap.buffer(), req.headers["content-encoding"] as string | undefined), resBody: "" };
        analyse(preview, adapter, "");
        const api = preview.parsed?.api ?? detectFormat(subPath, undefined);
        if (api) {
          live = new LiveStream(api);
          hooks.onLiveStart({ ...summarize(preview), live: true, inputTokens: null, outputTokens: null });
        }
      } catch {
        live = undefined;
      }
    }

    upRes.on("data", (c: Buffer) => {
      cap.push(c);
      res.write(c);
      if (live) {
        const d = live.push(c);
        if (d) hooks.onLiveDelta?.(record.id, d);
      }
    });
    upRes.on("end", () => {
      res.end();
      finish(cap, resEncoding, resType);
    });
    upRes.on("error", (e) => {
      record.error = record.error ?? `Upstream response error: ${e.message}`;
      res.destroy();
    });
    // Fires after "end", or on its own when the stream was cut short; keeps the partial response.
    upRes.on("close", () => finish(cap, resEncoding, resType));
  };

  const onUpstreamError = (e: Error) => {
    if (resCap) return; // the response already started; its own handlers record the outcome
    record.error = record.error ?? `Could not reach ${upstreamBase}: ${e.message}`;
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `harness-logger: ${record.error}` } }));
    } else {
      res.destroy();
    }
    finish(undefined);
  };

  // If VS Code cancels the request (you hit stop), cancel upstream too and keep what we got.
  res.on("close", () => {
    if (!res.writableFinished) {
      record.error = record.error ?? "Cancelled by the client";
      upstreamReq?.destroy();
    }
  });

  // Trim rules need the whole body before sending. Everything else streams straight through.
  const mayTrim = !replayOf && record.kind === "chat" && req.method === "POST" && !req.headers["content-encoding"] && !!hooks.trim?.wants(adapter.id);
  if (!mayTrim) {
    const up = openUpstream();
    req.on("data", (c: Buffer) => {
      reqCap.push(c);
      up.write(c);
    });
    req.on("end", () => up.end());
    req.on("error", () => up.destroy());
    return;
  }
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("error", () => res.destroy());
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    let send = raw;
    try {
      const out = hooks.trim!.apply(adapter.id, subPath, raw.toString("utf8"));
      if (out && (out.info.applied.length || out.info.dry.length)) record.trim = out.info;
      if (out?.changed) {
        record.origBody = raw.toString("utf8");
        send = Buffer.from(out.body, "utf8");
      }
    } catch (e) {
      // Fail open: a trimming problem must never block a request.
      send = raw;
      delete record.trim;
      delete record.origBody;
      console.error("harness-logger: trim rules skipped for a request:", (e as Error).message);
    }
    headers["content-length"] = String(send.length);
    reqCap.push(send);
    openUpstream().end(send);
  });
}
