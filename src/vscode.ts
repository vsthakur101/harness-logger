import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { HOME_DIR, ensureHome, readState, writeState, type State } from "./config.js";

/** Copilot reads this from *user* settings only, and applies changes live (no reload). */
export const COPILOT_CAPI_KEY = "github.copilot.advanced.debug.overrideCapiUrl";

const PRODUCTS = ["Code", "Code - Insiders"];

function userDataRoot(): string {
  switch (process.platform) {
    case "darwin":
      return path.join(os.homedir(), "Library", "Application Support");
    case "win32":
      return process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    default:
      return process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  }
}

/** User settings.json files of installed VS Code builds (stable and Insiders). */
export function findSettingsFiles(): string[] {
  const override = process.env.HARNESS_LOGGER_VSCODE_SETTINGS;
  if (override) return override.split(path.delimiter).filter(Boolean);
  const root = userDataRoot();
  return PRODUCTS.map((p) => path.join(root, p, "User")).filter((dir) => fs.existsSync(dir)).map((dir) => path.join(dir, "settings.json"));
}

function readJsonc(file: string): { text: string; data: Record<string, unknown> } {
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}";
  const errors: ParseError[] = [];
  const data = (parse(text, errors, { allowTrailingComma: true }) ?? {}) as Record<string, unknown>;
  if (errors.length && text.trim()) {
    throw new Error(`${file} has JSON errors, so it was left unchanged. Fix it in VS Code and try again.`);
  }
  return { text, data };
}

function setKey(file: string, key: string, value: unknown): void {
  const { text } = readJsonc(file);
  const base = text.trim() ? text : "{}";
  const edits = modify(base, [key], value, { formattingOptions: { insertSpaces: true, tabSize: 4, eol: "\n" } });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, applyEdits(base, edits));
}

function backup(file: string): void {
  if (!fs.existsSync(file)) return;
  ensureHome();
  const name = file.includes("Insiders") ? "settings.insiders.backup.json" : "settings.backup.json";
  fs.copyFileSync(file, path.join(HOME_DIR, name));
}

export interface ConnectResult {
  file: string;
  ok: boolean;
  message: string;
}

/** Point Copilot at the logger in every VS Code user settings file found. */
export function connectVSCode(url: string): ConnectResult[] {
  const state: State = readState();
  const tracked = state.vscode ?? [];
  const results: ConnectResult[] = [];

  for (const file of findSettingsFiles()) {
    try {
      const { data } = readJsonc(file);
      const current = data[COPILOT_CAPI_KEY];
      const already = tracked.find((t) => t.settingsPath === file && t.key === COPILOT_CAPI_KEY);
      if (!already) {
        // If you already override the Copilot API URL, remember it so `stop` can put it back.
        tracked.push({ settingsPath: file, key: COPILOT_CAPI_KEY, hadPrevious: current !== undefined, previous: current, value: url });
        backup(file);
      } else {
        already.value = url;
      }
      if (current !== url) setKey(file, COPILOT_CAPI_KEY, url);
      results.push({ file, ok: true, message: "Connected" });
    } catch (e) {
      results.push({ file, ok: false, message: (e as Error).message });
    }
  }
  state.vscode = tracked;
  writeState(state);
  return results;
}

/** Undo exactly what connectVSCode changed. Safe to call more than once. */
export function disconnectVSCode(): ConnectResult[] {
  const state = readState();
  const results: ConnectResult[] = [];
  const remaining: NonNullable<State["vscode"]> = [];
  for (const t of state.vscode ?? []) {
    try {
      const { data } = readJsonc(t.settingsPath);
      const current = data[t.key];
      if (current === t.value) {
        setKey(t.settingsPath, t.key, t.hadPrevious ? t.previous : undefined);
        results.push({ file: t.settingsPath, ok: true, message: t.hadPrevious ? "Restored your previous value" : "Removed the setting" });
      } else {
        // You changed it yourself since; leave your value alone.
        results.push({ file: t.settingsPath, ok: true, message: "Setting was changed outside harness-logger; left as is" });
      }
    } catch (e) {
      remaining.push(t);
      results.push({ file: t.settingsPath, ok: false, message: (e as Error).message });
    }
  }
  state.vscode = remaining;
  writeState(state);
  return results;
}

/** The value currently set in each settings file, for `status` and `doctor`. */
export function currentOverrides(): Array<{ file: string; value: unknown }> {
  return findSettingsFiles().map((file) => {
    try {
      return { file, value: readJsonc(file).data[COPILOT_CAPI_KEY] };
    } catch (e) {
      return { file, value: `error: ${(e as Error).message}` };
    }
  });
}
