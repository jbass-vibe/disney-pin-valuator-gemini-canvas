import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Crown,
  ExternalLink,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  Star,
  X,
} from 'lucide-react';
import {
  computePinTier,
  type DetectedPin,
  type UserSettings,
} from '../shared/contracts.ts';

interface PinInspectorProps {
  pin: DetectedPin | null;
  cropPreviewUrl: string | null;
  settings: UserSettings;
  onClose: () => void;
  onRequery: (
    pin: DetectedPin,
    options: { userHint?: string; widerCrop?: boolean }
  ) => Promise<void>;
  onRefreshStale: (pin: DetectedPin) => Promise<void>;
  onToggleTraded: (pin: DetectedPin) => void;
  onReportWrongMatch: (pin: DetectedPin) => Promise<void>;
}

export const PinInspector: React.FC<PinInspectorProps> = ({
  pin,
  cropPreviewUrl,
  settings,
  onClose,
  onRequery,
  onRefreshStale,
  onToggleTraded,
  onReportWrongMatch,
}) => {
  const [userHint, setUserHint] = useState('');
  const [widerCrop, setWiderCrop] = useState(false);
  const [showClueInput, setShowClueInput] = useState(false);

  useEffect(() => {
    setUserHint('');
    setWiderCrop(false);
    setShowClueInput(false);
  }, [pin?.pinId]);

  if (!pin) {
    return (
      <div className="hidden lg:flex h-full min-h-[360px] flex-col items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center">
        <Search className="h-7 w-7 text-[var(--muted-foreground)] mb-3" />
        <p className="font-display text-base font-semibold text-[var(--foreground)]">
          Tap any pin on the photo
        </p>
        <p className="mt-1.5 max-w-xs text-sm text-[var(--muted-foreground)]">
          Inspect zoomed pin details, recent sold market links, scrapper check tips, or re-query any value you doubt.
        </p>
      </div>
    );
  }

  const tier = computePinTier(pin, settings);
  const val = pin.valuation;
  const isBusy =
    pin.verificationStatus === 'verifying' ||
    pin.verificationStatus === 'requerying';

  const tierLabel =
    tier === 'grail'
      ? `Grail ($${settings.grailMinUsd}+)`
      : tier === 'good'
        ? `Good Find ($${settings.goodMinUsd}+)`
        : tier === 'common'
          ? 'Common / Standard'
          : 'Not Yet Priced';

  const tierColorClass =
    tier === 'grail'
      ? 'text-amber-800'
      : tier === 'good'
        ? 'text-emerald-800'
        : 'text-[var(--muted-foreground)]';

  const displayCrop = cropPreviewUrl || pin.cropDataUrl;

  const content = (
    <div className="flex flex-col gap-4">
      {/* Header Row */}
      <div className="flex items-start gap-3">
        <div className="h-20 w-20 shrink-0 overflow-hidden rounded-xl border border-[var(--border)] bg-[#14161B]">
          {displayCrop ? (
            <img
              src={displayCrop}
              alt={val?.pinTitle || pin.visualLabel}
              referrerPolicy="no-referrer"
              className="h-full w-full object-contain"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-xs text-white/60">
              Pin
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className={`flex items-center gap-1.5 text-xs font-semibold ${tierColorClass}`}>
            {tier === 'grail' && <Crown className="h-3.5 w-3.5 text-amber-600 shrink-0" />}
            {tier === 'good' && <Star className="h-3.5 w-3.5 text-emerald-600 shrink-0" />}
            <span>{tierLabel}</span>
          </div>

          <h3 className="mt-0.5 font-display text-lg font-bold leading-snug text-[var(--foreground)]">
            {val?.pinTitle || pin.visualLabel}
          </h3>

          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
            <span>{val?.seriesOrEdition || pin.identitySlots.seriesOrMaker}</span>
            {val && (
              <>
                <span aria-hidden="true">·</span>
                <span className="capitalize">{val.confidence} confidence</span>
                <span aria-hidden="true">·</span>
                <span>
                  {val.fromCache
                    ? val.ageDays === 0
                      ? 'Cached today'
                      : `Cached ${val.ageDays}d ago`
                    : val.pricingMode === 'vision_estimate'
                      ? 'Vision Estimate'
                      : 'Live Search'}
                </span>
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close pin inspector"
          className="flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-lg text-[var(--muted-foreground)] hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)] transition-colors"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Valuation Block */}
      {isBusy ? (
        <div className="flex items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] p-4">
          <Loader2 className="h-5 w-5 animate-spin text-[var(--primary)] shrink-0" />
          <div>
            <p className="text-sm font-semibold text-[var(--foreground)]">
              {pin.verificationStatus === 'requerying'
                ? 'Running deep visual & market re-query...'
                : 'Checking recent sold market prices...'}
            </p>
            <p className="text-xs text-[var(--muted-foreground)]">
              Inspecting full-resolution pin crop against live comps
            </p>
          </div>
        </div>
      ) : pin.verificationStatus === 'error' ? (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-900">
          <p className="font-semibold">Lookup encountered an issue</p>
          <p className="mt-0.5 text-xs text-rose-700">
            {pin.errorMessage || 'Could not reach pricing search.'}
          </p>
        </div>
      ) : val ? (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/60 p-3.5">
          <div className="flex items-baseline justify-between gap-2">
            <div>
              <span className="text-xs font-medium text-[var(--muted-foreground)]">
                Est. Market Value
              </span>
              <div className="font-mono-tabular text-2xl font-bold text-[var(--foreground)]">
                ${Math.round(val.estimatedMedianUsd)}
              </div>
            </div>
            <div className="text-right">
              <span className="text-xs font-medium text-[var(--muted-foreground)]">
                Sold Range
              </span>
              <div className="font-mono-tabular text-sm font-semibold text-[var(--foreground)]">
                ${Math.round(val.estimatedLowUsd)} – ${Math.round(val.estimatedHighUsd)}
              </div>
            </div>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--muted-foreground)]">
            {val.pricingSummary}
          </p>
          {val.pricingMode === 'vision_estimate' && (
            <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50/80 px-2.5 py-1.5 text-[11px] text-amber-900">
              Live Google Search grounding hit this key&apos;s quota limit, so this range is a Gemini Vision appraisal (not cached). Use a billing-enabled key in Settings &gt; Secrets for live eBay sold links.
            </p>
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/60 p-3.5 text-xs text-[var(--muted-foreground)]">
          Triaged as standard/common ({pin.triageReason || 'no high-value cues'}). Tap Re-Query below if you want live pricing for this pin.
        </div>
      )}

      {/* 30-Day Cache Staleness Banner */}
      {val?.fromCache && val.isStaleOver30Days && !isBusy && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-orange-300 bg-orange-50 px-3.5 py-2.5">
          <div className="flex items-center gap-2 text-xs text-orange-900">
            <Clock className="h-4 w-4 shrink-0 text-orange-600" />
            <span>
              Cached <strong>{val.ageDays} days</strong> ago (over 30-day window)
            </span>
          </div>
          <button
            type="button"
            onClick={() => onRefreshStale(pin)}
            className="flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg bg-orange-600 px-3 text-xs font-semibold text-white hover:bg-orange-700 transition-colors whitespace-nowrap"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh Price
          </button>
        </div>
      )}

      {/* Scrapper / Counterfeit Risk Card */}
      {val && val.scrapperRisk !== 'low' && (
        <div className="rounded-xl border border-rose-200 bg-rose-50/75 p-3.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-rose-900">
            <ShieldAlert className="h-4 w-4 shrink-0 text-rose-600" />
            <span>
              Check Back — {val.scrapperRisk === 'high' ? 'High' : 'Elevated'} Scrapper Risk
            </span>
          </div>
          {val.scrapperCheckTips.length > 0 ? (
            <ul className="mt-2 space-y-1 text-xs text-rose-800">
              {val.scrapperCheckTips.map((tip, idx) => (
                <li key={idx} className="flex items-start gap-1.5">
                  <span className="mt-0.5 font-mono-tabular font-semibold">
                    {idx + 1}.
                  </span>
                  <span>{tip}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-xs text-rose-800">
              Inspect enamel dips, rough metal edges, and crisp Mickey-head waffle pattern on the back before trading.
            </p>
          )}
        </div>
      )}

      {/* Grounding Sources */}
      {val && val.sources.length > 0 && (
        <div>
          <p className="text-xs font-semibold text-[var(--foreground)]">
            Market Reference Links
          </p>
          <div className="mt-1.5 flex flex-col divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface)]">
            {val.sources.slice(0, 4).map((src, i) => (
              <a
                key={i}
                href={src.uri}
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-h-[44px] items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-[var(--primary)] hover:bg-[var(--surface-muted)]/60 transition-colors"
              >
                <span className="truncate">{src.title}</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" />
              </a>
            ))}
          </div>
        </div>
      )}

      {/* Doubt This Value? Re-Query Visual & Price */}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[var(--foreground)]">
            Doubt this match or value?
          </span>
          <button
            type="button"
            onClick={() => setShowClueInput((v) => !v)}
            className="text-xs font-medium text-[var(--primary)] hover:underline"
          >
            {showClueInput ? 'Hide clue' : '+ Add visual clue'}
          </button>
        </div>

        {showClueInput && (
          <div className="mt-2.5 flex flex-col gap-2">
            <input
              type="text"
              value={userHint}
              onChange={(e) => setUserHint(e.target.value)}
              placeholder="Optional clue (e.g., LE 300, Loungefly, 2019)"
              maxLength={120}
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-xs text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] focus:border-[var(--primary)] focus:outline-none"
            />
            <label className="flex items-center gap-2 text-xs text-[var(--muted-foreground)] cursor-pointer">
              <input
                type="checkbox"
                checked={widerCrop}
                onChange={(e) => setWiderCrop(e.target.checked)}
                className="h-4 w-4 rounded border-[var(--border)] accent-[var(--primary)]"
              />
              <span>Use slightly wider crop around pin edges</span>
            </label>
          </div>
        )}

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isBusy}
            onClick={() =>
              onRequery(pin, {
                userHint: userHint.trim() || undefined,
                widerCrop,
              })
            }
            className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--primary)] px-4 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            {val ? 'Re-Query Visual & Price' : 'Verify Price Live'}
          </button>

          <button
            type="button"
            onClick={() => onToggleTraded(pin)}
            className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border px-3.5 text-xs font-semibold transition-colors whitespace-nowrap ${
              pin.traded
                ? 'border-emerald-600 bg-emerald-50 text-emerald-800'
                : 'border-[var(--border)] bg-[var(--surface)] text-[var(--foreground)] hover:bg-[var(--surface-muted)]'
            }`}
          >
            <Check className="h-3.5 w-3.5" />
            {pin.traded ? 'Traded' : 'Mark Traded'}
          </button>
        </div>

        {val?.fromCache && val.compositeKey && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onReportWrongMatch(pin)}
            className="mt-2 flex w-full items-center justify-center gap-1.5 py-1.5 text-[11px] font-medium text-[var(--muted-foreground)] hover:text-rose-700 transition-colors"
          >
            <AlertTriangle className="h-3 w-3" />
            Report wrong cached match & clear from shared cache
          </button>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Side Rail */}
      <aside className="hidden lg:block rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5">
        {content}
      </aside>

      {/* Mobile Bottom Sheet */}
      <div className="lg:hidden fixed inset-0 z-50 flex items-end bg-black/45 backdrop-blur-xs">
        <div
          className="absolute inset-0"
          onClick={onClose}
          aria-hidden="true"
        />
        <div className="relative z-10 w-full max-h-[84vh] overflow-y-auto rounded-t-3xl border-t border-[var(--border)] bg-[var(--surface)] px-4 pb-6 pt-2 shadow-2xl">
          <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-slate-300" />
          {content}
        </div>
      </div>
    </>
  );
};
