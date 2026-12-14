import type { ContextCategory, Part } from "../types.js";

/**
 * Copilot wraps the context it adds to your message in XML-like tags,
 * e.g. <attachments>, <context>, <editorContext>, <reminderInstructions>, <userRequest>.
 * We split user text on top-level tags so the dashboard can show what you typed
 * separately from what Copilot attached.
 */
const USER_TAGS = new Set(["userrequest", "user_request", "user_query", "userquery", "prompt"]);

export function isUserTag(tag: string | undefined): boolean {
  return !!tag && USER_TAGS.has(tag.toLowerCase());
}

export function segmentUserText(text: string, isLatestUser: boolean): Part[] {
  const fallback: ContextCategory = isLatestUser ? "user" : "history";
  const parts: Part[] = [];
  const re = /<([A-Za-z][\w-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const before = text.slice(last, m.index);
    if (before.trim()) parts.push({ type: "text", text: before.trim(), category: fallback });
    const tag = m[1];
    const isUser = isUserTag(tag);
    parts.push({
      type: "text",
      tag,
      text: m[0],
      category: isUser ? fallback : isLatestUser ? "attachments" : "history",
    });
    last = re.lastIndex;
  }
  const rest = text.slice(last);
  if (rest.trim()) parts.push({ type: "text", text: rest.trim(), category: fallback });
  if (!parts.length) parts.push({ type: "text", text, category: fallback });
  return parts;
}

export function stringify(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
