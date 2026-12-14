export const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "copilot-session-token",
  "x-amz-security-token",
]);

/** Returns a copy of the headers safe to write to disk: secret values are replaced. */
export function redactHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const value = Array.isArray(v) ? v.join(", ") : String(v);
    if (SECRET_HEADERS.has(k.toLowerCase())) {
      const scheme = /^(\w+)\s/.exec(value)?.[1];
      out[k] = scheme ? `${scheme} [redacted]` : "[redacted]";
    } else {
      out[k] = value;
    }
  }
  return out;
}
