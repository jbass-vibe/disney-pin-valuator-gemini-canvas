import React, { useEffect, useState } from 'react';
import { Check, Copy, Download, RefreshCw } from 'lucide-react';
import {
  // [EBAY_DISABLED] clampEbayLookbackDays,
  type CacheStatsResponse,
  type UserSettings,
} from '../shared/contracts.ts';
import { apiGetCacheStats } from '../utils/scanApi.ts';

// [EBAY_DISABLED] const EBAY_LOOKBACK_PRESETS = [30, 60, 90, 180] as const;

interface SettingsPanelProps {
  settings: UserSettings;
  onUpdateSettings: (next: UserSettings) => void;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  settings,
  onUpdateSettings,
}) => {
  const [cacheStats, setCacheStats] = useState<CacheStatsResponse | null>(null);
  const [loadingStats, setLoadingStats] = useState(false);
  const [copiedCanvas, setCopiedCanvas] = useState(false);
  const [canvasError, setCanvasError] = useState<string | null>(null);

  const loadStats = async () => {
    setLoadingStats(true);
    try {
      const stats = await apiGetCacheStats();
      setCacheStats(stats);
    } catch {
      // ignore silently
    } finally {
      setLoadingStats(false);
    }
  };

  useEffect(() => {
    loadStats();
  }, []);

  const handleCopyCanvasBundle = async () => {
    setCanvasError(null);
    try {
      const res = await fetch('/api/canvas-bundle');
      if (!res.ok) throw new Error('Could not load Gemini Canvas bundle.');
      const html = await res.text();
      await navigator.clipboard.writeText(html);
      setCopiedCanvas(true);
      setTimeout(() => setCopiedCanvas(false), 2500);
    } catch (err) {
      setCanvasError(
        err instanceof Error ? err.message : 'Failed to copy Canvas HTML.'
      );
    }
  };

  const handleDownloadCanvasBundle = async () => {
    setCanvasError(null);
    try {
      const res = await fetch('/api/canvas-bundle');
      if (!res.ok) throw new Error('Could not download Gemini Canvas bundle.');
      const html = await res.text();
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'pinscout-gemini-canvas.html';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setCanvasError(
        err instanceof Error ? err.message : 'Failed to download Canvas HTML.'
      );
    }
  };

  return (
    <div className="mx-auto grid max-w-5xl gap-6 lg:grid-cols-2">
      {/* Value Tiers & Pricing Source */}
      <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6">
        <h2 className="font-display text-lg font-bold text-[var(--foreground)]">
          Trade Value Tiers
        </h2>
        <p className="mt-1 text-sm text-[var(--muted-foreground)]">
          Tier changes re-color active overlays immediately. Chasers &amp; Super Chasers are always highlighted even below thresholds.
        </p>

        <div className="mt-6 space-y-5">
          <div>
            <div className="flex items-center justify-between text-sm">
              <label
                htmlFor="good-min-slider"
                className="font-semibold text-emerald-800"
              >
                Good Find Minimum
              </label>
              <span className="font-mono-tabular font-bold text-[var(--foreground)]">
                ${settings.goodMinUsd}+
              </span>
            </div>
            <input
              id="good-min-slider"
              type="range"
              min={5}
              max={60}
              step={1}
              value={settings.goodMinUsd}
              onChange={(e) => {
                const val = Number(e.target.value);
                onUpdateSettings({
                  ...settings,
                  goodMinUsd: val,
                  grailMinUsd: Math.max(settings.grailMinUsd, val + 5),
                });
              }}
              className="mt-2 w-full accent-emerald-600 cursor-pointer"
            />
          </div>

          <div>
            <div className="flex items-center justify-between text-sm">
              <label
                htmlFor="grail-min-slider"
                className="font-semibold text-amber-800"
              >
                Grail Minimum
              </label>
              <span className="font-mono-tabular font-bold text-[var(--foreground)]">
                ${settings.grailMinUsd}+
              </span>
            </div>
            <input
              id="grail-min-slider"
              type="range"
              min={15}
              max={150}
              step={5}
              value={settings.grailMinUsd}
              onChange={(e) => {
                const val = Number(e.target.value);
                onUpdateSettings({
                  ...settings,
                  grailMinUsd: Math.max(val, settings.goodMinUsd + 5),
                });
              }}
              className="mt-2 w-full accent-amber-600 cursor-pointer"
            />
          </div>

          <div className="border-t border-[var(--border)] pt-5">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="font-semibold text-[var(--foreground)]">
                Valuation Source
              </span>
              <span className="font-mono-tabular text-xs font-bold text-[var(--primary)]">
                Google Image Search
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              Pin matching and pricing use Google Image Search visual matches and collector databases. Mercari data is strictly excluded (eBay lookups temporarily paused).
            </p>
            {/* [EBAY_DISABLED] Keeping eBay Sold Lookback Window UI intact for later re-enabling:
            <div className="flex items-center justify-between gap-2 text-sm">
              <label
                htmlFor="ebay-lookback-input"
                className="font-semibold text-[var(--foreground)]"
              >
                eBay Sold Lookback Window
              </label>
              <span className="font-mono-tabular font-bold text-[var(--primary)]">
                Last {settings.ebayLookbackDays} days
              </span>
            </div>
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              Prices are grounded strictly from completed eBay sales within this window (Mercari is excluded).
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {EBAY_LOOKBACK_PRESETS.map((days) => {
                const active = settings.ebayLookbackDays === days;
                return (
                  <button
                    key={days}
                    type="button"
                    onClick={() =>
                      onUpdateSettings({
                        ...settings,
                        ebayLookbackDays: days,
                      })
                    }
                    className={`min-h-[36px] rounded-lg border px-3 text-xs font-semibold transition-colors ${
                      active
                        ? 'border-[var(--primary)] bg-blue-50 text-[var(--primary)]'
                        : 'border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] hover:bg-[var(--surface-muted)]'
                    }`}
                  >
                    {days}d
                  </button>
                );
              })}
              <div className="ml-auto flex items-center gap-1.5">
                <input
                  id="ebay-lookback-input"
                  type="number"
                  min={7}
                  max={365}
                  value={settings.ebayLookbackDays}
                  onChange={(e) => {
                    const next = clampEbayLookbackDays(e.target.value);
                    onUpdateSettings({
                      ...settings,
                      ebayLookbackDays: next,
                    });
                  }}
                  className="font-mono-tabular w-20 rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-xs font-semibold text-[var(--foreground)] focus:border-[var(--primary)] focus:outline-none"
                />
                <span className="text-xs text-[var(--muted-foreground)]">days</span>
              </div>
            </div>
            */}
          </div>
        </div>
      </section>

      {/* Overlay & Cache Freshness */}
      <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6">
        <h2 className="font-display text-lg font-bold text-[var(--foreground)]">
          Overlay &amp; 30-Day Cache Policy
        </h2>
        <p className="mt-1 text-sm text-[var(--muted-foreground)]">
          Shared cache never biases Stage 1 pin detection and enforces exact 5-part edition matching.
        </p>

        <div className="mt-5 space-y-4">
          <label className="flex min-h-[44px] items-center justify-between gap-3 cursor-pointer">
            <div>
              <span className="block text-sm font-medium text-[var(--foreground)]">
                Verify all pins on board (High Recall)
              </span>
              <span className="block text-xs text-[var(--muted-foreground)]">
                Prices every located pin best-first with Google Image Search (stop anytime). Turn off for faster top-priority scans.
              </span>
            </div>
            <input
              type="checkbox"
              checked={settings.verifyAllPins}
              onChange={(e) =>
                onUpdateSettings({
                  ...settings,
                  verifyAllPins: e.target.checked,
                })
              }
              className="h-5 w-5 rounded border-[var(--border)] accent-[var(--primary)] shrink-0"
            />
          </label>

          <label className="flex min-h-[44px] items-center justify-between gap-3 cursor-pointer">
            <div>
              <span className="block text-sm font-medium text-[var(--foreground)]">
                Auto-refresh prices older than 30 days
              </span>
              <span className="block text-xs text-[var(--muted-foreground)]">
                When off, stale prices show immediately with a 1-tap refresh option.
              </span>
            </div>
            <input
              type="checkbox"
              checked={settings.autoRefreshOver30Days}
              onChange={(e) =>
                onUpdateSettings({
                  ...settings,
                  autoRefreshOver30Days: e.target.checked,
                })
              }
              className="h-5 w-5 rounded border-[var(--border)] accent-[var(--primary)] shrink-0"
            />
          </label>

          <label className="flex min-h-[44px] items-center justify-between gap-3 cursor-pointer">
            <div>
              <span className="block text-sm font-medium text-[var(--foreground)]">
                Show dots on common pins
              </span>
              <span className="block text-xs text-[var(--muted-foreground)]">
                Lets you tap any standard pin to re-query it live.
              </span>
            </div>
            <input
              type="checkbox"
              checked={settings.showCommonMarkers}
              onChange={(e) =>
                onUpdateSettings({
                  ...settings,
                  showCommonMarkers: e.target.checked,
                })
              }
              className="h-5 w-5 rounded border-[var(--border)] accent-[var(--primary)] shrink-0"
            />
          </label>

          <label className="flex min-h-[44px] items-center justify-between gap-3 cursor-pointer">
            <div>
              <span className="block text-sm font-medium text-[var(--foreground)]">
                Show scrapper check warnings
              </span>
              <span className="block text-xs text-[var(--muted-foreground)]">
                Flags frequently counterfeited series on the photo overlay.
              </span>
            </div>
            <input
              type="checkbox"
              checked={settings.showScrapperBadges}
              onChange={(e) =>
                onUpdateSettings({
                  ...settings,
                  showScrapperBadges: e.target.checked,
                })
              }
              className="h-5 w-5 rounded border-[var(--border)] accent-[var(--primary)] shrink-0"
            />
          </label>
        </div>

        <div className="mt-6 flex items-center justify-between border-t border-[var(--border)] pt-4 text-xs text-[var(--muted-foreground)]">
          <div>
            {cacheStats ? (
              <span>
                Shared cache: <strong className="font-mono-tabular text-[var(--foreground)]">{cacheStats.totalEntries}</strong> pins ·{' '}
                <strong className="font-mono-tabular text-[var(--foreground)]">{cacheStats.freshEntriesCount}</strong> fresh ·{' '}
                <strong className="font-mono-tabular text-orange-700">{cacheStats.staleOver30DaysCount}</strong> over 30d
              </span>
            ) : (
              <span>Shared cache statistics</span>
            )}
          </div>
          <button
            type="button"
            onClick={loadStats}
            disabled={loadingStats}
            className="flex min-h-[36px] items-center gap-1 rounded-lg px-2.5 font-medium text-[var(--primary)] hover:bg-blue-50 transition-colors"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingStats ? 'animate-spin' : ''}`} />
            Update
          </button>
        </div>
      </section>

      {/* Gemini Canvas First-Party Launch Export */}
      <section className="lg:col-span-2 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="font-display text-lg font-bold text-[var(--foreground)]">
              Launch in Gemini Canvas (Zero API Keys)
            </h2>
            <p className="mt-1 max-w-2xl text-sm text-[var(--muted-foreground)]">
              Export the compact single-file HTML bundle (zero Babel/CDNs, built-in redacted debug log export) to run PinScout inside <strong>gemini.google.com</strong> Canvas on your own Gemini account and share a <code className="font-mono-tabular text-xs">g.co/gemini/share/...</code> link with friends.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyCanvasBundle}
              className="flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--primary)] px-4 text-xs font-semibold text-white hover:bg-blue-800 transition-colors whitespace-nowrap"
            >
              {copiedCanvas ? (
                <>
                  <Check className="h-4 w-4" />
                  Copied Canvas HTML
                </>
              ) : (
                <>
                  <Copy className="h-4 w-4" />
                  Copy Canvas HTML
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleDownloadCanvasBundle}
              className="flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 text-xs font-semibold text-[var(--foreground)] hover:bg-[var(--surface-muted)] transition-colors whitespace-nowrap"
            >
              <Download className="h-4 w-4" />
              Download .html
            </button>
          </div>
        </div>

        {canvasError && (
          <p className="mt-3 text-xs font-medium text-rose-700">{canvasError}</p>
        )}

        <ol className="mt-4 grid gap-3 border-t border-[var(--border)] pt-4 text-xs text-[var(--muted-foreground)] sm:grid-cols-3">
          <li>
            <strong className="text-[var(--foreground)]">1. Paste in Gemini Canvas:</strong> Open <span className="font-medium text-[var(--foreground)]">gemini.google.com</span>, turn on Canvas, and paste the copied HTML asking Gemini to render it verbatim.
          </li>
          <li>
            <strong className="text-[var(--foreground)]">2. Share Link:</strong> Click <span className="font-medium text-[var(--foreground)]">Share &amp; export → Share → Copy link</span> to share with Disneyland friends.
          </li>
          <li>
            <strong className="text-[var(--foreground)]">3. Run in Mobile Browser:</strong> Open the shared link in Safari or Chrome (or tap <span className="font-medium text-[var(--foreground)]">Copy Canvas</span>) so your Gemini account handles tokens automatically.
          </li>
        </ol>
      </section>
    </div>
  );
};
