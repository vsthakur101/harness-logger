import type { ApiFormat } from "./types.js";

export interface LiveDelta {
  text?: string;
  reasoning?: string;
  /** Name of a tool the model started calling. */
  tool?: string;
}

/**
 * Pulls readable text out of a streaming (Server-Sent Events) response as chunks arrive,
 * so the dashboard can show the answer while it's being written.
 */
export class LiveStream {
  private buf = "";
  private seenTools = new Set<string>();

  constructor(private api: ApiFormat) {}

  push(chunk: Buffer | string): LiveDelta | undefined {
    this.buf += chunk.toString();
    const events = this.buf.split(/\r?\n\r?\n/);
    this.buf = events.pop() ?? "";
    let text = "";
    let reasoning = "";
    let tool: string | undefined;
    for (const ev of events) {
      const data = ev
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data || data === "[DONE]") continue;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      const d = this.extract(json);
      text += d.text ?? "";
      reasoning += d.reasoning ?? "";
      if (d.tool && !this.seenTools.has(d.tool)) {
        this.seenTools.add(d.tool);
        tool = d.tool;
      }
    }
    if (!text && !reasoning && !tool) return undefined;
    return { text: text || undefined, reasoning: reasoning || undefined, tool };
  }

  private extract(json: any): LiveDelta {
    switch (this.api) {
      case "openai-chat": {
        const d = json.choices?.[0]?.delta ?? {};
        const name = d.tool_calls?.[0]?.function?.name;
        return {
          text: typeof d.content === "string" ? d.content : undefined,
          reasoning: d.reasoning_text ?? d.reasoning_content,
          tool: name ? `${name}#${d.tool_calls[0].index ?? 0}` : undefined,
        };
      }
      case "openai-responses":
        if (json.type === "response.output_text.delta") return { text: json.delta };
        if (json.type === "response.reasoning_summary_text.delta") return { reasoning: json.delta };
        if (json.type === "response.output_item.added" && json.item?.type === "function_call") return { tool: `${json.item.name}#${json.output_index ?? 0}` };
        return {};
      case "anthropic-messages":
        if (json.type === "content_block_delta") {
          if (json.delta?.type === "text_delta") return { text: json.delta.text };
          if (json.delta?.type === "thinking_delta") return { reasoning: json.delta.thinking };
        }
        if (json.type === "content_block_start" && json.content_block?.type === "tool_use") return { tool: `${json.content_block.name}#${json.index ?? 0}` };
        return {};
    }
  }
}
