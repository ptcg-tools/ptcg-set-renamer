import { PaddleOcrService, V6_SMALL_MODEL } from "ppu-paddle-ocr";
import sharp from "sharp";
import type { CropBox, ExtractionEngine, PreparedCrop, RawExtraction } from "./types.ts";
import {
  CONFIDENCE_THRESHOLD,
  ENERGY_CODE_SET,
  isValidCardNumber,
  isValidSetCode,
  normalizeCardNumber,
  normalizeSetCode,
} from "./validation.ts";

interface OcrToken {
  text: string;
  box: CropBox;
  confidence: number;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function horizontalOverlap(a: CropBox, b: CropBox): number {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
}

function verticalCenter(box: CropBox): number {
  return box.y + box.height / 2;
}

function extractFractionOrEnergy(text: string): string | null {
  // Prefer explicit fraction like "018/023", "128/103-SAR", "003/081 C", also handle O->0 inside digits.
  const fracMatch = text.match(/([0-9Oo]{3})\s*\/\s*([0-9Oo]{3})/);
  if (fracMatch?.[1]) {
    const fixed = fracMatch[1].replace(/[Oo]/g, "0");
    if (/^\d{3}$/.test(fixed)) {
      return fixed;
    }
  }
  const tokens = text
    .replace(/[^A-Za-z0-9/]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (const tok of tokens) {
    if (ENERGY_CODE_SET.has(tok)) {
      return tok;
    }
  }
  return null;
}

function cleanSetCodeToken(raw: string): string {
  // Remove trailing regulation letter attached with or without space: "M6a F", "M5 F]", "MTKF", "M6aF"
  const stripped = raw
    .replace(/[^A-Za-z0-9 ]+/g, " ")
    .trim();
  if (!stripped) {
    return "";
  }
  const parts = stripped.split(/\s+/).filter(Boolean);
  if (parts.length >= 2 && parts[1]?.length === 1 && /^[A-Za-z]$/.test(parts[1])) {
    return parts[0] ?? "";
  }
  const first = parts[0] ?? "";
  // Common case where the regulation letter box "F" is glued right onto the set code ("MTKF", "M6aF", "M5F").
  if (first.length >= 3 && first.length <= 7 && first.endsWith("F")) {
    const candidate = first.slice(0, -1);
    if (/^[A-Za-z0-9]{2,6}$/.test(candidate)) {
      return candidate;
    }
  }
  return first;
}

export class LocalCpuOcrEngine implements ExtractionEngine {
  private service: PaddleOcrService | undefined;
  private initPromise: Promise<void> | undefined;
  private serializeChain: Promise<unknown> = Promise.resolve();

  private async ensureInitialized(): Promise<PaddleOcrService> {
    if (!this.initPromise) {
      if (!process.env.OMP_NUM_THREADS) {
        process.env.OMP_NUM_THREADS = "2";
      }
      this.initPromise = (async () => {
        const svc = new PaddleOcrService({ model: V6_SMALL_MODEL });
        await svc.initialize();
        this.service = svc;
      })();
    }
    await this.initPromise;
    return this.service!;
  }

  private async runRecognize(imageBytes: Uint8Array): Promise<{ tokens: OcrToken[]; rawText: string }> {
    const svc = await this.ensureInitialized();
    const res = await svc.recognize(toExactArrayBuffer(imageBytes));
    const tokens: OcrToken[] = [];
    for (const line of res.lines ?? []) {
      for (const item of line) {
        const text = (item.text ?? "").trim();
        if (!text) continue;
        tokens.push({
          text,
          box: item.box,
          confidence: item.confidence ?? 0,
        });
      }
    }
    return { tokens, rawText: res.text ?? "" };
  }

  private async extractLocked(crop: PreparedCrop): Promise<RawExtraction> {
    if (!crop.anchorDetected || !crop.anchorBox) {
      // No dark rounded box detected — inspect text but flag anchorAmbiguous so needs_review stays true
      // unless caller is explicitly checking fallback.
      return {
        set_code: "",
        card_number: "",
        confidence: 0,
        anchorAmbiguous: true,
      };
    }

    const anchor = crop.anchorBox;
    const { tokens } = await this.runRecognize(crop.imageBuffer);
    const anchorCenterY = verticalCenter(anchor);

    // Filter tokens roughly on the same horizontal reading baseline as the dark box.
    const sameRow = tokens.filter((t) => {
      const cy = verticalCenter(t.box);
      return Math.abs(cy - anchorCenterY) <= Math.max(anchor.height * 0.9, 24);
    });

    // 1. Identify set_code token overlapping the anchor dark box (ignore wide merged tokens that spill into card_number).
    const setCandidates = sameRow
      .filter((t) => horizontalOverlap(t.box, anchor) > Math.min(t.box.width, anchor.width) * 0.3)
      .filter((t) => t.box.x + t.box.width <= anchor.x + anchor.width * 1.45)
      .sort((a, b) => a.box.x - b.box.x);

    let setCode = "";
    let setConf = 0;
    for (const tok of setCandidates) {
      const cleaned = cleanSetCodeToken(tok.text);
      if (isValidSetCode(cleaned)) {
        setCode = cleaned;
        setConf = tok.confidence;
        break;
      }
    }

    // 2. Identify card_number strictly to the right of the anchor dark box.
    const rightTokens = sameRow
      .filter((t) => t.box.x >= anchor.x + anchor.width * 0.72)
      .filter((t) => horizontalOverlap(t.box, anchor) < anchor.width * 0.45)
      .sort((a, b) => a.box.x - b.box.x);

    let cardNumber = "";
    let numConf = 0;
    for (const tok of rightTokens) {
      const extracted = extractFractionOrEnergy(tok.text);
      if (extracted && isValidCardNumber(extracted)) {
        cardNumber = extracted;
        numConf = tok.confidence;
        break;
      }
    }

    // Fallback tight crop for set_code or card_number if full anchored OCR missed or had low confidence.
    const extractUpscaledSubcrop = async (
      left: number,
      top: number,
      width: number,
      height: number,
      minWidth: number,
      grayscale = false,
    ): Promise<Uint8Array> => {
      let pipeline = sharp(crop.imageBuffer).extract({ left, top, width, height });
      if (grayscale) {
        pipeline = pipeline.grayscale();
      }
      const subBuf = await pipeline
        .extend({ top: 32, bottom: 32, left: 32, right: 32, extendWith: "copy" })
        .png()
        .toBuffer();
      return new Bun.Image(subBuf)
        .resize(Math.max(width * 2, minWidth), undefined, { filter: "lanczos3" })
        .png()
        .bytes();
    };

    if (!setCode || setConf < CONFIDENCE_THRESHOLD) {
      const padX = Math.round(anchor.width * 0.06);
      const padY = Math.round(anchor.height * 0.14);
      const lx = Math.max(0, anchor.x - padX);
      const ly = Math.max(0, anchor.y - padY);
      const lw = Math.min(crop.width - lx, Math.round(anchor.width * 1.08) + padX * 2);
      const lh = Math.min(crop.height - ly, anchor.height + padY * 2);

      if (lw > 8 && lh > 8) {
        for (const useGrayscale of [false, true]) {
          const upscaled = await extractUpscaledSubcrop(lx, ly, lw, lh, 240, useGrayscale);
          const subRes = await this.runRecognize(upscaled);
          const subCode = cleanSetCodeToken(subRes.rawText);
          const subConf = subRes.tokens[0]?.confidence ?? 0;
          if (isValidSetCode(subCode) && subConf >= setConf) {
            setCode = subCode;
            setConf = subConf;
          }
          if (setCode && setConf >= CONFIDENCE_THRESHOLD) {
            break;
          }
        }
      }
    }

    if (!cardNumber || numConf < CONFIDENCE_THRESHOLD) {
      const rx = Math.max(0, Math.min(crop.width - 1, Math.round(anchor.x + anchor.width + 2)));
      const ry = Math.max(0, anchor.y - Math.round(anchor.height * 0.2));
      const rh = Math.max(1, Math.min(crop.height - ry, Math.round(anchor.height * 1.45)));

      // Try a tight width first (isolates short energy codes like "FIG" from "Illus."),
      // then a wider width (captures full fractions like "014/081 C").
      for (const widthMult of [1.15, 2.5]) {
        const rw = Math.max(1, Math.min(crop.width - rx, Math.round(anchor.width * widthMult)));
        if (rw <= 16 || rh <= 8) {
          continue;
        }
        const upscaled = await extractUpscaledSubcrop(rx, ry, rw, rh, 320, true);
        const subRes = await this.runRecognize(upscaled);
        for (const tok of subRes.tokens.sort((a, b) => a.box.x - b.box.x)) {
          const extracted = extractFractionOrEnergy(tok.text);
          if (extracted && isValidCardNumber(extracted) && tok.confidence >= numConf) {
            cardNumber = extracted;
            numConf = tok.confidence;
            break;
          }
        }
        if (cardNumber && numConf >= CONFIDENCE_THRESHOLD) {
          break;
        }
      }
    }

    const confidence = setCode && cardNumber ? Math.min(setConf, numConf) : 0;
    return {
      set_code: setCode,
      card_number: normalizeCardNumber(cardNumber),
      confidence,
      anchorAmbiguous: !setCode || !cardNumber,
    };
  }

  async init(): Promise<void> {
    await this.ensureInitialized();
  }

  async extract(crop: PreparedCrop): Promise<RawExtraction> {
    // ONNX Runtime inference session is not always safe under overlapping calls on one instance;
    // serialize OCR calls through the shared CPU session while image I/O/cropping runs concurrently.
    const next = this.serializeChain.then(() => this.extractLocked(crop));
    this.serializeChain = next.catch(() => undefined);
    return next;
  }

  async dispose(): Promise<void> {
    if (this.service) {
      await this.service.destroy();
      this.service = undefined;
      this.initPromise = undefined;
    }
  }
}

export class OpenAiCompatibleVlmEngine implements ExtractionEngine {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
  ) {}

  async extract(crop: PreparedCrop): Promise<RawExtraction> {
    const base64 = Buffer.from(crop.imageBuffer).toString("base64");
    const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const prompt = [
      "Read the Pokemon TCG card footer crop.",
      "Find the dark/black rounded set_code box anchor.",
      "Return strict JSON only:",
      '{"set_code":"...","card_number":"...","confidence":0.0,"anchor_found":true}',
      "Rules:",
      "- set_code: exact text inside the dark rounded box, preserving case, excluding any detached regulation letter like F.",
      "- card_number: value immediately to the right of the dark box in reading order; numerator only if fraction (e.g. 018/023 -> 018) or energy code (GRA, FIR, WAT, LIG, PSY, FIG, DAR, MET).",
      "- Ignore illustrator names, white left-box letters, and rarity tags.",
      "- Set anchor_found: false if there is no dark/black rounded set_code box.",
    ].join("\n");

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              {
                type: "image_url",
                image_url: { url: `data:image/png;base64,${base64}` },
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      throw new Error(`VLM API error: ${response.status} ${response.statusText}`);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = payload.choices?.[0]?.message?.content ?? "";
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return { set_code: "", card_number: "", confidence: 0, anchorAmbiguous: true };
    }

    const parsed = JSON.parse(jsonMatch[0]) as {
      set_code?: string;
      card_number?: string;
      confidence?: number;
      anchor_found?: boolean;
    };

    return {
      set_code: parsed.set_code ?? "",
      card_number: parsed.card_number ?? "",
      confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0,
      anchorAmbiguous: parsed.anchor_found === false,
    };
  }
}

export async function createDefaultExtractionEngine(): Promise<ExtractionEngine> {
  const forced = process.env.EXTRACTION_ENGINE?.toLowerCase();
  const baseUrl = process.env.VLM_API_BASE_URL ?? process.env.OPENAI_BASE_URL;
  const apiKey = process.env.VLM_API_KEY ?? process.env.OPENAI_API_KEY;
  const model = process.env.VLM_MODEL ?? process.env.OPENAI_MODEL;

  if (forced !== "local" && baseUrl && apiKey && model) {
    return new OpenAiCompatibleVlmEngine(baseUrl, apiKey, model);
  }

  return new LocalCpuOcrEngine();
}
