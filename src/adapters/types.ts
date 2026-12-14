import type { IncomingHttpHeaders } from "node:http";
import type { LogRecord } from "../types.js";

export interface Adapter {
  /** Short id, also the URL prefix: http://127.0.0.1:<port>/<id>/... */
  id: string;
  label: string;
  /** Real API base URL to forward a request to. */
  upstreamFor(headers: IncomingHttpHeaders): string | Promise<string>;
  /** Pull harness-specific metadata out of the request headers. */
  meta(headers: IncomingHttpHeaders): Pick<LogRecord, "intent" | "initiator" | "interaction">;
  classify(path: string, method: string): LogRecord["kind"];
  /** True if the harness can fall back to plain HTTP when a WebSocket upgrade is declined. */
  declineWebSockets: boolean;
  /** Intents that are background/utility calls, hidden by default in the dashboard. */
  backgroundIntents: string[];
  /** Optional last look at a parsed chat record, e.g. to set its intent from the body. */
  refine?(record: LogRecord): void;
}
