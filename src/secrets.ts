import crypto from "node:crypto";
import type { ContextCategory, ParsedExchange } from "./types.js";

export interface SecretFinding {
  type: string;
  /** Masked value: never the full secret. */
  masked: string;
  /** Where in the prompt it was found. */
  where: string;
  category?: ContextCategory;
  /** Short one-way fingerprint, so the same secret resent in later requests is counted once. */
  fp: string;
}

const PLACEHOLDER = /^(x+|\*+|\.+|<.*>|\$\{.*\}|\{\{.*\}\})$|your[_-]?|example|changeme|placeholder|dummy|redacted|process\.env|os\.environ|getenv|undefined|null|true|false|string|password|secret|token/i;

const RULES: Array<{ type: string; re: RegExp; group?: number; check?: (v: string) => boolean }> = [
  { type: "Private key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g },
  { type: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { type: "Anthropic API key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { type: "OpenAI API key", re: /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g },
  { type: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: "Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { type: "Stripe live key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/g },
  { type: "JSON Web Token", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    type: "Password in connection string",
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^:\s/@]+:([^@\s/]{4,})@/g,
    group: 1,
    check: (v) => !PLACEHOLDER.test(v),
  },
  {
    // KEY=value in .env files and configs, e.g. DB_PASSWORD=hunter22 or "apiKey": "abc123..."
    type: "Credential in config",
    re: /\b["']?([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_?KEY|ACCESS_?KEY|AUTH_?TOKEN|PRIVATE_?KEY|CLIENT_?SECRET)[A-Za-z0-9_]*)["']?\s*[:=]\s*["']?([^\s"'`,;#}]{8,})/gi,
    group: 2,
    check: (v) => !PLACEHOLDER.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v),
  },
];

export function mask(value: string): string {
  if (value.startsWith("-----BEGIN")) return value;
  if (value.length <= 10) return `${value.slice(0, 2)}${"•".repeat(6)}`;
  return `${value.slice(0, 4)}${"•".repeat(8)}${value.slice(-4)}`;
}

function scanText(text: string): Array<{ type: string; value: string }> {
  const out: Array<{ type: string; value: string }> = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(text))) {
      const value = rule.group ? m[rule.group] : m[0];
      if (!value || (rule.check && !rule.check(value))) continue;
      out.push({ type: rule.type, value });
    }
  }
  return out;
}

const WHERE: Record<ContextCategory, string> = {
  system: "System prompt",
  tools: "Tool definitions",
  attachments: "Attached context",
  history: "Earlier turns",
  toolResults: "Tool result",
  user: "Your message",
};

/** Looks for credentials in everything sent to the model. Each distinct value is reported once. */
export function scanExchange(ex: ParsedExchange | undefined, rawBody: string): SecretFinding[] {
  const seen = new Set<string>();
  const findings: SecretFinding[] = [];
  const add = (text: string | undefined, where: string, category?: ContextCategory) => {
    if (!text) return;
    for (const f of scanText(text)) {
      if (seen.has(f.value)) continue;
      seen.add(f.value);
      findings.push({ type: f.type, masked: mask(f.value), where, category, fp: crypto.createHash("sha256").update(f.value).digest("hex").slice(0, 10) });
    }
  };
  if (ex) {
    for (const p of ex.system) add(p.text, WHERE.system, "system");
    for (const m of ex.messages) {
      for (const p of m.parts) {
        const where = p.tag ? `${WHERE[p.category]} <${p.tag}>` : p.type === "toolCall" ? `Tool call ${p.name ?? ""}`.trim() : WHERE[p.category];
        add(p.text, where, p.category);
        add(p.args, where, p.category);
      }
    }
  } else {
    add(rawBody, "Request body");
  }
  return findings;
}
