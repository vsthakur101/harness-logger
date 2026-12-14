// Runs the published bundle (dist/) the way an installed package would: version, start, dashboard, stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "dist", "cli.js");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("bundle: minified, no source maps, no readable sources", () => {
  const files = fs.readdirSync(path.join(root, "dist"), { recursive: true }).map(String);
  assert.ok(!files.some((f) => f.endsWith(".map") || f.endsWith(".ts")), files.join(", "));
  const chunk = files.find((f) => /^c-.*\.js$/.test(f));
  assert.ok(chunk, "has a code chunk");
  const code = fs.readFileSync(path.join(root, "dist", chunk), "utf8");
  // Internal names are mangled and comments are gone (multi-line help text keeps some line breaks).
  for (const name of ["trimRequest", "conversationKey", "requestHints"]) assert.ok(!code.includes(name), `${name} is mangled`);
  assert.ok(!code.includes("// "), "comments are stripped");
  assert.ok(fs.readFileSync(cli, "utf8").startsWith("#!/usr/bin/env node"));
});

test("bundle: --version prints the package version", () => {
  assert.equal(execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8", timeout: 10000 }).trim(), pkg.version);
});

test("bundle: start serves the dashboard and the API", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hl-bundle-"));
  const port = 4700 + Math.floor(Math.random() * 200);
  const env = { ...process.env, HARNESS_LOGGER_HOME: home, HARNESS_LOGGER_VSCODE_SETTINGS: path.join(home, "settings.json") };
  const child = spawn(process.execPath, [cli, "start", "--no-vscode", "--no-open", "--port", String(port)], { env, stdio: "pipe" });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  try {
    const base = `http://127.0.0.1:${port}`;
    let health;
    for (let i = 0; i < 50 && !health; i++) {
      health = await fetch(`${base}/api/health`).then((r) => r.json()).catch(() => undefined);
      if (!health) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(health?.app, "harness-logger", out);
    const html = await fetch(base).then((r) => r.text());
    assert.match(html, /<script src="\/app\.js" type="module">/);
    const js = await fetch(`${base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);
    assert.equal((await fetch(`${base}/style.css`)).status, 200);
    assert.equal((await fetch(`${base}/catalog.js`)).status, 404, "dashboard modules are bundled into app.js");
    assert.equal((await fetch(`${base}/api/trim?harness=copilot`)).status, 200);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGINT");
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
