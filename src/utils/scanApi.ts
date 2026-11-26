import type {
  BoardRegionRequest,
  BoardRegionResponse,
  CacheStatsResponse,
  PinValuation,
  RequeryRequest,
  RequeryResponse,
  TriageRequest,
  TriageResponse,
  VerifyStreamRequest,
} from '../shared/contracts.ts';

export async function apiDetectBoardRegion(
  req: BoardRegionRequest
): Promise<BoardRegionResponse> {
  const res = await fetch('/api/scan/board-region', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { photoId: req.photoId, regionBox: null, elapsedMs: 0 };
  }
  return data as BoardRegionResponse;
}

export async function apiTriageBoard(req: TriageRequest): Promise<TriageResponse> {
  const res = await fetch('/api/scan/triage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Stage 1 scan failed (${res.status})`);
  }
  return data as TriageResponse;
}

export interface VerifyStreamCallbacks {
  onPinResult: (payload: {
    pinId: string;
    photoId: string;
    valuation: PinValuation;
  }) => void;
  onPinError: (payload: {
    pinId: string;
    photoId: string;
    error: string;
  }) => void;
  onQuotaPaused?: (payload: { error: string }) => void;
  onDone: (summary: {
    totalVerified: number;
    cacheHits: number;
    staleHits: number;
    liveQueries: number;
    elapsedMs: number;
  }) => void;
}

export async function apiVerifyStream(
  req: VerifyStreamRequest,
  callbacks: VerifyStreamCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch('/api/scan/verify-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
    signal,
  });

  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Price verification stream failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length === 0) return;
    const rawJson = dataLines.join('\n');
    try {
      const parsed = JSON.parse(rawJson);
      if (eventName === 'pin_result') {
        callbacks.onPinResult(parsed);
      } else if (eventName === 'pin_error') {
        callbacks.onPinError(parsed);
      } else if (eventName === 'quota_paused') {
        callbacks.onQuotaPaused?.(parsed);
      } else if (eventName === 'done') {
        callbacks.onDone(parsed);
      }
    } catch {
      // Ignore malformed chunk
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let splitIdx = buffer.indexOf('\n\n');
    while (splitIdx !== -1) {
      const block = buffer.slice(0, splitIdx).trim();
      buffer = buffer.slice(splitIdx + 2);
      if (block) processBlock(block);
      splitIdx = buffer.indexOf('\n\n');
    }
  }

  if (buffer.trim()) {
    processBlock(buffer.trim());
  }
}

export async function apiRequeryPin(
  req: RequeryRequest
): Promise<RequeryResponse> {
  const res = await fetch('/api/scan/requery', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Pin re-query failed (${res.status})`);
  }
  return data as RequeryResponse;
}

export async function apiGetCacheStats(): Promise<CacheStatsResponse> {
  const res = await fetch('/api/cache/stats');
  if (!res.ok) {
    throw new Error('Could not load cache stats.');
  }
  return (await res.json()) as CacheStatsResponse;
}

export async function apiInvalidateCacheKey(
  compositeKey: string
): Promise<void> {
  await fetch('/api/cache/invalidate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ compositeKey }),
  });
}
