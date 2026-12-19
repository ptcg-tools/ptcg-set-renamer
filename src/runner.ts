import cliProgress from "cli-progress";
import { readdir, rename as fsRename, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { extname, join } from "node:path";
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

class MultiBarProgressReporter implements ProgressReporter {
  private readonly multiBar: cliProgress.MultiBar;
  private readonly bars = new Map<string, cliProgress.SingleBar>();

  constructor() {
    this.multiBar = new cliProgress.MultiBar(
      {
        clearOnComplete: false,
        hideCursor: true,
        format: "{bar} {percentage}% | {file} | {status}",
      },
      cliProgress.Presets.shades_classic,
    );
  }

  start(files: string[]): void {
    for (const file of files) {
      const bar = this.multiBar.create(100, 0, { file, status: "pending" });
      this.bars.set(file, bar);
    }
  }

  update(file: string, progress: number, status: string): void {
    const bar = this.bars.get(file);
    if (bar) {
      bar.update(progress, { file, status });
    }
  }

  stop(): void {
    this.multiBar.stop();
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

export async function runRenamer(options: RunRenamerOptions): Promise<RenamerReport> {
  const {
    inputFolder,
    rename = false,
    scanAll = false,
    silent = false,
    concurrency = Math.min(4, Math.max(1, cpus().length)),
  } = options;

  const { toProcess, skipped } = await discoverInputFiles(inputFolder, scanAll);
  const existingEntries = await readdir(inputFolder);
  const claimedTargets = new Set<string>(existingEntries);

  let ownsEngine = false;
  let engine: ExtractionEngine | undefined = options.engine;
  if (!engine && toProcess.length > 0) {
    engine = await createDefaultExtractionEngine();
    ownsEngine = true;
  }

  const reporter: ProgressReporter | undefined =
    options.progressReporter ??
    (!silent && toProcess.length > 0 ? new MultiBarProgressReporter() : undefined);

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

        let renamedTo: string | null = null;
        let needs_review = result.needs_review;

        if (rename && !needs_review) {
          const ext = extname(file);
          const targetName = `${result.set_code}-${result.card_number}${ext}`;
          if (targetName !== file) {
            if (claimedTargets.has(targetName)) {
              needs_review = true;
            } else {
              // Synchronously reserve target before awaiting fs.rename to avoid races across parallel workers.
              claimedTargets.add(targetName);
              await fsRename(filePath, join(inputFolder, targetName));
              renamedTo = targetName;
            }
          }
        }

        const entry: FileReportEntry = {
          originalFile: file,
          renamedTo,
          set_code: result.set_code,
          card_number: result.card_number,
          crop_box: result.crop_box,
          rotation_deg: result.rotation_deg,
          confidence: result.confidence,
          needs_review,
        };
        reportEntries.push(entry);
        reporter?.update(file, 100, needs_review ? "review" : renamedTo ? `-> ${renamedTo}` : "done");
      });
    }
  } finally {
    reporter?.stop();
    if (ownsEngine && engine?.dispose) {
      await engine.dispose();
    }
  }

  reportEntries.sort((a, b) => a.originalFile.localeCompare(b.originalFile));

  const report: RenamerReport = {
    createdAt: new Date().toISOString(),
    files: reportEntries,
  };

  await writeFile(join(inputFolder, "renamer-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  return report;
}
