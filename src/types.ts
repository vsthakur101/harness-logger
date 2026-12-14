import type { TrimInfo } from "./trim.js";

export type ApiFormat = "openai-chat" | "openai-responses" | "anthropic-messages";

/** Where a piece of prompt text came from, for the context-window breakdown. */
export type ContextCategory = "system" | "tools" | "attachments" | "history" | "toolResults" | "user";

export interface Part {
  type: "text" | "image" | "toolCall" | "toolResult" | "reasoning" | "other";
  text?: string;
  /** For text that Copilot wrapped in XML-like tags (e.g. <attachments>), the tag name. */
  tag?: string;
  name?: string;
  callId?: string;
  args?: string;
  category: ContextCategory;
}

export interface Message {
  role: string;
  parts: Part[];
}

export interface ToolDef {
  name: string;
  description?: string;
  schema?: unknown;
}

export interface ParsedExchange {
  api: ApiFormat;
  model?: string;
  stream?: boolean;
  system: Part[];
  messages: Message[];
  tools: ToolDef[];
  params: Record<string, unknown>;
  response?: {
    text: string;
    reasoning?: string;
    toolCalls: Array<{ name: string; args: string; callId?: string }>;
    finishReason?: string;
    error?: string;
  };
  usage?: {
    input?: number;
    output?: number;
    cached?: number;
    reasoning?: number;
  };
  /** Character counts per category, then token estimates scaled to the real input tokens when known. */
  breakdown: Record<ContextCategory, { chars: number; tokens: number }>;
  tokensEstimated: boolean;
}

export interface LogRecord {
  id: string;
  ts: number;
  harness: string;
  method: string;
  path: string;
  upstream: string;
  status?: number;
  durationMs?: number;
  ttfbMs?: number;
  kind: "chat" | "models" | "other";
  /** Copilot's OpenAI-Intent header, e.g. conversation-agent. */
  intent?: string;
  initiator?: string;
  interaction?: string;
  conversation?: string;
  model?: string;
  title?: string;
  reqHeaders: Record<string, string>;
  resHeaders?: Record<string, string>;
  reqBody: string;
  resBody: string;
  reqBodyTruncated?: boolean;
  resBodyTruncated?: boolean;
  parsed?: ParsedExchange;
  /** Version of the parsing rules used, so older records can be re-parsed after an upgrade. */
  parserVersion?: number;
  parseError?: string;
  error?: string;
  /** Set when this request was a replay of another one, sent from the dashboard. */
  replayOf?: string;
  /** What trim rules left out (or would have, in dry run). reqBody is what the model received. */
  trim?: TrimInfo;
  /** The request as the harness sent it, kept only when a trim rule changed it. */
  origBody?: string;
  /** Possible credentials found in what was sent to the model (masked). */
  secrets?: Array<{ type: string; masked: string; where: string; category?: ContextCategory; fp?: string }>;
}

export type LogSummary = Pick<
  LogRecord,
  "id" | "ts" | "harness" | "conversation" | "interaction" | "kind" | "intent" | "model" | "status" | "title" | "durationMs" | "ttfbMs"
> & {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedTokens?: number | null;
  error?: boolean;
  toolCalls?: string[];
  breakdown?: Record<string, number>;
  tokensEstimated?: boolean;
  secrets?: number;
  /** Fingerprints of those secrets, to count distinct ones across requests. */
  secretFps?: string[];
  /** Premium request quota reported by Copilot in this response. */
  quota?: { entitlement: number; used: number; remainingPct: number };
  replayOf?: string;
  /** Tokens trim rules left out, and would have left out in dry run, per rule. */
  trim?: { saved: number; wouldSave: number; rules: Record<string, { saved: number; wouldSave: number }> };
  /** Same value for every model call made in answer to one message from you. */
  turn?: string;
  /** Set while the response is still streaming. */
  live?: boolean;
};
