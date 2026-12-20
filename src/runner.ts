import cliProgress from "cli-progress";
import { readdir, readFile, rename as fsRename, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { basename, extname, join } from "node:path";
import { discoverInputFiles } from "./cli.ts";
import { createDefaultExtractionEngine } from "./extraction-engine.ts";
import { extractCardFields } from "./image-pipeline.ts";
import type {
  ExtractionEngine,
  FileReportEntry,
  ProgressReporter,
  RenamerReport,
  RunRenamerOptions,
} from "./types.ts";
import {
  isValidCardNumber,
  isValidSetCode,
  normalizeCardNumber,
  normalizeSetCode,
} from "./validation.ts";

const REPORT_FILENAME = "renamer-report.json";

export interface ProgressStream {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(chunk: string): boolean;
}

export interface MultiBarProgressReporterOptions {
  concurrency?: number;
  stream?: ProgressStream;
  fps?: number;
}

function sanitizeLineText(value: unknown): string {
  return String(value ?? "").replace(/[\r\n]+/g, " ");
}

function formatBarLine(
  options: cliProgress.Options,
  params: cliProgress.Params,
  payload: { label?: string; status?: string },
): string {
  const bar = cliProgress.Format.BarFormat(params.progress, options);
  const pct = String(Math.floor(params.progress * 100)).padStart(3, " ");
  const rawLabel = sanitizeLineText(payload.label);
  const status = sanitizeLineText(payload.status);
  const maxChars = Math.max(1, (params.maxWidth || 80) - 1);

  const prefix = `${bar} ${pct}% | `;
  const suffix = ` | ${status}`;
  const full = `${prefix}${rawLabel}${suffix}`;
  if (full.length <= maxChars) {
    return full;
  }

  const labelBudget = maxChars - prefix.length - suffix.length;
  if (labelBudget >= 2) {
    const truncatedLabel = `${rawLabel.slice(0, labelBudget - 1)}…`;
    return `${prefix}${truncatedLabel}${suffix}`.slice(0, maxChars);
  }
  if (labelBudget === 1) {
    return `${prefix}…${suffix}`.slice(0, maxChars);
  }

  return `${prefix}${rawLabel}${suffix}`.slice(0, maxChars);
}

export class MultiBarProgressReporter implements ProgressReporter {
  private readonly concurrency: number;
  private readonly stream: ProgressStream;
  private readonly fps: number;
  private multiBar: cliProgress.MultiBar | undefined;
  private overallBar: cliProgress.SingleBar | undefined;
  private workerBars: cliProgress.SingleBar[] = [];
  private slotToFile: (string | null)[] = [];
  private fileToSlot = new Map<string, number>();
  private completedFiles = new Set<string>();
  private doneCount = 0;
  private reviewCount = 0;
  private totalFiles = 0;
  private active = false;

  constructor(options: MultiBarProgressReporterOptions = {}) {
    this.concurrency = options.concurrency ?? 4;
    this.stream = options.stream ?? process.stderr;
    this.fps = options.fps ?? 10;
  }

  start(files: string[]): void {
    if (files.length === 0 || !this.stream.isTTY) {
      return;
    }

    const rows = typeof this.stream.rows === "number" && this.stream.rows > 0 ? this.stream.rows : 24;
    const maxTotalBars = Math.max(1, rows - 1);
    const workerSlotCount = Math.min(
      Math.max(1, this.concurrency),
      files.length,
      Math.max(0, maxTotalBars - 1),
    );

    this.totalFiles = files.length;
    this.completedFiles.clear();
    this.doneCount = 0;
    this.reviewCount = 0;
    this.fileToSlot.clear();
    this.slotToFile = new Array<string | null>(workerSlotCount).fill(null);

    const multiBar = new cliProgress.MultiBar(
      {
        stream: this.stream as NodeJS.WritableStream,
        fps: this.fps,
        clearOnComplete: false,
        hideCursor: true,
        gracefulExit: true,
        linewrap: false,
        barsize: 24,
        format: formatBarLine,
      },
      cliProgress.Presets.shades_classic,
    );

    this.multiBar = multiBar;
    this.overallBar = multiBar.create(files.length, 0, {
      label: `0/${files.length} files`,
      status: "running",
    });
    this.workerBars = [];
    for (let i = 0; i < workerSlotCount; i++) {
      this.workerBars.push(multiBar.create(100, 0, { label: "idle", status: "waiting" }));
    }
    this.active = true;
  }

  update(file: string, progress: number, status: string): void {
    if (!this.active || !this.overallBar) {
      return;
    }

    let slot = this.fileToSlot.get(file);
    if (this.workerBars.length > 0 && slot === undefined) {
      const freeIndex = this.slotToFile.indexOf(null);
      if (freeIndex !== -1) {
        slot = freeIndex;
        this.slotToFile[slot] = file;
        this.fileToSlot.set(file, slot);
      }
    }

    if (slot !== undefined) {
      const clamped = Math.max(0, Math.min(100, progress));
      this.workerBars[slot]?.update(clamped, { label: file, status });
    }

    if (progress >= 100) {
      if (!this.completedFiles.has(file)) {
        this.completedFiles.add(file);
        if (status === "review") {
          this.reviewCount++;
        } else {
          this.doneCount++;
        }
        const completed = this.completedFiles.size;
        this.overallBar.update(completed, {
          label: `${completed}/${this.totalFiles} files`,
          status:
            completed >= this.totalFiles
              ? `done (${this.doneCount} ok, ${this.reviewCount} review)`
              : `${this.doneCount} ok, ${this.reviewCount} review`,
        });
      }

      if (slot !== undefined) {
        this.fileToSlot.delete(file);
        this.slotToFile[slot] = null;
      }
    }
  }

  stop(): void {
    if (!this.active || !this.multiBar) {
      return;
    }

    this.active = false;
    this.multiBar.stop();
    this.multiBar = undefined;
    this.overallBar = undefined;
    this.workerBars = [];
    this.slotToFile = [];
    this.fileToSlot.clear();
  }
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const tasks: Promise<void>[] = [];

  for (let i = 0; i < workerCount; i++) {
    tasks.push(
      (async () => {
        while (true) {
          const index = nextIndex++;
          if (index >= items.length) {
            return;
          }
          const item = items[index];
          if (item !== undefined) {
            await worker(item);
          }
        }
      })(),
    );
  }

  await Promise.all(tasks);
}

function isValidReportEntry(entry: unknown): entry is FileReportEntry {
  if (entry === null || typeof entry !== "object") {
    return false;
  }
  const e = entry as Record<string, unknown>;
  if (typeof e.originalFile !== "string") {
    return false;
  }
  if (e.set_code !== undefined && typeof e.set_code !== "string") {
    return false;
  }
  if (e.card_number !== undefined && typeof e.card_number !== "string") {
    return false;
  }
  if (e.renamedTo !== undefined && e.renamedTo !== null && typeof e.renamedTo !== "string") {
    return false;
  }
  if (e.needs_review !== undefined && typeof e.needs_review !== "boolean") {
    return false;
  }
  return true;
}

async function writeReport(inputFolder: string, reportEntries: FileReportEntry[]): Promise<RenamerReport> {
  reportEntries.sort((a, b) => a.originalFile.localeCompare(b.originalFile));

  const report: RenamerReport = {
    createdAt: new Date().toISOString(),
    files: reportEntries,
  };

  await writeFile(join(inputFolder, REPORT_FILENAME), JSON.stringify(report, null, 2) + "\n", "utf8");
  return report;
}

async function renameFromReport(options: RunRenamerOptions): Promise<RenamerReport> {
  const { inputFolder, silent = false, dryRun = false } = options;
  const reportPath = join(inputFolder, REPORT_FILENAME);

  let rawJson: string;
  try {
    rawJson = await readFile(reportPath, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `${REPORT_FILENAME} not found in ${inputFolder}. Run without --rename first to generate it.`,
      );
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid ${REPORT_FILENAME} in ${inputFolder}: ${detail}`);
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray((parsed as { files?: unknown }).files) ||
    !(parsed as { files: unknown[] }).files.every(isValidReportEntry)
  ) {
    throw new Error(
      `Invalid ${REPORT_FILENAME} in ${inputFolder}: expected an object with a files array of valid report entries.`,
    );
  }

  const inputReport = parsed as RenamerReport;
  const existingEntries = new Set<string>(await readdir(inputFolder));
  const claimedTargets = new Set<string>(existingEntries);
  const reporter: ProgressReporter | undefined =
    options.progressReporter ??
    (!dryRun && !silent && inputReport.files.length > 0
      ? new MultiBarProgressReporter({ concurrency: 1 })
      : undefined);

  const reportEntries: FileReportEntry[] = [];

  try {
    reporter?.start(inputReport.files.map((f) => f.originalFile));

    for (const entry of inputReport.files) {
      let needs_review = Boolean(entry.needs_review);
      let renamedTo: string | null = null;
      let plannedTarget: string | null = null;
      let noopReason: string | null = null;
      let outEntry: FileReportEntry;

      if (needs_review) {
        noopReason = "needs_review";
        outEntry = { ...entry, renamedTo: null, needs_review: true };
      } else if (
        entry.renamedTo &&
        !existingEntries.has(entry.originalFile) &&
        existingEntries.has(entry.renamedTo)
      ) {
        renamedTo = entry.renamedTo;
        noopReason = "already renamed";
        outEntry = { ...entry, renamedTo, needs_review: false };
      } else {
        const setCode = normalizeSetCode(entry.set_code ?? "");
        const cardNumber = normalizeCardNumber(entry.card_number ?? "");

        if (!setCode && !cardNumber) {
          noopReason = "skipped";
          outEntry = { ...entry, renamedTo: null, needs_review: false };
        } else if (
          !entry.originalFile ||
          basename(entry.originalFile) !== entry.originalFile ||
          !isValidSetCode(setCode) ||
          !isValidCardNumber(cardNumber) ||
          !existingEntries.has(entry.originalFile)
        ) {
          needs_review = true;
          noopReason = "missing or invalid";
          outEntry = { ...entry, renamedTo: null, needs_review: true };
        } else {
          const targetName = `${setCode}-${cardNumber}${extname(entry.originalFile)}`;
          if (targetName === entry.originalFile) {
            noopReason = "already named";
          } else if (claimedTargets.has(targetName)) {
            needs_review = true;
            noopReason = `collision: ${targetName}`;
          } else {
            claimedTargets.add(targetName);
            plannedTarget = targetName;
            if (!dryRun) {
              await fsRename(join(inputFolder, entry.originalFile), join(inputFolder, targetName));
              existingEntries.delete(entry.originalFile);
              existingEntries.add(targetName);
              renamedTo = targetName;
            }
          }
          outEntry = {
            ...entry,
            set_code: setCode,
            card_number: cardNumber,
            renamedTo,
            needs_review,
          };
        }
      }

      reportEntries.push(outEntry);

      if (dryRun && !silent) {
        if (plannedTarget) {
          console.log(`${entry.originalFile} -> ${plannedTarget}`);
        } else {
          console.log(`${entry.originalFile} -> no-op (${noopReason ?? "unchanged"})`);
        }
      }

      reporter?.update(
        entry.originalFile,
        100,
        needs_review ? "review" : plannedTarget ? `-> ${plannedTarget}` : "no-op",
      );
    }
  } finally {
    reporter?.stop();
  }

  if (dryRun) {
    reportEntries.sort((a, b) => a.originalFile.localeCompare(b.originalFile));
    return {
      createdAt: inputReport.createdAt,
      files: reportEntries,
    };
  }

  return writeReport(inputFolder, reportEntries);
}

export async function runRenamer(options: RunRenamerOptions): Promise<RenamerReport> {
  if (options.rename) {
    return renameFromReport(options);
  }

  const {
    inputFolder,
    scanAll = false,
    silent = false,
    concurrency = Math.min(4, Math.max(1, cpus().length)),
  } = options;

  const { toProcess, skipped } = await discoverInputFiles(inputFolder, scanAll);

  let ownsEngine = false;
  let engine: ExtractionEngine | undefined = options.engine;
  if (!engine && toProcess.length > 0) {
    engine = await createDefaultExtractionEngine();
    ownsEngine = true;
  }

  const reporter: ProgressReporter | undefined =
    options.progressReporter ??
    (!silent && toProcess.length > 0 ? new MultiBarProgressReporter({ concurrency }) : undefined);

  const reportEntries: FileReportEntry[] = skipped.map((file) => ({
    originalFile: file,
    renamedTo: null,
    set_code: "",
    card_number: "",
    crop_box: { x: 0, y: 0, width: 0, height: 0 },
    rotation_deg: 0,
    confidence: 0,
    needs_review: false,
  }));

  try {
    if (engine?.init && toProcess.length > 0) {
      await engine.init();
    }
    reporter?.start(toProcess);

    if (engine) {
      const activeEngine = engine;
      await runWithConcurrency(toProcess, concurrency, async (file) => {
        const filePath = join(inputFolder, file);
        reporter?.update(file, 10, "primary");

        const result = await extractCardFields(filePath, activeEngine, {
          onStage(stage) {
            reporter?.update(file, stage === "fallback" ? 55 : 25, stage);
          },
        });

        const entry: FileReportEntry = {
          originalFile: file,
          renamedTo: null,
          set_code: result.set_code,
          card_number: result.card_number,
          crop_box: result.crop_box,
          rotation_deg: result.rotation_deg,
          confidence: result.confidence,
          needs_review: result.needs_review,
        };
        reportEntries.push(entry);
        reporter?.update(file, 100, result.needs_review ? "review" : "done");
      });
    }
  } finally {
    reporter?.stop();
    if (ownsEngine && engine?.dispose) {
      await engine.dispose();
    }
  }

  return writeReport(inputFolder, reportEntries);
}
