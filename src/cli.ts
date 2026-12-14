#!/usr/bin/env node
// node:sqlite prints an "experimental" warning on some Node versions; it's noise for a CLI.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
  if (String(warning).includes("SQLite")) return;
  return (emitWarning as any)(warning, ...rest);
}) as typeof process.emitWarning;

const { main } = await import("./commands.js");
main(process.argv.slice(2)).catch((e) => {
  console.error(`harness-logger: ${(e as Error).message}`);
  process.exit(1);
});
