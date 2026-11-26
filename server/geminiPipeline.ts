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
import {
  resolveReferenceImage,
  type GroundingImageCandidate,
} from './referenceImage.ts';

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
let imageSearchToolSupported = true;

function isModelCoolingDown(model: string): boolean {
  const until = modelCooldownUntil.get(model);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(model);
    return false;
  }
  return true;
}

function buildGoogleSearchTool(useImageSearch: boolean) {
  return useImageSearch
    ? [{ googleSearch: { searchTypes: { imageSearch: {}, webSearch: {} } } }]
    : [{ googleSearch: {} }];
}

/**
 * Executes a Gemini generateContent request across the full capability-ordered model ladder
 * (gemini-4-hydrogen -> gemini-2.5-flash -> gemini-2.5-flash-preview-09-2025 -> gemini-3.1-flash-lite -> gemini-2.5-flash-lite).
 * Tracks per-model cooldowns on hard quota exhaustion and gracefully falls back from imageSearch searchTypes on HTTP 400.
 */
async function generateWithResilience(
  buildRequest: (
    model: string,
    useFallback: boolean,
    useImageSearch: boolean
  ) => Parameters<GoogleGenAI['models']['generateContent']>[0],
  options: { usesImageSearch?: boolean } = {}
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
          750 + Math.floor(Math.random() * 250);
        await sleep(delayMs);
      }

      const tryImgSearch =
        Boolean(options.usesImageSearch) && !useFallback && imageSearchToolSupported;

      try {
        const response = await ai.models.generateContent(
          buildRequest(model, useFallback, tryImgSearch)
        );
        stickyServerModel = model;
        modelCooldownUntil.delete(model);
        return { response, modelUsed: model };
      } catch (err) {
        lastErr = err;
        const { status, codeText } = getStatusAndMessage(err);

        // If Google Image Search searchTypes triggered HTTP 400 on this endpoint, immediately retry SAME model with plain googleSearch
        if (status === 400 && tryImgSearch) {
          imageSearchToolSupported = false;
          try {
            const retryRes = await ai.models.generateContent(
              buildRequest(model, useFallback, false)
            );
            stickyServerModel = model;
            modelCooldownUntil.delete(model);
            return { response: retryRes, modelUsed: model };
          } catch (retryErr) {
            lastErr = retryErr;
          }
        }

        const retryInfo = getStatusAndMessage(lastErr);

        // Immediately skip to next model on 400/401/403/404 (unsupported model/config)
        if (
          retryInfo.status === 400 ||
          retryInfo.status === 401 ||
          retryInfo.status === 403 ||
          retryInfo.status === 404
        ) {
          modelCooldownUntil.set(model, Date.now() + 300_000);
          if (stickyServerModel === model) stickyServerModel = null;
          break;
        }

        // On hard plan/daily quota exhaustion (no retryDelay), cool down this model & move to next quota bucket immediately
        if (isHardPlanQuotaError(lastErr)) {
          modelCooldownUntil.set(model, Date.now() + 60_000);
          if (stickyServerModel === model) stickyServerModel = null;
          console.info(
            `[GeminiResilience] ${model} quota exhausted (${codeText ?? retryInfo.status}); switching to next model.`
          );
          break;
        }

        // Transient 429 (RPM with retryDelay) or 503: retry once then fail over to next model
        if (isRetryableError(lastErr)) {
          if (attempt === 1) {
            modelCooldownUntil.set(model, Date.now() + 20_000);
            if (stickyServerModel === model) stickyServerModel = null;
          }
          continue;
        }

        // Non-retryable error
        throw new GeminiResilienceError(
          formatFriendlyGeminiError(lastErr),
          isQuotaError(lastErr)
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
    'Locate EVERY SINGLE individual collectible enamel/lapel pin visible in this image (cork board, cast board, lanyard, fabric display, or loose spread).',
    'Scan ROW BY ROW from top-left to bottom-right without missing small, dark, edge, or clustered pins.',
    'Keep every text field ULTRA-CONCISE (1-3 words per slot, 2-4 words for triageReason) for fast response:',
    '1. box2d: TIGHT [ymin, xmin, ymax, xmax] (0-1000) around just that single pin.',
    '2. identitySlots (1-3 words each): character, subject, seriesOrMaker, editionTier (open|hidden_mickey|mystery|limited_release|limited_edition|cast_exclusive|unknown), distinctiveCue.',
    '3. rarityCues: zero or more tags from [le_text, limited_edition, pin_on_pin, hinged, spinner, slider, jumbo, loungefly, wdi_dec, dssh, cast_exclusive, 3d_sculpted, stained_glass, chaser, super_chaser].',
    '4. chaserStatus: "super_chaser" (Hidden Disney/Mickey wave finale Super Chaser), "chaser" (silver/monochromatic Hidden Mickey/Disney or mystery chaser), or "none". Always detect chasers even if low-priced.',
    '5. scanPriority (NO 6-pin cap — rank every pin): 1=Chaser/Super Chaser/LE/LR/Loungefly/WDI/DSSH/3D/hinged/spinner/jumbo/villains/Stitch/Figment/Haunted Mansion/Star Wars; 2=mystery/Hidden Disney/snack/ear hat/uncertain; 3=plain open-edition/generic.',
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

/* [EBAY_DISABLED] Keeping lookback date helper intact for easy re-enabling later:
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
*/

function extractGroundingSources(response: unknown): GroundingSource[] {
  const r = response as {
    candidates?: Array<{
      groundingMetadata?: {
        groundingChunks?: Array<{
          web?: { uri?: string; title?: string };
          image?: { imageUri?: string; sourceUri?: string; title?: string; domain?: string };
        }>;
      };
    }>;
  };
  const chunks = r?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const sources: GroundingSource[] = [];
  /* [EBAY_DISABLED] eBay-first source bucketing commented out while using Google Image Search:
  const ebaySources: GroundingSource[] = [];
  const otherSources: GroundingSource[] = [];
  */
  for (const chunk of chunks) {
    const uri = chunk?.image?.sourceUri || chunk?.web?.uri;
    const title = chunk?.image?.title || chunk?.image?.domain || chunk?.web?.title || 'Google Image Match';
    if (!uri || seen.has(uri)) continue;
    // Never include Mercari as a pricing or visual reference
    if (isMercariSource(uri, title)) continue;
    seen.add(uri);
    sources.push({ title, uri });
    /* [EBAY_DISABLED]
    const entry = { title, uri };
    if (/ebay\./i.test(uri) || /\bebay\b/i.test(title)) {
      ebaySources.push(entry);
    } else {
      otherSources.push(entry);
    }
    */
  }
  return sources.slice(0, 6);
}

function extractGroundingImages(response: unknown): GroundingImageCandidate[] {
  const r = response as {
    candidates?: Array<{
      groundingMetadata?: {
        groundingChunks?: Array<{
          image?: {
            imageUri?: string;
            sourceUri?: string;
            title?: string;
            domain?: string;
          };
        }>;
      };
    }>;
  };
  const chunks = r?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const images: GroundingImageCandidate[] = [];
  for (const chunk of chunks) {
    const img = chunk?.image;
    const imageUri = img?.imageUri?.trim();
    if (!imageUri || seen.has(imageUri)) continue;
    if (isMercariSource(`${imageUri} ${img?.sourceUri || ''} ${img?.domain || ''}`, img?.title)) {
      continue;
    }
    seen.add(imageUri);
    images.push({
      imageUri,
      sourceUri: img?.sourceUri,
      title: img?.title,
      domain: img?.domain,
    });
  }
  return images;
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
      // [EBAY_DISABLED] `Estimated from eBay sold sales over the last ${ebayLookbackDays} days.`
      'Estimated from Google Image Search visual matches (Mercari excluded).'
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
 * STAGE 2 & DEEP RE-QUERY: High-resolution crop visual identification + Google Image Search pricing
 * (Mercari strictly excluded; eBay-specific lookup prompts commented out intact for later re-enabling).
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
  const lookbackDays = clampEbayLookbackDays(params.ebayLookbackDays ?? 90);
  /* [EBAY_DISABLED]
  const { lookbackDays, todayIso, cutoffIso } = getLookbackDateRange(
    params.ebayLookbackDays ?? 90
  );
  */

  const hintLines: string[] = [];
  if (isDeep) {
    const rejected = (params.rejectedTitle || params.visualLabel || '').trim();
    hintLines.push(
      'BLIND VISUAL RE-IDENTIFICATION REQUIRED:',
      rejected
        ? `- The user REJECTED the previous match ("${rejected}"). DO NOT reuse "${rejected}" unless every pixel detail strictly proves it.`
        : '- Perform a completely fresh visual identification from scratch.',
      '- Inspect tiny artwork inside ears, face, chest, hands, feet, emblems, colors, and text, then run Google Image Search to match the true pin.'
    );
    if (params.userHint?.trim()) {
      hintLines.push(`- USER CLUE: "${params.userHint.trim()}". Prioritize this clue alongside the pixels.`);
    }
  } else {
    hintLines.push(
      'INDEPENDENT HIGH-RES CROP INSPECTION:',
      '- Inspect micro-details in this zoomed crop (ear art, chest/feet motifs, colors, text) BEFORE running Google Image Search. Override coarse board guesses whenever pixels differ.'
    );
    if (params.userHint?.trim()) {
      hintLines.push(`- USER CLUE: "${params.userHint.trim()}".`);
    }
  }

  const buildPrompt = (withSearch: boolean) =>
    [
      'You are an expert Disneyland collectible enamel pin appraiser.',
      withSearch
        ? 'Analyze this high-resolution zoomed pin crop and use Google Image Search (and web search) to visually match the exact pin and determine its collector identity and realistic USD market value range.'
        : 'Analyze this high-resolution zoomed pin crop from the pixels and estimate a realistic conservative USD market value range based on Disney pin collector tiers.',
      /* [EBAY_DISABLED] Original eBay sold-listing prompt lines preserved intact:
      withSearch
        ? `Analyze this high-resolution zoomed pin crop carefully and use Google Search to identify the exact pin and look up REAL eBay completed/sold listings from the last ${lookbackDays} days (${cutoffIso} to ${todayIso}).`
        : `Analyze this high-resolution zoomed pin crop carefully from the pixels and estimate a realistic conservative eBay sold price range (as if looking at the last ${lookbackDays} days of eBay completed sales) based on Disney pin collector tiers (Open Edition / Hidden Mickey vs Loungefly / Mystery vs Limited Release / Limited Edition / WDI / DSSH).`,
      `- PRICING SOURCE: Use ONLY eBay completed/sold sales from the last ${lookbackDays} days (${cutoffIso} through ${todayIso}). DO NOT use Mercari, Mercari listings, or Mercari prices under any circumstances. Ignore inflated unsold Buy It Now asking prices.`,
      */
      ...hintLines,
      'CRITICAL RULES:',
      '- PRICING SOURCE (NO MERCARI): Use Google Image Search visual matches and collector/marketplace pricing (PinPics, WorthPoint, Disney Pin Forum, Poshmark, Whatnot, collector stores, etc.). STRICTLY NEVER use Mercari (mercari.com), Mercari prices, or Mercari images under any circumstances. Exclude Mercari results completely and ignore inflated outlier asking prices.',
      '- CHASER / SUPER CHASER: Set chaserStatus="super_chaser" (Hidden Disney/Mickey wave finale Super Chaser), "chaser" (monochromatic silver/all-metal Hidden Mickey/Disney chaser or mystery chaser), or "none" even if market value is low.',
      '- Price common Open Edition / generic / non-Disney enamel pins conservatively ($3-$12).',
      '- Set scrapperRisk ("low"|"elevated"|"high"). Return scrapperCheckTips=[] when "low", or up to 3 brief tips when "elevated"/"high".',
      withSearch
        ? '- Set confidence="high" ONLY when the Google Image Search visual match confirms the exact pin and consistent non-Mercari pricing; otherwise "medium" or "low".'
        : '- Live web search is unavailable; set confidence="medium" or "low" and note this is a visual estimate.',
      '',
      ...(withSearch
        ? [
            'Respond ONLY with one concise ```json code block:',
            '```json',
            '{',
            '  "pinTitle": "Exact pin name",',
            '  "seriesOrEdition": "Series / Edition / Year",',
            '  "chaserStatus": "none | chaser | super_chaser",',
            '  "identitySlots": {"character":"","subject":"","seriesOrMaker":"","editionTier":"open|hidden_mickey|mystery|limited_release|limited_edition|cast_exclusive|unknown","distinctiveCue":"key pixel details"},',
            '  "estimatedLowUsd": 12,',
            '  "estimatedMedianUsd": 18,',
            '  "estimatedHighUsd": 25,',
            '  "confidence": "high | medium | low",',
            '  "scrapperRisk": "low | elevated | high",',
            '  "scrapperCheckTips": [],',
            '  "pricingSummary": "1 concise sentence on Google Image Search visual match and non-Mercari market value.",',
            '  "referenceImageUrl": "Direct non-Mercari https:// image URL of the matched pin if observed in Google Image Search, else empty string (NEVER invent a URL)",',
            '  "referencePageUrl": "Direct non-Mercari https:// source page URL if observed, else empty string",',
            '  "ebaySearchQuery": "Concise 4-7 word search query for this exact pin"',
            '}',
            '```',
          ]
        : ['Return strict JSON matching the provided schema.']),
    ].join('\n');

  let response: GenerateContentResponse;
  let pricingMode: PricingMode = 'live_search';
  const skipSearchForCooldown =
    !isDeep && Date.now() < searchGroundingCooldownUntil;
  const stage2Thinking = isDeep ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW;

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
                thinkingLevel: stage2Thinking,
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
      const res = await generateWithResilience(
        (model, useFallback, useImageSearch) => ({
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
                    thinkingLevel: stage2Thinking,
                  },
                }),
            tools: buildGoogleSearchTool(useImageSearch),
          },
        }),
        { usesImageSearch: true }
      );
      response = res.response;
    } catch (err) {
      if (err instanceof GeminiResilienceError && err.isQuota) {
        searchGroundingCooldownUntil = Date.now() + 60_000;
        console.info(
          '[verifyPinCropWithGrounding] Google Image Search grounding reached quota; switching to Vision Appraisal mode for 60s.'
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
  const groundingImages =
    pricingMode === 'live_search' ? extractGroundingImages(response) : [];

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
    groundingImages,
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

  const lookbackDays = clampEbayLookbackDays(ebayLookbackDays);
  /* [EBAY_DISABLED]
  const { lookbackDays, todayIso, cutoffIso } = getLookbackDateRange(ebayLookbackDays);
  */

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
        text: `PIN #${i + 1} (pinId="${c.pinId}"): Inspect micro-details in this zoomed crop independently (ear art, emblems, feet, colors, text). Observed cues=[${(c.rarityCues || []).join(', ')}].`,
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
          ? 'For each crop, examine micro-details first, then use Google Image Search to visually match the exact pin and estimate realistic USD market value (Mercari strictly excluded).'
          : 'Estimate a realistic conservative USD market value range for each pin from its pixels and collector edition cues.',
        /* [EBAY_DISABLED]
        withSearch
          ? `For each crop, examine every micro-detail in the pixels first, then use Google Search to verify exact pin identity and check REAL eBay completed/sold sales from the last ${lookbackDays} days (${cutoffIso} to ${todayIso}).`
          : `Estimate a realistic conservative eBay sold price range (last ${lookbackDays} days) for each pin from its high-res pixels and Disney collector edition cues.`,
        `- PRICING SOURCE: Use ONLY eBay completed/sold listings from the last ${lookbackDays} days (${cutoffIso} to ${todayIso}). NEVER use Mercari for pricing. Ignore inflated unsold asking prices.`,
        */
        'RULES:',
        '- PRICING SOURCE (NO MERCARI): Use Google Image Search matches and non-Mercari collector/marketplace data. NEVER use Mercari (mercari.com) for pricing or images.',
        '- CHASER / SUPER CHASER: Explicitly set chaserStatus="super_chaser", "chaser", or "none" for every pin, even if market value is modest or below $15.',
        '- Return one entry per pinId in the `valuations` array.',
        '- Set scrapperRisk ("low"|"elevated"|"high"); return scrapperCheckTips=[] when "low".',
        withSearch
          ? '- Set confidence="high" ONLY when the exact visual match and consistent non-Mercari pricing are verified.'
          : '- Live web search is unavailable; set confidence="medium" or "low" and note this is a visual estimate.',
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
              '      "scrapperCheckTips": [],',
              '      "pricingSummary": "1 concise sentence on Google Image Search match and non-Mercari market value.",',
              '      "referenceImageUrl": "Direct non-Mercari https:// image URL if observed, else empty string",',
              '      "referencePageUrl": "Direct non-Mercari https:// source page URL if observed, else empty string",',
              '      "ebaySearchQuery": "Concise 4-7 word search query for this exact pin"',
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
    const res = await generateWithResilience(
      (model, useFallback, useImageSearch) => ({
        model,
        contents: { parts: buildParts(true) },
        config: {
          ...(useFallback
            ? {}
            : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
          tools: buildGoogleSearchTool(useImageSearch),
        },
      }),
      { usesImageSearch: true }
    );
    response = res.response;
  } catch (err) {
    if (err instanceof GeminiResilienceError && err.isQuota) {
      console.warn(
        '[verifyPinBatchWithGrounding] Google Image Search grounding hit 429 quota; falling back to batched Gemini Vision Appraisal mode.'
      );
      pricingMode = 'vision_estimate';
      const res = await generateWithResilience((model, useFallback) => ({
        model,
        contents: { parts: buildParts(false) },
        config: {
          ...(useFallback
            ? {}
            : { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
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
  const batchImages =
    pricingMode === 'live_search' ? extractGroundingImages(response) : [];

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
        groundingImages: batchImages,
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
      await sleep(100 * workerIndex);
    }
    while (nextIdx < tasks.length) {
      const idx = nextIdx++;
      await tasks[idx]();
      if (nextIdx < tasks.length) {
        await sleep(80);
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, (_, idx) =>
    worker(idx)
  );
  await Promise.all(workers);
}

export type CandidateStreamInput = VerifyCandidateInput;
