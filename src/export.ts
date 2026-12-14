import type { LogRecord, Part } from "./types.js";

function fence(text: string, lang = ""): string {
  const ticks = text.includes("```") ? "````" : "```";
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

function partToMd(p: Part): string {
  switch (p.type) {
    case "toolCall":
      return `**Tool call** \`${p.name}\`\n\n${fence(p.args ?? "", "json")}`;
    case "toolResult":
      return `**Tool result**${p.callId ? ` (${p.callId})` : ""}\n\n${fence(p.text ?? "")}`;
    case "reasoning":
      return `*Reasoning:*\n\n${fence(p.text ?? "")}`;
    default:
      return p.tag ? `<details><summary>&lt;${p.tag}&gt;</summary>\n\n${fence(p.text ?? "")}\n\n</details>` : p.text ?? "";
  }
}

/** A readable Markdown transcript of the given requests, oldest first. */
export function toMarkdown(records: LogRecord[]): string {
  const out: string[] = ["# harness-logger export", ""];
  for (const r of records.filter((x) => x.parsed)) {
    const ex = r.parsed!;
    out.push(`## ${new Date(r.ts).toISOString()} · ${r.model ?? "?"} · ${r.intent ?? r.kind}`, "");
    if (r.title) out.push(`> ${r.title}`, "");
    if (ex.usage) out.push(`Tokens: ${ex.usage.input ?? "?"} in, ${ex.usage.output ?? "?"} out${ex.usage.cached ? `, ${ex.usage.cached} cached` : ""}`, "");
    if (ex.system.length) out.push("### System", "", fence(ex.system.map((p) => p.text).join("\n\n")), "");
    if (ex.tools.length) out.push(`### Tools (${ex.tools.length})`, "", ex.tools.map((t) => `- \`${t.name}\``).join("\n"), "");
    out.push("### Messages", "");
    for (const m of ex.messages) {
      out.push(`#### ${m.role}`, "", m.parts.map(partToMd).join("\n\n"), "");
    }
    if (ex.response) {
      out.push("### Response", "");
      if (ex.response.reasoning) out.push(`*Reasoning:*\n\n${fence(ex.response.reasoning)}`, "");
      if (ex.response.text) out.push(ex.response.text, "");
      for (const c of ex.response.toolCalls) out.push(`**Tool call** \`${c.name}\`\n\n${fence(c.args, "json")}`, "");
      if (ex.response.error) out.push(`**Error:** ${ex.response.error}`, "");
    }
    out.push("---", "");
  }
  return out.join("\n");
}
