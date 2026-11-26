import fs from 'fs';
import path from 'path';
import {
  clampEbayLookbackDays,
  type CacheStatsResponse,
  type ChaserStatus,
  type IdentitySlots,
  type PinValuation,
} from '../src/shared/contracts.ts';

const CACHE_DIR = path.resolve(process.cwd(), 'data');
const CACHE_FILE = path.join(CACHE_DIR, 'pin-price-cache.json');
const MAX_CACHE_ENTRIES = 2000;
const STALE_THRESHOLD_DAYS = 30;
const CACHE_SCHEMA_VERSION = 4; // v4: Google Image Search valuation (Mercari excluded; eBay lookups commented out)
const MS_PER_DAY = 1000 * 60 * 60 * 24;

const GENERIC_PHRASES = new Set([
  'unknown',
  'none',
  'n/a',
  'na',
  'disney',
  'disney pin',
  'enamel pin',
  'disney enamel pin',
  'lapel pin',
  'collectible pin',
  'mickey',
  'mickey mouse',
  'minnie',
  'minnie mouse',
  'stitch',
  'princess',
  'villain',
  'star wars',
  'marvel',
  'pixar',
  'castle',
  'character',
  'generic',
  'unidentified',
  'standard',
  'pin',
]);

const HIGH_VALUE_RARITY_CUES = new Set([
  'le_text',
  'limited_edition',
  'pin_on_pin',
  'hinged',
  'spinner',
  'slider',
  'jumbo',
  'loungefly',
  'wdi_dec',
  'dssh',
  'cast_exclusive',
  '3d_sculpted',
  'stained_glass',
  'chaser',
  'super_chaser',
]);

interface CachedRecord {
  schemaVersion: number;
  compositeKey: string;
  pinTitle: string;
  seriesOrEdition: string;
  chaserStatus: ChaserStatus;
  ebayLookbackDays: number;
  estimatedLowUsd: number;
  estimatedMedianUsd: number;
  estimatedHighUsd: number;
  confidence: 'high';
  scrapperRisk: 'low' | 'elevated' | 'high';
  scrapperCheckTips: string[];
  pricingSummary: string;
  sources: Array<{ title: string; uri: string }>;
  referenceImageUrl?: string;
  referenceImageSourceUrl?: string;
  referenceImageSourceTitle?: string;
  ebaySearchUrl?: string;
  verifiedAt: string;
  lastAccessedAt: string;
}

export interface CacheLookupOptions {
  forceRefresh?: boolean;
  autoRefreshOver30Days?: boolean;
  ebayLookbackDays?: number;
}

export type CacheLookupResult =
  | {
      hit: true;
      valuation: PinValuation;
    }
  | {
      hit: false;
      bypassReason?: string;
    };

function normalizeToken(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isMeaningfulToken(token: string): boolean {
  if (!token || token.length < 2) return false;
  return !GENERIC_PHRASES.has(token);
}

/**
 * Builds a strict 5-slot composite cache key.
 * Returns `null` if the description is too generic or missing required edition/series specificity,
 * ensuring generic labels can NEVER overfit unrelated pins.
 */
export function buildCompositeCacheKey(slots: IdentitySlots): string | null {
  const character = normalizeToken(slots.character);
  const subject = normalizeToken(slots.subject);
  const seriesOrMaker = normalizeToken(slots.seriesOrMaker);
  const editionTier = normalizeToken(slots.editionTier || 'unknown');
  const distinctiveCue = normalizeToken(slots.distinctiveCue);

  // Must have a meaningful series/maker OR meaningful distinctive cue + edition tier
  const hasSpecificSeries = isMeaningfulToken(seriesOrMaker);
  const hasSpecificSubject = isMeaningfulToken(subject);
  const hasSpecificCue = isMeaningfulToken(distinctiveCue);
  const hasKnownCharacter =
    character.length >= 2 &&
    character !== 'unknown' &&
    character !== 'none' &&
    character !== 'na';

  const specificCount = [
    hasKnownCharacter,
    hasSpecificSubject,
    hasSpecificSeries,
    hasSpecificCue,
  ].filter(Boolean).length;

  if (specificCount < 3) {
    return null;
  }

  // Require at least seriesOrMaker or distinctiveCue to be non-generic
  if (!hasSpecificSeries && !hasSpecificCue) {
    return null;
  }

  const key = [
    character || 'none',
    subject || 'none',
    seriesOrMaker || 'none',
    editionTier || 'unknown',
    distinctiveCue || 'none',
  ].join('|');

  if (GENERIC_PHRASES.has(key.replace(/\|/g, ' ').trim())) {
    return null;
  }

  return key;
}

export function computeAgeDays(verifiedAtIso: string, nowMs = Date.now()): number {
  const ts = Date.parse(verifiedAtIso);
  if (Number.isNaN(ts)) return 999;
  return Math.max(0, Math.floor((nowMs - ts) / MS_PER_DAY));
}

class PinPriceCache {
  private entries = new Map<string, CachedRecord>();
  private writeTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(CACHE_FILE)) {
        return;
      }
      const raw = fs.readFileSync(CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, CachedRecord>;
      if (parsed && typeof parsed === 'object') {
        for (const [key, rec] of Object.entries(parsed)) {
          if (
            rec &&
            rec.schemaVersion === CACHE_SCHEMA_VERSION &&
            typeof rec.compositeKey === 'string' &&
            rec.confidence === 'high' &&
            Array.isArray(rec.sources) &&
            rec.sources.length > 0 &&
            typeof rec.verifiedAt === 'string'
          ) {
            this.entries.set(key, rec);
          }
        }
      }
    } catch (err) {
      console.warn('[PinCache] Could not load disk cache, starting empty:', err);
    }
  }

  private schedulePersist(): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
    }
    this.writeTimer = setTimeout(() => {
      this.persistNow();
    }, 250);
  }

  private persistNow(): void {
    try {
      if (!fs.existsSync(CACHE_DIR)) {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
      }
      const obj: Record<string, CachedRecord> = {};
      for (const [k, v] of this.entries.entries()) {
        obj[k] = v;
      }
      const tmpPath = `${CACHE_FILE}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf-8');
      fs.renameSync(tmpPath, CACHE_FILE);
    } catch (err) {
      console.error('[PinCache] Failed to persist cache:', err);
    }
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= MAX_CACHE_ENTRIES) return;
    const sorted = Array.from(this.entries.entries()).sort((a, b) =>
      a[1].lastAccessedAt.localeCompare(b[1].lastAccessedAt)
    );
    const excess = this.entries.size - MAX_CACHE_ENTRIES;
    for (let i = 0; i < excess; i++) {
      this.entries.delete(sorted[i][0]);
    }
  }

  public lookupValuation(
    slots: IdentitySlots,
    rarityCues: string[],
    options: CacheLookupOptions = {}
  ): CacheLookupResult {
    const key = buildCompositeCacheKey(slots);
    if (!key) {
      return { hit: false, bypassReason: 'unspecific_key' };
    }

    const lookbackDays = clampEbayLookbackDays(options.ebayLookbackDays);
    // [EBAY_DISABLED] const cacheKey = `${key}|ebay_${lookbackDays}d`;
    const cacheKey = `${key}|gimg_v1`;
    const record = this.entries.get(cacheKey);
    if (!record || record.schemaVersion !== CACHE_SCHEMA_VERSION) {
      return { hit: false };
    }

    const ageDays = computeAgeDays(record.verifiedAt);
    const isStaleOver30Days = ageDays > STALE_THRESHOLD_DAYS;

    if (options.forceRefresh) {
      return { hit: false, bypassReason: 'forced_refresh' };
    }

    if (options.autoRefreshOver30Days && isStaleOver30Days) {
      return { hit: false, bypassReason: 'auto_refresh_stale_30d' };
    }

    // Anti-overfitting guardrail: if Stage 1 sees high-value physical rarity cues,
    // never allow a cached low-value (<$15) non-chaser record to suppress live Stage 2 verification.
    const hasRarityCue = rarityCues.some((cue) =>
      HIGH_VALUE_RARITY_CUES.has(normalizeToken(cue).replace(/\s+/g, '_'))
    );
    if (hasRarityCue && record.estimatedMedianUsd < 15 && record.chaserStatus === 'none') {
      return { hit: false, bypassReason: 'rarity_cue_conflict' };
    }

    record.lastAccessedAt = new Date().toISOString();
    // Refresh Map insertion order for LRU
    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, record);

    return {
      hit: true,
      valuation: {
        compositeKey: record.compositeKey,
        pinTitle: record.pinTitle,
        seriesOrEdition: record.seriesOrEdition,
        chaserStatus: record.chaserStatus || 'none',
        ebayLookbackDays: record.ebayLookbackDays || lookbackDays,
        estimatedLowUsd: record.estimatedLowUsd,
        estimatedMedianUsd: record.estimatedMedianUsd,
        estimatedHighUsd: record.estimatedHighUsd,
        confidence: record.confidence,
        scrapperRisk: record.scrapperRisk,
        scrapperCheckTips: record.scrapperCheckTips,
        pricingSummary: record.pricingSummary,
        pricingMode: 'live_search',
        sources: record.sources,
        referenceImageUrl: record.referenceImageUrl,
        referenceImageSourceUrl: record.referenceImageSourceUrl,
        referenceImageSourceTitle: record.referenceImageSourceTitle,
        ebaySearchUrl: record.ebaySearchUrl,
        verifiedAt: record.verifiedAt,
        ageDays,
        isStaleOver30Days,
        fromCache: true,
      },
    };
  }

  public saveValuation(
    slots: IdentitySlots,
    valuation: PinValuation
  ): PinValuation {
    const baseKey = buildCompositeCacheKey(slots);
    const lookbackDays = clampEbayLookbackDays(valuation.ebayLookbackDays);
    // [EBAY_DISABLED] const cacheKey = baseKey ? `${baseKey}|ebay_${lookbackDays}d` : null;
    const cacheKey = baseKey ? `${baseKey}|gimg_v1` : null;
    const normalizedValuation: PinValuation = {
      ...valuation,
      compositeKey: cacheKey,
      ebayLookbackDays: lookbackDays,
      chaserStatus: valuation.chaserStatus || 'none',
      ageDays: 0,
      isStaleOver30Days: false,
    };

    // High-confidence write gate: never pollute shared cache with low/medium confidence or ungrounded guesses
    if (
      !cacheKey ||
      valuation.confidence !== 'high' ||
      valuation.pricingMode === 'vision_estimate' ||
      !Array.isArray(valuation.sources) ||
      valuation.sources.length === 0 ||
      valuation.estimatedMedianUsd <= 0
    ) {
      return normalizedValuation;
    }

    const nowIso = valuation.verifiedAt || new Date().toISOString();
    const record: CachedRecord = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      compositeKey: cacheKey,
      pinTitle: valuation.pinTitle,
      seriesOrEdition: valuation.seriesOrEdition,
      chaserStatus: valuation.chaserStatus || 'none',
      ebayLookbackDays: lookbackDays,
      estimatedLowUsd: valuation.estimatedLowUsd,
      estimatedMedianUsd: valuation.estimatedMedianUsd,
      estimatedHighUsd: valuation.estimatedHighUsd,
      confidence: 'high',
      scrapperRisk: valuation.scrapperRisk,
      scrapperCheckTips: valuation.scrapperCheckTips,
      pricingSummary: valuation.pricingSummary,
      sources: valuation.sources,
      referenceImageUrl: valuation.referenceImageUrl,
      referenceImageSourceUrl: valuation.referenceImageSourceUrl,
      referenceImageSourceTitle: valuation.referenceImageSourceTitle,
      ebaySearchUrl: valuation.ebaySearchUrl,
      verifiedAt: nowIso,
      lastAccessedAt: nowIso,
    };

    this.entries.delete(cacheKey);
    this.entries.set(cacheKey, record);
    this.evictIfNeeded();
    this.schedulePersist();

    return normalizedValuation;
  }

  public invalidateKey(compositeKey: string): boolean {
    const deleted = this.entries.delete(compositeKey);
    if (deleted) {
      this.schedulePersist();
    }
    return deleted;
  }

  public getStats(): CacheStatsResponse {
    const nowMs = Date.now();
    let staleOver30DaysCount = 0;
    for (const rec of this.entries.values()) {
      if (computeAgeDays(rec.verifiedAt, nowMs) > STALE_THRESHOLD_DAYS) {
        staleOver30DaysCount++;
      }
    }
    return {
      totalEntries: this.entries.size,
      staleOver30DaysCount,
      freshEntriesCount: this.entries.size - staleOver30DaysCount,
      maxEntries: MAX_CACHE_ENTRIES,
    };
  }
}

export const pinPriceCache = new PinPriceCache();
