import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverInputFiles, parseCliArgs } from "../src/cli.ts";

let tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ptcg-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("parseCliArgs", () => {
  test("parses positional inputFolder with default flags", () => {
    const opts = parseCliArgs(["./cards"]);
    expect(opts).toEqual({
      inputFolder: "./cards",
      rename: false,
      dryRun: false,
      scanAll: false,
    });
  });

  test("parses --rename and --scan-all flags in any order", () => {
    const opts = parseCliArgs(["--rename", "./cards", "--scan-all"]);
    expect(opts).toEqual({
      inputFolder: "./cards",
      rename: true,
      dryRun: false,
      scanAll: true,
    });
  });

  test("parses --rename --dry-run in any order", () => {
    const opts = parseCliArgs(["--dry-run", "./cards", "--rename"]);
    expect(opts).toEqual({
      inputFolder: "./cards",
      rename: true,
      dryRun: true,
      scanAll: false,
    });
  });

  test("throws when --dry-run is used without --rename", () => {
    expect(() => parseCliArgs(["./cards", "--dry-run"])).toThrow(/--rename/i);
  });

  test("throws when inputFolder is missing", () => {
    expect(() => parseCliArgs([])).toThrow(/inputFolder/i);
    expect(() => parseCliArgs(["--rename"])).toThrow(/inputFolder/i);
  });

  test("throws on unknown flag", () => {
    expect(() => parseCliArgs(["./cards", "--bogus"])).toThrow();
  });
});

describe("discoverInputFiles", () => {
  test("filters to supported image extensions case-insensitively and ignores directories", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "a.png"), "");
    await writeFile(join(dir, "b.JPG"), "");
    await writeFile(join(dir, "c.jpeg"), "");
    await writeFile(join(dir, "d.WeBp"), "");
    await writeFile(join(dir, "notes.txt"), "");
    await writeFile(join(dir, "renamer-report.json"), "");
    await writeFile(join(dir, "anim.gif"), "");
    await mkdir(join(dir, "nested.png"));

    const result = await discoverInputFiles(dir, false);
    expect(result.toProcess).toEqual(["a.png", "b.JPG", "c.jpeg", "d.WeBp"]);
    expect(result.skipped).toEqual([]);
  });

  test("ignores image files beginning with '_' or '.' even with --scan-all", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "keep.png"), "");
    await writeFile(join(dir, "_ignored.png"), "");
    await writeFile(join(dir, "_M5-003.webp"), "");
    await writeFile(join(dir, ".hidden.jpg"), "");
    await writeFile(join(dir, ".DS_Store.webp"), "");

    const defaultRun = await discoverInputFiles(dir, false);
    expect(defaultRun.toProcess).toEqual(["keep.png"]);
    expect(defaultRun.skipped).toEqual([]);

    const scanAllRun = await discoverInputFiles(dir, true);
    expect(scanAllRun.toProcess).toEqual(["keep.png"]);
    expect(scanAllRun.skipped).toEqual([]);
  });

  test("skips already-renamed numeric and all 8 energy-code files unless --scan-all is passed", async () => {
    const dir = await makeTempDir();
    const alreadyNamed = [
      "M5-003.webp",
      "M6a-165.PNG",
      "MTK-018.jpg",
      "SV12-123.jpeg",
      "M6a-GRA.webp",
      "M6a-FIR.webp",
      "M6a-WAT.webp",
      "M6a-LIG.webp",
      "M6a-PSY.webp",
      "M6a-FIG.webp",
      "M6a-DAR.webp",
      "M6a-MET.webp",
    ];
    const shouldProcess = [
      "001.webp",
      "MTK-18.jpg",
      "M6a-XYZ.webp",
      "A-001.webp",
      "ABCDEFG-001.webp",
      "M6a-1234.webp",
      "M6a-fig.webp",
    ];
    for (const f of [...alreadyNamed, ...shouldProcess]) {
      await writeFile(join(dir, f), "");
    }

    const defaultRun = await discoverInputFiles(dir, false);
    expect(defaultRun.toProcess).toEqual([...shouldProcess].sort());
    expect(defaultRun.skipped).toEqual([...alreadyNamed].sort());

    const scanAllRun = await discoverInputFiles(dir, true);
    expect(scanAllRun.toProcess).toEqual([...alreadyNamed, ...shouldProcess].sort());
    expect(scanAllRun.skipped).toEqual([]);
  });
});
