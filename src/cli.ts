#!/usr/bin/env node
// node:sqlite prints an "experimental" warning on some Node versions; it's noise for a CLI.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
  if (String(warning).includes("SQLite")) return;
  return (emitWarning as any)(warning, ...rest);
}) as typeof process.emitWarning;

// node:sqlite (the log database) needs Node 22.13 or newer. Check before loading anything that uses it.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`harness-logger needs Node.js 22.13 or newer; this is ${process.versions.node}.\nInstall the current LTS from https://nodejs.org and try again.`);
  process.exit(1);
}

const { main } = await import("./commands.js");
main(process.argv.slice(2)).catch((e) => {
  console.error(`harness-logger: ${(e as Error).message}`);
  process.exit(1);
});
