import sharp from "sharp";
import type { CropBox, ExtractionEngine, ExtractionResult, ExtractionStage, PreparedCrop } from "./types.ts";
import { finalizeExtraction, isValidCardNumber, isValidSetCode, normalizeCardNumber, normalizeSetCode } from "./validation.ts";

export interface AnchorCandidate {
  box: CropBox;
  score: number;
}

export interface ExtractCardOptions {
  onStage?: (stage: ExtractionStage) => void;
}

const PRIMARY_BOTTOM_LEFT_RATIO = { y: 0.87, width: 0.5, height: 0.115 } as const;
export const DOUBLE_CARD_CONFIDENCE_CAP = 0.4;

function clampBox(box: CropBox, maxWidth: number, maxHeight: number): CropBox {
  const x = Math.max(0, Math.min(Math.floor(box.x), maxWidth - 1));
  const y = Math.max(0, Math.min(Math.floor(box.y), maxHeight - 1));
  const width = Math.max(1, Math.min(Math.round(box.width), maxWidth - x));
  const height = Math.max(1, Math.min(Math.round(box.height), maxHeight - y));
  return { x, y, width, height };
}

function toRotatedOriginBox(
  box: CropBox,
  origWidth: number,
  origHeight: number,
  rotationDeg: number,
): CropBox {
  // Maps a crop box from an image rotated clockwise by rotationDeg back to original coordinates.
  if (rotationDeg === 0) {
    return clampBox(box, origWidth, origHeight);
  }
  if (rotationDeg === 90) {
    return clampBox(
      {
        x: box.y,
        y: origHeight - (box.x + box.width),
        width: box.height,
        height: box.width,
      },
      origWidth,
      origHeight,
    );
  }
  if (rotationDeg === 180) {
    return clampBox(
      {
        x: origWidth - (box.x + box.width),
        y: origHeight - (box.y + box.height),
        width: box.width,
        height: box.height,
      },
      origWidth,
      origHeight,
    );
  }
  // 270° clockwise
  return clampBox(
    {
      x: origWidth - (box.y + box.height),
      y: box.x,
      width: box.height,
      height: box.width,
    },
    origWidth,
    origHeight,
  );
}

/**
 * Fast CPU visual detector for the dark/black rounded `set_code` box anchor.
 * Scans raw RGBA pixels for rectangular dark regions containing bright strokes (white text)
 * with aspect ratio and size matching PTCG set_code boxes anywhere on the card.
 */
export function detectDarkBoxAnchors(
  rawRgba: Uint8Array,
  width: number,
  height: number,
  fullWidth: number,
  fullHeight: number,
  offsetX = 0,
  offsetY = 0,
): AnchorCandidate[] {
  const minW = Math.max(18, Math.round(fullWidth * 0.032));
  const maxW = Math.max(minW + 10, Math.round(fullWidth * 0.14));
  const minH = Math.max(10, Math.round(fullHeight * 0.014));
  const maxH = Math.max(minH + 8, Math.round(fullHeight * 0.048));

  const stride = 2;
  const dw = Math.floor(width / stride);
  const dh = Math.floor(height / stride);
  if (dw < 8 || dh < 6) {
    return [];
  }

  // Luminance map on downsampled grid.
  const lum = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = y * stride;
    for (let x = 0; x < dw; x++) {
      const sx = x * stride;
      const idx = (sy * width + sx) * 4;
      const r = rawRgba[idx] ?? 255;
      const g = rawRgba[idx + 1] ?? 255;
      const b = rawRgba[idx + 2] ?? 255;
      lum[y * dw + x] = (r * 77 + g * 150 + b * 29) >> 8;
    }
  }

  // Test multiple dark thresholds: 40 isolates pure-black set_code boxes on dark/teal cards;
  // 62 catches slightly compressed/glared dark boxes on bright or holo cards;
  // 100 and 135 catch tinted/washed-out boxes on bright FUR holo cards.
  const candidates: AnchorCandidate[] = [];
  const stack: number[] = [];

  for (const darkThreshold of [40, 62, 100, 135]) {
    const isDark = new Uint8Array(dw * dh);
    for (let i = 0; i < lum.length; i++) {
      isDark[i] = (lum[i] ?? 255) < darkThreshold ? 1 : 0;
    }

    const visited = new Uint8Array(dw * dh);

    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const start = y * dw + x;
        if (!isDark[start] || visited[start]) {
          continue;
        }

        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        let count = 0;

        visited[start] = 1;
        stack.push(start);

        while (stack.length > 0) {
          const cur = stack.pop()!;
          const cx = cur % dw;
          const cy = (cur - cx) / dw;
          count++;

          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          // 4-neighbors
          if (cx > 0) {
            const n = cur - 1;
            if (isDark[n] && !visited[n]) {
              visited[n] = 1;
              stack.push(n);
            }
          }
          if (cx + 1 < dw) {
            const n = cur + 1;
            if (isDark[n] && !visited[n]) {
              visited[n] = 1;
              stack.push(n);
            }
          }
          if (cy > 0) {
            const n = cur - dw;
            if (isDark[n] && !visited[n]) {
              visited[n] = 1;
              stack.push(n);
            }
          }
          if (cy + 1 < dh) {
            const n = cur + dw;
            if (isDark[n] && !visited[n]) {
              visited[n] = 1;
              stack.push(n);
            }
          }
        }

        const bw = (maxX - minX + 1) * stride;
        const bh = (maxY - minY + 1) * stride;
        if (bw < minW || bw > maxW || bh < minH || bh > maxH) {
          continue;
        }

        const aspect = bw / bh;
        if (aspect < 1.25 || aspect > 3.6) {
          continue;
        }

        const bboxArea = (maxX - minX + 1) * (maxY - minY + 1);
        const fillRatio = count / bboxArea;
        // Dark box filled with white text letters typically has 0.42..0.90 dark pixel fill ratio.
        if (fillRatio < 0.35 || fillRatio > 0.92) {
          continue;
        }

        // Count bright interior pixels (white text inside dark box) and transitions.
        let brightCount = 0;
        let transitions = 0;
        for (let py = minY + 1; py < maxY; py++) {
          let prevBright = (lum[py * dw + minX] ?? 0) > 150;
          for (let px = minX + 1; px < maxX; px++) {
            const curBright = (lum[py * dw + px] ?? 0) > 150;
            if (curBright) {
              brightCount++;
            }
            if (curBright !== prevBright) {
              transitions++;
              prevBright = curBright;
            }
          }
        }

        const innerArea = Math.max(1, (maxX - minX - 1) * (maxY - minY - 1));
        const brightRatio = brightCount / innerArea;
        if (brightRatio < 0.08 || brightRatio > 0.55) {
          continue;
        }

        const transitionDensity = transitions / innerArea;
        if (transitionDensity < 0.06) {
          continue;
        }

        // Check surrounding border contrast (set_code box has a lighter rim/border or background).
        let borderSum = 0;
        let borderSamples = 0;
        const bx0 = Math.max(0, minX - 2);
        const bx1 = Math.min(dw - 1, maxX + 2);
        const by0 = Math.max(0, minY - 2);
        const by1 = Math.min(dh - 1, maxY + 2);
        for (let px = bx0; px <= bx1; px++) {
          borderSum += lum[by0 * dw + px] ?? 0;
          borderSum += lum[by1 * dw + px] ?? 0;
          borderSamples += 2;
        }
        for (let py = by0; py <= by1; py++) {
          borderSum += lum[py * dw + bx0] ?? 0;
          borderSum += lum[py * dw + bx1] ?? 0;
          borderSamples += 2;
        }
        const avgBorder = borderSum / Math.max(1, borderSamples);
        const contrastBonus = Math.min(1, avgBorder / 180);

        // Prefer ideal aspect ratio (~2.0), strong text transitions, and darker boxes.
        const aspectScore = 1 - Math.min(1, Math.abs(aspect - 2.0) / 1.6);
        const darknessPenalty = darkThreshold > 62 ? 0.12 : 0;
        const score =
          aspectScore * 0.35 +
          Math.min(1, transitionDensity / 0.25) * 0.4 +
          contrastBonus * 0.25 -
          darknessPenalty;

        const box: CropBox = {
          x: offsetX + minX * stride,
          y: offsetY + minY * stride,
          width: bw,
          height: bh,
        };
        if (!candidates.some((c) => isSameRegion(c.box, box))) {
          candidates.push({ box, score });
        }
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

async function getRawRgba(
  input: string | Uint8Array,
  box: CropBox,
): Promise<{ data: Uint8Array; width: number; height: number }> {
  const { data, info } = await sharp(input)
    .extract({ left: box.x, top: box.y, width: box.width, height: box.height })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
}

async function cropAndPreprocess(
  input: string | Uint8Array,
  box: CropBox,
  minWidth = 800,
): Promise<{ imageBuffer: Uint8Array; width: number; height: number; scale: number }> {
  const cropped = await sharp(input)
    .extract({ left: box.x, top: box.y, width: box.width, height: box.height })
    .png()
    .toBuffer();

  const scale = box.width < minWidth ? Math.min(3, minWidth / box.width) : 1;
  const targetWidth = Math.max(1, Math.round(box.width * scale));
  const targetHeight = Math.max(1, Math.round(box.height * scale));

  // Use Bun.Image for CPU-friendly SIMD upscaling and PNG encoding.
  const img = new Bun.Image(cropped);
  if (scale > 1) {
    img.resize(targetWidth, targetHeight, { filter: "lanczos3" });
  }
  const imageBuffer = await img.png().bytes();

  return {
    imageBuffer,
    width: targetWidth,
    height: targetHeight,
    scale,
  };
}

async function buildAnchoredCrop(
  input: string | Uint8Array,
  fullWidth: number,
  fullHeight: number,
  anchor: AnchorCandidate,
  rotationDeg: number,
  stage: ExtractionStage,
): Promise<{ crop: PreparedCrop; box: CropBox }> {
  const padLeft = Math.round(anchor.box.width * 0.15);
  const padTop = Math.round(anchor.box.height * 0.35);
  const padBottom = Math.round(anchor.box.height * 0.35);
  const extendRight = Math.round(anchor.box.width * 4.2);

  const box = clampBox(
    {
      x: anchor.box.x - padLeft,
      y: anchor.box.y - padTop,
      width: anchor.box.width + padLeft + extendRight,
      height: anchor.box.height + padTop + padBottom,
    },
    fullWidth,
    fullHeight,
  );

  const { imageBuffer, width, height, scale } = await cropAndPreprocess(input, box, 640);
  const anchorBox: CropBox = {
    x: Math.round((anchor.box.x - box.x) * scale),
    y: Math.round((anchor.box.y - box.y) * scale),
    width: Math.round(anchor.box.width * scale),
    height: Math.round(anchor.box.height * scale),
  };

  return {
    crop: {
      imageBuffer,
      width,
      height,
      anchorBox,
      anchorDetected: true,
      rotationDeg,
      stage,
    },
    box,
  };
}

function isSameRegion(a: CropBox, b: CropBox): boolean {
  const overlapX = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const overlapY = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const overlap = overlapX * overlapY;
  const minArea = Math.max(1, Math.min(a.width * a.height, b.width * b.height));
  return overlap / minArea > 0.5;
}

function bottomLeftPrimaryBox(width: number, height: number): CropBox {
  return clampBox(
    {
      x: 0,
      y: Math.round(height * PRIMARY_BOTTOM_LEFT_RATIO.y),
      width: Math.round(width * PRIMARY_BOTTOM_LEFT_RATIO.width),
      height: Math.round(height * PRIMARY_BOTTOM_LEFT_RATIO.height),
    },
    width,
    height,
  );
}

async function hasSecondValidSetCodeBox(
  imageInput: string | Uint8Array,
  fullWidth: number,
  fullHeight: number,
  matchedAnchor: AnchorCandidate,
  rotationDeg: number,
  engine: ExtractionEngine,
): Promise<boolean> {
  // Scan the horizontal strip to the right/left of the matched anchor at matching height/row
  // (catches side-by-side double cards without scanning full card artwork on single cards).
  const stripY = Math.max(0, matchedAnchor.box.y - Math.round(matchedAnchor.box.height * 1.2));
  const stripH = Math.min(fullHeight - stripY, Math.round(matchedAnchor.box.height * 3.4));
  if (stripH < 12) {
    return false;
  }

  const stripBox = clampBox({ x: 0, y: stripY, width: fullWidth, height: stripH }, fullWidth, fullHeight);
  const stripRaw = await getRawRgba(imageInput, stripBox);
  const candidates = detectDarkBoxAnchors(
    stripRaw.data,
    stripRaw.width,
    stripRaw.height,
    fullWidth,
    fullHeight,
    stripBox.x,
    stripBox.y,
  );

  const twins = candidates
    .filter((c) => !isSameRegion(c.box, matchedAnchor.box))
    .filter((c) => Math.abs(c.box.x - matchedAnchor.box.x) >= fullWidth * 0.25)
    .filter((c) => {
      const wRatio = c.box.width / Math.max(1, matchedAnchor.box.width);
      const hRatio = c.box.height / Math.max(1, matchedAnchor.box.height);
      return wRatio >= 0.55 && wRatio <= 1.65 && hRatio >= 0.55 && hRatio <= 1.65;
    })
    .slice(0, 2);

  for (const twin of twins) {
    const { crop } = await buildAnchoredCrop(imageInput, fullWidth, fullHeight, twin, rotationDeg, "fallback");
    const raw = await engine.extract(crop);
    const setCode = normalizeSetCode(raw.set_code);
    const cardNumber = normalizeCardNumber(raw.card_number);
    if (!raw.anchorAmbiguous && isValidSetCode(setCode) && isValidCardNumber(cardNumber) && raw.confidence >= 0.5) {
      return true;
    }
  }

  return false;
}

export async function extractCardFields(
  filePath: string,
  engine: ExtractionEngine,
  options: ExtractCardOptions = {},
): Promise<ExtractionResult> {
  const meta = await new Bun.Image(filePath).metadata();
  const origWidth = meta.width;
  const origHeight = meta.height;

  let bestResult: ExtractionResult | undefined;
  const tryCandidate = async (
    crop: PreparedCrop,
    reportedBox: CropBox,
    rotationDeg: number,
    twinCheck?: { input: string | Uint8Array; width: number; height: number; anchor: AnchorCandidate },
  ): Promise<ExtractionResult | undefined> => {
    const raw = await engine.extract(crop);
    const result = finalizeExtraction(raw, reportedBox, rotationDeg);
    if (!result.needs_review) {
      if (
        twinCheck &&
        (await hasSecondValidSetCodeBox(
          twinCheck.input,
          twinCheck.width,
          twinCheck.height,
          twinCheck.anchor,
          rotationDeg,
          engine,
        ))
      ) {
        return {
          ...result,
          confidence: Math.min(result.confidence, DOUBLE_CARD_CONFIDENCE_CAP),
          needs_review: true,
        };
      }
      return result;
    }
    if (!bestResult || result.confidence > bestResult.confidence) {
      bestResult = result;
    }
    return undefined;
  };

  // Stage 1: Primary pass (fast bottom-left proportional crop + dark-box anchor detection).
  options.onStage?.("primary");
  const primaryRegion = bottomLeftPrimaryBox(origWidth, origHeight);

  const primaryRaw = await getRawRgba(filePath, primaryRegion);
  const primaryAnchors = detectDarkBoxAnchors(
    primaryRaw.data,
    primaryRaw.width,
    primaryRaw.height,
    origWidth,
    origHeight,
    primaryRegion.x,
    primaryRegion.y,
  );

  const triedAnchors: CropBox[] = [];

  if (primaryAnchors.length > 0) {
    for (const anchor of primaryAnchors.slice(0, 3)) {
      triedAnchors.push(anchor.box);
      const { crop, box } = await buildAnchoredCrop(
        filePath,
        origWidth,
        origHeight,
        anchor,
        0,
        "primary",
      );
      const accepted = await tryCandidate(crop, box, 0, {
        input: filePath,
        width: origWidth,
        height: origHeight,
        anchor,
      });
      if (accepted) return accepted;
    }
  } else {
    // Still try primary bottom-left crop without pixel anchor (e.g. very dark/low-contrast backgrounds).
    const { imageBuffer, width, height } = await cropAndPreprocess(filePath, primaryRegion, 800);
    const accepted = await tryCandidate(
      { imageBuffer, width, height, anchorDetected: false, rotationDeg: 0, stage: "primary" },
      primaryRegion,
      0,
    );
    if (accepted) return accepted;
  }

  // Stage 2: Fallback pass — expand anchor search across entire card at 0°, then 90°/180°/270°.
  options.onStage?.("fallback");
  const fullBox: CropBox = { x: 0, y: 0, width: origWidth, height: origHeight };
  const fullRaw = await getRawRgba(filePath, fullBox);
  const fullAnchors = detectDarkBoxAnchors(
    fullRaw.data,
    fullRaw.width,
    fullRaw.height,
    origWidth,
    origHeight,
    0,
    0,
  ).filter((a) => !triedAnchors.some((t) => isSameRegion(t, a.box)));

  for (const anchor of fullAnchors.slice(0, 3)) {
    const { crop, box } = await buildAnchoredCrop(
      filePath,
      origWidth,
      origHeight,
      anchor,
      0,
      "fallback",
    );
    const accepted = await tryCandidate(crop, box, 0, {
      input: filePath,
      width: origWidth,
      height: origHeight,
      anchor,
    });
    if (accepted) return accepted;
  }

  // Test rotated orientations using Bun.Image.rotate(deg).
  for (const rotDeg of [90, 180, 270] as const) {
    const rotatedBytes = await new Bun.Image(filePath).rotate(rotDeg).png().bytes();
    const rotW = rotDeg === 180 ? origWidth : origHeight;
    const rotH = rotDeg === 180 ? origHeight : origWidth;

    const rotRaw = await getRawRgba(rotatedBytes, { x: 0, y: 0, width: rotW, height: rotH });
    const rotAnchors = detectDarkBoxAnchors(rotRaw.data, rotRaw.width, rotRaw.height, rotW, rotH, 0, 0);

    if (rotAnchors.length > 0) {
      for (const anchor of rotAnchors.slice(0, 2)) {
        const { crop, box } = await buildAnchoredCrop(
          rotatedBytes,
          rotW,
          rotH,
          anchor,
          rotDeg,
          "fallback",
        );
        const mappedBox = toRotatedOriginBox(box, origWidth, origHeight, rotDeg);
        const accepted = await tryCandidate(crop, mappedBox, rotDeg, {
          input: rotatedBytes,
          width: rotW,
          height: rotH,
          anchor,
        });
        if (accepted) return accepted;
      }
    } else {
      const rotPrimary = bottomLeftPrimaryBox(rotW, rotH);
      const { imageBuffer, width, height } = await cropAndPreprocess(rotatedBytes, rotPrimary, 800);
      const mappedBox = toRotatedOriginBox(rotPrimary, origWidth, origHeight, rotDeg);
      const accepted = await tryCandidate(
        { imageBuffer, width, height, anchorDetected: false, rotationDeg: rotDeg, stage: "fallback" },
        mappedBox,
        rotDeg,
      );
      if (accepted) return accepted;
    }
  }

  return (
    bestResult ?? {
      set_code: "",
      card_number: "",
      crop_box: primaryRegion,
      rotation_deg: 0,
      confidence: 0,
      needs_review: true,
    }
  );
}
