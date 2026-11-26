import { GoogleGenAI, ThinkingLevel, Type, type GenerateContentResponse } from '@google/genai';
import {
  clampEbayLookbackDays,
  normalizeChaserStatus,
  type ChaserStatus,
  type ConfidenceLevel,
  type DetectedPin,
  type EditionTier,
  type GroundingSource,
  type IdentitySlots,
  type PinValuation,
  type PricingMode,
  type ScrapperRisk,
  type VerifyCandidateInput,
} from '../src/shared/contracts.ts';
import { buildCompositeCacheKey } from './pinCache.ts';
import { resolveReferenceImage } from './referenceImage.ts';

let cachedClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please check your Settings > Secrets panel.'
    );
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

const VALID_EDITIONS = new Set<EditionTier>([
  'open',
  'hidden_mickey',
  'mystery',
  'limited_release',
  'limited_edition',
  'cast_exclusive',
  'unknown',
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getStatusAndMessage(err: unknown): {
  status?: number;
  codeText?: string;
  rawMessage: string;
} {
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const statusMatch = rawMessage.match(/"code"\s*:\s*(\d{3})/);
  const statusFromProp =
    err && typeof err === 'object' && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : undefined;
  const status = statusFromProp || (statusMatch ? Number(statusMatch[1]) : undefined);

  let codeText: string | undefined;
  if (rawMessage.includes('RESOURCE_EXHAUSTED') || status === 429) {
    codeText = 'RESOURCE_EXHAUSTED';
  } else if (rawMessage.includes('UNAVAILABLE') || status === 503) {
    codeText = 'UNAVAILABLE';
  } else if (rawMessage.includes('PERMISSION_DENIED') || status === 403) {
    codeText = 'PERMISSION_DENIED';
  }
  return { status, codeText, rawMessage };
}

function extractRetryDelayMs(rawMessage: string): number | null {
  const m1 = rawMessage.match(/retry\s+in\s+([\d.]+)s/i);
  if (m1) {
    const secs = Number(m1[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(8000, Math.max(800, Math.ceil(secs * 1000)));
    }
  }
  const m2 = rawMessage.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (m2) {
    const secs = Number(m2[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(8000, Math.max(800, Math.ceil(secs * 1000)));
    }
  }
  return null;
}

function isHardPlanQuotaError(err: unknown): boolean {
  const { status, codeText, rawMessage } = getStatusAndMessage(err);
  if (status !== 429 && codeText !== 'RESOURCE_EXHAUSTED') {
    return false;
  }
  if (extractRetryDelayMs(rawMessage) !== null) {
    return false;
  }
  return /exceeded your current quota|plan and billing/i.test(rawMessage);
}

function isQuotaError(err: unknown): boolean {
  const { status, codeText } = getStatusAndMessage(err);
  return status === 429 || codeText === 'RESOURCE_EXHAUSTED';
}

function isRetryableError(err: unknown): boolean {
  const { status, codeText, rawMessage } = getStatusAndMessage(err);
  if (status === 429 || status === 503 || status === 500 || status === 502 || status === 504) {
    return true;
  }
  if (codeText === 'RESOURCE_EXHAUSTED' || codeText === 'UNAVAILABLE') {
    return true;
  }
  return /ECONNRESET|ETIMEDOUT|fetch failed|high demand|rate limit/i.test(rawMessage);
}

export function formatFriendlyGeminiError(err: unknown): string {
  const { status, codeText, rawMessage } = getStatusAndMessage(err);
  if (codeText === 'RESOURCE_EXHAUSTED' || status === 429) {
    return 'Gemini API rate or daily quota reached on this preview key. Wait a minute and tap Retry / Verify Unpriced, or export the Gemini Canvas HTML from Thresholds to run on your own Gemini account.';
  }
  if (codeText === 'UNAVAILABLE' || status === 503) {
    return 'Gemini is experiencing a brief traffic spike right now. Your photo is kept—tap Retry Scan to try again.';
  }
  if (codeText === 'PERMISSION_DENIED' || status === 403) {
    return 'Gemini API access was denied. Check the configured key in Settings > Secrets.';
  }
  if (rawMessage.startsWith('{') || rawMessage.includes('"error":')) {
    return 'Temporary upstream error while contacting Gemini. Please tap Retry in a moment.';
  }
  return rawMessage || 'Unexpected error contacting Gemini.';
}

export class GeminiResilienceError extends Error {
  public readonly isQuota: boolean;
  constructor(message: string, isQuota: boolean) {
    super(message);
    this.isQuota = isQuota;
  }
}

export function isQuotaFailure(err: unknown): boolean {
  if (err instanceof GeminiResilienceError) return err.isQuota;
  return isQuotaError(err);
}

// Ordered strictly most capable to least capable (matching Gemini Canvas 1P order)
const SERVER_MODELS: Array<{ model: string; supportsThinkingLevel: boolean }> = [
  { model: 'gemini-4-hydrogen', supportsThinkingLevel: true },
  { model: 'gemini-2.5-flash', supportsThinkingLevel: false },
  { model: 'gemini-2.5-flash-preview-09-2025', supportsThinkingLevel: false },
  { model: 'gemini-3.1-flash-lite', supportsThinkingLevel: false },
  { model: 'gemini-2.5-flash-lite', supportsThinkingLevel: false },
];

let stickyServerModel: string | null = null;
const modelCooldownUntil = new Map<string, number>();
let searchGroundingCooldownUntil = 0;

function isModelCoolingDown(model: string): boolean {
  const until = modelCooldownUntil.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(model);
    return false;
  }
  return true;
}

/**
 * Executes a Gemini generateContent request across the full capability-ordered model ladder
 * (gemini-4-hydrogen -> gemini-2.5-flash -> gemini-2.5-flash-preview-09-2025 -> gemini-3.1-flash-lite -> gemini-2.5-flash-lite).
 * Tracks per-model cooldowns on hard quota exhaustion so subsequent pins skip exhausted models immediately.
 */
async function generateWithResilience(
  buildRequest: (
    model: string,
    useFallback: boolean
  ) => Parameters<GoogleGenAI['models']['generateContent']>[0]
): Promise<{ response: GenerateContentResponse; modelUsed: string }> {
  const ai = getAiClient();

  const orderedBase = stickyServerModel
    ? [
        ...SERVER_MODELS.filter((m) => m.model === stickyServerModel),
        ...SERVER_MODELS.filter((m) => m.model !== stickyServerModel),
      ]
    : SERVER_MODELS;

  const readyModels = orderedBase.filter((m) => !isModelCoolingDown(m.model));
  const candidateModels = readyModels.length > 0 ? readyModels : SERVER_MODELS;

  let lastErr: unknown;

  for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
    const { model, supportsThinkingLevel } = candidateModels[mIdx];
    const useFallback = !supportsThinkingLevel;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1) {
        const delayMs =
          extractRetryDelayMs(getStatusAndMessage(lastErr).rawMessage) ??
          900 + Math.floor(Math.random() * 350);
        await sleep(delayMs);
      }

      try {
        const response = await ai.models.generateContent(
          buildRequest(model, useFallback)
        );
        stickyServerModel = model;
        modelCooldownUntil.delete(model);
        return { response, modelUsed: model };
      } catch (err) {
        lastErr = err;
        const { status, codeText } = getStatusAndMessage(err);

        // Immediately skip to next model on 400/401/403/404 (unsupported model/config)
        if (status === 400 || status === 401 || status === 403 || status === 404) {
          modelCooldownUntil.set(model, Date.now() + 300_000);
          if (stickyServerModel === model) stickyServerModel = null;
          break;
        }

        // On hard plan/daily quota exhaustion (no retryDelay), cool down this model & move to next quota bucket immediately
        if (isHardPlanQuotaError(err)) {
          modelCooldownUntil.set(model, Date.now() + 60_000);
          if (stickyServerModel === model) stickyServerModel = null;
          console.info(
            `[GeminiResilience] ${model} quota exhausted (${codeText ?? status}); switching to next model.`
          );
          break;
        }

        // Transient 429 (RPM with retryDelay) or 503: retry once then fail over to next model
        if (isRetryableError(err)) {
          if (attempt === 1) {
            modelCooldownUntil.set(model, Date.now() + 20_000);
            if (stickyServerModel === model) stickyServerModel = null;
          }
          continue;
        }

        // Non-retryable error
        throw new GeminiResilienceError(
          formatFriendlyGeminiError(err),
          isQuotaError(err)
        );
      }
    }
  }

  throw new GeminiResilienceError(
    formatFriendlyGeminiError(lastErr),
    isQuotaError(lastErr)
  );
}

function clampBox(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((n) => Number(n));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const ymin = Math.max(0, Math.min(990, Math.round(nums[0])));
  const xmin = Math.max(0, Math.min(990, Math.round(nums[1])));
  const ymax = Math.max(ymin + 10, Math.min(1000, Math.round(nums[2])));
  const xmax = Math.max(xmin + 10, Math.min(1000, Math.round(nums[3])));
  return [ymin, xmin, ymax, xmax];
}

function projectBoxFromRegion(
  localBox: [number, number, number, number],
  regionBox: [number, number, number, number]
): [number, number, number, number] {
  const [ry1, rx1, ry2, rx2] = regionBox;
  const rH = Math.max(1, ry2 - ry1);
  const rW = Math.max(1, rx2 - rx1);
  const mapped = clampBox([
    ry1 + (localBox[0] / 1000) * rH,
    rx1 + (localBox[1] / 1000) * rW,
    ry1 + (localBox[2] / 1000) * rH,
    rx1 + (localBox[3] / 1000) * rW,
  ]);
  return mapped || localBox;
}

function boxIoU(
  a: [number, number, number, number],
  b: [number, number, number, number]
): number {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y2 - y1) * Math.max(0, x2 - x1);
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / (areaA + areaB - inter);
}

function sanitizeSlots(raw: unknown): IdentitySlots {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    unknown
  >;
  const editionRaw = String(obj.editionTier || 'unknown').toLowerCase() as EditionTier;
  return {
    character: String(obj.character || 'Unknown').trim(),
    subject: String(obj.subject || 'Enamel Pin').trim(),
    seriesOrMaker: String(obj.seriesOrMaker || 'Unknown').trim(),
    editionTier: VALID_EDITIONS.has(editionRaw) ? editionRaw : 'unknown',
    distinctiveCue: String(obj.distinctiveCue || '').trim(),
  };
}

function normalizeScanPriority(raw: unknown, chaserStatus: ChaserStatus, fallbackCandidate: boolean): 1 | 2 | 3 {
  if (chaserStatus !== 'none') return 1;
  const n = Number(raw);
  if (n === 1) return 1;
  if (n === 2) return 2;
  if (n === 3) return 3;
  return fallbackCandidate ? 1 : 2;
}

/**
 * STAGE 1A: Fast board/lanyard region detection so Stage 1B can auto-crop out background clutter
 * (counters, hats, displays, park scenery) and see every pin at 2x-3x higher pixel density.
 */
export async function detectBoardRegion(
  imageBase64: string,
  mimeType: string
): Promise<{
  regionBox: [number, number, number, number] | null;
  elapsedMs: number;
  modelUsed: string;
}> {
  const start = Date.now();
  const prompt = [
    'Return ONE bounding box [ymin, xmin, ymax, xmax] normalized 0-1000 enclosing ALL collectible enamel/lapel pins visible in this photo (the entire pin board, cork board, lanyard, fabric holder, or tabletop spread of pins).',
    'Exclude unrelated surrounding background (shelves, merchandise hats, counters, floor, walls, people) while making sure NO pin near the edges or corners of the board is clipped.',
    'If pins span almost the entire photo already, return [0, 0, 1000, 1000]. If no pins are visible, return found=false.',
  ].join('\n');

  const { response, modelUsed } = await generateWithResilience((model, useFallback) => ({
    model,
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: imageBase64,
          },
        },
        { text: prompt },
      ],
    },
    config: {
      ...(useFallback ? {} : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          found: { type: Type.BOOLEAN },
          regionBox: {
            type: Type.ARRAY,
            items: { type: Type.INTEGER },
            description: '[ymin, xmin, ymax, xmax] normalized 0..1000 enclosing all pins',
          },
        },
        required: ['found', 'regionBox'],
      },
    },
  }));

  const text = (response.text ?? '{}').trim();
  try {
    const parsed = JSON.parse(text) as { found?: boolean; regionBox?: unknown };
    const box = parsed.found === false ? null : clampBox(parsed.regionBox);
    if (box) {
      const w = box[3] - box[1];
      const h = box[2] - box[0];
      // Reject degenerate tiny boxes (<10% width or height)
      if (w < 100 || h < 100) {
        return { regionBox: null, elapsedMs: Date.now() - start, modelUsed };
      }
    }
    return {
      regionBox: box,
      elapsedMs: Date.now() - start,
      modelUsed,
    };
  } catch {
    return {
      regionBox: null,
      elapsedMs: Date.now() - start,
      modelUsed,
    };
  }
}

/**
 * STAGE 1B: Cache-blind, high-recall ALL-PIN localization and priority ranking (no 6-pin cap).
 * Never receives any cached pin prices or history to eliminate overfitting bias.
 */
export async function triageBoardPhoto(
  photoId: string,
  imageBase64: string,
  mimeType: string,
  regionBox?: [number, number, number, number]
): Promise<{ pins: DetectedPin[]; elapsedMs: number; modelUsed: string }> {
  const start = Date.now();

  const prompt = [
    'Locate EVERY SINGLE individual collectible lapel/enamel pin visible in this image (cork board, cast board, lanyard, fabric cloth, or loose arrangement).',
    'Scan systematically ROW BY ROW from top-left to bottom-right so you do NOT miss any pin — including small pins, dark pins, corner/edge pins, pins on side flaps, or closely clustered pins.',
    'For EACH pin:',
    '1. Output a TIGHT bounding box [ymin, xmin, ymax, xmax] normalized 0-1000 around just that single pin (exclude neighboring pins and empty board space).',
    '2. Describe its 5 visual identity slots strictly from what is visible in the pixels: character, subject, seriesOrMaker (e.g. Loungefly, WDI, DSSH, Disney Parks, Hidden Mickey, Hidden Disney, Mystery Pack, or Unknown), editionTier, and distinctiveCue (shape, text, banner, mechanism, color accent, all-silver chaser finish).',
    '3. List any physical rarityCues observed from: le_text, limited_edition, pin_on_pin, hinged, spinner, slider, jumbo, loungefly, wdi_dec, dssh, cast_exclusive, 3d_sculpted, stained_glass, chaser, super_chaser.',
    '4. CHASER & SUPER CHASER DETECTION (CRITICAL): Set chaserStatus to "super_chaser", "chaser", or "none".',
    '   - "super_chaser": Official Disney Parks Hidden Disney / Hidden Mickey Super Chaser pins (e.g. wave finale Super Chasers such as Disneyland D / Ear Hat / Castle / Character Super Chasers, often distinct gold, iridescent, or ultra-rare series capstones).',
    '   - "chaser": Official Chaser variants (e.g. Hidden Mickey / Hidden Disney monochromatic silver/all-metal uncolored chasers, silver silhouette chasers, mystery box chasers, or pins marked Chaser).',
    '   - ALWAYS classify chasers and super chasers even if they look small or modestly priced.',
    '5. HIGH-RECALL PRIORITY RANKING (NO CAP — do NOT limit to 6 pins): Assign scanPriority (1, 2, or 3) to EVERY pin so all pins can be verified in best-first order:',
    '   - scanPriority=1: Highest potential value OR any Chaser/Super Chaser, Limited Edition/Release, Loungefly/BoxLunch/WDI/DSSH/Fantasy crest, pin-on-pin/3D/spinner/hinged/stained glass, jumbo, retro/anniversary, Haunted Mansion, villains, Stitch, Figment, Star Wars, or distinctive character showcase.',
    '   - scanPriority=2: Medium potential — mystery pack pins, Hidden Disney / Hidden Mickey colored pins, resort/attraction/snack/ear hat pins, or any pin whose exact edition cannot be ruled out from a board view.',
    '   - scanPriority=3: Plain generic open-edition icons, basic letters/symbols, or obvious mass-produced non-Disney starter pins.',
  ].join('\n');

  const { response, modelUsed } = await generateWithResilience((model, useFallback) => ({
    model,
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: mimeType || 'image/jpeg',
            data: imageBase64,
          },
        },
        { text: prompt },
      ],
    },
    config: {
      ...(useFallback ? {} : { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }),
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          pins: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                box2d: {
                  type: Type.ARRAY,
                  items: { type: Type.INTEGER },
                  description: '[ymin, xmin, ymax, xmax] normalized 0..1000',
                },
                visualLabel: {
                  type: Type.STRING,
                  description: 'Concise 2-5 word visual name for the pin.',
                },
                identitySlots: {
                  type: Type.OBJECT,
                  properties: {
                    character: { type: Type.STRING },
                    subject: { type: Type.STRING },
                    seriesOrMaker: { type: Type.STRING },
                    editionTier: { type: Type.STRING },
                    distinctiveCue: { type: Type.STRING },
                  },
                  required: [
                    'character',
                    'subject',
                    'seriesOrMaker',
                    'editionTier',
                    'distinctiveCue',
                  ],
                },
                rarityCues: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                chaserStatus: {
                  type: Type.STRING,
                  description: 'none, chaser, or super_chaser',
                },
                scanPriority: {
                  type: Type.INTEGER,
                  description: '1 (highest priority / chaser / LE / Loungefly), 2 (medium / mystery / Hidden Disney), or 3 (basic open-edition)',
                },
                triageReason: {
                  type: Type.STRING,
                },
              },
              required: [
                'box2d',
                'visualLabel',
                'identitySlots',
                'rarityCues',
                'chaserStatus',
                'scanPriority',
                'triageReason',
              ],
            },
          },
        },
        required: ['pins'],
      },
    },
  }));

  const text = (response.text ?? '{"pins":[]}').trim();
  let parsed: { pins?: Array<Record<string, unknown>> } = { pins: [] };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Stage 1 vision returned malformed JSON. Please retry the scan.');
  }

  const validRegion = regionBox ? clampBox(regionBox) : null;
  const rawPins = Array.isArray(parsed.pins) ? parsed.pins : [];
  const pins: DetectedPin[] = [];

  for (let i = 0; i < rawPins.length; i++) {
    const item = rawPins[i];
    const localBox = clampBox(item.box2d);
    if (!localBox) continue;

    const box2d = validRegion ? projectBoxFromRegion(localBox, validRegion) : localBox;
    // Deduplicate near-identical overlapping boxes
    if (pins.some((existing) => boxIoU(existing.box2d, box2d) > 0.72)) {
      continue;
    }

    const identitySlots = sanitizeSlots(item.identitySlots);
    const rarityCues = Array.isArray(item.rarityCues)
      ? item.rarityCues.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const visualLabel = String(item.visualLabel || 'Collectible Pin').trim();
    const chaserStatus = normalizeChaserStatus(
      item.chaserStatus,
      visualLabel,
      identitySlots.seriesOrMaker,
      identitySlots.distinctiveCue,
      rarityCues.join(' ')
    );
    if (chaserStatus !== 'none' && !rarityCues.includes(chaserStatus)) {
      rarityCues.push(chaserStatus);
    }

    const fallbackCand = String(item.triagePriority || '').toLowerCase() === 'candidate';
    const scanPriority = normalizeScanPriority(item.scanPriority, chaserStatus, fallbackCand);
    const priority = scanPriority === 1 || chaserStatus !== 'none' ? 'candidate' : 'common';

    pins.push({
      pinId: `${photoId}-pin-${pins.length + 1}`,
      photoId,
      box2d,
      visualLabel,
      identitySlots,
      compositeKey: buildCompositeCacheKey(identitySlots),
      rarityCues,
      chaserStatus,
      scanPriority,
      triagePriority: priority,
      triageReason: String(item.triageReason || '').trim(),
      verificationStatus: 'idle',
    });
  }

  // Sort best-first so Chasers/Super Chasers and Priority 1 pins stream results immediately
  const rankPin = (p: DetectedPin) => {
    if (p.chaserStatus === 'super_chaser') return 0;
    if (p.chaserStatus === 'chaser') return 1;
    return (p.scanPriority ?? 2) + 1;
  };
  pins.sort((a, b) => rankPin(a) - rankPin(b));

  return {
    pins,
    elapsedMs: Date.now() - start,
    modelUsed,
  };
}

function extractJsonBlock(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

function isMercariSource(uri: string, title?: string): boolean {
  return /mercari\.com|\bmercari\b/i.test(`${uri} ${title || ''}`);
}

function getLookbackDateRange(days: number): {
  lookbackDays: number;
  todayIso: string;
  cutoffIso: string;
} {
  const lookbackDays = clampEbayLookbackDays(days);
  const now = new Date();
  const cutoff = new Date(now.getTime() - lookbackDays * 86400000);
  return {
    lookbackDays,
    todayIso: now.toISOString().slice(0, 10),
    cutoffIso: cutoff.toISOString().slice(0, 10),
  };
}

function extractGroundingSources(response: unknown): GroundingSource[] {
  const r = response as {
    candidates?: Array<{
      groundingMetadata?: {
        groundingChunks?: Array<{
          web?: { uri?: string; title?: string };
        }>;
      };
    }>;
  };
  const chunks = r?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const ebaySources: GroundingSource[] = [];
  const otherSources: GroundingSource[] = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    const title = chunk?.web?.title || 'Market Source';
    if (!uri || seen.has(uri)) continue;
    // Never include Mercari as a pricing reference
    if (isMercariSource(uri, title)) continue;
    seen.add(uri);
    const entry = { title, uri };
    if (/ebay\./i.test(uri) || /\bebay\b/i.test(title)) {
      ebaySources.push(entry);
    } else {
      otherSources.push(entry);
    }
  }
  return [...ebaySources, ...otherSources].slice(0, 6);
}

function normalizePriceNumber(val: unknown, fallback: number): number {
  if (typeof val === 'string') {
    const cleaned = val.replace(/[^0-9.]/g, '');
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed) && parsed >= 0 && cleaned.length > 0) {
      return Math.round(parsed * 100) / 100;
    }
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

function buildValuationFromRecord(params: {
  parsed: Record<string, unknown>;
  fallbackLabel?: string;
  fallbackSlots?: IdentitySlots;
  fallbackChaserStatus?: ChaserStatus;
  sources: GroundingSource[];
  pricingMode: PricingMode;
  ebayLookbackDays: number;
}): { valuation: PinValuation; updatedSlots: IdentitySlots } {
  const {
    parsed,
    fallbackLabel,
    fallbackSlots,
    fallbackChaserStatus,
    sources,
    pricingMode,
    ebayLookbackDays,
  } = params;
  const updatedSlots = sanitizeSlots(parsed.identitySlots || fallbackSlots);

  const low = normalizePriceNumber(parsed.estimatedLowUsd, 5);
  const median = normalizePriceNumber(parsed.estimatedMedianUsd, Math.max(low, 8));
  const high = normalizePriceNumber(parsed.estimatedHighUsd, Math.max(median, 12));

  const confRaw = String(parsed.confidence || 'medium').toLowerCase();
  let confidence: ConfidenceLevel =
    confRaw === 'high' || confRaw === 'medium' || confRaw === 'low'
      ? confRaw
      : 'medium';

  // Ungrounded vision-only appraisals cannot claim 'high' confidence or enter the shared market cache
  if (pricingMode === 'vision_estimate' && confidence === 'high') {
    confidence = 'medium';
  }

  const riskRaw = String(parsed.scrapperRisk || 'low').toLowerCase();
  const scrapperRisk: ScrapperRisk =
    riskRaw === 'high' || riskRaw === 'elevated' || riskRaw === 'low'
      ? riskRaw
      : 'low';

  const scrapperCheckTips = Array.isArray(parsed.scrapperCheckTips)
    ? parsed.scrapperCheckTips.map((t) => String(t).trim()).filter(Boolean).slice(0, 3)
    : [];

  const pinTitle = String(parsed.pinTitle || fallbackLabel || 'Collectible Pin').trim();
  const seriesOrEdition = String(
    parsed.seriesOrEdition || updatedSlots.seriesOrMaker || 'Unverified Series'
  ).trim();

  const chaserFromModel = normalizeChaserStatus(
    parsed.chaserStatus,
    pinTitle,
    seriesOrEdition,
    updatedSlots.seriesOrMaker,
    updatedSlots.distinctiveCue
  );
  const chaserStatus: ChaserStatus =
    chaserFromModel !== 'none'
      ? chaserFromModel
      : fallbackChaserStatus && fallbackChaserStatus !== 'none'
        ? fallbackChaserStatus
        : 'none';

  const nowIso = new Date().toISOString();
  const summaryBase = String(
    parsed.pricingSummary ||
      `Estimated from eBay sold sales over the last ${ebayLookbackDays} days.`
  ).trim();

  const valuation: PinValuation = {
    compositeKey: buildCompositeCacheKey(updatedSlots),
    pinTitle,
    seriesOrEdition,
    chaserStatus,
    ebayLookbackDays,
    estimatedLowUsd: Math.min(low, median),
    estimatedMedianUsd: median,
    estimatedHighUsd: Math.max(high, median),
    confidence,
    scrapperRisk,
    scrapperCheckTips,
    pricingSummary: summaryBase,
    pricingMode,
    sources,
    verifiedAt: nowIso,
    ageDays: 0,
    isStaleOver30Days: false,
    fromCache: false,
  };

  return { valuation, updatedSlots };
}

const SINGLE_VALUATION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    pinTitle: { type: Type.STRING },
    seriesOrEdition: { type: Type.STRING },
    chaserStatus: {
      type: Type.STRING,
      description: 'none, chaser, or super_chaser',
    },
    identitySlots: {
      type: Type.OBJECT,
      properties: {
        character: { type: Type.STRING },
        subject: { type: Type.STRING },
        seriesOrMaker: { type: Type.STRING },
        editionTier: { type: Type.STRING },
        distinctiveCue: { type: Type.STRING },
      },
      required: [
        'character',
        'subject',
        'seriesOrMaker',
        'editionTier',
        'distinctiveCue',
      ],
    },
    estimatedLowUsd: { type: Type.NUMBER },
    estimatedMedianUsd: { type: Type.NUMBER },
    estimatedHighUsd: { type: Type.NUMBER },
    confidence: { type: Type.STRING },
    scrapperRisk: { type: Type.STRING },
    scrapperCheckTips: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    pricingSummary: { type: Type.STRING },
    ebaySearchQuery: { type: Type.STRING },
  },
  required: [
    'pinTitle',
    'seriesOrEdition',
    'chaserStatus',
    'identitySlots',
    'estimatedLowUsd',
    'estimatedMedianUsd',
    'estimatedHighUsd',
    'confidence',
    'scrapperRisk',
    'scrapperCheckTips',
    'pricingSummary',
  ],
};

/**
 * STAGE 2 & DEEP RE-QUERY: High-resolution crop visual identification + live eBay sold Google Search pricing
 * + real reference listing image resolution for side-by-side visual comparison.
 */
export async function verifyPinCropWithGrounding(params: {
  cropBase64: string;
  mimeType: string;
  visualLabel?: string;
  rejectedTitle?: string;
  identitySlots?: IdentitySlots;
  rarityCues?: string[];
  chaserStatus?: ChaserStatus;
  userHint?: string;
  isDeepRequery?: boolean;
  ebayLookbackDays?: number;
}): Promise<{ valuation: PinValuation; updatedSlots: IdentitySlots }> {
  const isDeep = Boolean(params.isDeepRequery);
  const { lookbackDays, todayIso, cutoffIso } = getLookbackDateRange(
    params.ebayLookbackDays ?? 90
  );

  const hintLines: string[] = [];
  if (isDeep) {
    const rejected = (params.rejectedTitle || params.visualLabel || '').trim();
    hintLines.push(
      'BLIND VISUAL RE-IDENTIFICATION REQUIRED:',
      rejected
        ? `- The user REJECTED or doubted the previous identification ("${rejected}"). DO NOT reuse or anchor on "${rejected}" unless every tiny visual detail in this high-res crop strictly proves it.`
        : '- Perform a completely fresh visual identification from scratch.',
      '- FIRST, examine EVERY fine detail in this high-resolution crop: look closely inside ears, eyes, face, chest, hands, feet, small icons/hearts/apples/characters, borders, colors, and any printed text or logos.',
      '- THEN search Google/eBay/PinPics using those exact observed visual details to find the TRUE pin before estimating eBay sold value.'
    );
    if (params.userHint?.trim()) {
      hintLines.push(`- USER CLUE: "${params.userHint.trim()}". Prioritize this clue alongside the pixels.`);
    }
  } else {
    hintLines.push(
      'INDEPENDENT HIGH-RES CROP INSPECTION:',
      '- Inspect EVERY small visual detail in this zoomed crop from scratch (faces/artwork inside ears, motifs on chest/feet, exact colors, logos, text) BEFORE searching eBay/PinPics.',
      '- Do NOT blindly trust the rough board-level scan—override it whenever the close-up pixels show different artwork or a different series.'
    );
    if (params.userHint?.trim()) {
      hintLines.push(`- USER CLUE: "${params.userHint.trim()}".`);
    }
  }

  const buildPrompt = (withSearch: boolean) =>
    [
      'You are an expert Disneyland collectible enamel pin appraiser.',
      withSearch
        ? `Analyze this high-resolution zoomed pin crop carefully and use Google Search to identify the exact pin and look up REAL eBay completed/sold listings from the last ${lookbackDays} days (${cutoffIso} to ${todayIso}).`
        : `Analyze this high-resolution zoomed pin crop carefully from the pixels and estimate a realistic conservative eBay sold price range (as if looking at the last ${lookbackDays} days of eBay completed sales) based on Disney pin collector tiers (Open Edition / Hidden Mickey vs Loungefly / Mystery vs Limited Release / Limited Edition / WDI / DSSH).`,
      ...hintLines,
      'CRITICAL PRICING, REFERENCE IMAGE & CHASER RULES:',
      `- PRICING SOURCE: Use ONLY eBay completed/sold sales from the last ${lookbackDays} days (${cutoffIso} through ${todayIso}). DO NOT use Mercari, Mercari listings, or Mercari prices under any circumstances. Ignore inflated unsold Buy It Now asking prices.`,
      '- You may use PinPics or Disney pin databases strictly to confirm exact pin identity/series/chaser status, never Mercari for pricing.',
      '- CHASER / SUPER CHASER IDENTIFICATION: Set chaserStatus="super_chaser" if this is an official Disney Parks Hidden Disney / Hidden Mickey Super Chaser (e.g. wave finale Super Chaser), "chaser" if it is a Chaser variant (e.g. monochromatic silver/all-metal Hidden Mickey / Hidden Disney chaser or mystery set chaser), or "none" otherwise. ALWAYS identify chasers and super chasers even if their recent eBay sold value is low.',
      '- Distinguish Limited Edition (LE), Limited Release (LR), Loungefly, WDI/DSSH, and Vintage pins from common Open Edition or Hidden Mickey pins.',
      '- If the pin looks like a non-Disney generic/custom enamel pin or common open-edition pin, price it conservatively ($3-$12).',
      '- Evaluate counterfeit ("scrapper") risk: Hidden Mickey / Cast Lanyard pins and older popular Park icons frequently have scrappers on Disneyland cast boards. If scrapperRisk is "elevated" or "high", provide 3 concise 5-second physical back/front inspection tips.',
      withSearch
        ? `- Set confidence="high" ONLY if you clearly identify the exact pin matching EVERY visual detail AND find consistent eBay sold comps within the last ${lookbackDays} days. Otherwise use "medium" or "low".`
        : '- Since live web search is unavailable for this request, set confidence="medium" (or "low" if uncertain) and note in pricingSummary that this is a visual collector estimate.',
      '',
      ...(withSearch
        ? [
            'Respond ONLY with a single ```json code block matching this exact structure:',
            '```json',
            '{',
            '  "pinTitle": "Exact pin name",',
            '  "seriesOrEdition": "e.g. Hidden Disney 2025 Super Chaser or Vinylmation Park 2",',
            '  "chaserStatus": "none | chaser | super_chaser",',
            '  "identitySlots": {',
            '    "character": "main character or none",',
            '    "subject": "core design motif",',
            '    "seriesOrMaker": "specific maker or series",',
            '    "editionTier": "open | hidden_mickey | mystery | limited_release | limited_edition | cast_exclusive | unknown",',
            '    "distinctiveCue": "unique micro-details seen in the pixels (ear artwork, emblems, colors, text)"',
            '  },',
            '  "estimatedLowUsd": 12,',
            '  "estimatedMedianUsd": 18,',
            '  "estimatedHighUsd": 25,',
            '  "confidence": "high | medium | low",',
            '  "scrapperRisk": "low | elevated | high",',
            '  "scrapperCheckTips": ["Tip 1", "Tip 2", "Tip 3"],',
            `  "pricingSummary": "1-2 concise sentences summarizing eBay sold comps from the last ${lookbackDays} days and why this match/tier applies.",`,
            '  "referenceImageUrl": "Direct https:// image URL of the matched pin from the eBay or PinPics listing if observed in search results, otherwise empty string (NEVER guess or invent a URL)",',
            '  "referencePageUrl": "Direct https:// URL of the primary eBay sold listing or PinPics page used to match/price this pin, otherwise empty string",',
            '  "ebaySearchQuery": "Concise 4-8 word eBay search query for this exact pin"',
            '}',
            '```',
          ]
        : ['Return strict JSON matching the provided schema.']),
    ].join('\n');

  let response: GenerateContentResponse;
  let pricingMode: PricingMode = 'live_search';
  const skipSearchForCooldown =
    !isDeep && Date.now() < searchGroundingCooldownUntil;

  const runVisionFallback = async () => {
    const res = await generateWithResilience((model, useFallback) => ({
      model,
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: params.mimeType || 'image/jpeg',
              data: params.cropBase64,
            },
          },
          { text: buildPrompt(false) },
        ],
      },
      config: {
        ...(useFallback
          ? {}
          : {
              thinkingConfig: {
                thinkingLevel: isDeep ? ThinkingLevel.HIGH : ThinkingLevel.MEDIUM,
              },
            }),
        responseMimeType: 'application/json',
        responseSchema: SINGLE_VALUATION_SCHEMA,
      },
    }));
    return res.response;
  };

  if (skipSearchForCooldown) {
    pricingMode = 'vision_estimate';
    response = await runVisionFallback();
  } else {
    try {
      const res = await generateWithResilience((model, useFallback) => ({
        model,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: params.mimeType || 'image/jpeg',
                data: params.cropBase64,
              },
            },
            { text: buildPrompt(true) },
          ],
        },
        config: {
          ...(useFallback
            ? {}
            : {
                thinkingConfig: {
                  thinkingLevel: isDeep ? ThinkingLevel.HIGH : ThinkingLevel.MEDIUM,
                },
              }),
          tools: [{ googleSearch: {} }],
        },
      }));
      response = res.response;
    } catch (err) {
      if (err instanceof GeminiResilienceError && err.isQuota) {
        searchGroundingCooldownUntil = Date.now() + 60_000;
        console.info(
          '[verifyPinCropWithGrounding] Google Search grounding reached quota; switching to Vision Appraisal mode for 60s.'
        );
        pricingMode = 'vision_estimate';
        response = await runVisionFallback();
      } else {
        throw err;
      }
    }
  }

  const rawText = response.text ?? '';
  const parsed =
    pricingMode === 'vision_estimate'
      ? (() => {
          try {
            return JSON.parse(rawText.trim()) as Record<string, unknown>;
          } catch {
            return extractJsonBlock(rawText);
          }
        })()
      : extractJsonBlock(rawText);

  if (!parsed) {
    throw new Error('Could not parse valuation response from Gemini.');
  }

  const sources =
    pricingMode === 'live_search' ? extractGroundingSources(response) : [];

  const built = buildValuationFromRecord({
    parsed,
    // On deep re-query, never fall back to the rejected label or stale chaser guess
    fallbackLabel: isDeep ? undefined : params.visualLabel,
    fallbackSlots: isDeep ? undefined : params.identitySlots,
    fallbackChaserStatus: isDeep ? 'none' : params.chaserStatus,
    sources,
    pricingMode,
    ebayLookbackDays: lookbackDays,
  });

  const resolvedImg = await resolveReferenceImage({
    pinTitle: built.valuation.pinTitle,
    seriesOrEdition: built.valuation.seriesOrEdition,
    modelImageUrl: typeof parsed.referenceImageUrl === 'string' ? parsed.referenceImageUrl : undefined,
    modelPageUrl: typeof parsed.referencePageUrl === 'string' ? parsed.referencePageUrl : undefined,
    ebaySearchQuery: typeof parsed.ebaySearchQuery === 'string' ? parsed.ebaySearchQuery : undefined,
    sources,
  });

  built.valuation.referenceImageUrl = resolvedImg.referenceImageUrl;
  built.valuation.referenceImageSourceUrl = resolvedImg.referenceImageSourceUrl;
  built.valuation.referenceImageSourceTitle = resolvedImg.referenceImageSourceTitle;
  built.valuation.ebaySearchUrl = resolvedImg.ebaySearchUrl;

  return built;
}

/**
 * STAGE 2 BATCHED VERIFICATION: Verifies up to 3 candidate pin crops in a single Gemini request,
 * cutting RPM and Google Search grounding quota usage by 3x while preserving crop-level inspection.
 * Automatically falls back to Gemini Vision Appraisal mode if Google Search grounding quota is 429-exhausted.
 */
export async function verifyPinBatchWithGrounding(
  candidates: VerifyCandidateInput[],
  ebayLookbackDays = 90
): Promise<Map<string, { valuation: PinValuation; updatedSlots: IdentitySlots }>> {
  const results = new Map<
    string,
    { valuation: PinValuation; updatedSlots: IdentitySlots }
  >();
  if (candidates.length === 0) return results;

  const { lookbackDays, todayIso, cutoffIso } = getLookbackDateRange(ebayLookbackDays);

  if (candidates.length === 1) {
    const c = candidates[0];
    const single = await verifyPinCropWithGrounding({
      cropBase64: c.cropBase64,
      mimeType: c.mimeType || 'image/jpeg',
      visualLabel: c.visualLabel,
      identitySlots: c.identitySlots,
      rarityCues: c.rarityCues,
      chaserStatus: c.chaserStatus,
      isDeepRequery: false,
      ebayLookbackDays: lookbackDays,
    });
    results.set(c.pinId, single);
    return results;
  }

  const buildParts = (withSearch: boolean) => {
    const parts: Array<
      { text: string } | { inlineData: { mimeType: string; data: string } }
    > = [];

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      parts.push({
        text: `PIN #${i + 1} (pinId="${c.pinId}"): Inspect this high-resolution zoomed crop independently from scratch (look closely at tiny artwork inside ears, face, emblems, feet, colors, and text; do NOT blindly accept coarse board guesses). Observed physical cues=[${(c.rarityCues || []).join(', ')}].`,
      });
      parts.push({
        inlineData: {
          mimeType: c.mimeType || 'image/jpeg',
          data: c.cropBase64,
        },
      });
    }

    parts.push({
      text: [
        `You are an expert Disneyland collectible enamel pin appraiser evaluating these ${candidates.length} high-resolution zoomed pin crops.`,
        withSearch
          ? `For each crop, examine every micro-detail in the pixels first, then use Google Search to verify exact pin identity and check REAL eBay completed/sold sales from the last ${lookbackDays} days (${cutoffIso} to ${todayIso}).`
          : `Estimate a realistic conservative eBay sold price range (last ${lookbackDays} days) for each pin from its high-res pixels and Disney collector edition cues.`,
        'RULES:',
        `- PRICING SOURCE: Use ONLY eBay completed/sold listings from the last ${lookbackDays} days (${cutoffIso} to ${todayIso}). NEVER use Mercari for pricing. Ignore inflated unsold asking prices.`,
        '- CHASER / SUPER CHASER: Explicitly set chaserStatus="super_chaser" (Hidden Disney/Mickey Super Chaser), "chaser" (silver/monochromatic Hidden Mickey/Disney chaser or mystery chaser), or "none" for every pin, even if sold prices are modest or below $15.',
        '- Return one entry per pinId in the `valuations` array.',
        '- Evaluate scrapper risk ("low", "elevated", or "high") and provide up to 3 short inspection tips when elevated/high.',
        withSearch
          ? `- Set confidence="high" ONLY when the exact pin matching every visual detail and consistent eBay sold comps from the last ${lookbackDays} days are verified.`
          : '- Live web search is unavailable on this key; set confidence="medium" or "low" and note in pricingSummary that this is a visual estimate.',
        ...(withSearch
          ? [
              '',
              'Respond ONLY with a single ```json code block:',
              '```json',
              '{',
              '  "valuations": [',
              '    {',
              '      "pinId": "exact pinId from above",',
              '      "pinTitle": "Exact pin name",',
              '      "seriesOrEdition": "Series / Edition / Year",',
              '      "chaserStatus": "none | chaser | super_chaser",',
              '      "identitySlots": {"character":"","subject":"","seriesOrMaker":"","editionTier":"open|hidden_mickey|mystery|limited_release|limited_edition|cast_exclusive|unknown","distinctiveCue":""},',
              '      "estimatedLowUsd": 10,',
              '      "estimatedMedianUsd": 15,',
              '      "estimatedHighUsd": 22,',
              '      "confidence": "high | medium | low",',
              '      "scrapperRisk": "low | elevated | high",',
              '      "scrapperCheckTips": ["Tip 1", "Tip 2"],',
              `      "pricingSummary": "1 concise sentence on eBay last-${lookbackDays}d sold comps and chaser/tier status.",`,
              '      "referenceImageUrl": "Direct https:// image URL of the matched pin from eBay or PinPics if observed, else empty string",',
              '      "referencePageUrl": "Direct https:// URL of the eBay sold listing or PinPics page used, else empty string",',
              '      "ebaySearchQuery": "Concise 4-8 word eBay search query for this exact pin"',
              '    }',
              '  ]',
              '}',
              '```',
            ]
          : ['Return strict JSON matching the provided schema.']),
      ].join('\n'),
    });

    return parts;
  };

  let response: GenerateContentResponse;
  let pricingMode: PricingMode = 'live_search';

  try {
    const res = await generateWithResilience((model, useFallback) => ({
      model,
      contents: { parts: buildParts(true) },
      config: {
        ...(useFallback
          ? {}
          : { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }),
        tools: [{ googleSearch: {} }],
      },
    }));
    response = res.response;
  } catch (err) {
    if (err instanceof GeminiResilienceError && err.isQuota) {
      console.warn(
        '[verifyPinBatchWithGrounding] Google Search grounding hit 429 quota; falling back to batched Gemini Vision Appraisal mode.'
      );
      pricingMode = 'vision_estimate';
      const res = await generateWithResilience((model, useFallback) => ({
        model,
        contents: { parts: buildParts(false) },
        config: {
          ...(useFallback
            ? {}
            : { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } }),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              valuations: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    pinId: { type: Type.STRING },
                    ...SINGLE_VALUATION_SCHEMA.properties,
                  },
                  required: ['pinId', ...SINGLE_VALUATION_SCHEMA.required],
                },
              },
            },
            required: ['valuations'],
          },
        },
      }));
      response = res.response;
    } else {
      throw err;
    }
  }

  const rawText = response.text ?? '';
  const parsed =
    pricingMode === 'vision_estimate'
      ? (() => {
          try {
            return JSON.parse(rawText.trim()) as Record<string, unknown>;
          } catch {
            return extractJsonBlock(rawText);
          }
        })()
      : extractJsonBlock(rawText);

  const items = Array.isArray(parsed?.valuations)
    ? (parsed.valuations as Array<Record<string, unknown>>)
    : [];
  const batchSources =
    pricingMode === 'live_search' ? extractGroundingSources(response) : [];

  const candById = new Map(candidates.map((c) => [c.pinId, c]));
  const builtEntries: Array<{
    pinId: string;
    rec: Record<string, unknown>;
    built: { valuation: PinValuation; updatedSlots: IdentitySlots };
  }> = [];

  for (let i = 0; i < items.length; i++) {
    const rec = items[i];
    const matchedId = String(rec.pinId || '').trim();
    const cand = candById.get(matchedId) || candidates[i];
    if (!cand || builtEntries.some((b) => b.pinId === cand.pinId)) continue;

    builtEntries.push({
      pinId: cand.pinId,
      rec,
      built: buildValuationFromRecord({
        parsed: rec,
        fallbackLabel: cand.visualLabel,
        fallbackSlots: cand.identitySlots,
        fallbackChaserStatus: cand.chaserStatus,
        sources: batchSources,
        pricingMode,
        ebayLookbackDays: lookbackDays,
      }),
    });
  }

  // Resolve real reference comparison photos in parallel for every pin in the batch
  await Promise.all(
    builtEntries.map(async ({ pinId, rec, built }) => {
      const resolvedImg = await resolveReferenceImage({
        pinTitle: built.valuation.pinTitle,
        seriesOrEdition: built.valuation.seriesOrEdition,
        modelImageUrl:
          typeof rec.referenceImageUrl === 'string' ? rec.referenceImageUrl : undefined,
        modelPageUrl:
          typeof rec.referencePageUrl === 'string' ? rec.referencePageUrl : undefined,
        ebaySearchQuery:
          typeof rec.ebaySearchQuery === 'string' ? rec.ebaySearchQuery : undefined,
        sources: batchSources,
      });
      built.valuation.referenceImageUrl = resolvedImg.referenceImageUrl;
      built.valuation.referenceImageSourceUrl = resolvedImg.referenceImageSourceUrl;
      built.valuation.referenceImageSourceTitle = resolvedImg.referenceImageSourceTitle;
      built.valuation.ebaySearchUrl = resolvedImg.ebaySearchUrl;
      results.set(pinId, built);
    })
  );

  return results;
}

export async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit = 2
): Promise<void> {
  let nextIdx = 0;
  async function worker(workerIndex: number) {
    if (workerIndex > 0) {
      await sleep(220 * workerIndex);
    }
    while (nextIdx < tasks.length) {
      const idx = nextIdx++;
      await tasks[idx]();
      if (nextIdx < tasks.length) {
        await sleep(180);
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, (_, idx) =>
    worker(idx)
  );
  await Promise.all(workers);
}

export type CandidateStreamInput = VerifyCandidateInput;
