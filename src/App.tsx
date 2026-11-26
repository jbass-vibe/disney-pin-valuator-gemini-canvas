import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Clock,
  Crown,
  History,
  ImagePlus,
  Loader2,
  Plus,
  RefreshCw,
  ScanLine,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
} from 'lucide-react';
import {
  computePinTier,
  getPinChaserStatus,
  isPinTradeTarget,
  type DetectedPin,
  type ScannedPhoto,
  type ScanSession,
  type UserSettings,
  type VerifyCandidateInput,
} from './shared/contracts.ts';
import { ZoomablePinCanvas } from './components/ZoomablePinCanvas.tsx';
import { PinInspector } from './components/PinInspector.tsx';
import {
  cropBoardRegion,
  cropPinFromPhoto,
  preparePhotoFromFile,
  preparePhotoFromUrl,
  type PreparedPhoto,
} from './utils/imageEngine.ts';
import {
  apiDetectBoardRegion,
  apiInvalidateCacheKey,
  apiRequeryPin,
  apiTriageBoard,
  apiVerifyStream,
} from './utils/scanApi.ts';
import {
  clearScanHistory,
  deleteScanFromHistory,
  loadScanHistory,
  loadUserSettings,
  saveScanSessionToHistory,
  saveUserSettings,
} from './utils/storage.ts';

// Lazy-load secondary views so the primary Scanner viewfinder loads immediately on park LTE
const SettingsPanel = React.lazy(() =>
  import('./components/SettingsPanel.tsx').then((m) => ({
    default: m.SettingsPanel,
  }))
);
const HistoryView = React.lazy(() =>
  import('./components/HistoryView.tsx').then((m) => ({
    default: m.HistoryView,
  }))
);

type AppTab = 'scan' | 'history' | 'settings';

const SAMPLE_BOARDS = [
  {
    id: 'sample-lanyard',
    title: 'Disneyland Lanyard',
    subtitle: '12 pins · Villains, Star Wars LR, Haunted Mansion',
    url: '/src/assets/images/sample_lanyard_pins_1795722574478.jpg',
  },
  {
    id: 'sample-cork',
    title: 'Park Cork Board',
    subtitle: '15 pins · Castles, Teacups, Crests & Icons',
    url: '/src/assets/images/sample_cork_board_1795722609065.jpg',
  },
];

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('scan');
  const [settings, setSettings] = useState<UserSettings>(() => loadUserSettings());
  const [history, setHistory] = useState<ScanSession[]>(() => loadScanHistory());

  const [session, setSession] = useState<ScanSession | null>(null);
  const [activePhotoId, setActivePhotoId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [selectedCropUrl, setSelectedCropUrl] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    pinId: string;
    nonce: number;
  } | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [visionNoticeDismissed, setVisionNoticeDismissed] = useState(false);
  const [isRefreshingStaleBatch, setIsRefreshingStaleBatch] = useState(false);

  // Full-resolution & triage buffers kept in memory for instant zero-reupload Retry Scan
  const fullResMapRef = useRef<Map<string, string>>(new Map());
  const boardDetectBufferMapRef = useRef<
    Map<string, { base64: string; mimeType: string }>
  >(new Map());
  const triageBufferMapRef = useRef<
    Map<string, { base64: string; mimeType: string }>
  >(new Map());
  const verifyAbortRef = useRef<AbortController | null>(null);
  const sessionRef = useRef<ScanSession | null>(null);
  sessionRef.current = session;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  const handleUpdateSettings = (next: UserSettings) => {
    setSettings(next);
    saveUserSettings(next);
  };

  const pendingPersistRef = useRef(false);

  const persistCurrentSession = useCallback((nextSession: ScanSession) => {
    const hasAnyDone = nextSession.photos.some((p) => p.triageStatus === 'done');
    if (!hasAnyDone) return;
    const updatedHistory = saveScanSessionToHistory(nextSession);
    setHistory(updatedHistory);
  }, []);

  useEffect(() => {
    if (!pendingPersistRef.current || !session) return;
    pendingPersistRef.current = false;
    persistCurrentSession(session);
  }, [session, persistCurrentSession]);

  const updateSessionState = useCallback(
    (
      updater: (prev: ScanSession | null) => ScanSession | null,
      shouldPersist = false
    ) => {
      if (shouldPersist) {
        pendingPersistRef.current = true;
      }
      setSession((prev) => updater(prev));
    },
    []
  );

  const selectedPin = useMemo(() => {
    if (!session || !selectedPinId) return null;
    for (const p of session.photos) {
      const found = p.pins.find((pin) => pin.pinId === selectedPinId);
      if (found) return found;
    }
    return null;
  }, [session, selectedPinId]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedPin || !session) {
      setSelectedCropUrl(null);
      return;
    }
    if (selectedPin.cropDataUrl) {
      setSelectedCropUrl(selectedPin.cropDataUrl);
      return;
    }
    const photo = session.photos.find((p) => p.photoId === selectedPin.photoId);
    const sourceUrl =
      fullResMapRef.current.get(selectedPin.photoId) || photo?.previewDataUrl;
    if (!sourceUrl) {
      setSelectedCropUrl(null);
      return;
    }

    cropPinFromPhoto(sourceUrl, selectedPin.box2d, {
      paddingRatio: 0.08,
      maxEdge: 768,
      quality: 0.96,
    })
      .then(({ cropDataUrl }) => {
        if (!cancelled) setSelectedCropUrl(cropDataUrl);
      })
      .catch(() => {
        if (!cancelled) setSelectedCropUrl(null);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedPin?.pinId, selectedPin?.photoId, selectedPin?.cropDataUrl, session]);

  const runStage2Verification = useCallback(
    async (
      candidates: Array<{
        pin: DetectedPin;
        sourceDataUrl: string;
        forceRefresh?: boolean;
      }>
    ) => {
      if (candidates.length === 0) return;

      const pinIds = new Set(candidates.map((c) => c.pin.pinId));
      updateSessionState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          photos: prev.photos.map((photo) => ({
            ...photo,
            pins: photo.pins.map((pin) =>
              pinIds.has(pin.pinId)
                ? {
                    ...pin,
                    verificationStatus: 'verifying',
                    errorMessage: undefined,
                  }
                : pin
            ),
          })),
        };
      });

      const controller = new AbortController();
      verifyAbortRef.current = controller;

      const payloadCandidates: VerifyCandidateInput[] = [];
      for (const item of candidates) {
        if (controller.signal.aborted) break;
        try {
          const cropped = await cropPinFromPhoto(
            item.sourceDataUrl,
            item.pin.box2d,
            { paddingRatio: 0.08, maxEdge: 768, quality: 0.96 }
          );

          updateSessionState((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              photos: prev.photos.map((photo) =>
                photo.photoId === item.pin.photoId
                  ? {
                      ...photo,
                      pins: photo.pins.map((p) =>
                        p.pinId === item.pin.pinId
                          ? { ...p, cropDataUrl: cropped.cropDataUrl }
                          : p
                      ),
                    }
                  : photo
              ),
            };
          });

          payloadCandidates.push({
            pinId: item.pin.pinId,
            photoId: item.pin.photoId,
            visualLabel: item.pin.visualLabel,
            identitySlots: item.pin.identitySlots,
            rarityCues: item.pin.rarityCues,
            chaserStatus: getPinChaserStatus(item.pin),
            scanPriority: item.pin.scanPriority,
            cropBase64: cropped.cropBase64,
            mimeType: cropped.mimeType,
            forceRefresh: item.forceRefresh,
          });
        } catch {
          updateSessionState((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              photos: prev.photos.map((photo) => ({
                ...photo,
                pins: photo.pins.map((p) =>
                  p.pinId === item.pin.pinId
                    ? {
                        ...p,
                        verificationStatus: 'error',
                        errorMessage: 'Could not crop pin image.',
                      }
                    : p
                ),
              })),
            };
          });
        }
      }

      if (payloadCandidates.length === 0 || controller.signal.aborted) return;

      try {
        await apiVerifyStream(
          {
            candidates: payloadCandidates,
            autoRefreshOver30Days: settings.autoRefreshOver30Days,
            ebayLookbackDays: settings.ebayLookbackDays,
          },
          {
            onPinResult: ({ pinId, photoId, valuation }) => {
              updateSessionState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  photos: prev.photos.map((photo) =>
                    photo.photoId === photoId
                      ? {
                          ...photo,
                          pins: photo.pins.map((p) =>
                            p.pinId === pinId
                              ? {
                                  ...p,
                                  verificationStatus: valuation.fromCache
                                    ? 'cached'
                                    : 'verified',
                                  valuation,
                                  errorMessage: undefined,
                                }
                              : p
                          ),
                        }
                      : photo
                  ),
                };
              }, true);
            },
            onPinError: ({ pinId, photoId, error }) => {
              updateSessionState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  photos: prev.photos.map((photo) =>
                    photo.photoId === photoId
                      ? {
                          ...photo,
                          pins: photo.pins.map((p) =>
                            p.pinId === pinId
                              ? {
                                  ...p,
                                  verificationStatus: 'error',
                                  errorMessage: error,
                                }
                              : p
                          ),
                        }
                      : photo
                  ),
                };
              }, true);
            },
            onQuotaPaused: ({ error }) => {
              updateSessionState((prev) => {
                if (!prev) return prev;
                return {
                  ...prev,
                  photos: prev.photos.map((photo) => ({
                    ...photo,
                    pins: photo.pins.map((p) =>
                      p.verificationStatus === 'verifying'
                        ? { ...p, verificationStatus: 'idle' }
                        : p
                    ),
                  })),
                };
              }, true);
              setGlobalError(error);
            },
            onDone: () => {
              if (sessionRef.current) {
                persistCurrentSession(sessionRef.current);
              }
            },
          },
          controller.signal
        );
      } catch (err) {
        const isAbort =
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError') ||
          controller.signal.aborted;
        if (isAbort) {
          updateSessionState((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              photos: prev.photos.map((photo) => ({
                ...photo,
                pins: photo.pins.map((p) =>
                  p.verificationStatus === 'verifying'
                    ? { ...p, verificationStatus: 'idle' }
                    : p
                ),
              })),
            };
          });
        } else {
          const msg =
            err instanceof Error ? err.message : 'Verification stream interrupted.';
          setGlobalError(msg);
        }
      } finally {
        if (verifyAbortRef.current === controller) {
          verifyAbortRef.current = null;
        }
      }
    },
    [
      persistCurrentSession,
      settings.autoRefreshOver30Days,
      settings.ebayLookbackDays,
      updateSessionState,
    ]
  );

  const handleStopVerification = useCallback(() => {
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    updateSessionState((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        photos: prev.photos.map((photo) => ({
          ...photo,
          pins: photo.pins.map((p) =>
            p.verificationStatus === 'verifying'
              ? { ...p, verificationStatus: 'idle' }
              : p
          ),
        })),
      };
    });
  }, [updateSessionState]);

  const scanPhotoById = useCallback(
    async (photoId: string, fallbackPreviewUrl: string) => {
      const triageBuf = triageBufferMapRef.current.get(photoId);
      const fullResUrl = fullResMapRef.current.get(photoId) || fallbackPreviewUrl;
      if (!triageBuf) {
        setGlobalError('Photo buffer missing. Please re-select the photo.');
        return;
      }

      setGlobalError(null);
      updateSessionState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          photos: prev.photos.map((photo) =>
            photo.photoId === photoId
              ? { ...photo, triageStatus: 'scanning', triageError: undefined }
              : photo
          ),
        };
      });

      try {
        // Step 1A: Detect board/lanyard region & auto-crop from native full-res photo to boost pin pixel density 2x-3x
        let triageBase64 = triageBuf.base64;
        let triageMimeType = triageBuf.mimeType;
        let regionBox: [number, number, number, number] | undefined;

        const detectBuf = boardDetectBufferMapRef.current.get(photoId);
        if (detectBuf) {
          try {
            const regionRes = await apiDetectBoardRegion({
              photoId,
              imageBase64: detectBuf.base64,
              mimeType: detectBuf.mimeType,
            });
            if (regionRes.regionBox) {
              const [ry1, rx1, ry2, rx2] = regionRes.regionBox;
              const areaFrac = ((ry2 - ry1) * (rx2 - rx1)) / 1_000_000;
              if (areaFrac > 0.04 && areaFrac < 0.78) {
                const croppedBoard = await cropBoardRegion(
                  fullResUrl,
                  regionRes.regionBox,
                  0.04,
                  2048,
                  0.9
                );
                triageBase64 = croppedBoard.base64;
                triageMimeType = croppedBoard.mimeType;
                regionBox = croppedBoard.appliedBox;
              }
            }
          } catch {
            // Fall back cleanly to full-frame 2048px triage
          }
        }

        const triageRes = await apiTriageBoard({
          photoId,
          imageBase64: triageBase64,
          mimeType: triageMimeType,
          regionBox,
        });

        updateSessionState((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            photos: prev.photos.map((photo) =>
              photo.photoId === photoId
                ? {
                    ...photo,
                    triageStatus: 'done',
                    triageElapsedMs: triageRes.elapsedMs,
                    triageError: undefined,
                    pins: triageRes.pins,
                  }
                : photo
            ),
          };
        }, true);

        const queuePins = settings.verifyAllPins
          ? triageRes.pins
          : triageRes.pins.filter(
              (p, idx) =>
                p.triagePriority === 'candidate' ||
                p.scanPriority === 1 ||
                getPinChaserStatus(p) !== 'none' ||
                idx < 10
            );

        const candidatesToVerify = queuePins.map((pin) => ({
          pin,
          sourceDataUrl: fullResUrl,
        }));

        await runStage2Verification(candidatesToVerify);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Photo analysis failed.';
        updateSessionState((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            photos: prev.photos.map((photo) =>
              photo.photoId === photoId
                ? {
                    ...photo,
                    triageStatus: 'error',
                    triageError: msg,
                  }
                : photo
            ),
          };
        });
        setGlobalError(msg);
      }
    },
    [runStage2Verification, settings.verifyAllPins, updateSessionState]
  );

  const processPreparedPhotos = useCallback(
    async (
      items: Array<{ name: string; prepared: PreparedPhoto }>,
      appendToExisting = false
    ) => {
      setGlobalError(null);
      setActiveTab('scan');

      const newPhotos: ScannedPhoto[] = items.map(({ name, prepared }) => {
        const photoId = uid('photo');
        fullResMapRef.current.set(photoId, prepared.fullResDataUrl);
        boardDetectBufferMapRef.current.set(photoId, {
          base64: prepared.boardDetectBase64,
          mimeType: prepared.triageMimeType,
        });
        triageBufferMapRef.current.set(photoId, {
          base64: prepared.triageBase64,
          mimeType: prepared.triageMimeType,
        });
        return {
          photoId,
          name,
          previewDataUrl: prepared.previewDataUrl,
          naturalWidth: prepared.naturalWidth,
          naturalHeight: prepared.naturalHeight,
          triageStatus: 'scanning',
          pins: [],
        };
      });

      if (appendToExisting && sessionRef.current) {
        updateSessionState((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            photos: [...prev.photos, ...newPhotos],
          };
        });
        setActivePhotoId(newPhotos[0].photoId);
      } else {
        const title =
          items.length === 1
            ? items[0].name.replace(/\.[^.]+$/, '')
            : `Pin Board Scan (${items.length} photos)`;
        const nextSession: ScanSession = {
          id: uid('scan'),
          createdAt: new Date().toISOString(),
          title,
          photos: newPhotos,
        };
        setSession(nextSession);
        setActivePhotoId(newPhotos[0].photoId);
        setSelectedPinId(null);
        setVisionNoticeDismissed(false);
      }

      await Promise.all(
        newPhotos.map((photo) =>
          scanPhotoById(photo.photoId, photo.previewDataUrl)
        )
      );
    },
    [scanPhotoById, updateSessionState]
  );

  const handleFilesSelected = async (
    files: FileList | null,
    appendToExisting = false
  ) => {
    if (!files || files.length === 0) return;
    const picked = Array.from(files).slice(0, 6);
    try {
      const prepared = await Promise.all(
        picked.map(async (file) => ({
          name: file.name || 'Pin Board Photo',
          prepared: await preparePhotoFromFile(file),
        }))
      );
      await processPreparedPhotos(prepared, appendToExisting);
    } catch (err) {
      setGlobalError(
        err instanceof Error ? err.message : 'Could not read selected image.'
      );
    }
  };

  const handleLoadSample = async (sample: (typeof SAMPLE_BOARDS)[number]) => {
    try {
      setGlobalError(null);
      const prepared = await preparePhotoFromUrl(sample.url);
      await processPreparedPhotos([{ name: sample.title, prepared }], false);
    } catch (err) {
      setGlobalError(
        err instanceof Error ? err.message : 'Could not load sample board.'
      );
    }
  };

  const handleRequeryPin = async (
    pin: DetectedPin,
    options: { userHint?: string; widerCrop?: boolean }
  ) => {
    const photo = session?.photos.find((p) => p.photoId === pin.photoId);
    const sourceUrl =
      fullResMapRef.current.get(pin.photoId) || photo?.previewDataUrl;
    if (!sourceUrl) return;

    updateSessionState((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        photos: prev.photos.map((p) =>
          p.photoId === pin.photoId
            ? {
                ...p,
                pins: p.pins.map((item) =>
                  item.pinId === pin.pinId
                    ? {
                        ...item,
                        verificationStatus: 'requerying',
                        errorMessage: undefined,
                      }
                    : item
                ),
              }
            : p
        ),
      };
    });

    try {
      const cropped = await cropPinFromPhoto(sourceUrl, pin.box2d, {
        paddingRatio: options.widerCrop ? 0.24 : 0.12,
        maxEdge: 1024,
        quality: 0.96,
      });

      const res = await apiRequeryPin({
        pinId: pin.pinId,
        photoId: pin.photoId,
        cropBase64: cropped.cropBase64,
        mimeType: cropped.mimeType,
        previousLabel: pin.valuation?.pinTitle || pin.visualLabel,
        previousCompositeKey: pin.valuation?.compositeKey || undefined,
        userHint: options.userHint,
        ebayLookbackDays: settings.ebayLookbackDays,
      });

      updateSessionState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          photos: prev.photos.map((p) =>
            p.photoId === pin.photoId
              ? {
                  ...p,
                  pins: p.pins.map((item) =>
                    item.pinId === pin.pinId
                      ? {
                          ...item,
                          cropDataUrl: cropped.cropDataUrl,
                          verificationStatus: 'verified',
                          valuation: res.valuation,
                          errorMessage: undefined,
                        }
                      : item
                  ),
                }
              : p
          ),
        };
      }, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Re-query failed.';
      updateSessionState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          photos: prev.photos.map((p) =>
            p.photoId === pin.photoId
              ? {
                  ...p,
                  pins: p.pins.map((item) =>
                    item.pinId === pin.pinId
                      ? {
                          ...item,
                          verificationStatus: 'error',
                          errorMessage: msg,
                        }
                      : item
                  ),
                }
              : p
          ),
        };
      });
    }
  };

  const handleRefreshStalePin = async (pin: DetectedPin) => {
    const photo = session?.photos.find((p) => p.photoId === pin.photoId);
    const sourceUrl =
      fullResMapRef.current.get(pin.photoId) || photo?.previewDataUrl;
    if (!sourceUrl) return;
    await runStage2Verification([
      { pin, sourceDataUrl: sourceUrl, forceRefresh: true },
    ]);
  };

  const handleRefreshAllStale = async () => {
    if (!session) return;
    const staleList: Array<{
      pin: DetectedPin;
      sourceDataUrl: string;
      forceRefresh: boolean;
    }> = [];
    for (const photo of session.photos) {
      const sourceUrl =
        fullResMapRef.current.get(photo.photoId) || photo.previewDataUrl;
      for (const pin of photo.pins) {
        if (pin.valuation?.fromCache && pin.valuation.isStaleOver30Days) {
          staleList.push({ pin, sourceDataUrl: sourceUrl, forceRefresh: true });
        }
      }
    }
    if (staleList.length === 0) return;
    setIsRefreshingStaleBatch(true);
    try {
      await runStage2Verification(staleList);
    } finally {
      setIsRefreshingStaleBatch(false);
    }
  };

  const handleRetryFailedPins = async () => {
    if (!session) return;
    const failedList: Array<{
      pin: DetectedPin;
      sourceDataUrl: string;
    }> = [];
    for (const photo of session.photos) {
      const sourceUrl =
        fullResMapRef.current.get(photo.photoId) || photo.previewDataUrl;
      for (const pin of photo.pins) {
        if (pin.verificationStatus === 'error') {
          failedList.push({ pin, sourceDataUrl: sourceUrl });
        }
      }
    }
    if (failedList.length > 0) {
      setGlobalError(null);
      await runStage2Verification(failedList);
    }
  };

  const handleVerifyUnpricedPins = async () => {
    if (!session) return;
    const unpricedList: Array<{
      pin: DetectedPin;
      sourceDataUrl: string;
    }> = [];
    for (const photo of session.photos) {
      const sourceUrl =
        fullResMapRef.current.get(photo.photoId) || photo.previewDataUrl;
      for (const pin of photo.pins) {
        if (pin.verificationStatus === 'idle' && !pin.valuation) {
          unpricedList.push({ pin, sourceDataUrl: sourceUrl });
        }
      }
    }
    if (unpricedList.length > 0) {
      setGlobalError(null);
      await runStage2Verification(unpricedList);
    }
  };

  const handleReportWrongMatch = async (pin: DetectedPin) => {
    if (pin.valuation?.compositeKey) {
      try {
        await apiInvalidateCacheKey(pin.valuation.compositeKey);
      } catch {
        // Proceed with fresh re-query even if invalidation request failed
      }
    }
    await handleRequeryPin(pin, { widerCrop: true });
  };

  const handleToggleTraded = (pin: DetectedPin) => {
    updateSessionState((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        photos: prev.photos.map((photo) =>
          photo.photoId === pin.photoId
            ? {
                ...photo,
                pins: photo.pins.map((item) =>
                  item.pinId === pin.pinId
                    ? { ...item, traded: !item.traded }
                    : item
                ),
              }
            : photo
        ),
      };
    }, true);
  };

  const sessionMetrics = useMemo(() => {
    if (!session) {
      return {
        allPins: [] as DetectedPin[],
        topFinds: [] as DetectedPin[],
        grailCount: 0,
        goodCount: 0,
        chaserCount: 0,
        staleCount: 0,
        errorCount: 0,
        verifyingCount: 0,
        verifiedCount: 0,
        unpricedCount: 0,
        hasVisionEstimate: false,
        isScanning: false,
      };
    }

    const allPins = session.photos.flatMap((p) => p.pins);
    const isScanning = session.photos.some((p) => p.triageStatus === 'scanning');
    let grailCount = 0;
    let goodCount = 0;
    let chaserCount = 0;
    let staleCount = 0;
    let errorCount = 0;
    let verifyingCount = 0;
    let verifiedCount = 0;
    let unpricedCount = 0;
    let hasVisionEstimate = false;

    const valuedFinds: DetectedPin[] = [];
    for (const pin of allPins) {
      const tier = computePinTier(pin, settings);
      const chaser = getPinChaserStatus(pin);
      if (tier === 'grail') grailCount++;
      if (tier === 'good') goodCount++;
      if (chaser !== 'none') chaserCount++;
      if (pin.valuation?.fromCache && pin.valuation.isStaleOver30Days) {
        staleCount++;
      }
      if (pin.valuation?.pricingMode === 'vision_estimate') {
        hasVisionEstimate = true;
      }
      if (pin.verificationStatus === 'error') {
        errorCount++;
      } else if (
        pin.verificationStatus === 'verifying' ||
        pin.verificationStatus === 'requerying'
      ) {
        verifyingCount++;
      } else if (
        pin.verificationStatus === 'verified' ||
        pin.verificationStatus === 'cached'
      ) {
        verifiedCount++;
      } else if (pin.verificationStatus === 'idle' && !pin.valuation) {
        unpricedCount++;
      }
      if (isPinTradeTarget(pin, settings)) {
        valuedFinds.push(pin);
      }
    }

    const chaserRank = (p: DetectedPin) => {
      const cs = getPinChaserStatus(p);
      return cs === 'super_chaser' ? 2 : cs === 'chaser' ? 1 : 0;
    };
    valuedFinds.sort((a, b) => {
      const diffPrice =
        (b.valuation?.estimatedMedianUsd ?? -1) -
        (a.valuation?.estimatedMedianUsd ?? -1);
      if (Math.abs(diffPrice) > 0.01) return diffPrice;
      return chaserRank(b) - chaserRank(a);
    });

    return {
      allPins,
      topFinds: valuedFinds,
      grailCount,
      goodCount,
      chaserCount,
      staleCount,
      errorCount,
      verifyingCount,
      verifiedCount,
      unpricedCount,
      hasVisionEstimate,
      isScanning,
    };
  }, [session, settings]);

  const activePhotoObj = useMemo(() => {
    if (!session) return null;
    return (
      session.photos.find((p) => p.photoId === activePhotoId) ||
      session.photos[0] ||
      null
    );
  }, [session, activePhotoId]);

  const handleFocusPinFromList = (pin: DetectedPin) => {
    setActivePhotoId(pin.photoId);
    setSelectedPinId(pin.pinId);
    setFocusRequest({ pinId: pin.pinId, nonce: Date.now() });
  };

  return (
    <div className="min-h-screen w-full overflow-x-hidden bg-[var(--background)] text-[var(--foreground)] pb-20 lg:pb-10">
      {/* Hidden File & Camera Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFilesSelected(
            e.target.files,
            Boolean(
              session &&
                activeTab === 'scan' &&
                e.currentTarget.dataset.append === 'true'
            )
          );
          e.currentTarget.value = '';
          delete e.currentTarget.dataset.append;
        }}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          handleFilesSelected(e.target.files, false);
          e.currentTarget.value = '';
        }}
      />

      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur-md">
        <div className="mx-auto flex h-[52px] lg:h-16 max-w-7xl items-center justify-between gap-8 px-4 lg:px-8">
          <button
            type="button"
            onClick={() => setActiveTab('scan')}
            className="font-display text-lg lg:text-xl font-bold tracking-tight text-[var(--foreground)] whitespace-nowrap shrink-0"
          >
            PinScout
          </button>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-[var(--muted-foreground)]">
            <button
              type="button"
              onClick={() => setActiveTab('scan')}
              className={`py-1 whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'scan'
                  ? 'text-[var(--foreground)] font-semibold underline decoration-[var(--primary)] decoration-2 underline-offset-8'
                  : 'hover:text-[var(--foreground)]'
              }`}
            >
              Scanner
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              className={`py-1 whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'history'
                  ? 'text-[var(--foreground)] font-semibold underline decoration-[var(--primary)] decoration-2 underline-offset-8'
                  : 'hover:text-[var(--foreground)]'
              }`}
            >
              History
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className={`py-1 whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'settings'
                  ? 'text-[var(--foreground)] font-semibold underline decoration-[var(--primary)] decoration-2 underline-offset-8'
                  : 'hover:text-[var(--foreground)]'
              }`}
            >
              Thresholds
            </button>
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveTab('scan');
                if (fileInputRef.current) {
                  delete fileInputRef.current.dataset.append;
                  fileInputRef.current.click();
                }
              }}
              className="flex min-h-[40px] items-center gap-2 rounded-xl bg-[var(--primary)] px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0"
            >
              <Camera className="h-4 w-4" />
              New Scan
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-7xl px-4 py-5 lg:px-8 lg:py-7">
        {globalError && (
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
              <span>{globalError}</span>
            </div>
            <div className="flex items-center gap-3">
              {activePhotoObj?.triageStatus === 'error' && (
                <button
                  type="button"
                  onClick={() =>
                    scanPhotoById(
                      activePhotoObj.photoId,
                      activePhotoObj.previewDataUrl
                    )
                  }
                  className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800 whitespace-nowrap"
                >
                  Retry Scan
                </button>
              )}
              <button
                type="button"
                onClick={() => setGlobalError(null)}
                className="text-xs font-semibold text-rose-700 hover:underline whitespace-nowrap"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {activeTab === 'scan' &&
          sessionMetrics.hasVisionEstimate &&
          !visionNoticeDismissed && (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-950">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                <span>
                  Live Google Search grounding reached this key&apos;s quota limit, so prices shown are Gemini Vision visual appraisals. Select a billing-enabled key in{' '}
                  <strong>Settings &gt; Secrets</strong> for live eBay sold links.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setVisionNoticeDismissed(true)}
                className="font-semibold text-amber-800 hover:underline whitespace-nowrap"
              >
                Dismiss
              </button>
            </div>
          )}

        {(activeTab === 'settings' || activeTab === 'history') && (
          <Suspense
            fallback={
              <div className="mx-auto max-w-2xl rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center text-sm text-[var(--muted-foreground)]">
                Loading view...
              </div>
            }
          >
            {activeTab === 'settings' ? (
              <SettingsPanel
                settings={settings}
                onUpdateSettings={handleUpdateSettings}
              />
            ) : (
              <HistoryView
                sessions={history}
                settings={settings}
                onOpenSession={(archived) => {
                  setSession(archived);
                  setActivePhotoId(archived.photos[0]?.photoId || null);
                  setSelectedPinId(null);
                  setActiveTab('scan');
                }}
                onDeleteSession={(id) => setHistory(deleteScanFromHistory(id))}
                onClearAll={() => {
                  clearScanHistory();
                  setHistory([]);
                }}
              />
            )}
          </Suspense>
        )}

        {activeTab === 'scan' && !session && (
          <div className="mx-auto max-w-5xl">
            <div className="grid gap-8 lg:grid-cols-[1.15fr_0.85fr] lg:items-stretch">
              <div className="flex flex-col justify-between rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6 lg:p-10">
                <div>
                  <p className="text-xs font-semibold text-[var(--primary)]">
                    Disneyland Pin Trading Viewfinder
                  </p>
                  <h1 className="mt-2 font-display text-3xl font-bold tracking-tight text-[var(--foreground)] lg:text-4xl">
                    Spot the real grails on any pin board in seconds.
                  </h1>
                  <p className="mt-3 max-w-xl text-sm leading-relaxed text-[var(--muted-foreground)] lg:text-base">
                    Snap a cast member board, lanyard, or loose collection. PinScout locates every pin, zooms cleanly into tight clusters, verifies live eBay sold comps, and alerts you to counterfeit scrapper risk before you trade.
                  </p>
                </div>

                <div className="mt-8 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="flex min-h-[48px] items-center gap-2 rounded-xl bg-[var(--primary)] px-5 py-3 text-sm font-semibold text-white hover:bg-blue-800 transition-colors whitespace-nowrap"
                  >
                    <Camera className="h-4 w-4" />
                    Take Photo
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (fileInputRef.current) {
                        delete fileInputRef.current.dataset.append;
                        fileInputRef.current.click();
                      }
                    }}
                    className="flex min-h-[48px] items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-5 py-3 text-sm font-semibold text-[var(--foreground)] hover:bg-[var(--surface-muted)] transition-colors whitespace-nowrap"
                  >
                    <ImagePlus className="h-4 w-4" />
                    Upload Photos (1–6)
                  </button>
                </div>

                <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[var(--border)] pt-4 text-xs text-[var(--muted-foreground)]">
                  <span>Good Find: ${settings.goodMinUsd}+</span>
                  <span aria-hidden="true">·</span>
                  <span>Grail: ${settings.grailMinUsd}+</span>
                  <span aria-hidden="true">·</span>
                  <span>eBay sold ({settings.ebayLookbackDays}d)</span>
                  <span aria-hidden="true">·</span>
                  <span>Auto-flags Chasers</span>
                </div>
              </div>

              <div className="flex flex-col justify-between rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-6">
                <div>
                  <h2 className="font-display text-lg font-bold text-[var(--foreground)]">
                    Test with Sample Pin Boards
                  </h2>
                  <p className="mt-1 text-xs text-[var(--muted-foreground)]">
                    Try the live two-stage scan, zoomable overlay, and re-query workflow right now.
                  </p>
                </div>

                <div className="mt-4 flex flex-col gap-3">
                  {SAMPLE_BOARDS.map((sample) => (
                    <button
                      key={sample.id}
                      type="button"
                      onClick={() => handleLoadSample(sample)}
                      className="group flex items-center gap-3.5 rounded-2xl border border-[var(--border)] bg-[var(--background)] p-2.5 text-left hover:border-[var(--primary)] hover:bg-blue-50/40 transition-colors"
                    >
                      <img
                        src={sample.url}
                        alt={sample.title}
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="h-16 w-22 shrink-0 rounded-xl object-cover"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-display text-sm font-bold text-[var(--foreground)] group-hover:text-[var(--primary)]">
                          {sample.title}
                        </div>
                        <div className="mt-0.5 text-xs text-[var(--muted-foreground)]">
                          {sample.subtitle}
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'scan' && session && (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <h1 className="font-display text-base font-bold text-[var(--foreground)]">
                  {session.title}
                </h1>
                <div className="flex items-center gap-2.5 text-xs text-[var(--muted-foreground)]">
                  {sessionMetrics.isScanning ? (
                    <span className="flex items-center gap-1.5 font-medium text-[var(--primary)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Detecting board &amp; pins...
                    </span>
                  ) : sessionMetrics.verifyingCount > 0 ? (
                    <span className="flex items-center gap-1.5 font-medium text-[var(--primary)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Pricing{' '}
                      <span className="font-mono-tabular">
                        {sessionMetrics.verifiedCount} /{' '}
                        {sessionMetrics.verifiedCount + sessionMetrics.verifyingCount}
                      </span>
                      ...
                    </span>
                  ) : (
                    <span>
                      {sessionMetrics.verifiedCount}/{sessionMetrics.allPins.length} pins priced
                    </span>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-amber-800">
                    <span className="font-mono-tabular">{sessionMetrics.grailCount}</span> Grail
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-emerald-800">
                    <span className="font-mono-tabular">{sessionMetrics.goodCount}</span> Good
                  </span>
                  {sessionMetrics.chaserCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-semibold text-fuchsia-800">
                        <span className="font-mono-tabular">{sessionMetrics.chaserCount}</span> Chaser
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {sessionMetrics.verifyingCount > 0 && (
                  <button
                    type="button"
                    onClick={handleStopVerification}
                    className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-semibold text-[var(--foreground)] hover:bg-[var(--surface-muted)] transition-colors whitespace-nowrap"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    Stop
                  </button>
                )}
                {!sessionMetrics.isScanning &&
                  sessionMetrics.verifyingCount === 0 &&
                  sessionMetrics.unpricedCount > 0 && (
                    <button
                      type="button"
                      onClick={handleVerifyUnpricedPins}
                      className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[var(--primary)] px-3 text-xs font-semibold text-white hover:bg-blue-800 transition-colors whitespace-nowrap"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Verify {sessionMetrics.unpricedCount} Unpriced
                    </button>
                  )}
                {activePhotoObj?.triageStatus === 'error' && (
                  <button
                    type="button"
                    onClick={() =>
                      scanPhotoById(
                        activePhotoObj.photoId,
                        activePhotoObj.previewDataUrl
                      )
                    }
                    className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 transition-colors whitespace-nowrap"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry Scan
                  </button>
                )}
                {sessionMetrics.errorCount > 0 && (
                  <button
                    type="button"
                    onClick={handleRetryFailedPins}
                    className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 transition-colors whitespace-nowrap"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry {sessionMetrics.errorCount} Failed
                  </button>
                )}
                {sessionMetrics.staleCount > 0 && (
                  <button
                    type="button"
                    disabled={isRefreshingStaleBatch}
                    onClick={handleRefreshAllStale}
                    className="flex min-h-[40px] items-center gap-1.5 rounded-xl bg-orange-600 px-3 text-xs font-semibold text-white hover:bg-orange-700 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <Clock className="h-3.5 w-3.5" />
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${isRefreshingStaleBatch ? 'animate-spin' : ''}`}
                    />
                    Refresh {sessionMetrics.staleCount} Stale (&gt;30d)
                  </button>
                )}
                {session.photos.length < 6 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (fileInputRef.current) {
                        fileInputRef.current.dataset.append = 'true';
                        fileInputRef.current.click();
                      }
                    }}
                    className="flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 text-xs font-semibold text-[var(--foreground)] hover:bg-[var(--surface-muted)] transition-colors whitespace-nowrap"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add Photo
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)] lg:items-start">
              <div className="flex min-w-0 flex-col gap-4">
                <ZoomablePinCanvas
                  photos={session.photos}
                  activePhotoId={activePhotoId}
                  selectedPinId={selectedPinId}
                  settings={settings}
                  focusRequest={focusRequest}
                  onSelectPhoto={(id) => setActivePhotoId(id)}
                  onSelectPin={(id) => setSelectedPinId(id)}
                />

                <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-4">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-display text-sm font-bold text-[var(--foreground)]">
                      Top Trade Targets ({sessionMetrics.topFinds.length})
                    </h2>
                    <span className="text-xs text-[var(--muted-foreground)]">
                      Tap a find to zoom in · Tap any dot on photo to re-query
                    </span>
                  </div>

                  {sessionMetrics.topFinds.length === 0 ? (
                    <p className="mt-2.5 text-xs text-[var(--muted-foreground)]">
                      {sessionMetrics.isScanning || sessionMetrics.verifyingCount > 0
                        ? `Scanning board and checking eBay sold sales (last ${settings.ebayLookbackDays}d)...`
                        : `No $${settings.goodMinUsd}+ finds or chasers detected yet. Tap any pin marker on the photo to inspect or run a live Re-Query.`}
                    </p>
                  ) : (
                    <div className="mt-3 flex gap-2.5 overflow-x-auto pb-1">
                      {sessionMetrics.topFinds.map((pin) => {
                        const tier = computePinTier(pin, settings);
                        const chaserStatus = getPinChaserStatus(pin);
                        const val = pin.valuation;
                        const isSelected = pin.pinId === selectedPinId;
                        const title = val?.pinTitle || pin.visualLabel;
                        const subtitle =
                          val?.seriesOrEdition || pin.identitySlots.seriesOrMaker;
                        return (
                          <button
                            key={pin.pinId}
                            type="button"
                            onClick={() => handleFocusPinFromList(pin)}
                            className={`flex min-w-[205px] max-w-[245px] shrink-0 items-center gap-3 rounded-xl border p-2.5 text-left transition-colors ${
                              isSelected
                                ? 'border-[var(--primary)] bg-blue-50/70'
                                : chaserStatus === 'super_chaser'
                                  ? 'border-fuchsia-300 bg-fuchsia-50/40 hover:bg-fuchsia-50'
                                  : chaserStatus === 'chaser'
                                    ? 'border-violet-300 bg-violet-50/40 hover:bg-violet-50'
                                    : 'border-[var(--border)] bg-[var(--background)] hover:bg-[var(--surface-muted)]'
                            }`}
                          >
                            {pin.cropDataUrl && (
                              <img
                                src={pin.cropDataUrl}
                                alt={title}
                                referrerPolicy="no-referrer"
                                className="h-12 w-12 shrink-0 rounded-lg bg-[#14161B] object-contain"
                              />
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {chaserStatus !== 'none' ? (
                                  <Sparkles
                                    className={`h-3.5 w-3.5 shrink-0 ${
                                      chaserStatus === 'super_chaser'
                                        ? 'text-fuchsia-600'
                                        : 'text-violet-600'
                                    }`}
                                  />
                                ) : tier === 'grail' ? (
                                  <Crown className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                                ) : (
                                  <Star className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                                )}
                                <span className="font-mono-tabular text-sm font-bold text-[var(--foreground)]">
                                  {val
                                    ? `$${Math.round(val.estimatedMedianUsd)}${val.confidence === 'low' ? '?' : ''}`
                                    : 'Pricing...'}
                                </span>
                                {val?.confidence === 'low' && (
                                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                                    Verify
                                  </span>
                                )}
                                {chaserStatus !== 'none' && (
                                  <span
                                    className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-tight ${
                                      chaserStatus === 'super_chaser'
                                        ? 'bg-fuchsia-100 text-fuchsia-800'
                                        : 'bg-violet-100 text-violet-800'
                                    }`}
                                  >
                                    {chaserStatus === 'super_chaser' ? 'Super Chaser' : 'Chaser'}
                                  </span>
                                )}
                                {val?.isStaleOver30Days && (
                                  <Clock className="h-3 w-3 shrink-0 text-orange-600" />
                                )}
                                {val && val.scrapperRisk !== 'low' && (
                                  <AlertTriangle className="h-3 w-3 shrink-0 text-rose-600" />
                                )}
                              </div>
                              <p className="mt-0.5 truncate text-xs font-semibold text-[var(--foreground)]">
                                {title}
                              </p>
                              <p className="truncate text-[11px] text-[var(--muted-foreground)]">
                                {subtitle}
                              </p>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <PinInspector
                pin={selectedPin}
                cropPreviewUrl={selectedCropUrl}
                settings={settings}
                onClose={() => setSelectedPinId(null)}
                onRequery={handleRequeryPin}
                onRefreshStale={handleRefreshStalePin}
                onToggleTraded={handleToggleTraded}
                onReportWrongMatch={handleReportWrongMatch}
              />
            </div>
          </div>
        )}
      </main>

      <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 grid h-[60px] grid-cols-3 border-t border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur-md">
        <button
          type="button"
          onClick={() => setActiveTab('scan')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
            activeTab === 'scan'
              ? 'text-[var(--primary)] font-semibold'
              : 'text-[var(--muted-foreground)]'
          }`}
        >
          <ScanLine className="h-5 w-5" />
          <span>Scanner</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
            activeTab === 'history'
              ? 'text-[var(--primary)] font-semibold'
              : 'text-[var(--muted-foreground)]'
          }`}
        >
          <History className="h-5 w-5" />
          <span>History</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('settings')}
          className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
            activeTab === 'settings'
              ? 'text-[var(--primary)] font-semibold'
              : 'text-[var(--muted-foreground)]'
          }`}
        >
          <SlidersHorizontal className="h-5 w-5" />
          <span>Thresholds</span>
        </button>
      </nav>
    </div>
  );
}
