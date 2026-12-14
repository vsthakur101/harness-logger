import type { ApiFormat, ContextCategory, Message, ParsedExchange, Part, ToolDef } from "../types.js";
import { looksLikeSse, sseJson } from "./sse.js";
import { isUserTag, segmentUserText, stringify } from "./segments.js";

export function detectFormat(path: string, body: any): ApiFormat | undefined {
  const p = path.split("?")[0];
  if (/\/v1\/messages$/.test(p) || /\/messages$/.test(p)) return "anthropic-messages";
  if (/\/responses$/.test(p)) return "openai-responses";
  if (/\/chat\/completions$/.test(p)) return "openai-chat";
  if (body && typeof body === "object") {
    if (Array.isArray(body.messages) && (body.system !== undefined || body.anthropic_version)) return "anthropic-messages";
    if (body.input !== undefined) return "openai-responses";
    if (Array.isArray(body.messages)) return "openai-chat";
  }
  return undefined;
}

export function parseExchange(
  path: string,
  reqBody: string,
  resBody: string,
  resContentType?: string
): ParsedExchange | undefined {
  let req: any;
  try {
    req = JSON.parse(reqBody);
  } catch {
    return undefined;
  }
  const api = detectFormat(path, req);
  if (!api) return undefined;

  const base: ParsedExchange =
    api === "openai-chat" ? parseOpenAIChatRequest(req) : api === "openai-responses" ? parseResponsesRequest(req) : parseAnthropicRequest(req);

  const sse = looksLikeSse(resBody, resContentType);
  try {
    if (api === "openai-chat") parseOpenAIChatResponse(base, resBody, sse);
    else if (api === "openai-responses") parseResponsesResponse(base, resBody, sse);
    else parseAnthropicResponse(base, resBody, sse);
  } catch (e) {
    base.response = { text: "", toolCalls: [], error: `Could not parse response: ${(e as Error).message}` };
  }
  computeBreakdown(base);
  return base;
}

function emptyBreakdown(): ParsedExchange["breakdown"] {
  return {
    system: { chars: 0, tokens: 0 },
    tools: { chars: 0, tokens: 0 },
    attachments: { chars: 0, tokens: 0 },
    history: { chars: 0, tokens: 0 },
    toolResults: { chars: 0, tokens: 0 },
    user: { chars: 0, tokens: 0 },
  };
}

function newExchange(api: ApiFormat, req: any): ParsedExchange {
  const { messages, input, tools, system, instructions, model, stream, ...rest } = req;
  return {
    api,
    model,
    stream: !!stream,
    system: [],
    messages: [],
    tools: [],
    params: rest,
    breakdown: emptyBreakdown(),
    tokensEstimated: true,
  };
}

/** Index of the latest message that is the human's turn (not a tool result). */
/** Index of the message holding what the person typed this turn (after finaliseMessages). */
function latestUserIndex(msgs: Message[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "user" && msgs[i].parts.some((p) => p.category === "user")) return i;
  }
  return -1;
}

/**
 * Split user messages into what the person typed and what the harness added, then decide
 * which message is "this turn". Harnesses often append context-only user messages after the
 * person's message (e.g. a <system_reminder>), so the latest message with the person's own
 * words is this turn; context-only messages after it count as attached context.
 */
function finaliseMessages(msgs: Message[]): void {
  const segmented = msgs.map((m) =>
    m.role !== "user"
      ? m.parts
      : m.parts.flatMap((p): Part[] => {
          if (p.type === "text" && p.category !== "toolResults") return segmentUserText(p.text ?? "", true);
          if (p.type === "image") return [{ ...p, category: "user" }];
          return [p];
        })
  );
  let latest = -1;
  segmented.forEach((parts, i) => {
    if (msgs[i].role === "user" && parts.some((p) => p.category === "user" && p.type === "text")) latest = i;
  });
  if (latest < 0) {
    // No plain text anywhere: fall back to the last user message that isn't only tool results.
    for (let i = msgs.length - 1; i >= 0 && latest < 0; i--) if (msgs[i].role === "user" && segmented[i].some((p) => p.category !== "toolResults")) latest = i;
  }
  msgs.forEach((m, i) => {
    if (m.role !== "user") return;
    m.parts = segmented[i].map((p): Part => {
      if (p.category === "toolResults") return p;
      if (i < latest) return { ...p, category: "history" };
      if (i > latest) return { ...p, category: "attachments" };
      return p.type === "image" ? { ...p, category: "attachments" } : p;
    });
  });
}

// ---------- OpenAI Chat Completions ----------

function chatContentToParts(content: any, category: ContextCategory): Part[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content, category }] : [];
  if (Array.isArray(content)) {
    return content.map((c: any): Part => {
      if (c?.type === "text") return { type: "text", text: c.text ?? "", category };
      if (c?.type === "image_url") return { type: "image", text: "[image]", category };
      return { type: "other", text: stringify(c), category };
    });
  }
  return [{ type: "other", text: stringify(content), category }];
}

function parseOpenAIChatRequest(req: any): ParsedExchange {
  const ex = newExchange("openai-chat", req);
  for (const m of req.messages ?? []) {
    const role = m.role;
    if (role === "system" || role === "developer") {
      ex.system.push(...chatContentToParts(m.content, "system"));
      continue;
    }
    if (role === "tool") {
      ex.messages.push({
        role: "tool",
        parts: [{ type: "toolResult", callId: m.tool_call_id, text: stringify(m.content), category: "toolResults" }],
      });
      continue;
    }
    const parts = chatContentToParts(m.content, role === "assistant" ? "history" : "user");
    if (m.reasoning_text) parts.unshift({ type: "reasoning", text: stringify(m.reasoning_text), category: "history" });
    for (const tc of m.tool_calls ?? []) {
      parts.push({ type: "toolCall", name: tc.function?.name, args: tc.function?.arguments, callId: tc.id, category: "history" });
    }
    ex.messages.push({ role, parts });
  }
  finaliseMessages(ex.messages);
  ex.tools = (req.tools ?? []).map(
    (t: any): ToolDef => ({ name: t.function?.name ?? t.name ?? t.type, description: t.function?.description, schema: t.function?.parameters })
  );
  return ex;
}

function parseOpenAIChatResponse(ex: ParsedExchange, body: string, sse: boolean): void {
  const resp = { text: "", reasoning: "", toolCalls: [] as Array<{ name: string; args: string; callId?: string }>, finishReason: undefined as string | undefined, error: undefined as string | undefined };
  let usage: any;
  if (sse) {
    const calls: Record<number, { name: string; args: string; callId?: string }> = {};
    for (const { json } of sseJson(body)) {
      if (json.usage) usage = json.usage;
      if (json.error) resp.error = stringify(json.error);
      for (const ch of json.choices ?? []) {
        const d = ch.delta ?? {};
        if (typeof d.content === "string") resp.text += d.content;
        if (typeof d.reasoning_text === "string") resp.reasoning += d.reasoning_text;
        if (typeof d.reasoning_content === "string") resp.reasoning += d.reasoning_content;
        for (const tc of d.tool_calls ?? []) {
          const c = (calls[tc.index ?? 0] ??= { name: "", args: "" });
          if (tc.id) c.callId = tc.id;
          if (tc.function?.name) c.name += tc.function.name;
          if (tc.function?.arguments) c.args += tc.function.arguments;
        }
        if (ch.finish_reason) resp.finishReason = ch.finish_reason;
      }
    }
    resp.toolCalls = Object.values(calls);
  } else if (body.trim()) {
    const json = JSON.parse(body);
    if (json.error) resp.error = stringify(json.error);
    usage = json.usage;
    const msg = json.choices?.[0]?.message ?? {};
    resp.text = typeof msg.content === "string" ? msg.content : "";
    resp.reasoning = msg.reasoning_text ?? "";
    resp.finishReason = json.choices?.[0]?.finish_reason;
    resp.toolCalls = (msg.tool_calls ?? []).map((tc: any) => ({ name: tc.function?.name, args: tc.function?.arguments, callId: tc.id }));
  }
  ex.response = { ...resp, reasoning: resp.reasoning || undefined };
  if (usage) {
    ex.usage = {
      input: usage.prompt_tokens,
      output: usage.completion_tokens,
      cached: usage.prompt_tokens_details?.cached_tokens,
      reasoning: usage.completion_tokens_details?.reasoning_tokens,
    };
  }
}

// ---------- OpenAI Responses ----------

function responsesContentToParts(content: any, category: ContextCategory): Part[] {
  if (content == null) return [];
  if (typeof content === "string") return [{ type: "text", text: content, category }];
  if (!Array.isArray(content)) return [{ type: "other", text: stringify(content), category }];
  return content.map((c: any): Part => {
    if (c?.type === "input_text" || c?.type === "output_text" || c?.type === "text") return { type: "text", text: c.text ?? "", category };
    if (c?.type === "input_image") return { type: "image", text: "[image]", category };
    return { type: "other", text: stringify(c), category };
  });
}

function parseResponsesRequest(req: any): ParsedExchange {
  const ex = newExchange("openai-responses", req);
  if (req.instructions) ex.system.push({ type: "text", text: stringify(req.instructions), category: "system" });
  const input = typeof req.input === "string" ? [{ role: "user", content: req.input }] : req.input ?? [];
  for (const item of input) {
    const type = item.type ?? "message";
    if (type === "message") {
      const role = item.role;
      if (role === "system" || role === "developer") ex.system.push(...responsesContentToParts(item.content, "system"));
      else ex.messages.push({ role, parts: responsesContentToParts(item.content, role === "assistant" ? "history" : "user") });
    } else if (type === "function_call") {
      ex.messages.push({ role: "assistant", parts: [{ type: "toolCall", name: item.name, args: item.arguments, callId: item.call_id, category: "history" }] });
    } else if (type === "function_call_output") {
      ex.messages.push({ role: "tool", parts: [{ type: "toolResult", callId: item.call_id, text: stringify(item.output), category: "toolResults" }] });
    } else if (type === "reasoning") {
      const text = (item.summary ?? []).map((s: any) => s.text).join("\n") || (item.encrypted_content ? "[encrypted reasoning]" : "");
      ex.messages.push({ role: "assistant", parts: [{ type: "reasoning", text, category: "history" }] });
    } else {
      ex.messages.push({ role: item.role ?? "other", parts: [{ type: "other", text: stringify(item), category: "history" }] });
    }
  }
  finaliseMessages(ex.messages);
  ex.tools = (req.tools ?? []).map((t: any): ToolDef => ({ name: t.name ?? t.type, description: t.description, schema: t.parameters }));
  return ex;
}

function applyResponsesObject(ex: ParsedExchange, r: any): void {
  const resp = { text: "", reasoning: "", toolCalls: [] as Array<{ name: string; args: string; callId?: string }>, finishReason: r.status as string | undefined, error: r.error ? stringify(r.error) : undefined };
  for (const item of r.output ?? []) {
    if (item.type === "message") resp.text += (item.content ?? []).map((c: any) => c.text ?? "").join("");
    else if (item.type === "function_call") resp.toolCalls.push({ name: item.name, args: item.arguments, callId: item.call_id });
    else if (item.type === "reasoning") resp.reasoning += (item.summary ?? []).map((s: any) => s.text).join("\n");
  }
  ex.response = { ...resp, reasoning: resp.reasoning || undefined };
  if (r.usage) {
    ex.usage = {
      input: r.usage.input_tokens,
      output: r.usage.output_tokens,
      cached: r.usage.input_tokens_details?.cached_tokens,
      reasoning: r.usage.output_tokens_details?.reasoning_tokens,
    };
  }
}

function parseResponsesResponse(ex: ParsedExchange, body: string, sse: boolean): void {
  if (!sse) {
    if (body.trim()) applyResponsesObject(ex, JSON.parse(body));
    return;
  }
  let text = "";
  let reasoning = "";
  let final: any;
  let error: string | undefined;
  const calls: Array<{ name: string; args: string; callId?: string }> = [];
  for (const { event, json } of sseJson(body)) {
    const type = json.type ?? event;
    if (type === "response.output_text.delta") text += json.delta ?? "";
    else if (type === "response.reasoning_summary_text.delta") reasoning += json.delta ?? "";
    else if (type === "response.output_item.done" && json.item?.type === "function_call")
      calls.push({ name: json.item.name, args: json.item.arguments, callId: json.item.call_id });
    else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") final = json.response;
    else if (type === "error") error = stringify(json.error ?? json);
  }
  if (final) {
    applyResponsesObject(ex, final);
    if (!ex.response!.text) ex.response!.text = text;
    if (!ex.response!.reasoning && reasoning) ex.response!.reasoning = reasoning;
    if (!ex.response!.toolCalls.length) ex.response!.toolCalls = calls;
  } else {
    ex.response = { text, reasoning: reasoning || undefined, toolCalls: calls };
  }
  if (error) ex.response!.error = error;
}

// ---------- Anthropic Messages ----------

function anthropicBlocksToParts(content: any, role: string): Part[] {
  const base: ContextCategory = role === "assistant" ? "history" : "user";
  if (typeof content === "string") return [{ type: "text", text: content, category: base }];
  if (!Array.isArray(content)) return [];
  return content.map((b: any): Part => {
    switch (b?.type) {
      case "text":
        return { type: "text", text: b.text ?? "", category: base };
      case "image":
        return { type: "image", text: "[image]", category: base };
      case "tool_use":
        return { type: "toolCall", name: b.name, args: stringify(b.input), callId: b.id, category: "history" };
      case "tool_result":
        return {
          type: "toolResult",
          callId: b.tool_use_id,
          text: Array.isArray(b.content) ? b.content.map((c: any) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n") : stringify(b.content),
          category: "toolResults",
        };
      case "thinking":
        return { type: "reasoning", text: b.thinking ?? "", category: "history" };
      case "redacted_thinking":
        return { type: "reasoning", text: "[redacted thinking]", category: "history" };
      default:
        return { type: "other", text: stringify(b), category: base };
    }
  });
}

function parseAnthropicRequest(req: any): ParsedExchange {
  const ex = newExchange("anthropic-messages", req);
  if (typeof req.system === "string") ex.system.push({ type: "text", text: req.system, category: "system" });
  else if (Array.isArray(req.system)) for (const b of req.system) ex.system.push({ type: "text", text: b.text ?? stringify(b), category: "system" });
  for (const m of req.messages ?? []) {
    const parts = anthropicBlocksToParts(m.content, m.role);
    const onlyToolResults = parts.length > 0 && parts.every((p) => p.type === "toolResult");
    ex.messages.push({ role: onlyToolResults ? "tool" : m.role, parts });
  }
  finaliseMessages(ex.messages);
  ex.tools = (req.tools ?? []).map((t: any): ToolDef => ({ name: t.name ?? t.type, description: t.description, schema: t.input_schema }));
  return ex;
}

function parseAnthropicResponse(ex: ParsedExchange, body: string, sse: boolean): void {
  const resp = { text: "", reasoning: "", toolCalls: [] as Array<{ name: string; args: string; callId?: string }>, finishReason: undefined as string | undefined, error: undefined as string | undefined };
  let usage: any = {};
  if (sse) {
    const blocks: Record<number, { type: string; name?: string; id?: string; buf: string }> = {};
    for (const { json } of sseJson(body)) {
      switch (json.type) {
        case "message_start":
          usage = { ...usage, ...(json.message?.usage ?? {}) };
          break;
        case "content_block_start":
          blocks[json.index] = { type: json.content_block?.type, name: json.content_block?.name, id: json.content_block?.id, buf: json.content_block?.text ?? "" };
          break;
        case "content_block_delta": {
          const b = (blocks[json.index] ??= { type: "text", buf: "" });
          const d = json.delta ?? {};
          b.buf += d.text ?? d.partial_json ?? d.thinking ?? "";
          break;
        }
        case "message_delta":
          if (json.delta?.stop_reason) resp.finishReason = json.delta.stop_reason;
          usage = { ...usage, ...(json.usage ?? {}) };
          break;
        case "error":
          resp.error = stringify(json.error ?? json);
          break;
      }
    }
    for (const b of Object.values(blocks)) {
      if (b.type === "text") resp.text += b.buf;
      else if (b.type === "thinking") resp.reasoning += b.buf;
      else if (b.type === "tool_use" || b.type === "server_tool_use") resp.toolCalls.push({ name: b.name ?? "", args: b.buf, callId: b.id });
    }
  } else if (body.trim()) {
    const json = JSON.parse(body);
    if (json.type === "error" || json.error) resp.error = stringify(json.error ?? json);
    usage = json.usage ?? {};
    resp.finishReason = json.stop_reason;
    for (const b of json.content ?? []) {
      if (b.type === "text") resp.text += b.text;
      else if (b.type === "thinking") resp.reasoning += b.thinking;
      else if (b.type === "tool_use") resp.toolCalls.push({ name: b.name, args: stringify(b.input), callId: b.id });
    }
  }
  ex.response = { ...resp, reasoning: resp.reasoning || undefined };
  if (usage.input_tokens !== undefined || usage.output_tokens !== undefined) {
    const cached = (usage.cache_read_input_tokens ?? 0) as number;
    ex.usage = {
      input: (usage.input_tokens ?? 0) + cached + (usage.cache_creation_input_tokens ?? 0),
      output: usage.output_tokens,
      cached: cached || undefined,
    };
  }
}

// ---------- Context breakdown ----------

function computeBreakdown(ex: ParsedExchange): void {
  const b = ex.breakdown;
  const add = (cat: ContextCategory, s: string | undefined) => {
    if (s) b[cat].chars += s.length;
  };
  for (const p of ex.system) add("system", p.text);
  add("tools", ex.tools.length ? JSON.stringify(ex.tools) : "");
  for (const m of ex.messages) {
    for (const p of m.parts) {
      add(p.category, p.text);
      if (p.type === "toolCall") add(p.category, (p.name ?? "") + (p.args ?? ""));
    }
  }
  const totalChars = Object.values(b).reduce((s, v) => s + v.chars, 0);
  const realInput = ex.usage?.input;
  ex.tokensEstimated = !realInput;
  for (const v of Object.values(b)) {
    const t = realInput && totalChars ? Math.round((v.chars / totalChars) * realInput) : Math.round(v.chars / 4);
    v.tokens = v.chars > 0 ? Math.max(1, t) : 0;
  }
}

/** A short, readable title for a request: what the person typed in their latest message. */
export function titleFor(ex: ParsedExchange): string | undefined {
  const idx = latestUserIndex(ex.messages);
  if (idx < 0) return undefined;
  const parts = ex.messages[idx].parts.filter((p) => p.category === "user" && p.type === "text");
  let text = parts.map((p) => p.text ?? "").join(" ");
  text = text.replace(/<\/?[A-Za-z][\w-]*[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 120) : undefined;
}

/**
 * Identifies one turn: the model calls made in response to a single message from the person.
 * An agent's tool loop resends the same latest user message, so its calls share this key.
 */
export function turnKey(ex: ParsedExchange): string | undefined {
  const idx = latestUserIndex(ex.messages);
  if (idx < 0) return undefined;
  const text = ex.messages[idx].parts
    .filter((p) => p.category === "user")
    .map((p) => p.text ?? "")
    .join("\n");
  return `${idx}:${text}`;
}

/** Text of the first human message: stable across all turns of one conversation. */
export function firstUserText(ex: ParsedExchange): string | undefined {
  for (const m of ex.messages) {
    if (m.role !== "user") continue;
    const own = m.parts.filter((p) => p.type === "text" && (p.category === "user" || p.category === "history") && (!p.tag || isUserTag(p.tag)));
    const text = own
      .map((p) => p.text ?? "")
      .join(" ")
      .replace(/<\/?[A-Za-z][\w-]*[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text;
  }
  return undefined;
}
