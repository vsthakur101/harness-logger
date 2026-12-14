import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { DEFAULT_PORT, HOME_DIR, HOST, isProcessAlive, readState, writeState } from "./config.js";
import { Store } from "./store.js";
import { createServer } from "./server.js";
import { reanalyseStore } from "./proxy.js";
import { createCopilotAdapter } from "./adapters/copilot.js";
import { createClaudeAdapter } from "./adapters/claude.js";
import { COPILOT_CAPI_KEY, connectVSCode, currentOverrides, disconnectVSCode, findSettingsFiles } from "./vscode.js";
import { toMarkdown } from "./export.js";
import { readPrefs } from "./prefs.js";
import { connectAgentHost, disconnectAgentHost, runtimeStatus, supported as agentHostSupported, agentEnv } from "./agenthost.js";

// The published bundle has the version built in; the dev build reads package.json.
declare const __HL_VERSION__: string | undefined;
const pkg = {
  version: typeof __HL_VERSION__ === "string" ? __HL_VERSION__ : (createRequire(import.meta.url)("../package.json") as { version: string }).version,
};

const c = process.stdout.isTTY && !process.env.NO_COLOR
  ? { dim: (s: string) => `\x1b[2m${s}\x1b[0m`, bold: (s: string) => `\x1b[1m${s}\x1b[0m`, green: (s: string) => `\x1b[32m${s}\x1b[0m`, yellow: (s: string) => `\x1b[33m${s}\x1b[0m`, red: (s: string) => `\x1b[31m${s}\x1b[0m`, cyan: (s: string) => `\x1b[36m${s}\x1b[0m` }
  : { dim: (s: string) => s, bold: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s, red: (s: string) => s, cyan: (s: string) => s };

const HELP = `
${c.bold("harness-logger")} ${pkg.version}: see exactly what your AI coding harness sends to the model.

${c.bold("Usage")}
  harness-logger               Same as "harness-logger start"
  harness-logger start [--port 4545] [--no-open] [--no-vscode] [--upstream <url>]
  harness-logger stop          Stop the logger and restore VS Code settings
  harness-logger status        Show whether the logger is running and connected
  harness-logger doctor        Check the setup and explain what's wrong
  harness-logger restore       Restore VS Code settings without stopping anything
  harness-logger export [--conversation <id>] [--format json|md] [--out <file>]
  harness-logger clear         Delete all logged requests
  harness-logger claude [args] Run Claude Code with its requests going through the logger

${c.bold("Options for start")}
  --port <n>         Port for the proxy and dashboard (default ${DEFAULT_PORT})
  --no-open          Don't open the dashboard in your browser
  --no-vscode        Don't change VS Code settings; print what to set instead
  --upstream <url>   Forward Copilot requests here instead of the auto-detected API
  --claude-upstream <url>  Forward Claude Code requests here (default https://api.anthropic.com)
  --no-trim          Turn all trim rules off for this run

Logs are stored in ${HOME_DIR}
`;

function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => console.log(c.dim(`  Open ${url} in your browser.`)));
    child.unref();
  } catch {
    /* no browser available; the URL is printed anyway */
  }
}

async function fetchJson(url: string, timeoutMs = 1500): Promise<any | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

function ago(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

async function start(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      "no-open": { type: "boolean" },
      "no-vscode": { type: "boolean" },
      upstream: { type: "string" },
      "claude-upstream": { type: "string" },
      "no-trim": { type: "boolean" },
    },
  });
  const port = Number(values.port ?? process.env.HARNESS_LOGGER_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`Invalid port: ${values.port}`);

  const prev = readState();
  if (isProcessAlive(prev.pid) && prev.pid !== process.pid) {
    // The pid may belong to another program now (after a crash or restart): only trust a logger that answers.
    if (prev.port && (await fetchJson(`http://${HOST}:${prev.port}/api/health`, 1000))) {
      throw new Error(`Already running (pid ${prev.pid}) at http://${HOST}:${prev.port}. Open that in your browser, or run "harness-logger stop" first.`);
    }
  }

  const store = new Store();
  const copilot = createCopilotAdapter({
    upstream: values.upstream,
    learned: readState().copilotUpstream,
    onLearn: (url) => writeState({ ...readState(), copilotUpstream: url }),
  });
  const claude = createClaudeAdapter({ upstream: values["claude-upstream"] });
  const adapters = [copilot, claude];
  const reparsed = reanalyseStore(store, adapters);
  const app = createServer({ port, host: HOST, adapters, store, noTrim: !!values["no-trim"] });
  try {
    await app.listen();
  } catch (e: any) {
    if (e?.code === "EADDRINUSE") throw new Error(`Port ${port} is in use. Try: harness-logger start --port ${port + 1}`);
    throw e;
  }

  const base = `http://${HOST}:${port}`;
  const copilotUrl = `${base}/copilot`;
  writeState({ ...readState(), pid: process.pid, port, startedAt: new Date().toISOString() });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (!values["no-vscode"]) {
      for (const r of disconnectVSCode()) if (!r.ok) console.error(c.red(`  Couldn't restore ${r.file}: ${r.message}`));
      for (const r of disconnectAgentHost()) if (r.message.startsWith("failed")) console.error(c.red(`  Couldn't restore ${r.name}: ${r.message}`));
    }
    const s = readState();
    delete s.pid;
    delete s.port;
    delete s.startedAt;
    writeState(s);
  };

  console.log(`\n  ${c.bold("harness-logger")} ${c.dim(pkg.version)}\n`);
  console.log(`  Dashboard   ${c.cyan(base)}`);
  console.log(`  Copilot     ${c.dim(copilotUrl)}`);
  console.log(`  Claude Code ${c.dim(`run "harness-logger claude", or set ANTHROPIC_BASE_URL=${base}/claude`)}`);
  console.log(`  Logs        ${c.dim(HOME_DIR)}${reparsed ? c.dim(` (re-read ${reparsed} saved request(s) with the latest parser)`) : ""}`);
  {
    // Say so whenever rules may change requests, so it's never a surprise.
    const tp = readPrefs();
    const on = tp.trimRules.filter((r) => r.mode === "on").length;
    const dry = tp.trimRules.filter((r) => r.mode === "dry").length;
    if (on || dry) {
      const what = values["no-trim"] ? "off for this run (--no-trim)" : !tp.trimEnabled ? "switched off" : [on && `${on} on`, dry && `${dry} in dry run`].filter(Boolean).join(", ");
      console.log(`  Trim rules  ${on && tp.trimEnabled && !values["no-trim"] ? c.yellow(what) : c.dim(what)} ${c.dim("(Advisor page; start with --no-trim to skip them)")}`);
    }
  }
  console.log("");

  if (values["no-vscode"]) {
    console.log(`  Add this to your VS Code ${c.bold("user")} settings.json to start capturing:\n`);
    console.log(`    "${COPILOT_CAPI_KEY}": "${copilotUrl}"\n`);
    console.log(c.dim(`  Remove it when you're done, or Copilot Chat stops working once the logger is off.\n`));
  } else {
    const results = connectVSCode(copilotUrl);
    if (!results.length) {
      console.log(c.yellow(`  No VS Code user settings found. Add this to your user settings.json:`));
      console.log(`    "${COPILOT_CAPI_KEY}": "${copilotUrl}"\n`);
    }
    for (const r of results) {
      console.log(`  ${r.ok ? c.green("✓") : c.red("✗")} ${r.ok ? "VS Code connected" : "VS Code not connected"} ${c.dim(r.file)}${r.ok ? "" : `\n    ${r.message}`}`);
    }

    // The Chat panel's agent runs in VS Code's agent host and only reads environment variables.
    if (agentHostSupported) {
      const a = connectAgentHost(copilotUrl);
      console.log(`  ${a.ok ? c.green("✓") : c.red("✗")} Chat agent environment ${c.dim(a.message)}`);
      const rt = runtimeStatus();
      if (rt.apiUrl === copilotUrl) {
        console.log(c.green(`\n  Copilot Chat goes through the logger. Send a message in VS Code to see it here.`));
      } else {
        console.log(c.yellow(`\n  One more step: quit VS Code completely (Cmd+Q) and open it again.`));
        console.log(c.dim(`  The Chat panel only picks up the logger when VS Code starts.`));
      }
    } else {
      console.log(c.yellow(`\n  For the Chat panel, start VS Code from a shell with these variables set:`));
      for (const [k, v] of Object.entries(agentEnv(copilotUrl))) console.log(`    ${process.platform === "win32" ? `$env:${k} = "${v}"` : `export ${k}=${v}`}`);
      console.log(`    code`);
    }
    console.log(c.dim(`  Press Ctrl+C to stop; your settings are put back automatically.\n`));
  }

  if (!values["no-open"]) openBrowser(base);

  const shutdown = async (code = 0) => {
    cleanup();
    await Promise.race([app.close(), new Promise((r) => setTimeout(r, 1000))]);
    store.close();
    console.log(c.dim("\n  Stopped. VS Code settings restored."));
    if (runtimeStatus().apiUrl === copilotUrl) {
      console.log(c.yellow("  Quit and reopen VS Code now: until you do, Copilot Chat still points at the stopped logger."));
    }
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
  process.on("exit", cleanup);
  process.on("uncaughtException", (e) => {
    console.error(c.red(`harness-logger crashed: ${e.stack ?? e.message}`));
    void shutdown(1);
  });
}

async function stop() {
  const state = readState();
  if (isProcessAlive(state.pid)) {
    process.kill(state.pid!, "SIGTERM");
    for (let i = 0; i < 30 && isProcessAlive(state.pid); i++) await new Promise((r) => setTimeout(r, 100));
    console.log(`Stopped harness-logger (pid ${state.pid}).`);
  } else {
    console.log("harness-logger isn't running.");
  }
  await restore(true);
}

/** Is a harness-logger answering at the origin of this URL? */
async function loggerAnswers(url: string): Promise<boolean> {
  try {
    return !!(await fetchJson(`${new URL(url).origin}/api/health`, 800));
  } catch {
    return false;
  }
}

async function restore(quiet = false) {
  const results = disconnectVSCode();
  const env = disconnectAgentHost();
  if (!results.length && !env.length && !quiet) console.log("Nothing to restore: harness-logger hasn't changed your VS Code setup.");
  for (const r of results) console.log(`${r.ok ? c.green("✓") : c.red("✗")} ${r.message} ${c.dim(r.file)}`);
  for (const r of env) console.log(`${r.message.startsWith("failed") ? c.red("✗") : c.green("✓")} ${r.name} ${r.message}`);
  const rt = runtimeStatus();
  // Only when Chat still points at a logger that is no longer there (not, say, another one still running).
  if (rt.apiUrl && /127\.0\.0\.1|localhost/.test(rt.apiUrl) && !(await loggerAnswers(rt.apiUrl))) {
    console.log(c.yellow("Quit and reopen VS Code so Copilot Chat goes straight to GitHub again."));
  }
}

async function status() {
  const state = readState();
  const running = isProcessAlive(state.pid);
  const info = running ? await fetchJson(`http://${HOST}:${state.port}/api/status`) : undefined;
  console.log(`Logger      ${running ? c.green(`running at http://${HOST}:${state.port}`) : c.dim("not running")}`);
  if (info) {
    console.log(`Paused      ${info.paused ? c.yellow("yes") : "no"}`);
    console.log(`Requests    ${info.count}`);
    console.log(`Last seen   ${info.lastRequestAt ? ago(info.lastRequestAt) : "none yet"}`);
  }
  for (const o of currentOverrides()) {
    console.log(`VS Code     ${o.value ? `${COPILOT_CAPI_KEY} = ${o.value}` : c.dim("not connected")} ${c.dim(o.file)}`);
  }
  const rt = runtimeStatus();
  const expected = running ? `http://${HOST}:${state.port}/copilot` : undefined;
  console.log(
    `Chat agent  ${!rt.running ? c.dim("not running (opens with the Chat panel)") : rt.apiUrl === expected ? c.green("routed through the logger") : rt.apiUrl ? c.yellow(`points at ${rt.apiUrl}`) : c.yellow("goes straight to GitHub: quit and reopen VS Code")}`
  );
}

async function doctor() {
  let problems = 0;
  const ok = (m: string) => console.log(`${c.green("✓")} ${m}`);
  const warn = (m: string, fix?: string) => {
    problems++;
    console.log(`${c.yellow("!")} ${m}${fix ? `\n  ${c.dim(fix)}` : ""}`);
  };

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 13)) ok(`Node ${process.versions.node}`);
  else warn(`Node ${process.versions.node} is too old`, "harness-logger needs Node 22.13 or later.");

  const files = findSettingsFiles();
  if (files.length) ok(`VS Code user settings found: ${files.join(", ")}`);
  else warn("No VS Code user settings folder found", "Install VS Code, or set HARNESS_LOGGER_VSCODE_SETTINGS to your settings.json path.");

  const state = readState();
  const running = isProcessAlive(state.pid);
  const info = running ? await fetchJson(`http://${HOST}:${state.port}/api/status`) : undefined;
  if (info) ok(`Logger running at http://${HOST}:${state.port} (${info.count} requests logged)`);
  else if (running) warn(`Logger process ${state.pid} is running but not answering`, "Run: harness-logger stop, then start again.");
  else console.log(`${c.dim("-")} Logger not running`);

  for (const o of currentOverrides()) {
    if (!o.value) continue;
    const pointsHere = running && o.value === `http://${HOST}:${state.port}/copilot`;
    if (pointsHere) ok(`Copilot is routed through the logger in ${o.file}`);
    else if (!running && typeof o.value === "string" && o.value.includes(HOST))
      warn(`Copilot still points at ${o.value}, but the logger isn't running. Copilot Chat will fail.`, "Run: harness-logger restore");
    else warn(`${COPILOT_CAPI_KEY} is set to ${o.value} in ${o.file}`, "This isn't the running logger's address. Run: harness-logger restore, then start again.");
  }

  const rt = runtimeStatus();
  const expected = running ? `http://${HOST}:${state.port}/copilot` : undefined;
  if (rt.running && rt.apiUrl && rt.apiUrl === expected) ok("The Chat panel's agent (Copilot runtime) is routed through the logger");
  else if (rt.running && rt.apiUrl && !expected) warn(`The Chat panel's agent still points at ${rt.apiUrl}, but the logger isn't running. Copilot Chat will fail.`, "Quit and reopen VS Code (run harness-logger restore first).");
  else if (rt.running && running) warn("The Chat panel's agent goes straight to GitHub, so chat messages aren't logged", "Quit VS Code completely (Cmd+Q) and open it again; it only reads the logger's address at startup.");
  else if (running) console.log(`${c.dim("-")} Chat agent not running yet (it starts when you use the Chat panel)`);

  if (info) {
    if (!info.lastRequestAt) warn("No requests captured yet", "Send a message in Copilot Chat. If nothing shows up, check that you're signed in to Copilot and that the VS Code window is using these user settings (not a remote/WSL profile).");
    else ok(`Last request ${ago(info.lastRequestAt)} via ${Object.values(info.upstreams ?? {}).join(", ")}`);
    if (info.webSocketsDeclined) ok(`Declined ${info.webSocketsDeclined} WebSocket upgrade(s); Copilot fell back to HTTP so full context is logged`);
  }

  console.log(problems ? `\n${problems} thing(s) to look at.` : "\nAll good.");
}

async function exportCmd(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { conversation: { type: "string" }, format: { type: "string", default: "json" }, out: { type: "string" } },
  });
  const store = new Store();
  const records = store.all().filter((r) => !values.conversation || r.conversation === values.conversation);
  store.close();
  const text = values.format === "md" ? toMarkdown(records) : JSON.stringify(records, null, 2);
  if (values.out) {
    fs.writeFileSync(path.resolve(values.out), text);
    console.log(`Exported ${records.length} request(s) to ${path.resolve(values.out)}`);
  } else {
    process.stdout.write(text + "\n");
  }
}

/** Runs Claude Code with ANTHROPIC_BASE_URL pointing at the running logger. */
async function claudeCmd(argv: string[]) {
  const state = readState();
  if (!isProcessAlive(state.pid) || !state.port) throw new Error('The logger isn\'t running. Start it first with "harness-logger start".');
  const url = `http://${HOST}:${state.port}/claude`;
  const env = { ...process.env, ANTHROPIC_BASE_URL: url };
  // On Windows an npm-installed "claude" is a .cmd script, which only runs through the shell.
  const child =
    process.platform === "win32"
      ? spawn(["claude", ...argv.map((a) => `"${a.replace(/"/g, '\\"')}"`)].join(" "), { stdio: "inherit", env, shell: true })
      : spawn("claude", argv, { stdio: "inherit", env });
  await new Promise<void>((resolve) => {
    child.on("error", (e: any) => {
      console.error(e?.code === "ENOENT" ? "Claude Code isn't installed (no \"claude\" command found)." : `Couldn't start Claude Code: ${e.message}`);
      process.exitCode = 1;
      resolve();
    });
    child.on("exit", (code) => {
      process.exitCode = code ?? 0;
      resolve();
    });
  });
}

function clear() {
  const store = new Store();
  const n = store.count();
  store.clear();
  store.close();
  console.log(`Deleted ${n} logged request(s).`);
}

export async function main(argv: string[]) {
  // No command, or only options ("harness-logger --port 5000"), means start.
  const startsWithOption = argv[0]?.startsWith("-") && !["-h", "--help", "-v", "--version"].includes(argv[0]);
  const [cmd = "start", ...rest] = startsWithOption ? ["start", ...argv] : argv;
  switch (cmd) {
    case "start":
      return start(rest);
    case "stop":
      return stop();
    case "status":
      return status();
    case "doctor":
      return doctor();
    case "restore":
      return await restore();
    case "export":
      return exportCmd(rest);
    case "clear":
      return clear();
    case "claude":
      return claudeCmd(rest);
    case "-v":
    case "--version":
    case "version":
      return console.log(pkg.version);
    case "-h":
    case "--help":
    case "help":
      return console.log(HELP);
    default:
      console.error(`Unknown command: ${cmd}`);
      console.log(HELP);
      process.exitCode = 1;
  }
}
