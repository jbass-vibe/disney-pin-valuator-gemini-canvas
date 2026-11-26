export type EditionTier =
  | 'open'
  | 'hidden_mickey'
  | 'mystery'
  | 'limited_release'
  | 'limited_edition'
  | 'cast_exclusive'
  | 'unknown';

export type ConfidenceLevel = 'high' | 'medium' | 'low';
export type ScrapperRisk = 'low' | 'elevated' | 'high';
export type TriagePriority = 'candidate' | 'common';
export type ChaserStatus = 'none' | 'chaser' | 'super_chaser';
export type VerificationStatus =
  | 'idle'
  | 'cached'
  | 'verifying'
  | 'requerying'
  | 'verified'
  | 'error';

export type PinValueTier = 'grail' | 'good' | 'common' | 'unverified';

export interface IdentitySlots {
  character: string;
  subject: string;
  seriesOrMaker: string;
  editionTier: EditionTier;
  distinctiveCue: string;
}

export interface GroundingSource {
  title: string;
  uri: string;
}

export type PricingMode = 'live_search' | 'vision_estimate';

export interface PinValuation {
  compositeKey: string | null;
  pinTitle: string;
  seriesOrEdition: string;
  chaserStatus?: ChaserStatus;
  ebayLookbackDays?: number;
  estimatedLowUsd: number;
  estimatedMedianUsd: number;
  estimatedHighUsd: number;
  confidence: ConfidenceLevel;
  scrapperRisk: ScrapperRisk;
  scrapperCheckTips: string[];
  pricingSummary: string;
  pricingMode?: PricingMode;
  sources: GroundingSource[];
  referenceImageUrl?: string;
  referenceImageSourceUrl?: string;
  referenceImageSourceTitle?: string;
  ebaySearchUrl?: string;
  verifiedAt: string;
  ageDays: number;
  isStaleOver30Days: boolean;
  fromCache: boolean;
  cacheBypassReason?: string;
}

export interface DetectedPin {
  pinId: string;
  photoId: string;
  /** Normalized [ymin, xmin, ymax, xmax] on 0..1000 scale */
  box2d: [number, number, number, number];
  visualLabel: string;
  identitySlots: IdentitySlots;
  compositeKey: string | null;
  rarityCues: string[];
  chaserStatus?: ChaserStatus;
  scanPriority?: 1 | 2 | 3;
  triagePriority: TriagePriority;
  triageReason: string;
  cropDataUrl?: string;
  verificationStatus: VerificationStatus;
  valuation?: PinValuation;
  errorMessage?: string;
  traded?: boolean;
}

export interface ScannedPhoto {
  photoId: string;
  name: string;
  previewDataUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  triageStatus: 'pending' | 'scanning' | 'done' | 'error';
  triageElapsedMs?: number;
  triageError?: string;
  pins: DetectedPin[];
}

export interface ScanSummaryStats {
  totalPins: number;
  grailCount: number;
  goodCount: number;
  chaserCount?: number;
  cachedCount: number;
  staleCount: number;
  elapsedMs: number;
}

export interface ScanSession {
  id: string;
  createdAt: string;
  title: string;
  photos: ScannedPhoto[];
}

export interface UserSettings {
  goodMinUsd: number;
  grailMinUsd: number;
  ebayLookbackDays: number;
  verifyAllPins: boolean;
  showCommonMarkers: boolean;
  showScrapperBadges: boolean;
  autoRefreshOver30Days: boolean;
}

export const DEFAULT_USER_SETTINGS: UserSettings = {
  goodMinUsd: 15,
  grailMinUsd: 30,
  ebayLookbackDays: 90,
  verifyAllPins: true,
  showCommonMarkers: true,
  showScrapperBadges: true,
  autoRefreshOver30Days: false,
};

export function clampEbayLookbackDays(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_USER_SETTINGS.ebayLookbackDays;
  return Math.max(7, Math.min(365, Math.round(n)));
}

export interface BoardRegionRequest {
  photoId: string;
  imageBase64: string;
  mimeType: string;
}

export interface BoardRegionResponse {
  photoId: string;
  regionBox: [number, number, number, number] | null;
  elapsedMs: number;
}

export interface TriageRequest {
  photoId: string;
  imageBase64: string;
  mimeType: string;
  /** Optional normalized [ymin, xmin, ymax, xmax] (0..1000) of the cropped board region inside the full photo */
  regionBox?: [number, number, number, number];
}

export interface TriageResponse {
  photoId: string;
  pins: DetectedPin[];
  elapsedMs: number;
}

export interface VerifyCandidateInput {
  pinId: string;
  photoId: string;
  visualLabel: string;
  identitySlots: IdentitySlots;
  rarityCues: string[];
  chaserStatus?: ChaserStatus;
  scanPriority?: 1 | 2 | 3;
  cropBase64: string;
  mimeType: string;
  forceRefresh?: boolean;
}

export interface VerifyStreamRequest {
  candidates: VerifyCandidateInput[];
  autoRefreshOver30Days?: boolean;
  ebayLookbackDays?: number;
}

export interface RequeryRequest {
  pinId: string;
  photoId: string;
  cropBase64: string;
  mimeType: string;
  previousLabel?: string;
  previousCompositeKey?: string;
  userHint?: string;
  ebayLookbackDays?: number;
}

export interface RequeryResponse {
  pinId: string;
  photoId: string;
  valuation: PinValuation;
  elapsedMs: number;
}

export interface CacheStatsResponse {
  totalEntries: number;
  staleOver30DaysCount: number;
  freshEntriesCount: number;
  maxEntries: number;
}

export function normalizeChaserStatus(raw: unknown, ...hints: Array<string | undefined>): ChaserStatus {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .trim();
  if (cleaned === 'super_chaser' || cleaned === 'superchaser') {
    return 'super_chaser';
  }
  if (cleaned === 'chaser') {
    return 'chaser';
  }
  const combined = hints.filter(Boolean).join(' ').toLowerCase();
  if (/\bsuper[\s_-]*chaser\b/.test(combined)) {
    return 'super_chaser';
  }
  if (/\bchaser\b/.test(combined)) {
    return 'chaser';
  }
  return 'none';
}

export function getPinChaserStatus(pin: DetectedPin): ChaserStatus {
  const fromVal = normalizeChaserStatus(
    pin.valuation?.chaserStatus,
    pin.valuation?.pinTitle,
    pin.valuation?.seriesOrEdition
  );
  if (fromVal !== 'none') return fromVal;

  return normalizeChaserStatus(
    pin.chaserStatus,
    pin.visualLabel,
    pin.identitySlots?.seriesOrMaker,
    pin.identitySlots?.distinctiveCue,
    (pin.rarityCues || []).join(' ')
  );
}

export function computePinTier(
  pin: DetectedPin,
  settings: UserSettings
): PinValueTier {
  const val = pin.valuation;
  if (!val) {
    return 'unverified';
  }
  const median = val.estimatedMedianUsd;
  if (median >= settings.grailMinUsd) {
    return 'grail';
  }
  if (median >= settings.goodMinUsd) {
    return 'good';
  }
  return 'common';
}

export function isPinTradeTarget(
  pin: DetectedPin,
  settings: UserSettings
): boolean {
  const tier = computePinTier(pin, settings);
  if (tier === 'grail' || tier === 'good') return true;
  return getPinChaserStatus(pin) !== 'none';
}

