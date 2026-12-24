import { afterEach, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RENAMER_REPORT_SCHEMA_VERSION } from "@leesei/ptcg-set-common";
import { validateRenamerReport } from "@leesei/ptcg-set-common/validators";
import sharp from "sharp";
import { LocalCpuOcrEngine } from "../src/extraction-engine.ts";
import { MultiBarProgressReporter, runRenamer, type ProgressStream } from "../src/runner.ts";
import type { ExtractionEngine, PreparedCrop, RawExtraction, RenamerReport } from "../src/types.ts";

const TESTSET_DIR = join(import.meta.dir, "..", "prompt", "testset");

let tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ptcg-runner-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function fakeEngine(handler: (crop: PreparedCrop, index: number) => RawExtraction | Promise<RawExtraction>): ExtractionEngine {
  let callIndex = 0;
  return {
    async extract(crop: PreparedCrop): Promise<RawExtraction> {
      return handler(crop, callIndex++);
    },
  };
}

describe("runRenamer (dry-run & normalization)", () => {
  test("writes renamer-report.json with normalized fields and renamedTo: null when --rename is false", async () => {
    const dir = await makeTempDir();
    await copyFile(join(TESTSET_DIR, "028.png"), join(dir, "028.png"));
    await copyFile(join(TESTSET_DIR, "020.webp"), join(dir, "020.webp"));
    await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, "001.webp"));

    const responses: Record<string, RawExtraction> = {
      "001.webp": { set_code: "M5", card_number: "003/081", confidence: 0.95 },
      "020.webp": { set_code: "M6a F", card_number: "PSY", confidence: 0.93 },
      "028.png": { set_code: "MTK", card_number: "018/023", confidence: 0.96 },
    };
    const seen = new Map<string, number>();

    const report = await runRenamer({
      inputFolder: dir,
      rename: false,
      concurrency: 1,
      silent: true,
      engine: fakeEngine((crop) => {
        if (crop.stage !== "primary") {
          return { set_code: "", card_number: "", confidence: 0, anchorAmbiguous: true };
        }
        const order = ["001.webp", "020.webp", "028.png"];
        const key = order[seen.size] ?? "028.png";
        seen.set(key, 1);
        return responses[key]!;
      }),
    });

    const reportPath = join(dir, "renamer-report.json");
    const diskReport = JSON.parse(await readFile(reportPath, "utf8")) as RenamerReport;

    expect(diskReport).toEqual(report);
    expect(validateRenamerReport(diskReport)).toBe(true);
    expect(Number.isNaN(Date.parse(report.createdAt))).toBe(false);
    expect(report.files).toHaveLength(3);

    const byFile = new Map(report.files.map((f) => [f.originalFile, f]));
    expect(byFile.get("001.webp")).toMatchObject({
      originalFile: "001.webp",
      renamedTo: null,
      set_code: "M5",
      card_number: "003",
      rotation_deg: 0,
      confidence: 0.95,
      needs_review: false,
    });
    expect(byFile.get("020.webp")).toMatchObject({
      originalFile: "020.webp",
      renamedTo: null,
      set_code: "M6a",
      card_number: "PSY",
      rotation_deg: 0,
      confidence: 0.93,
      needs_review: false,
    });
    expect(byFile.get("028.png")).toMatchObject({
      originalFile: "028.png",
      renamedTo: null,
      set_code: "MTK",
      card_number: "018",
      rotation_deg: 0,
      confidence: 0.96,
      needs_review: false,
    });

    const remaining = await readdir(dir);
    expect(remaining).toContain("001.webp");
    expect(remaining).toContain("020.webp");
    expect(remaining).toContain("028.png");
    expect(remaining).toContain("renamer-report.json");
  });
});

function createThrowingEngine(): { engine: ExtractionEngine; getCalls: () => number } {
  let calls = 0;
  return {
    engine: {
      async init() {
        calls++;
        throw new Error("engine.init must not be called during --rename");
      },
      async extract() {
        calls++;
        throw new Error("engine.extract must not be called during --rename");
      },
    },
    getCalls: () => calls,
  };
}

describe("runRenamer (--rename from renamer-report.json)", () => {
  test("throws when renamer-report.json is not found and does not call engine", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "001.webp"), "not-a-real-image");

    const spy = createThrowingEngine();

    await expect(
      runRenamer({
        inputFolder: dir,
        rename: true,
        silent: true,
        engine: spy.engine,
      }),
    ).rejects.toThrow(/renamer-report\.json.*not found/i);

    expect(spy.getCalls()).toBe(0);
  });

  test("throws when renamer-report.json contains invalid JSON or invalid schema", async () => {
    const dir = await makeTempDir();
    const reportPath = join(dir, "renamer-report.json");

    await writeFile(reportPath, "{ not valid json", "utf8");
    await expect(
      runRenamer({ inputFolder: dir, rename: true, silent: true }),
    ).rejects.toThrow(/invalid renamer-report\.json/i);

    await writeFile(reportPath, JSON.stringify({}), "utf8");
    await expect(
      runRenamer({ inputFolder: dir, rename: true, silent: true }),
    ).rejects.toThrow(/invalid renamer-report\.json/i);

    await writeFile(reportPath, JSON.stringify({ files: [{ renamedTo: null }] }), "utf8");
    await expect(
      runRenamer({ inputFolder: dir, rename: true, silent: true }),
    ).rejects.toThrow(/invalid renamer-report\.json/i);

    await writeFile(reportPath, JSON.stringify({ files: [{ originalFile: "a.webp", set_code: 123 }] }), "utf8");
    await expect(
      runRenamer({ inputFolder: dir, rename: true, silent: true }),
    ).rejects.toThrow(/invalid renamer-report\.json/i);

    await writeFile(reportPath, JSON.stringify({ files: [{ originalFile: "a.webp", card_number: 42 }] }), "utf8");
    await expect(
      runRenamer({ inputFolder: dir, rename: true, silent: true }),
    ).rejects.toThrow(/invalid renamer-report\.json/i);
  });

  test("renames eligible files from renamer-report.json without image processing or OCR", async () => {
    const dir = await makeTempDir();
    // Plain text dummy files prove no image decoding (Bun.Image/sharp) occurs during --rename.
    await writeFile(join(dir, "a_ok.webp"), "dummy-a");
    await writeFile(join(dir, "b_review.webp"), "dummy-b");
    await writeFile(join(dir, "M5-009.webp"), "dummy-skipped");
    await writeFile(join(dir, "c_badset.webp"), "dummy-c");
    await writeFile(join(dir, "d_badnum.png"), "dummy-d");

    const seedReport: RenamerReport = {
      version: RENAMER_REPORT_SCHEMA_VERSION,
      createdAt: "2026-12-20T00:00:00.000Z",
      files: [
        {
          originalFile: "a_ok.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "003",
          crop_box: { x: 1, y: 2, width: 3, height: 4 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "b_review.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "010",
          crop_box: { x: 5, y: 6, width: 7, height: 8 },
          rotation_deg: 90,
          confidence: 0.5,
          needs_review: true,
        },
        {
          originalFile: "M5-009.webp",
          renamedTo: null,
          set_code: "",
          card_number: "",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0,
          needs_review: false,
        },
        {
          originalFile: "c_badset.webp",
          renamedTo: null,
          set_code: "A",
          card_number: "014",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.99,
          needs_review: false,
        },
        {
          originalFile: "d_badnum.png",
          renamedTo: null,
          set_code: "M5",
          card_number: "XYZ",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.99,
          needs_review: false,
        },
      ],
    };
    await writeFile(join(dir, "renamer-report.json"), JSON.stringify(seedReport, null, 2), "utf8");

    const spy = createThrowingEngine();

    const report = await runRenamer({
      inputFolder: dir,
      rename: true,
      silent: true,
      engine: spy.engine,
    });

    expect(spy.getCalls()).toBe(0);
    const byFile = new Map(report.files.map((f) => [f.originalFile, f]));
    expect(byFile.get("a_ok.webp")).toMatchObject({
      renamedTo: "M5-003.webp",
      needs_review: false,
      crop_box: { x: 1, y: 2, width: 3, height: 4 },
    });
    expect(byFile.get("b_review.webp")).toMatchObject({
      renamedTo: null,
      needs_review: true,
      rotation_deg: 90,
    });
    expect(byFile.get("M5-009.webp")).toMatchObject({
      renamedTo: null,
      needs_review: false,
    });
    expect(byFile.get("c_badset.webp")).toMatchObject({
      renamedTo: null,
      needs_review: true,
    });
    expect(byFile.get("d_badnum.png")).toMatchObject({
      renamedTo: null,
      needs_review: true,
    });

    const files = await readdir(dir);
    expect(files).toContain("M5-003.webp");
    expect(files).not.toContain("a_ok.webp");
    expect(files).toContain("b_review.webp");
    expect(files).toContain("M5-009.webp");
    expect(files).toContain("c_badset.webp");
    expect(files).toContain("d_badnum.png");

    const diskReport = JSON.parse(await readFile(join(dir, "renamer-report.json"), "utf8")) as RenamerReport;
    expect(diskReport).toEqual(report);
    expect(validateRenamerReport(diskReport)).toBe(true);
  });

  test("flags missing source files and path-traversal names, and is idempotent on re-run", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "ok.webp"), "dummy");

    const seedReport: RenamerReport = {
      version: RENAMER_REPORT_SCHEMA_VERSION,
      createdAt: "2026-12-20T00:00:00.000Z",
      files: [
        {
          originalFile: "ok.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "003",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "missing.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "004",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "../escape.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "005",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
      ],
    };
    await writeFile(join(dir, "renamer-report.json"), JSON.stringify(seedReport, null, 2), "utf8");

    const first = await runRenamer({ inputFolder: dir, rename: true, silent: true });
    const firstByFile = new Map(first.files.map((f) => [f.originalFile, f]));
    expect(firstByFile.get("ok.webp")).toMatchObject({ renamedTo: "M5-003.webp", needs_review: false });
    expect(firstByFile.get("missing.webp")).toMatchObject({ renamedTo: null, needs_review: true });
    expect(firstByFile.get("../escape.webp")).toMatchObject({ renamedTo: null, needs_review: true });

    const second = await runRenamer({ inputFolder: dir, rename: true, silent: true });
    const secondByFile = new Map(second.files.map((f) => [f.originalFile, f]));
    expect(secondByFile.get("ok.webp")).toMatchObject({ renamedTo: "M5-003.webp", needs_review: false });
    expect(secondByFile.get("missing.webp")).toMatchObject({ renamedTo: null, needs_review: true });
    expect(secondByFile.get("../escape.webp")).toMatchObject({ renamedTo: null, needs_review: true });
  });

  test("previews proposed renames and shows no-op without modifying files or report when dryRun is true", async () => {
    const dir = await makeTempDir();
    await writeFile(join(dir, "a_ok.webp"), "dummy-a");
    await writeFile(join(dir, "dup.webp"), "dummy-dup");
    await writeFile(join(dir, "b_review.webp"), "dummy-b");
    await writeFile(join(dir, "M5-009.webp"), "dummy-skipped");
    await writeFile(join(dir, "M5-010.webp"), "dummy-already");
    await writeFile(join(dir, "hit_existing.webp"), "dummy-hit");

    const seedReport: RenamerReport = {
      version: RENAMER_REPORT_SCHEMA_VERSION,
      createdAt: "2026-12-20T00:00:00.000Z",
      files: [
        {
          originalFile: "a_ok.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "003",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "dup.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "003",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "b_review.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "004",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.5,
          needs_review: true,
        },
        {
          originalFile: "M5-009.webp",
          renamedTo: null,
          set_code: "",
          card_number: "",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0,
          needs_review: false,
        },
        {
          originalFile: "M5-010.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "010",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "hit_existing.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "010",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
        {
          originalFile: "missing.webp",
          renamedTo: null,
          set_code: "M5",
          card_number: "011",
          crop_box: { x: 0, y: 0, width: 0, height: 0 },
          rotation_deg: 0,
          confidence: 0.95,
          needs_review: false,
        },
      ],
    };
    const originalJson = JSON.stringify(seedReport, null, 2);
    await writeFile(join(dir, "renamer-report.json"), originalJson, "utf8");

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      await runRenamer({ inputFolder: dir, rename: true, dryRun: true, silent: false });
    } finally {
      console.log = origLog;
    }

    expect(lines).toEqual([
      "a_ok.webp -> M5-003.webp",
      "dup.webp -> no-op (collision: M5-003.webp)",
      "b_review.webp -> no-op (needs_review)",
      "M5-009.webp -> no-op (skipped)",
      "M5-010.webp -> no-op (already named)",
      "hit_existing.webp -> no-op (collision: M5-010.webp)",
      "missing.webp -> no-op (missing or invalid)",
    ]);

    const files = await readdir(dir);
    expect(files).toContain("a_ok.webp");
    expect(files).not.toContain("M5-003.webp");
    expect(await readFile(join(dir, "renamer-report.json"), "utf8")).toBe(originalJson);
  });
});

describe("runRenamer (--rename gating, validation & collisions)", () => {
  test("renames only files with needs_review: false and flags low confidence, invalid fields, and ambiguity", async () => {
    const dir = await makeTempDir();
    await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, "a_ok.webp"));
    await copyFile(join(TESTSET_DIR, "002.webp"), join(dir, "b_lowconf.webp"));
    await copyFile(join(TESTSET_DIR, "003.webp"), join(dir, "c_badset.webp"));
    await copyFile(join(TESTSET_DIR, "004.png"), join(dir, "d_badnum.png"));
    await copyFile(join(TESTSET_DIR, "005.webp"), join(dir, "e_ambiguous.webp"));

    const responsesByFile: Record<string, RawExtraction> = {
      "a_ok.webp": { set_code: "M5", card_number: "003/081", confidence: 0.95 },
      "b_lowconf.webp": { set_code: "M5", card_number: "009/081", confidence: 0.84 },
      "c_badset.webp": { set_code: "A", card_number: "014/081", confidence: 0.99 },
      "d_badnum.png": { set_code: "M5", card_number: "XYZ", confidence: 0.99 },
      "e_ambiguous.webp": { set_code: "M5", card_number: "031/081", confidence: 0.99, anchorAmbiguous: true },
    };
    let currentFile = "";

    await runRenamer({
      inputFolder: dir,
      rename: false,
      concurrency: 1,
      silent: true,
      progressReporter: {
        start() {},
        update(file, _progress, status) {
          if (status === "primary") {
            currentFile = file;
          }
        },
        stop() {},
      },
      engine: fakeEngine((crop) => {
        if (crop.stage === "primary") {
          return responsesByFile[currentFile] ?? { set_code: "", card_number: "", confidence: 0, anchorAmbiguous: true };
        }
        return { set_code: "", card_number: "", confidence: 0, anchorAmbiguous: true };
      }),
    });

    const spy = createThrowingEngine();
    const report = await runRenamer({
      inputFolder: dir,
      rename: true,
      silent: true,
      engine: spy.engine,
    });
    expect(spy.getCalls()).toBe(0);

    const byFile = new Map(report.files.map((f) => [f.originalFile, f]));
    expect(byFile.get("a_ok.webp")).toMatchObject({ renamedTo: "M5-003.webp", needs_review: false });
    expect(byFile.get("b_lowconf.webp")).toMatchObject({ renamedTo: null, needs_review: true });
    expect(byFile.get("c_badset.webp")).toMatchObject({ renamedTo: null, needs_review: true });
    expect(byFile.get("d_badnum.png")).toMatchObject({ renamedTo: null, needs_review: true });
    expect(byFile.get("e_ambiguous.webp")).toMatchObject({ renamedTo: null, needs_review: true });

    const files = await readdir(dir);
    expect(files).toContain("M5-003.webp");
    expect(files).not.toContain("a_ok.webp");
    expect(files).toContain("b_lowconf.webp");
    expect(files).toContain("c_badset.webp");
    expect(files).toContain("d_badnum.png");
    expect(files).toContain("e_ambiguous.webp");
  });

  test("handles existing-file and in-batch rename collisions without overwriting", async () => {
    const dir = await makeTempDir();
    await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, "dup1.webp"));
    await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, "dup2.webp"));
    await copyFile(join(TESTSET_DIR, "002.webp"), join(dir, "hit_existing.webp"));
    await writeFile(join(dir, "M5-009.webp"), "existing-content");

    let call = 0;
    await runRenamer({
      inputFolder: dir,
      rename: false,
      concurrency: 1,
      silent: true,
      engine: fakeEngine(() => {
        call++;
        if (call <= 2) {
          return { set_code: "M5", card_number: "003/081", confidence: 0.96 };
        }
        return { set_code: "M5", card_number: "009/081", confidence: 0.96 };
      }),
    });

    const report = await runRenamer({
      inputFolder: dir,
      rename: true,
      silent: true,
    });

    const byFile = new Map(report.files.map((f) => [f.originalFile, f]));
    expect(byFile.get("dup1.webp")).toMatchObject({ renamedTo: "M5-003.webp", needs_review: false });
    expect(byFile.get("dup2.webp")).toMatchObject({ renamedTo: null, needs_review: true });
    expect(byFile.get("hit_existing.webp")).toMatchObject({ renamedTo: null, needs_review: true });

    expect(await readFile(join(dir, "M5-009.webp"), "utf8")).toBe("existing-content");
    const files = await readdir(dir);
    expect(files).toContain("M5-003.webp");
    expect(files).toContain("dup2.webp");
    expect(files).toContain("hit_existing.webp");
  });

  test("bounds parallel concurrency", async () => {
    const dir = await makeTempDir();
    for (let i = 1; i <= 5; i++) {
      await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, `card_${i}.webp`));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    await runRenamer({
      inputFolder: dir,
      concurrency: 2,
      silent: true,
      engine: fakeEngine(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(25);
        inFlight--;
        return { set_code: "M5", card_number: "003", confidence: 0.95 };
      }),
    });

    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBeGreaterThanOrEqual(1);
  });

  test("skips already-named files unless scanAll is true", async () => {
    const dir = await makeTempDir();
    await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, "M5-003.webp"));
    await copyFile(join(TESTSET_DIR, "002.webp"), join(dir, "002.webp"));

    let callCount = 0;
    const defaultReport = await runRenamer({
      inputFolder: dir,
      scanAll: false,
      concurrency: 1,
      silent: true,
      engine: fakeEngine(() => {
        callCount++;
        return { set_code: "M5", card_number: "009", confidence: 0.95 };
      }),
    });
    expect(callCount).toBe(1);
    const byFileDefault = new Map(defaultReport.files.map((f) => [f.originalFile, f]));
    expect(byFileDefault.get("M5-003.webp")).toMatchObject({ renamedTo: null, set_code: "", card_number: "" });
    expect(byFileDefault.get("002.webp")).toMatchObject({ renamedTo: null, set_code: "M5", card_number: "009" });

    callCount = 0;
    await runRenamer({
      inputFolder: dir,
      scanAll: true,
      concurrency: 1,
      silent: true,
      engine: fakeEngine(() => {
        callCount++;
        return { set_code: "M5", card_number: "009", confidence: 0.95 };
      }),
    });
    expect(callCount).toBe(2);
  });
});

describe("runRenamer (rotation & non-corner fallback)", () => {
  test("triggers fallback pass on rotated card and records rotation_deg", async () => {
    const dir = await makeTempDir();
    const rotated = await new Bun.Image(join(TESTSET_DIR, "001.webp")).rotate(90).webp().bytes();
    await writeFile(join(dir, "rot90.webp"), rotated);

    const seenStages: Array<{ stage: string; rotationDeg: number }> = [];
    const report = await runRenamer({
      inputFolder: dir,
      silent: true,
      engine: fakeEngine((crop) => {
        seenStages.push({ stage: crop.stage, rotationDeg: crop.rotationDeg });
        // Card was rotated 90° CW; rotating another 270° CW brings it upright.
        if (crop.rotationDeg === 270 && crop.anchorDetected) {
          return { set_code: "M5", card_number: "003/081", confidence: 0.97 };
        }
        return { set_code: "", card_number: "", confidence: 0.1, anchorAmbiguous: true };
      }),
    });

    expect(seenStages[0]).toMatchObject({ stage: "primary", rotationDeg: 0 });
    expect(report.files[0]).toMatchObject({
      originalFile: "rot90.webp",
      set_code: "M5",
      card_number: "003",
      rotation_deg: 270,
      needs_review: false,
    });
  });

  test("locates non-corner anchor during fallback pass when primary bottom-left misses", async () => {
    const dir = await makeTempDir();
    const cardBytes = await readFile(join(TESTSET_DIR, "001.webp"));
    // Place card near top-center of a larger light canvas so bottom-left primary crop has no anchor.
    await sharp({
      create: { width: 1200, height: 1800, channels: 4, background: { r: 240, g: 240, b: 240, alpha: 1 } },
    })
      .composite([{ input: cardBytes, left: 166, top: 40 }])
      .png()
      .toFile(join(dir, "shifted.png"));

    const report = await runRenamer({
      inputFolder: dir,
      silent: true,
      engine: fakeEngine((crop) => {
        if (crop.stage === "fallback" && crop.anchorDetected) {
          return { set_code: "M5", card_number: "003/081", confidence: 0.96 };
        }
        return { set_code: "", card_number: "", confidence: 0.1, anchorAmbiguous: true };
      }),
    });

    expect(report.files[0]).toMatchObject({
      originalFile: "shifted.png",
      set_code: "M5",
      card_number: "003",
      rotation_deg: 0,
      needs_review: false,
    });
  });

  test("caps confidence and flags needs_review when two valid set_code boxes are detected (double card)", async () => {
    const dir = await makeTempDir();
    const cardA = await readFile(join(TESTSET_DIR, "001.webp"));
    const cardB = await readFile(join(TESTSET_DIR, "002.webp"));
    await sharp({
      create: { width: 1736, height: 1212, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
    })
      .composite([
        { input: cardA, left: 0, top: 0 },
        { input: cardB, left: 868, top: 0 },
      ])
      .png()
      .toFile(join(dir, "double.png"));

    const report = await runRenamer({
      inputFolder: dir,
      silent: true,
      engine: fakeEngine((crop) => {
        if (crop.anchorDetected) {
          return { set_code: "M5", card_number: "003/081", confidence: 0.97 };
        }
        return { set_code: "", card_number: "", confidence: 0, anchorAmbiguous: true };
      }),
    });

    expect(report.files[0]?.needs_review).toBe(true);
    expect(report.files[0]?.confidence).toBeLessThanOrEqual(0.4);
  });
});

describe("MultiBarProgressReporter & engine init ordering", () => {
  function stripAnsi(s: string): string {
    return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  }

  function makeFakeStream(options: { isTTY: boolean; columns: number; rows: number }): {
    stream: ProgressStream;
    chunks: string[];
    getOutput: () => string;
  } {
    const chunks: string[] = [];
    const stream: ProgressStream = {
      isTTY: options.isTTY,
      columns: options.columns,
      rows: options.rows,
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      },
    };
    return {
      stream,
      chunks,
      getOutput: () => chunks.join(""),
    };
  }

  function maxNewlinesPerFrame(output: string): number {
    // cli-progress starts each redraw frame with cursorRelativeReset (\x1b[...A or \x1b[1G)
    const frames = output.split(/\x1b\[\d+A/);
    let max = 0;
    for (const frame of frames) {
      const count = (frame.match(/\n/g) ?? []).length;
      if (count > max) {
        max = count;
      }
    }
    return max;
  }

  test("renders bounded overall + worker-slot bars without flooding newlines or wrapping lines", async () => {
    const { stream, getOutput } = makeFakeStream({ isTTY: true, columns: 80, rows: 24 });
    const reporter = new MultiBarProgressReporter({ concurrency: 4, stream, fps: 60 });
    const longFile = `${"very_long_card_filename_".repeat(5)}001.webp`;
    const files = Array.from({ length: 50 }, (_, i) =>
      i === 0 ? longFile : `card_${String(i + 1).padStart(3, "0")}.webp`,
    );

    try {
      reporter.start(files);
      reporter.update(files[0]!, 10, "primary");
      reporter.update(files[1]!, 25, "primary");
      reporter.update(files[2]!, 55, "fallback");
      reporter.update(files[3]!, 10, "primary");

      // Let multiple render ticks elapse to verify no empty-newline flood occurs.
      await Bun.sleep(60);

      for (let i = 0; i < files.length; i++) {
        reporter.update(files[i]!, 100, i % 5 === 0 ? "review" : "done");
      }
      await Bun.sleep(25);
    } finally {
      reporter.stop();
    }

    const output = getOutput();
    const maxNl = maxNewlinesPerFrame(output);
    expect(maxNl).toBeLessThanOrEqual(5);

    // Track simulated cursor row across output to confirm viewport never scrolls past the 5 bars.
    let row = 0;
    let maxRow = 0;
    const tokenRe = /\x1b\[(\d+)A|\n/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(output)) !== null) {
      if (match[1]) {
        row = Math.max(0, row - Number(match[1]));
      } else {
        row += 1;
        if (row > maxRow) {
          maxRow = row;
        }
      }
    }
    expect(maxRow).toBeLessThanOrEqual(5);

    const plain = stripAnsi(output);
    expect(plain).toContain("█");
    expect(plain).toContain("░");
    expect(plain).toContain("50/50 files");
    expect(plain).toContain("100%");
    expect(plain).toContain("fallback");

    for (const line of plain.split("\n")) {
      // Strip carriage returns / leading artifacts from partial updates in same line.
      expect(line.length).toBeLessThanOrEqual(79);
    }
  });

  test("clamps bar count to small terminal heights", async () => {
    for (const [rows, maxAllowedNewlines] of [
      [4, 2],
      [2, 0],
    ] as const) {
      const { stream, getOutput } = makeFakeStream({ isTTY: true, columns: 80, rows });
      const reporter = new MultiBarProgressReporter({ concurrency: 4, stream, fps: 60 });
      let beforeStop = "";
      try {
        reporter.start(["a.webp", "b.webp", "c.webp", "d.webp", "e.webp"]);
        reporter.update("a.webp", 50, "primary");
        await Bun.sleep(30);
        reporter.update("a.webp", 100, "done");
        beforeStop = getOutput();
      } finally {
        reporter.stop();
      }
      expect(maxNewlinesPerFrame(beforeStop)).toBeLessThanOrEqual(maxAllowedNewlines);
      // stop() appends one trailing newline after rendering the final bars.
      expect(maxNewlinesPerFrame(getOutput())).toBeLessThanOrEqual(maxAllowedNewlines + 1);
    }
  });

  test("writes nothing on non-TTY streams", () => {
    const { stream, chunks } = makeFakeStream({ isTTY: false, columns: 80, rows: 24 });
    const reporter = new MultiBarProgressReporter({ concurrency: 4, stream });
    reporter.start(["001.webp", "002.webp"]);
    reporter.update("001.webp", 10, "primary");
    reporter.update("001.webp", 100, "done");
    reporter.stop();
    expect(chunks).toHaveLength(0);
  });

  test("calls engine.init() before reporter.start() in runRenamer", async () => {
    const dir = await makeTempDir();
    await copyFile(join(TESTSET_DIR, "001.webp"), join(dir, "001.webp"));

    const order: string[] = [];
    await runRenamer({
      inputFolder: dir,
      concurrency: 1,
      engine: {
        async init() {
          order.push("init");
        },
        async extract() {
          order.push("extract");
          return { set_code: "M5", card_number: "003/081", confidence: 0.95 };
        },
      },
      progressReporter: {
        start() {
          order.push("start");
        },
        update() {},
        stop() {
          order.push("stop");
        },
      },
    });

    expect(order[0]).toBe("init");
    expect(order[1]).toBe("start");
    expect(order).toContain("extract");
    expect(order[order.length - 1]).toBe("stop");
  });
});

describe("runRenamer (real local CPU OCR on prompt/testset)", () => {
  test("extracts representative cards, noisy holos, energy codes, rotated card, and flags missing set_code", async () => {
    const dir = await makeTempDir();
    const samples = [
      "001.webp",
      "003.webp",
      "004.png",
      "015.webp",
      "018.webp",
      "020.webp",
      "021.webp",
      "025.webp",
      "028.png",
      "029.webp",
      "030.webp",
      "031.webp",
      "032.webp",
      "033.webp",
      "034.webp",
      "035.webp",
      "036.webp",
      "037.webp",
      "038.webp",
      "039.webp",
      "040.webp",
      "041.webp",
    ];
    for (const s of samples) {
      await copyFile(join(TESTSET_DIR, s), join(dir, s));
    }
    const rotBytes = await new Bun.Image(join(TESTSET_DIR, "001.webp")).rotate(90).webp().bytes();
    await writeFile(join(dir, "rot90_001.webp"), rotBytes);

    const engine = new LocalCpuOcrEngine();
    try {
      const report = await runRenamer({
        inputFolder: dir,
        concurrency: 2,
        silent: true,
        engine,
      });

      const byFile = new Map(report.files.map((f) => [f.originalFile, f]));

      expect(byFile.get("001.webp")).toMatchObject({ set_code: "M5", card_number: "003", needs_review: false });
      expect(byFile.get("003.webp")).toMatchObject({ set_code: "M5", card_number: "014", needs_review: false });
      expect(byFile.get("004.png")).toMatchObject({ set_code: "M5", card_number: "026", needs_review: false });
      expect(byFile.get("015.webp")).toMatchObject({ set_code: "M6a", card_number: "165", needs_review: false });
      expect(byFile.get("018.webp")).toMatchObject({ set_code: "M6a", card_number: "WAT", needs_review: false });
      expect(byFile.get("020.webp")).toMatchObject({ set_code: "M6a", card_number: "PSY", needs_review: false });
      expect(byFile.get("021.webp")).toMatchObject({ set_code: "M6a", card_number: "FIG", needs_review: false });
      expect(byFile.get("025.webp")).toMatchObject({ set_code: "M6a", card_number: "128", needs_review: false });
      expect(byFile.get("028.png")).toMatchObject({ set_code: "MTK", card_number: "018", needs_review: false });
      expect(byFile.get("029.webp")?.needs_review).toBe(true);
      expect(byFile.get("030.webp")?.needs_review).toBe(true);
      for (const dbl of ["031.webp", "032.webp", "033.webp", "040.webp"]) {
        expect(byFile.get(dbl)?.needs_review).toBe(true);
        expect(byFile.get(dbl)?.confidence ?? 1).toBeLessThan(0.85);
      }
      expect(byFile.get("034.webp")).toMatchObject({ set_code: "M6", card_number: "077", needs_review: false });
      expect(byFile.get("035.webp")).toMatchObject({ set_code: "M6", card_number: "078", needs_review: false });
      expect(byFile.get("036.webp")).toMatchObject({ set_code: "M6a", card_number: "107", needs_review: false });
      expect(byFile.get("037.webp")).toMatchObject({ set_code: "M6a", card_number: "125", needs_review: false });
      expect(byFile.get("038.webp")).toMatchObject({ set_code: "M6a", card_number: "134", needs_review: false });
      expect(byFile.get("039.webp")).toMatchObject({ set_code: "M6a", card_number: "135", needs_review: false });
      expect(byFile.get("041.webp")).toMatchObject({
        set_code: "M6a",
        card_number: "157",
        rotation_deg: 90,
        needs_review: false,
      });
      expect(byFile.get("rot90_001.webp")).toMatchObject({
        set_code: "M5",
        card_number: "003",
        rotation_deg: 270,
        needs_review: false,
      });
    } finally {
      await engine.dispose();
    }
  }, 60_000);
});
