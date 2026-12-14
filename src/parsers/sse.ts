export interface SseEvent {
  event?: string;
  data: string;
}

/** Splits a complete Server-Sent Events body into events. */
export function parseSse(body: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return events;
}

export function sseJson(body: string): Array<{ event?: string; json: any }> {
  const out: Array<{ event?: string; json: any }> = [];
  for (const e of parseSse(body)) {
    if (e.data === "[DONE]") continue;
    try {
      out.push({ event: e.event, json: JSON.parse(e.data) });
    } catch {
      /* skip non-JSON keepalives */
    }
  }
  return out;
}

export function looksLikeSse(body: string, contentType?: string): boolean {
  if (contentType?.includes("text/event-stream")) return true;
  return /^(event|data):/m.test(body.slice(0, 200));
}
