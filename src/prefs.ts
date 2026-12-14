import fs from "node:fs";
import path from "node:path";
import { HOME_DIR, ensureHome } from "./config.js";

export interface Prefs {
  /** Delete requests older than this many days. 0 keeps everything. */
  retentionDays: number;
  /** Delete the oldest requests once the log holds more than this many MB. 0 means no limit. */
  maxMB: number;
}

const PREFS_PATH = path.join(HOME_DIR, "prefs.json");
const DEFAULTS: Prefs = { retentionDays: 0, maxMB: 0 };

export function readPrefs(): Prefs {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(PREFS_PATH, "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function writePrefs(p: Partial<Prefs>): Prefs {
  const next = { ...readPrefs() };
  if (p.retentionDays !== undefined) next.retentionDays = Math.max(0, Math.floor(Number(p.retentionDays) || 0));
  if (p.maxMB !== undefined) next.maxMB = Math.max(0, Math.floor(Number(p.maxMB) || 0));
  ensureHome();
  fs.writeFileSync(PREFS_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}
