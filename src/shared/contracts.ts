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
  estimatedLowUsd: number;
  estimatedMedianUsd: number;
  estimatedHighUsd: number;
  confidence: ConfidenceLevel;
  scrapperRisk: ScrapperRisk;
  scrapperCheckTips: string[];
  pricingSummary: string;
  pricingMode?: PricingMode;
  sources: GroundingSource[];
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
  showCommonMarkers: boolean;
  showScrapperBadges: boolean;
  autoRefreshOver30Days: boolean;
}

export const DEFAULT_USER_SETTINGS: UserSettings = {
  goodMinUsd: 15,
  grailMinUsd: 30,
  showCommonMarkers: true,
  showScrapperBadges: true,
  autoRefreshOver30Days: false,
};

export interface TriageRequest {
  photoId: string;
  imageBase64: string;
  mimeType: string;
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
  cropBase64: string;
  mimeType: string;
  forceRefresh?: boolean;
}

export interface VerifyStreamRequest {
  candidates: VerifyCandidateInput[];
  autoRefreshOver30Days?: boolean;
}

export interface RequeryRequest {
  pinId: string;
  photoId: string;
  cropBase64: string;
  mimeType: string;
  previousLabel?: string;
  userHint?: string;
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

export function computePinTier(
  pin: DetectedPin,
  settings: UserSettings
): PinValueTier {
  const val = pin.valuation;
  if (!val) {
    return 'unverified';
  }
  // Low-confidence matches must not trigger false-positive Grail/Good alerts unless user re-queries
  const median = val.estimatedMedianUsd;
  if (val.confidence === 'low' && median >= settings.goodMinUsd) {
    return 'common';
  }
  if (median >= settings.grailMinUsd) {
    return 'grail';
  }
  if (median >= settings.goodMinUsd) {
    return 'good';
  }
  return 'common';
}
