import React from 'react';
import { Clock, Crown, Sparkles, Star, Trash2 } from 'lucide-react';
import {
  computePinTier,
  getPinChaserStatus,
  type ScanSession,
  type UserSettings,
} from '../shared/contracts.ts';

interface HistoryViewProps {
  sessions: ScanSession[];
  settings: UserSettings;
  onOpenSession: (session: ScanSession) => void;
  onDeleteSession: (sessionId: string) => void;
  onClearAll: () => void;
}

export const HistoryView: React.FC<HistoryViewProps> = ({
  sessions,
  settings,
  onOpenSession,
  onDeleteSession,
  onClearAll,
}) => {
  if (sessions.length === 0) {
    return (
      <div className="mx-auto max-w-2xl rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-10 text-center">
        <p className="font-display text-lg font-bold text-[var(--foreground)]">
          No local scan history yet
        </p>
        <p className="mt-1.5 text-sm text-[var(--muted-foreground)]">
          Your pin board scans and traded bookmarks stay private in this browser. Scan a board or try a sample photo to get started.
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl">
      <div className="mb-4 flex items-center justify-between gap-4">
        <div>
          <h2 className="font-display text-xl font-bold text-[var(--foreground)]">
            Local Scan History
          </h2>
          <p className="text-xs text-[var(--muted-foreground)]">
            Stored locally in your browser · Cached prices older than 30 days are flagged for one-tap refresh
          </p>
        </div>
        <button
          type="button"
          onClick={onClearAll}
          className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 text-xs font-semibold text-[var(--muted-foreground)] hover:text-rose-700 hover:border-rose-200 transition-colors whitespace-nowrap"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Clear History
        </button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {sessions.map((session) => {
          const allPins = session.photos.flatMap((p) => p.pins);
          const grails = allPins.filter(
            (p) => computePinTier(p, settings) === 'grail'
          ).length;
          const goods = allPins.filter(
            (p) => computePinTier(p, settings) === 'good'
          ).length;
          const chasers = allPins.filter(
            (p) => getPinChaserStatus(p) !== 'none'
          ).length;
          const staleCount = allPins.filter(
            (p) => p.valuation?.isStaleOver30Days
          ).length;
          const thumb = session.photos[0]?.previewDataUrl;

          return (
            <div
              key={session.id}
              className="flex flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--surface)]"
            >
              <button
                type="button"
                onClick={() => onOpenSession(session)}
                className="group relative aspect-[4/3] w-full overflow-hidden bg-[#14161B] text-left"
              >
                {thumb && (
                  <img
                    src={thumb}
                    alt={session.title}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                  />
                )}
              </button>

              <div className="flex flex-1 flex-col justify-between p-4">
                <div>
                  <button
                    type="button"
                    onClick={() => onOpenSession(session)}
                    className="text-left font-display text-base font-bold text-[var(--foreground)] hover:text-[var(--primary)] transition-colors"
                  >
                    {session.title}
                  </button>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
                    <span>
                      {new Date(session.createdAt).toLocaleDateString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {session.photos.length} photo{session.photos.length > 1 ? 's' : ''}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{allPins.length} pins</span>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-3 text-xs font-semibold">
                    <span className="flex items-center gap-1 text-amber-800">
                      <Crown className="h-3.5 w-3.5 text-amber-600" />
                      <span className="font-mono-tabular">{grails}</span> Grail
                    </span>
                    <span className="flex items-center gap-1 text-emerald-800">
                      <Star className="h-3.5 w-3.5 text-emerald-600" />
                      <span className="font-mono-tabular">{goods}</span> Good
                    </span>
                    {chasers > 0 && (
                      <span className="flex items-center gap-1 text-fuchsia-800">
                        <Sparkles className="h-3.5 w-3.5 text-fuchsia-600" />
                        <span className="font-mono-tabular">{chasers}</span> Chaser
                      </span>
                    )}
                    {staleCount > 0 && (
                      <span className="flex items-center gap-1 text-orange-700">
                        <Clock className="h-3.5 w-3.5" />
                        <span className="font-mono-tabular">{staleCount}</span> &gt;30d
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
                  <button
                    type="button"
                    onClick={() => onOpenSession(session)}
                    className="flex min-h-[40px] flex-1 items-center justify-center rounded-xl bg-[var(--surface-muted)] px-3 text-xs font-semibold text-[var(--foreground)] hover:bg-blue-50 hover:text-[var(--primary)] transition-colors"
                  >
                    Open Overlay
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteSession(session.id)}
                    aria-label="Delete scan"
                    className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl text-[var(--muted-foreground)] hover:bg-rose-50 hover:text-rose-700 transition-colors"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
