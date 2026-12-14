import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export const APP_NAME = "harness-logger";
export const DEFAULT_PORT = 4545;
export const HOST = "127.0.0.1";

export const HOME_DIR = process.env.HARNESS_LOGGER_HOME || path.join(os.homedir(), ".harness-logger");
export const DB_PATH = path.join(HOME_DIR, "logs.sqlite");
export const STATE_PATH = path.join(HOME_DIR, "state.json");

export function ensureHome(): void {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
}

/** Runtime state persisted between `start` and `stop`/`restore`. */
export interface State {
  pid?: number;
  port?: number;
  startedAt?: string;
  /** Per settings file: what we changed and its previous value, so we can put it back. */
  vscode?: Array<{
    settingsPath: string;
    key: string;
    hadPrevious: boolean;
    previous?: unknown;
    value: string;
  }>;
  /** Environment variables set with launchctl for the VS Code agent host, and what was there before. */
  agentEnv?: Array<{ name: string; hadPrevious: boolean; previous?: string; value: string }>;
  /** Copilot API base URL learned from earlier traffic, e.g. https://api.individual.githubcopilot.com */
  copilotUpstream?: string;
}

export function readState(): State {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) as State;
  } catch {
    return {};
  }
}

export function writeState(state: State): void {
  ensureHome();
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), { mode: 0o600 });
}

export function isProcessAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
