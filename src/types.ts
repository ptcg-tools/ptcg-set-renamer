export interface CropBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const ENERGY_CODES = [
  "GRA",
  "FIR",
  "WAT",
  "LIG",
  "PSY",
  "FIG",
  "DAR",
  "MET",
] as const;

export type EnergyCode = (typeof ENERGY_CODES)[number];

export type ExtractionStage = "primary" | "fallback";

export interface CliOptions {
  inputFolder: string;
  rename: boolean;
  dryRun: boolean;
  scanAll: boolean;
}

export interface FileReportEntry {
  originalFile: string;
  renamedTo: string | null;
  set_code: string;
  card_number: string;
  crop_box: CropBox;
  rotation_deg: number;
  confidence: number;
  needs_review: boolean;
}

export interface RenamerReport {
  createdAt: string;
  files: FileReportEntry[];
}

export interface PreparedCrop {
  imageBuffer: Uint8Array;
  width: number;
  height: number;
  /** Optional anchor dark-box rectangle inside imageBuffer coordinates. */
  anchorBox?: CropBox;
  /** Whether a dark/black rounded set_code box anchor was visually detected. */
  anchorDetected: boolean;
  /** Rotation already applied to make this crop upright. */
  rotationDeg: number;
  /** Pass label for diagnostics/testing. */
  stage: ExtractionStage;
}

export interface RawExtraction {
  set_code: string;
  card_number: string;
  confidence: number;
  anchorAmbiguous?: boolean;
}

export interface ExtractionResult {
  set_code: string;
  card_number: string;
  crop_box: CropBox;
  rotation_deg: number;
  confidence: number;
  needs_review: boolean;
}

export interface ExtractionEngine {
  init?(): Promise<void>;
  extract(crop: PreparedCrop): Promise<RawExtraction>;
  dispose?(): Promise<void>;
}

export interface ProgressReporter {
  start(files: string[]): void;
  update(file: string, progress: number, status: string): void;
  stop(): void;
}

export interface RunRenamerOptions {
  inputFolder: string;
  rename?: boolean;
  dryRun?: boolean;
  scanAll?: boolean;
  engine?: ExtractionEngine;
  concurrency?: number;
  silent?: boolean;
  progressReporter?: ProgressReporter;
}
