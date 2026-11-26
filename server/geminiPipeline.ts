import { GoogleGenAI, ThinkingLevel, Type, type GenerateContentResponse } from '@google/genai';
import type {
  ConfidenceLevel,
  DetectedPin,
  EditionTier,
  GroundingSource,
  IdentitySlots,
  PinValuation,
  ScrapperRisk,
  VerifyCandidateInput,
} from '../src/shared/contracts.ts';
import { buildCompositeCacheKey } from './pinCache.ts';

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
    return 'Gemini API rate or daily quota limit reached for this key. Wait a few seconds and tap Retry, or check your plan in Settings > Secrets.';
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

/**
 * Executes a Gemini generateContent request with jittered backoff retries on 429/503
 * and automatic failover to `gemini-3.1-flash-lite` on sustained demand or rate limits.
 */
async function generateWithResilience(
  buildRequest: (model: string, useFallback: boolean) => Parameters<GoogleGenAI['models']['generateContent']>[0]
): Promise<{ response: GenerateContentResponse; modelUsed: string }> {
  const ai = getAiClient();
  const attempts: Array<{ model: string; fallback: boolean; delayBeforeMs: number }> = [
    { model: 'gemini-4-hydrogen', fallback: false, delayBeforeMs: 0 },
    {
      model: 'gemini-4-hydrogen',
      fallback: false,
      delayBeforeMs: 750 + Math.floor(Math.random() * 350),
    },
    {
      model: 'gemini-3.1-flash-lite',
      fallback: true,
      delayBeforeMs: 1100 + Math.floor(Math.random() * 400),
    },
    {
      model: 'gemini-3.1-flash-lite',
      fallback: true,
      delayBeforeMs: 1600 + Math.floor(Math.random() * 450),
    },
  ];

  let lastErr: unknown;
  for (let i = 0; i < attempts.length; i++) {
    const { model, fallback, delayBeforeMs } = attempts[i];
    if (delayBeforeMs > 0) {
      await sleep(delayBeforeMs);
    }
    try {
      const response = await ai.models.generateContent(buildRequest(model, fallback));
      return { response, modelUsed: model };
    } catch (err) {
      lastErr = err;
      if (!isRetryableError(err) || i === attempts.length - 1) {
        throw new Error(formatFriendlyGeminiError(err));
      }
      console.warn(
        `[GeminiResilience] Attempt ${i + 1} (${model}) hit retryable error, failing over...`
      );
    }
  }

  throw new Error(formatFriendlyGeminiError(lastErr));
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

/**
 * STAGE 1: Cache-blind, high-recall localization and candidate triage.
 * Never receives any cached pin prices or history to eliminate overfitting bias.
 */
export async function triageBoardPhoto(
  photoId: string,
  imageBase64: string,
  mimeType: string
): Promise<{ pins: DetectedPin[]; elapsedMs: number; modelUsed: string }> {
  const start = Date.now();

  const prompt = [
    'Locate EVERY individual collectible lapel/enamel pin visible in this photo (cork board, lanyard, fabric cloth, or loose arrangement).',
    'For each pin:',
    '1. Output a tight bounding box [ymin, xmin, ymax, xmax] normalized 0-1000 around the pin itself (do not include surrounding cork, lanyard strap, or neighboring pins).',
    '2. Describe its 5 visual identity slots strictly from what is visible in the pixels: character, subject, seriesOrMaker (e.g. Loungefly, WDI, DSSH, Disney Parks, Hidden Mickey, Mystery Pack, or Unknown), editionTier, and distinctiveCue (shape, text, banner, mechanism, color accent).',
    '3. List any physical rarityCues observed from: le_text, limited_edition, pin_on_pin, hinged, spinner, slider, jumbo, loungefly, wdi_dec, dssh, cast_exclusive, 3d_sculpted, stained_glass.',
    '4. High-Recall Triage: Mark up to 6 pins with the highest plausible secondary-market value as triagePriority="candidate". Prioritize pins showing Limited Edition/Release markings, Loungefly/BoxLunch/WDI/DSSH/Fantasy crest styling, pin-on-pin/3D/spinner/hinged construction, jumbo size, villains, Haunted Mansion, Star Wars Galaxy Edge, Stitch, or detailed attraction/anniversary crests. Mark basic everyday open-edition or plain Hidden Mickey icons as triagePriority="common", unless they have special rarity cues.',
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
                triagePriority: {
                  type: Type.STRING,
                  description: 'Either candidate or common',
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
                'triagePriority',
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

  const rawPins = Array.isArray(parsed.pins) ? parsed.pins : [];
  const pins: DetectedPin[] = [];

  for (let i = 0; i < rawPins.length; i++) {
    const item = rawPins[i];
    const box2d = clampBox(item.box2d);
    if (!box2d) continue;

    const identitySlots = sanitizeSlots(item.identitySlots);
    const rarityCues = Array.isArray(item.rarityCues)
      ? item.rarityCues.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const priority =
      String(item.triagePriority || '').toLowerCase() === 'candidate'
        ? 'candidate'
        : 'common';

    pins.push({
      pinId: `${photoId}-pin-${i + 1}`,
      photoId,
      box2d,
      visualLabel: String(item.visualLabel || 'Collectible Pin').trim(),
      identitySlots,
      compositeKey: buildCompositeCacheKey(identitySlots),
      rarityCues,
      triagePriority: priority,
      triageReason: String(item.triageReason || '').trim(),
      verificationStatus: 'idle',
    });
  }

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
  const sources: GroundingSource[] = [];
  for (const chunk of chunks) {
    const uri = chunk?.web?.uri;
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    sources.push({
      title: chunk?.web?.title || 'Market Source',
      uri,
    });
    if (sources.length >= 6) break;
  }
  return sources;
}

function normalizePriceNumber(val: unknown, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

/**
 * STAGE 2 & DEEP RE-QUERY: High-resolution crop visual identification + live Google Search market pricing.
 */
export async function verifyPinCropWithGrounding(params: {
  cropBase64: string;
  mimeType: string;
  visualLabel?: string;
  identitySlots?: IdentitySlots;
  rarityCues?: string[];
  userHint?: string;
  isDeepRequery?: boolean;
}): Promise<{ valuation: PinValuation; updatedSlots: IdentitySlots }> {
  const isDeep = Boolean(params.isDeepRequery);

  const hintLines: string[] = [];
  if (params.userHint?.trim()) {
    hintLines.push(
      `USER CLUE / DOUBT CONTEXT: "${params.userHint.trim()}". Use this clue to check for specific edition markings, maker, or variant.`
    );
  } else if (!isDeep && params.visualLabel) {
    hintLines.push(
      `Initial visual triage guess: "${params.visualLabel}" (series hint: ${params.identitySlots?.seriesOrMaker || 'unknown'}). Verify carefully against the high-res pixels—correct it if inaccurate.`
    );
  }

  const prompt = [
    'You are an expert Disneyland collectible enamel pin appraiser.',
    'Analyze this zoomed pin crop carefully and use Google Search to look up REAL recent secondary-market sold/completed prices (eBay sold listings, Mercari sold, PinPics, Distradingpins4u, collector guides).',
    ...hintLines,
    'CRITICAL PRICING RULES:',
    '- Base prices on realistic SOLD / completed market comps, NOT inflated unsold asking prices.',
    '- Distinguish Limited Edition (LE), Limited Release (LR), Loungefly, WDI/DSSH, and Vintage pins from common Open Edition or Hidden Mickey pins.',
    '- If the pin looks like a non-Disney generic/custom enamel pin or common open-edition pin, price it conservatively ($3-$12).',
    '- Evaluate counterfeit ("scrapper") risk: Hidden Mickey / Cast Lanyard pins and older popular Park icons frequently have scrappers on Disneyland cast boards. If scrapperRisk is "elevated" or "high", provide 3 concise 5-second physical back/front inspection tips.',
    '- Set confidence="high" ONLY if you clearly identify the exact pin AND find consistent market comps. Otherwise use "medium" or "low".',
    '',
    'Respond ONLY with a single ```json code block matching this exact structure:',
    '```json',
    '{',
    '  "pinTitle": "Exact pin name",',
    '  "seriesOrEdition": "e.g. Disneyland Limited Release 2023 or Loungefly Mystery",',
    '  "identitySlots": {',
    '    "character": "main character or none",',
    '    "subject": "core design motif",',
    '    "seriesOrMaker": "specific maker or series",',
    '    "editionTier": "open | hidden_mickey | mystery | limited_release | limited_edition | cast_exclusive | unknown",',
    '    "distinctiveCue": "unique text, banner, year, or mechanism"',
    '  },',
    '  "estimatedLowUsd": 12,',
    '  "estimatedMedianUsd": 18,',
    '  "estimatedHighUsd": 25,',
    '  "confidence": "high | medium | low",',
    '  "scrapperRisk": "low | elevated | high",',
    '  "scrapperCheckTips": ["Tip 1", "Tip 2", "Tip 3"],',
    '  "pricingSummary": "1-2 concise sentences summarizing recent sold comps and why this tier applies."',
    '}',
    '```',
  ].join('\n');

  const { response } = await generateWithResilience((model, useFallback) => ({
    model,
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: params.mimeType || 'image/jpeg',
            data: params.cropBase64,
          },
        },
        { text: prompt },
      ],
    },
    config: {
      ...(useFallback
        ? {}
        : {
            thinkingConfig: {
              thinkingLevel: isDeep ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW,
            },
          }),
      tools: [{ googleSearch: {} }],
    },
  }));

  const rawText = response.text ?? '';
  const parsed = extractJsonBlock(rawText);
  if (!parsed) {
    throw new Error('Could not parse live valuation response from Gemini.');
  }

  const sources = extractGroundingSources(response);
  const updatedSlots = sanitizeSlots(
    parsed.identitySlots || params.identitySlots
  );

  const low = normalizePriceNumber(parsed.estimatedLowUsd, 5);
  const median = normalizePriceNumber(parsed.estimatedMedianUsd, Math.max(low, 8));
  const high = normalizePriceNumber(parsed.estimatedHighUsd, Math.max(median, 12));

  const confRaw = String(parsed.confidence || 'medium').toLowerCase();
  const confidence: ConfidenceLevel =
    confRaw === 'high' || confRaw === 'medium' || confRaw === 'low'
      ? confRaw
      : 'medium';

  const riskRaw = String(parsed.scrapperRisk || 'low').toLowerCase();
  const scrapperRisk: ScrapperRisk =
    riskRaw === 'high' || riskRaw === 'elevated' || riskRaw === 'low'
      ? riskRaw
      : 'low';

  const scrapperCheckTips = Array.isArray(parsed.scrapperCheckTips)
    ? parsed.scrapperCheckTips.map((t) => String(t).trim()).filter(Boolean).slice(0, 3)
    : [];

  const nowIso = new Date().toISOString();
  const valuation: PinValuation = {
    compositeKey: buildCompositeCacheKey(updatedSlots),
    pinTitle: String(
      parsed.pinTitle || params.visualLabel || 'Collectible Pin'
    ).trim(),
    seriesOrEdition: String(
      parsed.seriesOrEdition || updatedSlots.seriesOrMaker || 'Unverified Series'
    ).trim(),
    estimatedLowUsd: Math.min(low, median),
    estimatedMedianUsd: median,
    estimatedHighUsd: Math.max(high, median),
    confidence,
    scrapperRisk,
    scrapperCheckTips,
    pricingSummary: String(
      parsed.pricingSummary ||
        'Estimated from live web market comparisons for similar collectible pins.'
    ).trim(),
    sources,
    verifiedAt: nowIso,
    ageDays: 0,
    isStaleOver30Days: false,
    fromCache: false,
  };

  return { valuation, updatedSlots };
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
