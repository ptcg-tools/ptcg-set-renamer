import {
  ENERGY_CODES,
  type CropBox,
  type ExtractionResult,
  type RawExtraction,
} from "./types.ts";

export const SET_CODE_REGEX = /^[A-Za-z0-9]{2,6}$/;
export const NUMERIC_CARD_REGEX = /^\d{3}$/;
export const CONFIDENCE_THRESHOLD = 0.85;

export const ENERGY_CODE_SET = new Set<string>(ENERGY_CODES);

export function normalizeSetCode(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[|[\](){}\.,:;'"`]+/g, " ")
    .trim();
  if (!cleaned) {
    return "";
  }
  // Dark box often includes a trailing detached regulation/language letter like "M6a F" or "MTK F".
  const parts = cleaned.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? "";
  if (
    parts.length >= 2 &&
    parts[1]?.length === 1 &&
    /^[A-Za-z]$/.test(parts[1])
  ) {
    return first;
  }
  return first;
}

export function normalizeCardNumber(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  // Strip "/<total>" denominator and optional hyphen suffix from numeric fractions
  // (e.g. "018/023", "018/023-SAR" -> "018").
  const fractionMatch = trimmed.match(/^(\d{3})\/\d{3}(?:-\S+)?$/);
  if (fractionMatch?.[1]) {
    return fractionMatch[1];
  }
  return trimmed;
}

export function isValidSetCode(setCode: string): boolean {
  return SET_CODE_REGEX.test(setCode);
}

export function isValidCardNumber(cardNumber: string): boolean {
  return NUMERIC_CARD_REGEX.test(cardNumber) || ENERGY_CODE_SET.has(cardNumber);
}

export function finalizeExtraction(
  raw: RawExtraction,
  cropBox: CropBox,
  rotationDeg: number,
): ExtractionResult {
  const set_code = normalizeSetCode(raw.set_code);
  const card_number = normalizeCardNumber(raw.card_number);
  const confidence = Number.isFinite(raw.confidence)
    ? Math.max(0, Math.min(1, raw.confidence))
    : 0;

  const validSet = isValidSetCode(set_code);
  const validNum = isValidCardNumber(card_number);
  const confidentEnough = confidence >= CONFIDENCE_THRESHOLD;
  const unambiguous = !raw.anchorAmbiguous;

  const needs_review = !(
    validSet &&
    validNum &&
    confidentEnough &&
    unambiguous
  );

  return {
    set_code,
    card_number,
    crop_box: cropBox,
    rotation_deg: rotationDeg,
    confidence,
    needs_review,
  };
}
