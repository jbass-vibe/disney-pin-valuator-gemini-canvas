import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Crown,
  Eye,
  EyeOff,
  Loader2,
  Maximize2,
  Sparkles,
  Star,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  computePinTier,
  getPinChaserStatus,
  isPinTradeTarget,
  type ChaserStatus,
  type DetectedPin,
  type ScannedPhoto,
  type UserSettings,
} from '../shared/contracts.ts';

interface ZoomablePinCanvasProps {
  photos: ScannedPhoto[];
  activePhotoId: string | null;
  selectedPinId: string | null;
  settings: UserSettings;
  focusRequest: { pinId: string; nonce: number } | null;
  onSelectPhoto: (photoId: string) => void;
  onSelectPin: (pinId: string) => void;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;

export const ZoomablePinCanvas: React.FC<ZoomablePinCanvasProps> = ({
  photos,
  activePhotoId,
  selectedPinId,
  settings,
  focusRequest,
  onSelectPhoto,
  onSelectPin,
}) => {
  const activePhoto =
    photos.find((p) => p.photoId === activePhotoId) || photos[0] || null;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [showOverlays, setShowOverlays] = useState(true);
  const [isDragging, setIsDragging] = useState(false);

  const pointerState = useRef<{
    activePointers: Map<number, { x: number; y: number }>;
    dragStart: { x: number; y: number; tx: number; ty: number } | null;
    pinchStartDist: number | null;
    pinchStartScale: number;
    movedDistance: number;
    lastTapTime: number;
  }>({
    activePointers: new Map(),
    dragStart: null,
    pinchStartDist: null,
    pinchStartScale: 1,
    movedDistance: 0,
    lastTapTime: 0,
  });

  const clampTranslate = useCallback(
    (nx: number, ny: number, targetScale: number) => {
      const el = frameRef.current || viewportRef.current;
      if (!el || targetScale <= 1) return { x: 0, y: 0 };
      const maxOffsetX = (el.offsetWidth * (targetScale - 1)) / 2;
      const maxOffsetY = (el.offsetHeight * (targetScale - 1)) / 2;
      return {
        x: Math.max(-maxOffsetX, Math.min(maxOffsetX, nx)),
        y: Math.max(-maxOffsetY, Math.min(maxOffsetY, ny)),
      };
    },
    []
  );

  const lastFocusNonceRef = useRef<number | null>(null);
  const lastPhotoIdRef = useRef<string | null>(activePhoto?.photoId ?? null);

  const resetZoom = useCallback(() => {
    setScale(1);
    setTranslate({ x: 0, y: 0 });
  }, []);

  // Reset zoom when switching photos manually (not when focusing a pin on another photo)
  useEffect(() => {
    const nextPhotoId = activePhoto?.photoId ?? null;
    if (nextPhotoId === lastPhotoIdRef.current) return;
    lastPhotoIdRef.current = nextPhotoId;
    const isPendingFocus =
      focusRequest && focusRequest.nonce !== lastFocusNonceRef.current;
    if (!isPendingFocus) {
      resetZoom();
    }
  }, [activePhoto?.photoId, focusRequest, resetZoom]);

  // Smoothly focus and zoom onto a specific pin ONCE per focusRequest nonce
  useEffect(() => {
    if (!focusRequest || !activePhoto) return;
    if (lastFocusNonceRef.current === focusRequest.nonce) return;
    const pin = activePhoto.pins.find((p) => p.pinId === focusRequest.pinId);
    if (!pin) return;

    const el = frameRef.current || viewportRef.current;
    if (!el || el.offsetWidth === 0 || el.offsetHeight === 0) return;

    lastFocusNonceRef.current = focusRequest.nonce;

    const [ymin, xmin, ymax, xmax] = pin.box2d;
    const centerXFrac = (xmin + xmax) / 2000;
    const centerYFrac = (ymin + ymax) / 2000;

    const targetScale = 2.4;
    const offsetX = (0.5 - centerXFrac) * el.offsetWidth * targetScale;
    const offsetY = (0.5 - centerYFrac) * el.offsetHeight * targetScale;

    setScale(targetScale);
    setTranslate(clampTranslate(offsetX, offsetY, targetScale));
  }, [focusRequest, activePhoto, clampTranslate]);

  const applyZoom = useCallback(
    (nextScale: number, anchorClientX?: number, anchorClientY?: number) => {
      const clampedScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextScale));
      if (clampedScale === 1) {
        setScale(1);
        setTranslate({ x: 0, y: 0 });
        return;
      }

      const el = viewportRef.current;
      if (!el || anchorClientX === undefined || anchorClientY === undefined) {
        setScale(clampedScale);
        setTranslate((prev) => clampTranslate(prev.x, prev.y, clampedScale));
        return;
      }

      const rect = el.getBoundingClientRect();
      const cx = anchorClientX - (rect.left + rect.width / 2);
      const cy = anchorClientY - (rect.top + rect.height / 2);
      const ratio = clampedScale / scale;
      const nx = cx - (cx - translate.x) * ratio;
      const ny = cy - (cy - translate.y) * ratio;

      setScale(clampedScale);
      setTranslate(clampTranslate(nx, ny, clampedScale));
    },
    [clampTranslate, scale, translate.x, translate.y]
  );

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!activePhoto) return;
    e.preventDefault();
    const delta = -e.deltaY * 0.0022;
    const next = scale * (1 + delta);
    applyZoom(next, e.clientX, e.clientY);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerState.current;
    ps.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    ps.movedDistance = 0;

    if (ps.activePointers.size === 2) {
      const pts = Array.from(ps.activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      ps.pinchStartDist = dist;
      ps.pinchStartScale = scale;
      ps.dragStart = null;
    } else if (ps.activePointers.size === 1 && scale > 1) {
      ps.dragStart = {
        x: e.clientX,
        y: e.clientY,
        tx: translate.x,
        ty: translate.y,
      };
      setIsDragging(true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerState.current;
    if (!ps.activePointers.has(e.pointerId)) return;
    const prevPt = ps.activePointers.get(e.pointerId)!;
    ps.movedDistance += Math.hypot(e.clientX - prevPt.x, e.clientY - prevPt.y);
    ps.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (ps.activePointers.size === 2 && ps.pinchStartDist) {
      const pts = Array.from(ps.activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const targetScale = ps.pinchStartScale * (dist / ps.pinchStartDist);
      applyZoom(targetScale, midX, midY);
    } else if (ps.dragStart && scale > 1) {
      const dx = e.clientX - ps.dragStart.x;
      const dy = e.clientY - ps.dragStart.y;
      setTranslate(
        clampTranslate(ps.dragStart.tx + dx, ps.dragStart.ty + dy, scale)
      );
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pointerState.current;
    ps.activePointers.delete(e.pointerId);
    if (ps.activePointers.size < 2) {
      ps.pinchStartDist = null;
    }
    if (ps.activePointers.size === 0) {
      ps.dragStart = null;
      setIsDragging(false);
    }
  };

  const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('[data-pin-marker="true"]')) return;
    if (scale > 1.2) {
      resetZoom();
    } else {
      applyZoom(2.4, e.clientX, e.clientY);
    }
  };

  if (!activePhoto) {
    return null;
  }

  // Inverse scale keeps labels crisp and uncluttered when zoomed up to 4x
  const labelInvScale = 1 / Math.min(2.6, Math.max(1, scale));

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Main Interactive Zoom Stage */}
      <div className="relative w-full overflow-hidden rounded-2xl border border-[var(--border)] bg-[#14161B]">
        {/* Viewport Box */}
        <div
          ref={viewportRef}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={handleCanvasDoubleClick}
          className={`relative mx-auto flex min-h-[240px] max-h-[68vh] w-full items-center justify-center overflow-hidden select-none touch-none ${
            scale > 1
              ? isDragging
                ? 'cursor-grabbing'
                : 'cursor-grab'
              : 'cursor-default'
          }`}
        >
          {/* Unified Transform Container: Shrink-wraps exact rendered image pixels so overlays stay 100% locked */}
          <div
            ref={frameRef}
            className={`relative inline-block max-h-[68vh] max-w-full leading-none ${
              isDragging
                ? ''
                : 'transition-transform duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]'
            }`}
            style={{
              transform: `translate3d(${translate.x}px, ${translate.y}px, 0) scale(${scale})`,
              transformOrigin: 'center center',
            }}
          >
            <img
              src={activePhoto.previewDataUrl}
              alt={activePhoto.name}
              referrerPolicy="no-referrer"
              draggable={false}
              className="block max-h-[68vh] max-w-full h-auto w-auto pointer-events-none"
            />

            {/* Stage 1 Scanning Sweep */}
            {activePhoto.triageStatus === 'scanning' && (
              <div className="pointer-events-none absolute inset-0 overflow-hidden bg-black/20">
                <div className="scan-sweep h-1/4 w-full bg-gradient-to-b from-transparent via-amber-400/25 to-transparent border-b border-amber-300/60" />
              </div>
            )}

            {/* Pixel-Locked Pin Overlay Layer */}
            {showOverlays &&
              activePhoto.pins.map((pin) => {
                const tier = computePinTier(pin, settings);
                const chaserStatus = getPinChaserStatus(pin);
                const isSelected = pin.pinId === selectedPinId;
                const isVerifying =
                  pin.verificationStatus === 'verifying' ||
                  pin.verificationStatus === 'requerying';

                if (
                  tier === 'common' &&
                  chaserStatus === 'none' &&
                  !isVerifying &&
                  !isSelected &&
                  !settings.showCommonMarkers
                ) {
                  return null;
                }

                const [ymin, xmin, ymax, xmax] = pin.box2d;
                const topPct = ymin / 10;
                const leftPct = xmin / 10;
                const heightPct = Math.max(1.5, (ymax - ymin) / 10);
                const widthPct = Math.max(1.5, (xmax - xmin) / 10);

                const isHighlighted =
                  tier === 'grail' ||
                  tier === 'good' ||
                  chaserStatus !== 'none' ||
                  isVerifying ||
                  isSelected;

                return (
                  <PinOverlayMarker
                    key={pin.pinId}
                    pin={pin}
                    tier={tier}
                    chaserStatus={chaserStatus}
                    isSelected={isSelected}
                    isVerifying={isVerifying}
                    isHighlighted={isHighlighted}
                    showScrapperBadges={settings.showScrapperBadges}
                    labelInvScale={labelInvScale}
                    topPct={topPct}
                    leftPct={leftPct}
                    widthPct={widthPct}
                    heightPct={heightPct}
                    onTap={() => {
                      if (pointerState.current.movedDistance < 8) {
                        onSelectPin(pin.pinId);
                      }
                    }}
                  />
                );
              })}
          </div>
        </div>

        {/* Floating Daylight-Legible Zoom & Overlay Controls */}
        <div className="pointer-events-none absolute inset-x-3 bottom-3 z-20 flex items-center justify-between gap-2">
          <div className="pointer-events-auto flex items-center gap-1 rounded-xl border border-black/15 bg-white/92 p-1 shadow-sm backdrop-blur-md">
            <button
              type="button"
              onClick={() => applyZoom(scale - 0.5)}
              disabled={scale <= MIN_ZOOM}
              aria-label="Zoom out"
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-[var(--foreground)] hover:bg-[var(--surface-muted)] disabled:opacity-35 transition-colors"
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <span className="font-mono-tabular min-w-[46px] text-center text-xs font-semibold text-[var(--foreground)]">
              {scale.toFixed(1)}×
            </span>
            <button
              type="button"
              onClick={() => applyZoom(scale + 0.5)}
              disabled={scale >= MAX_ZOOM}
              aria-label="Zoom in"
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-[var(--foreground)] hover:bg-[var(--surface-muted)] disabled:opacity-35 transition-colors"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
            {scale > 1 && (
              <button
                type="button"
                onClick={resetZoom}
                className="flex min-h-[40px] items-center gap-1 rounded-lg px-2.5 text-xs font-medium text-[var(--primary)] hover:bg-blue-50 transition-colors whitespace-nowrap"
              >
                <Maximize2 className="h-3.5 w-3.5" />
                Fit
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowOverlays((v) => !v)}
            className="pointer-events-auto flex min-h-[44px] items-center gap-1.5 rounded-xl border border-black/15 bg-white/92 px-3 text-xs font-medium text-[var(--foreground)] shadow-sm backdrop-blur-md hover:bg-white transition-colors whitespace-nowrap"
          >
            {showOverlays ? (
              <>
                <EyeOff className="h-3.5 w-3.5" />
                Hide Pins
              </>
            ) : (
              <>
                <Eye className="h-3.5 w-3.5" />
                Show Pins
              </>
            )}
          </button>
        </div>
      </div>

      {/* Multi-Photo Filmstrip (shown whenever 2+ photos are in the session) */}
      {photos.length > 1 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {photos.map((photo, idx) => {
            const isActive = photo.photoId === activePhoto.photoId;
            const highCount = photo.pins.filter((p) =>
              isPinTradeTarget(p, settings)
            ).length;

            return (
              <button
                key={photo.photoId}
                type="button"
                onClick={() => onSelectPhoto(photo.photoId)}
                className={`group relative flex shrink-0 items-center gap-2.5 rounded-xl border p-1.5 pr-3 text-left transition-colors min-h-[48px] ${
                  isActive
                    ? 'border-[var(--primary)] bg-blue-50/70'
                    : 'border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-muted)]'
                }`}
              >
                <img
                  src={photo.previewDataUrl}
                  alt={photo.name}
                  referrerPolicy="no-referrer"
                  className="h-10 w-12 rounded-lg object-cover"
                />
                <div className="flex flex-col">
                  <span className="text-xs font-semibold text-[var(--foreground)] whitespace-nowrap">
                    Photo {idx + 1}
                  </span>
                  <span className="text-[11px] text-[var(--muted-foreground)] whitespace-nowrap">
                    {photo.triageStatus === 'scanning'
                      ? 'Scanning...'
                      : `${photo.pins.length} pins · ${highCount} finds`}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

interface PinOverlayMarkerProps {
  pin: DetectedPin;
  tier: ReturnType<typeof computePinTier>;
  chaserStatus: ChaserStatus;
  isSelected: boolean;
  isVerifying: boolean;
  isHighlighted: boolean;
  showScrapperBadges: boolean;
  labelInvScale: number;
  topPct: number;
  leftPct: number;
  widthPct: number;
  heightPct: number;
  onTap: () => void;
}

const PinOverlayMarker: React.FC<PinOverlayMarkerProps> = ({
  pin,
  tier,
  chaserStatus,
  isSelected,
  isVerifying,
  isHighlighted,
  showScrapperBadges,
  labelInvScale,
  topPct,
  leftPct,
  widthPct,
  heightPct,
  onTap,
}) => {
  const val = pin.valuation;
  const hasScrapperRisk =
    showScrapperBadges &&
    val &&
    (val.scrapperRisk === 'elevated' || val.scrapperRisk === 'high');
  const isStale = Boolean(val?.fromCache && val?.isStaleOver30Days);

  // Compact dot for common/low-value non-chaser pins so crowded boards stay crystal-clear
  if (!isHighlighted) {
    return (
      <button
        type="button"
        data-pin-marker="true"
        onClick={(e) => {
          e.stopPropagation();
          onTap();
        }}
        title={`${pin.visualLabel}${val ? ` ($${Math.round(val.estimatedMedianUsd)})` : ''}`}
        style={{
          top: `${topPct}%`,
          left: `${leftPct}%`,
          width: `${widthPct}%`,
          height: `${heightPct}%`,
        }}
        className="group absolute z-10 flex items-center justify-center rounded-md border border-white/35 bg-black/10 hover:border-white hover:bg-black/25 focus-visible:outline-2 focus-visible:outline-white transition-colors"
      >
        <span
          style={{ transform: `scale(${labelInvScale})` }}
          className="h-2.5 w-2.5 rounded-full border border-white/90 bg-slate-900/75 shadow-sm group-hover:scale-125 transition-transform"
        />
      </button>
    );
  }

  let borderClass = 'border-white/80 bg-white/10';
  let badgeBg = 'bg-[#111318] text-white border-white/25';

  if (chaserStatus === 'super_chaser') {
    borderClass =
      'border-fuchsia-400 bg-fuchsia-500/15 shadow-[0_0_0_1px_rgba(0,0,0,0.55)]';
    badgeBg = 'bg-[#111318] text-fuchsia-300 border-fuchsia-400/90';
  } else if (tier === 'grail') {
    borderClass =
      'border-amber-400 bg-amber-400/12 shadow-[0_0_0_1px_rgba(0,0,0,0.5)]';
    badgeBg = 'bg-[#111318] text-amber-300 border-amber-400/80';
  } else if (chaserStatus === 'chaser') {
    borderClass =
      'border-violet-400 bg-violet-500/14 shadow-[0_0_0_1px_rgba(0,0,0,0.5)]';
    badgeBg = 'bg-[#111318] text-violet-300 border-violet-400/85';
  } else if (tier === 'good') {
    borderClass =
      'border-emerald-400 bg-emerald-400/12 shadow-[0_0_0_1px_rgba(0,0,0,0.5)]';
    badgeBg = 'bg-[#111318] text-emerald-300 border-emerald-400/80';
  } else if (isVerifying) {
    borderClass = 'border-sky-300 bg-sky-400/15';
    badgeBg = 'bg-[#111318]/95 text-sky-200 border-sky-300/60';
  }

  if (isSelected) {
    borderClass = `${borderClass} ring-2 ring-white ring-offset-1 ring-offset-black/50`;
  }

  // Flip badge below box if pin sits near top edge of photo
  const placeBadgeBelow = topPct < 9;
  const chaserShortLabel =
    chaserStatus === 'super_chaser'
      ? 'SUPER CHASER'
      : chaserStatus === 'chaser'
        ? 'CHASER'
        : null;

  return (
    <button
      type="button"
      data-pin-marker="true"
      onClick={(e) => {
        e.stopPropagation();
        onTap();
      }}
      style={{
        top: `${topPct}%`,
        left: `${leftPct}%`,
        width: `${widthPct}%`,
        height: `${heightPct}%`,
      }}
      className={`absolute z-20 rounded-lg border-2 transition-all focus-visible:outline-2 focus-visible:outline-white ${borderClass}`}
    >
      {/* Inverse-Scaled Price / Chaser / Status Callout Badge */}
      <div
        style={{
          transform: `translateX(-50%) scale(${labelInvScale})`,
          transformOrigin: placeBadgeBelow ? 'top center' : 'bottom center',
        }}
        className={`pointer-events-none absolute left-1/2 flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-semibold shadow-md whitespace-nowrap ${
          placeBadgeBelow ? 'top-full mt-1' : 'bottom-full mb-1'
        } ${badgeBg}`}
      >
        {isVerifying ? (
          <>
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>
              {chaserShortLabel
                ? `${chaserShortLabel} · ...`
                : pin.verificationStatus === 'requerying'
                  ? 'Re-query'
                  : 'Checking'}
            </span>
          </>
        ) : val ? (
          <>
            {chaserStatus !== 'none' ? (
              <Sparkles
                className={`h-3 w-3 shrink-0 ${
                  chaserStatus === 'super_chaser'
                    ? 'text-fuchsia-300'
                    : 'text-violet-300'
                }`}
              />
            ) : tier === 'grail' ? (
              <Crown className="h-3 w-3 text-amber-400 shrink-0" />
            ) : tier === 'good' ? (
              <Star className="h-3 w-3 text-emerald-400 shrink-0" />
            ) : null}
            {chaserShortLabel && (
              <span className="tracking-tight font-bold">
                {chaserStatus === 'super_chaser' ? 'SC' : 'CHASER'}
              </span>
            )}
            <span className="font-mono-tabular">
              ${Math.round(val.estimatedMedianUsd)}
              {val.confidence === 'low' ? '?' : ''}
            </span>
            {isStale && (
              <Clock
                aria-label="Cached over 30 days ago"
                className="h-2.5 w-2.5 text-orange-300 shrink-0"
              />
            )}
            {hasScrapperRisk && (
              <AlertTriangle
                aria-label="Check back for scrapper risk"
                className="h-2.5 w-2.5 text-rose-400 shrink-0"
              />
            )}
          </>
        ) : chaserShortLabel ? (
          <>
            <Sparkles
              className={`h-3 w-3 shrink-0 ${
                chaserStatus === 'super_chaser'
                  ? 'text-fuchsia-300'
                  : 'text-violet-300'
              }`}
            />
            <span>{chaserShortLabel}</span>
          </>
        ) : (
          <span>{pin.visualLabel}</span>
        )}
      </div>
    </button>
  );
};
