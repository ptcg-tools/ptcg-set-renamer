import { readdir } from "node:fs/promises";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import { ENERGY_CODES, type CliOptions } from "./types.ts";

export const SUPPORTED_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export const ALREADY_NAMED_REGEX = new RegExp(
  `^[A-Za-z0-9]{2,6}-(\\d{3}|${ENERGY_CODES.join("|")})\\.[^.]+$`,
);

export function parseCliArgs(argv: string[]): CliOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      rename: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "scan-all": { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const inputFolder = positionals[0];
  if (!inputFolder) {
    throw new Error("Missing required <inputFolder> argument");
  }
  if (positionals.length > 1) {
    throw new Error(`Unexpected extra argument: ${positionals[1]}`);
  }

  const rename = values.rename ?? false;
  const dryRun = values["dry-run"] ?? false;
  if (dryRun && !rename) {
    throw new Error("--dry-run can only be used with --rename");
  }

  return {
    inputFolder,
    rename,
    dryRun,
    scanAll: values["scan-all"] ?? false,
  };
}

export function isSupportedImage(filename: string): boolean {
  return SUPPORTED_EXTENSIONS.has(extname(filename).toLowerCase());
}

export function isAlreadyNamed(filename: string): boolean {
  return ALREADY_NAMED_REGEX.test(filename);
}

export async function discoverInputFiles(
  inputFolder: string,
  scanAll: boolean,
): Promise<{ toProcess: string[]; skipped: string[] }> {
  const entries = await readdir(inputFolder, { withFileTypes: true });
  const toProcess: string[] = [];
  const skipped: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) {
      continue;
    }
    if (!isSupportedImage(entry.name)) {
      continue;
    }
    if (!scanAll && isAlreadyNamed(entry.name)) {
      skipped.push(entry.name);
    } else {
      toProcess.push(entry.name);
    }
  }

  toProcess.sort();
  skipped.sort();
  return { toProcess, skipped };
}
