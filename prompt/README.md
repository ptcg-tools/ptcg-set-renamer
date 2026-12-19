<!-- I've written a draft and consulted with Gemini on the image processing and OCR section -->

Write a Bun (TypeScript) CLI program (`ptcg-set-renamer.ts`) running on CPU that takes a folder of full TCG card images (uncropped), locates the `set_code` dark/black rounded box as an anchor, parses two fields as structured JSON, optionally renames files, and writes a report.

## CLI & Arguments

- Usage: `ptcg-set-renamer.ts <inputFolder> [--rename] [--scan-all]`
- Use built-in `parseArgs` (`node:util`) for argument parsing.
- Process supported image files (`.png`, `.jpg`, `.jpeg`, `.webp`, case-insensitive).
- Skip files already matching `^[A-Za-z0-9]{2,6}-(\d{1,4}|GRA|FIR|WAT|LIG|PSY|FIG|DAR|MET)\.[^.]+$` (case-sensitive or matching your chosen casing) unless `--scan-all` is passed.
- Process files in parallel using a bounded concurrency pool so CPU and API calls don't thrash.
- Render a progress bar per file using `cli-progress` (`MultiBar`), displaying the active file name being processed.
- If `--rename` is set, rename a file to `{set_code}-{card_number}.{extension}` only when `needs_review` is `false`; leave files with `needs_review: true` intact. Handle filename collisions safely (do not silently overwrite; skip the rename and flag `needs_review: true`).
- Write `renamer-report.json` in `<inputFolder>` (set `"renamedTo": null` when a file is skipped or not renamed):
  ```json
  {
    "createdAt": "2026-12-20T12:00Z",
    "files": [
      {
        "originalFile": "...",
        "renamedTo": null,
        "set_code": "...",
        "card_number": "...",
        "crop_box": { "x": 0, "y": 0, "width": 0, "height": 0 },
        "rotation_deg": 0,
        "confidence": 0.0,
        "needs_review": false
      }
    ]
  }
  ```

## Target Fields

1. **`set_code`**: the text inside the dark/black rounded box, preserving exact card casing (e.g., `"MTK"`, `"M6a"`).
2. **`card_number`**: the value immediately to the right of that dark-box block _in reading order (lexically)_—ignoring any regulation letter attached inside/next to the box (such as `"F"`)—which may be either:
   - the **numerator only** of a fraction formatted like `"018/023"` (extract `"018"`, dropping `"/023"`), or
   - an energy type code in `{"GRA", "FIR", "WAT", "LIG", "PSY", "FIG", "DAR", "MET"}` (e.g., `"FIG"`).

## Anchor, Orientation & CPU/Bun Pipeline

- Use `Bun.Image` for CPU-friendly decoding, resizing, rotating, and re-encoding; fall back to `sharp` or `@napi-rs/canvas` only if arbitrary region cropping isn't available in the installed Bun version.
- Do NOT assume labels are always in the lower-left corner; treat the dark/black rounded `set_code` box as the primary visual anchor.
- Labels may be rotated (e.g., 90°, 180°, 270°, or skewed). Follow the text's reading orientation so `card_number` is always lexically to the right of `set_code`.
- Two-stage extraction to save latency/tokens on CPU:
  1. **Primary pass**: attempt a fast bottom-left proportional crop or lightweight anchor detection pass to locate the dark rounded box anywhere on the card.
  2. **Fallback pass**: if the anchor is missing, validation fails, or `needs_review` is triggered, expand the search region across the card (and test rotated orientations) before re-running extraction.
- Optional lightweight preprocessing on the crop: upscale tiny regions while preserving aspect ratio, deskew/rotate to upright reading order, and apply gentle contrast normalization without breaking rounded-box borders.
- Extraction engine: Call a configurable multimodal vision model/VLM API on the anchored crop (read API base URL, model name, and API key from environment variables rather than hardcoding a single vendor). Prefer VLM over plain CPU Tesseract for condensed stylized fonts, white outlines, rotation, and noisy/metallic backgrounds. Keep any CPU-heavy work off the main event loop if running local inference.

## Layout & Noise Variations

- Backgrounds may be noisy: metallic/gradient strips, diagonal shadows, sleeve glare, compression artifacts, or outlined/italicized text.
- Some footers include an illustrator line above and a white rounded box to the left; others omit one or both.
- Ignore illustrator names, rarity tags, or standalone left-box letters.

## Validation & Review Rules

- `set_code`: matches `^[A-Za-z0-9]{2,6}$` (preserve exact casing from the card).
- `card_number`: after stripping `"/<total>"` if present (e.g., `"018/023"` -> `"018"`), the numeric code must be 3 zero-padded digits (`^\d{3}$`) or is one of `GRA`, `FIR`, `WAT`, `LIG`, `PSY`, `FIG`, `DAR`, `MET`.
- Set `needs_review: true` if regex/allowlist validation fails, `confidence < 0.85`, a rename collision occurs, or the anchor remains ambiguous after fallback.
- Include unit/integration tests covering `parseArgs` filtering (including already-renamed numeric and energy-code files vs. `--scan-all`), `--rename` gating on `needs_review`, `{set_code}-{card_number}.{extension}` naming, `"018/023"` -> `"018"`, energy codes, rotated/non-corner anchors, noisy backgrounds, and `renamer-report.json` output.
