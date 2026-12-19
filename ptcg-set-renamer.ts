#!/usr/bin/env bun
import { parseCliArgs } from "./src/cli.ts";
import { runRenamer } from "./src/runner.ts";

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  await runRenamer({
    inputFolder: options.inputFolder,
    rename: options.rename,
    scanAll: options.scanAll,
  });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`ptcg-set-renamer: ${message}`);
  console.error("Usage: ptcg-set-renamer.ts <inputFolder> [--rename] [--scan-all]");
  process.exit(1);
});
