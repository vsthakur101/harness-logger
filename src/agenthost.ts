import { execFileSync } from "node:child_process";
import { readState, writeState, type State } from "./config.js";

/**
 * VS Code 1.150+ runs the Chat panel's agent in a separate "agent host" process, which starts
 * the Copilot runtime (`copilot-runtime`). Neither reads the Copilot extension's settings; they
 * take their API base URL from environment variables inherited from VS Code itself:
 *
 * - VSCODE_AGENT_HOST_CAPI_URL_OVERRIDE: used by the agent host (only honoured for localhost URLs)
 * - COPILOT_API_URL: used by the Copilot runtime for model requests
 * - COPILOT_CLI_DISABLE_WEBSOCKET_RESPONSES: keeps requests on plain HTTP so the full context is logged
 *
 * On macOS we set them with `launchctl setenv`, which applies to apps opened afterwards,
 * so VS Code has to be quit and reopened once after `start` (and after `stop`).
 */
export function agentEnv(url: string): Record<string, string> {
  return {
    VSCODE_AGENT_HOST_CAPI_URL_OVERRIDE: url,
    COPILOT_API_URL: url,
    COPILOT_CLI_DISABLE_WEBSOCKET_RESPONSES: "true",
  };
}

export const supported = process.platform === "darwin";

function launchctl(args: string[]): string {
  return execFileSync("launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Set the variables for apps launched from now on. Remembers earlier values so they can be restored. */
export function connectAgentHost(url: string): { ok: boolean; message: string } {
  if (!supported) return { ok: false, message: "Automatic setup is macOS-only" };
  const state: State = readState();
  const tracked = state.agentEnv ?? [];
  try {
    for (const [name, value] of Object.entries(agentEnv(url))) {
      const current = launchctl(["getenv", name]);
      if (!tracked.some((t) => t.name === name)) tracked.push({ name, hadPrevious: current !== "", previous: current, value });
      else tracked.find((t) => t.name === name)!.value = value;
      if (current !== value) launchctl(["setenv", name, value]);
    }
    state.agentEnv = tracked;
    writeState(state);
    return { ok: true, message: "Set for apps opened from now on" };
  } catch (e) {
    state.agentEnv = tracked;
    writeState(state);
    return { ok: false, message: `launchctl failed: ${(e as Error).message}` };
  }
}

/** Undo connectAgentHost. Leaves any value you changed yourself in the meantime. */
export function disconnectAgentHost(): Array<{ name: string; message: string }> {
  if (!supported) return [];
  const state = readState();
  const results: Array<{ name: string; message: string }> = [];
  for (const t of state.agentEnv ?? []) {
    try {
      const current = launchctl(["getenv", t.name]);
      if (current === t.value) {
        if (t.hadPrevious && t.previous) launchctl(["setenv", t.name, t.previous]);
        else launchctl(["unsetenv", t.name]);
        results.push({ name: t.name, message: t.hadPrevious ? "restored" : "removed" });
      } else {
        results.push({ name: t.name, message: "changed outside harness-logger; left as is" });
      }
    } catch (e) {
      results.push({ name: t.name, message: `failed: ${(e as Error).message}` });
    }
  }
  state.agentEnv = [];
  writeState(state);
  return results;
}

export interface RuntimeStatus {
  /** A Copilot runtime process (the Chat panel's agent) is running. */
  running: boolean;
  /** The COPILOT_API_URL it was started with, if any. */
  apiUrl?: string;
}

/** Looks at the running Copilot runtime started by VS Code to see where it sends requests. */
export function runtimeStatus(): RuntimeStatus {
  if (!supported) return { running: false };
  try {
    const list = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const line = list.split("\n").find((l) => /Visual Studio Code.*\/copilot-runtime\b/.test(l) || /Code - Insiders.*\/copilot-runtime\b/.test(l));
    if (!line) return { running: false };
    const pid = line.trim().split(/\s+/)[0];
    // `ps e` appends the process environment to its command line (works for your own processes).
    const withEnv = execFileSync("ps", ["eww", "-o", "command=", "-p", pid], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const m = /\sCOPILOT_API_URL=(\S+)/.exec(withEnv);
    return { running: true, apiUrl: m?.[1] };
  } catch {
    return { running: false };
  }
}
