// Builds the published package in dist/: minified, code-split server chunks and a minified dashboard.
// The readable TypeScript build (npm run build → build/) is only for development and tests.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

fs.rmSync(out, { recursive: true, force: true });

// Server and CLI. Splitting keeps cli.js tiny: it checks the Node version before the chunk that needs
// node:sqlite is loaded, and each command only loads what it uses.
await build({
  entryPoints: [path.join(root, "src/cli.ts")],
  outdir: out,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  mainFields: ["module", "main"], // jsonc-parser's UMD build uses a dynamic require; its ESM build bundles cleanly
  minify: true,
  legalComments: "none",
  chunkNames: "c-[hash]",
  define: { __HL_VERSION__: JSON.stringify(pkg.version) },
  logLevel: "warning",
});

// Dashboard: one minified script and stylesheet.
const ui = path.join(out, "ui");
await build({
  entryPoints: [path.join(root, "ui/app.js"), path.join(root, "ui/style.css")],
  outdir: ui,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["chrome120", "firefox120", "safari17"],
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});
const html = fs
  .readFileSync(path.join(root, "ui/index.html"), "utf8")
  .replace(/\n\s+/g, "\n") // indentation only, so spacing between inline elements stays
  .trim();
fs.writeFileSync(path.join(ui, "index.html"), html + "\n");

// The entry must keep its shebang and be executable.
const cli = path.join(out, "cli.js");
const code = fs.readFileSync(cli, "utf8");
if (!code.startsWith("#!")) fs.writeFileSync(cli, "#!/usr/bin/env node\n" + code);
fs.chmodSync(cli, 0o755);

const files = fs.readdirSync(out, { recursive: true }).filter((f) => fs.statSync(path.join(out, f)).isFile());
const size = files.reduce((n, f) => n + fs.statSync(path.join(out, f)).size, 0);
console.log(`dist: ${files.length} files, ${(size / 1024).toFixed(0)} kB`);
