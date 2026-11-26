import {
  clampEbayLookbackDays,
  DEFAULT_USER_SETTINGS,
  type ScanSession,
  type UserSettings,
} from '../shared/contracts.ts';

const SETTINGS_KEY = 'pinscout_user_settings_v1';
const HISTORY_KEY = 'pinscout_scan_history_v1';
const MAX_HISTORY_SESSIONS = 15;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

export function loadUserSettings(): UserSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_USER_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    const goodMinUsd =
      typeof parsed.goodMinUsd === 'number' && parsed.goodMinUsd >= 1
        ? parsed.goodMinUsd
        : DEFAULT_USER_SETTINGS.goodMinUsd;
    return {
      goodMinUsd,
      grailMinUsd:
        typeof parsed.grailMinUsd === 'number' && parsed.grailMinUsd >= 5
          ? Math.max(parsed.grailMinUsd, goodMinUsd + 1)
          : DEFAULT_USER_SETTINGS.grailMinUsd,
      ebayLookbackDays: clampEbayLookbackDays(parsed.ebayLookbackDays),
      verifyAllPins:
        typeof parsed.verifyAllPins === 'boolean'
          ? parsed.verifyAllPins
          : DEFAULT_USER_SETTINGS.verifyAllPins,
      showCommonMarkers:
        typeof parsed.showCommonMarkers === 'boolean'
          ? parsed.showCommonMarkers
          : DEFAULT_USER_SETTINGS.showCommonMarkers,
      showScrapperBadges:
        typeof parsed.showScrapperBadges === 'boolean'
          ? parsed.showScrapperBadges
          : DEFAULT_USER_SETTINGS.showScrapperBadges,
      autoRefreshOver30Days:
        typeof parsed.autoRefreshOver30Days === 'boolean'
          ? parsed.autoRefreshOver30Days
          : DEFAULT_USER_SETTINGS.autoRefreshOver30Days,
    };
  } catch {
    return DEFAULT_USER_SETTINGS;
  }
}

export function saveUserSettings(settings: UserSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage errors silently
  }
}

function refreshSessionAges(session: ScanSession): ScanSession {
  const nowMs = Date.now();
  return {
    ...session,
    photos: session.photos.map((photo) => ({
      ...photo,
      pins: photo.pins.map((pin) => {
        if (!pin.valuation) return pin;
        const verifiedTs = Date.parse(pin.valuation.verifiedAt);
        const ageDays = Number.isNaN(verifiedTs)
          ? pin.valuation.ageDays
          : Math.max(0, Math.floor((nowMs - verifiedTs) / MS_PER_DAY));
        return {
          ...pin,
          valuation: {
            ...pin.valuation,
            ageDays,
            isStaleOver30Days: ageDays > 30,
          },
        };
      }),
    })),
  };
}

export function loadScanHistory(): ScanSession[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as ScanSession[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map(refreshSessionAges);
  } catch {
    return [];
  }
}

function compactSessionForStorage(session: ScanSession): ScanSession {
  return {
    ...session,
    photos: session.photos.map((p) => ({
      ...p,
      // Omit per-pin cropDataUrls in persisted history to stay well within 5MB localStorage quota;
      // crops are regenerated cleanly on demand from previewDataUrl when reloaded.
      pins: p.pins.map((pin) => ({
        ...pin,
        cropDataUrl: undefined,
      })),
    })),
  };
}

export function saveScanSessionToHistory(session: ScanSession): ScanSession[] {
  const existing = loadScanHistory().filter((s) => s.id !== session.id);
  const compact = compactSessionForStorage(session);
  const next = [compact, ...existing].slice(0, MAX_HISTORY_SESSIONS);

  // Quota-safe write: trim oldest items if localStorage approaches capacity
  let attempt = next;
  while (attempt.length > 0) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(attempt));
      return attempt.map(refreshSessionAges);
    } catch {
      attempt = attempt.slice(0, attempt.length - 1);
    }
  }
  return next;
}

export function deleteScanFromHistory(sessionId: string): ScanSession[] {
  const remaining = loadScanHistory().filter((s) => s.id !== sessionId);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(remaining));
  } catch {
    // ignore
  }
  return remaining;
}

export function clearScanHistory(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch {
    // ignore
  }
}
