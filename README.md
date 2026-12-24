# @leesei/ptcg-set-renamer

Scan uncropped Pokémon TCG card images on CPU, anchor on the dark/black rounded `set_code` box, extract `set_code` and `card_number`, write `renamer-report.json`, and optionally rename files safely.

## Installation

Install globally from npm:

```sh
npm install -g @leesei/ptcg-set-renamer
```

Or run it without installing:

```sh
npx @leesei/ptcg-set-renamer <inputFolder> [--scan-all]
npx @leesei/ptcg-set-renamer <inputFolder> --rename [--dry-run]
```

## Usage

```text
ptcg-set-renamer <inputFolder> [--scan-all]
ptcg-set-renamer <inputFolder> --rename [--dry-run]
```

Run step 1 — scan images and generate `<inputFolder>/renamer-report.json` (does not rename files):

```sh
ptcg-set-renamer <inputFolder> [--scan-all]
```

Run step 2 — preview or rename verified files directly from `<inputFolder>/renamer-report.json` (no image processing or OCR; errors if `renamer-report.json` is missing):

```sh
ptcg-set-renamer <inputFolder> --rename [--dry-run]
```

### Arguments & File Filtering

- `<inputFolder>` (required): directory containing card images (non-recursive).
- `--rename`: reads the existing `<inputFolder>/renamer-report.json` and renames files to `{set_code}-{card_number}.{extension}` only when `needs_review` is `false` and the fields pass validation. No image processing or OCR is performed, and an error is reported if `renamer-report.json` is not found or is invalid. Existing targets and in-batch collisions are never overwritten; colliding files keep their original name and are flagged `needs_review: true`. Skipped entries (empty `set_code` and `card_number` with `needs_review: false`) are left untouched. Missing source files and path-traversal filenames are flagged `needs_review: true`. Re-running `--rename` preserves `renamedTo` for already-renamed files.
- `--dry-run`: used with `--rename` to preview proposed renames (`<old> -> <new>`) and unchanged files (`<file> -> no-op (<reason>)`) without renaming files or modifying `renamer-report.json`.
- `--scan-all`: processes files that already match `^[A-Za-z0-9]{2,6}-(\d{3}|GRA|FIR|WAT|LIG|PSY|FIG|DAR|MET)\.[^.]+$`. Without `--scan-all`, those files are skipped and recorded with `"renamedTo": null`.
- Supported extensions (case-insensitive): `.png`, `.jpg`, `.jpeg`, `.webp`. Files starting with `_` or `.` are ignored.

### Extraction Engine Configuration

By default, extraction runs **locally on CPU** using ONNX Runtime (`ppu-paddle-ocr` with `V6_SMALL_MODEL`), requiring no external API or GPU.

#### Model Cache

`ppu-paddle-ocr` does not bundle models with `bun install`; it downloads `V6_SMALL_MODEL` (~30 MB total) lazily on first run and caches it in `~/.cache/ppu-paddle-ocr`:

- `PP-OCRv6_small_det.ort` (~9.5 MB)
- `PP-OCRv6_small_rec.ort` (~20.3 MB)
- `ppocrv6_dict.txt`

To pre-warm the cache (e.g., before running offline) or clear it:

```sh
bunx ppu-paddle-ocr download-models --model v6-small  # pre-warm only the active model
bunx ppu-paddle-ocr clear-cache                     # delete all cached models
```

#### Optional VLM API

To use an OpenAI-compatible Vision/VLM API instead, set:

- `VLM_API_BASE_URL` (or `OPENAI_BASE_URL`)
- `VLM_API_KEY` (or `OPENAI_API_KEY`)
- `VLM_MODEL` (or `OPENAI_MODEL`)

Set `EXTRACTION_ENGINE=local` to force local CPU OCR even when VLM variables are present.

### Report Format

Each run writes `<inputFolder>/renamer-report.json`:

```json
{
  "version": 1,
  "createdAt": "2026-12-20T12:00:00.000Z",
  "files": [
    {
      "originalFile": "028.png",
      "renamedTo": "MTK-018.png",
      "set_code": "MTK",
      "card_number": "018",
      "crop_box": { "x": 77, "y": 1131, "width": 257, "height": 44 },
      "rotation_deg": 0,
      "confidence": 0.912,
      "needs_review": false
    }
  ]
}
```

## Design

### Visual Anchor & Two-Stage Pipeline

Cards are not assumed to keep footer labels in the bottom-left corner or upright orientation. The dark/black rounded `set_code` box acts as the primary visual anchor:

1. **Dark-box anchor detection (`detectDarkBoxAnchors`)**: scans downsampled raw RGBA luminance with four thresholds (`40` to isolate pure-black boxes on dark/teal cards, `62` to handle glare or compression on bright/holo cards, and `100`/`135` with a `0.12` score penalty to catch tinted or washed-out boxes on bright FUR holos while still preferring pure-black boxes). Connected components are filtered by relative width/height, aspect ratio (`1.25–3.6`), dark fill ratio, bright interior text pixels and edge transitions, and border contrast.
2. **Stage 1 — Primary pass**: crops the bottom-left proportional region (`x: 0–50%`, `y: 87–98.5%`), searches for dark-box anchors, and builds a tightened reading-order crop covering the dark box and the region immediately to its right. Up to 3 candidate anchors are tried; if no pixel anchor is found, the full primary region is still passed to the engine.
3. **Stage 2 — Fallback pass**: runs if Stage 1 fails validation, misses the anchor, or triggers `needs_review`. It expands the anchor search across the entire card at `0°` (skipping regions already tried), then tests `90°`, `180°`, and `270°` clockwise rotations via `Bun.Image.rotate()`. Accepted crop coordinates are mapped back to the original image space and recorded alongside `rotation_deg`.

### Extraction & Validation

- **Anchor-guided lexical parsing (`LocalCpuOcrEngine`)**: runs OCR on the upscaled anchored crop, keeps tokens aligned with the anchor's vertical baseline, reads `set_code` from the token overlapping the dark box (stripping any detached/attached regulation letter such as `F`), and reads `card_number` strictly to the right of the anchor box (ignoring white left-box marks, `Illus.` lines, and rarity tags).
- **Tight sub-crop retries**: if `set_code` or `card_number` is missing or below `CONFIDENCE_THRESHOLD` (`0.85`), the engine extracts tight sub-crops with `32px` edge-replicated padding (`extendWith: "copy"`) and aspect-preserving upscaling—trying RGB then grayscale around the full dark box (`1.08×` anchor width) for `set_code`, and grayscale on right-of-anchor windows (`1.15×` then `2.5×` anchor width) for `card_number`. The main pass stays RGB because chromatic contrast improves OCR accuracy on colored holo cards.
- **Validation & `needs_review` rules (`src/validation.ts`)**:
  - `set_code`: must match `^[A-Za-z0-9]{2,6}$` (preserving exact card casing, e.g., `M5`, `M6a`, `MTK`).
  - `card_number`: numeric fractions with a 3-digit zero-padded numerator and denominator (e.g., `018/023`, `128/103-SAR`) are reduced to the numerator (`018`, `128`), and must match `^\d{3}$` or be one of `GRA`, `FIR`, `WAT`, `LIG`, `PSY`, `FIG`, `DAR`, `MET`.
  - `needs_review` is set to `true` when validation fails, `confidence < 0.85`, the anchor is missing or ambiguous, a second valid `set_code` box is detected on the same row (double card — caps confidence at `0.4`), or a rename collision occurs.

### Concurrency & Safe Renaming

- Files are processed through a bounded worker pool (default `Math.min(4, os.cpus().length)`) with a `cli-progress` `MultiBar` displaying one overall progress bar plus bounded active worker-slot bars capped to terminal height (showing each active filename and stage: `primary`, `fallback`, `done`, `review`, or `-> <target>`). On non-TTY streams, progress bars are suppressed.
- `LocalCpuOcrEngine` serializes calls into the shared ONNX Runtime session (with `OMP_NUM_THREADS` defaulting to `"2"`) while image decoding, cropping, and anchor detection run concurrently.
- During `--rename`, `runRenamer` processes entries from `renamer-report.json` sequentially, tracking existing filenames and claimed targets in `Set`s to prevent overwrites, and writes the updated `renamer-report.json`.

## Libraries Used

| Library | Role |
| --- | --- |
| `Bun.Image` (built-in, Bun 1.4.5) | Image metadata reading, `lanczos3` upscaling, `90°`/`180°`/`270°` rotation, and PNG encoding |
| `sharp` | Arbitrary region cropping (`.extract()`), raw RGBA pixel buffers for anchor scanning, and contrast normalization (`.normalize()`) where `Bun.Image` lacks cropping |
| `ppu-paddle-ocr` (`V6_SMALL_MODEL`) + `onnxruntime-node` | Local CPU text detection and recognition (no API keys required; models are cached on first run) |
| `cli-progress` | Terminal `MultiBar` progress bars showing overall progress and bounded active worker slots |
| `node:util` (`parseArgs`) | Built-in strict CLI flag and positional argument parsing |

## Source Files

| File | Role |
| --- | --- |
| [ptcg-set-renamer.ts](ptcg-set-renamer.ts) | CLI entrypoint; parses `process.argv` via `parseCliArgs` and invokes `runRenamer` |
| [src/types.ts](src/types.ts) | Local domain types (`ExtractionStage`, `CliOptions`, `PreparedCrop`, `RawExtraction`, `ExtractionEngine`, `ProgressReporter`, `RunRenamerOptions`) and re-exports from `@leesei/ptcg-set-common` (`CropBox`, `FileReportEntry`, `RenamerReport`) |
| [src/cli.ts](src/cli.ts) | `parseCliArgs`, supported extension check, `isAlreadyNamed` (via `CARD_FILENAME_REGEX` from `@leesei/ptcg-set-common`), and non-recursive `discoverInputFiles` |
| [src/validation.ts](src/validation.ts) | `normalizeSetCode`, `normalizeCardNumber`, `CONFIDENCE_THRESHOLD` (`0.85`), `finalizeExtraction`, and re-exports from `@leesei/ptcg-set-common` (`ENERGY_CODE_SET`, `isValidSetCode`, `isValidCardNumber`) |
| [src/image-pipeline.ts](src/image-pipeline.ts) | `detectDarkBoxAnchors`, `Bun.Image` + `sharp` cropping/upscaling/rotation helpers, coordinate remapping, and two-stage `extractCardFields` |
| [src/extraction-engine.ts](src/extraction-engine.ts) | `LocalCpuOcrEngine` (PaddleOCR ONNX + anchor-guided lexical parsing and sub-crop retries), `OpenAiCompatibleVlmEngine`, and `createDefaultExtractionEngine` factory |
| [src/runner.ts](src/runner.ts) | `runRenamer` orchestrator: bounded concurrency pool, `cli-progress` `MultiBar` reporter, collision-safe `--rename`, Ajv validation via `@leesei/ptcg-set-common/validators`, and `renamer-report.json` writer |
| [tests/cli.test.ts](tests/cli.test.ts) | Unit tests for `parseCliArgs`, extension filtering, already-named skipping (numeric + all 8 energy codes), and `--scan-all` |
| [tests/runner.test.ts](tests/runner.test.ts) | Integration tests for `runRenamer`: dry-run report schema (validated with Ajv), normalization, `--rename` gating, collision safety, bounded concurrency, skipped files, rotation/non-corner fallback, and real local CPU OCR on temp copies of `prompt/testset` |

## Development

Requires [Bun](https://bun.sh/).

```sh
bun install
bun run typecheck
bun test
bun run build
```

The entry point is `ptcg-set-renamer.ts`; modules live in `src/`, tests in `tests/`, and the publishable CLI is built to `dist/ptcg-set-renamer.js` for Node.js ≥ 20.18.1.

## License

MIT
