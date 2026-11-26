import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import {
  detectBoardRegion,
  isQuotaFailure,
  runWithConcurrency,
  triageBoardPhoto,
  verifyPinCropWithGrounding,
} from './server/geminiPipeline.ts';
import { pinPriceCache } from './server/pinCache.ts';
import { fetchProxiedReferenceImage } from './server/referenceImage.ts';
import {
  clampEbayLookbackDays,
  type BoardRegionRequest,
  type RequeryRequest,
  type TriageRequest,
  type VerifyCandidateInput,
  type VerifyStreamRequest,
} from './src/shared/contracts.ts';

async function startServer() {
  const app = express();
  const port = Number(process.env.PORT || 3000);

  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'pinscout-api' });
  });

  /**
   * Stage 1A: Fast board/lanyard region detection so Stage 1B can auto-crop out background clutter.
   */
  app.post('/api/scan/board-region', async (req, res) => {
    try {
      const body = req.body as BoardRegionRequest;
      if (!body?.photoId || !body?.imageBase64) {
        res.status(400).json({ error: 'photoId and imageBase64 are required.' });
        return;
      }
      const result = await detectBoardRegion(
        body.imageBase64,
        body.mimeType || 'image/jpeg'
      );
      res.json({
        photoId: body.photoId,
        regionBox: result.regionBox,
        elapsedMs: result.elapsedMs,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Board region detection failed.';
      console.warn('[POST /api/scan/board-region]', message);
      res.json({
        photoId: req.body?.photoId || '',
        regionBox: null,
        elapsedMs: 0,
      });
    }
  });

  /**
   * Stage 1B: Cache-blind high-recall ALL-PIN localization and priority ranking.
   */
  app.post('/api/scan/triage', async (req, res) => {
    try {
      const body = req.body as TriageRequest;
      if (!body?.photoId || !body?.imageBase64) {
        res.status(400).json({ error: 'photoId and imageBase64 are required.' });
        return;
      }

      const result = await triageBoardPhoto(
        body.photoId,
        body.imageBase64,
        body.mimeType || 'image/jpeg',
        body.regionBox
      );

      res.json({
        photoId: body.photoId,
        pins: result.pins,
        elapsedMs: result.elapsedMs,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Stage 1 vision triage failed.';
      const status = isQuotaFailure(err) ? 429 : 500;
      console.info(`[POST /api/scan/triage] ${status}: ${message}`);
      res.status(status).json({ error: message });
    }
  });

  /**
   * Stage 2: Dedicated 1-pin-per-Search SSE verification (concurrency 2) using Anti-Overfit Cache +
   * Google Search Grounding (with automatic Gemini Vision Appraisal fallback if Search hits 429 quota).
   */
  app.post('/api/scan/verify-stream', async (req, res) => {
    const start = Date.now();
    const body = req.body as VerifyStreamRequest;
    const candidates = Array.isArray(body?.candidates) ? body.candidates : [];

    if (candidates.length === 0) {
      res.status(400).json({ error: 'At least one candidate pin is required.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    req.on('close', () => {
      closed = true;
    });

    const sendEvent = (event: string, data: unknown) => {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let totalVerified = 0;
    let cacheHits = 0;
    let staleHits = 0;
    let liveQueries = 0;

    const uncached: Array<{ cand: VerifyCandidateInput; bypassReason?: string }> = [];

    const ebayLookbackDays = clampEbayLookbackDays(body.ebayLookbackDays);

    for (const cand of candidates) {
      const lookup = pinPriceCache.lookupValuation(
        cand.identitySlots,
        cand.rarityCues || [],
        {
          forceRefresh: cand.forceRefresh,
          autoRefreshOver30Days: body.autoRefreshOver30Days,
          ebayLookbackDays,
        }
      );

      if (lookup.hit) {
        cacheHits++;
        if (lookup.valuation.isStaleOver30Days) {
          staleHits++;
        }
        totalVerified++;
        sendEvent('pin_result', {
          pinId: cand.pinId,
          photoId: cand.photoId,
          valuation: lookup.valuation,
        });
      } else {
        uncached.push({ cand, bypassReason: lookup.bypassReason });
      }
    }

    let quotaPaused = false;

    const tasks = uncached.map((item) => async () => {
      if (closed || quotaPaused) return;
      try {
        const single = await verifyPinCropWithGrounding({
          cropBase64: item.cand.cropBase64,
          mimeType: item.cand.mimeType || 'image/jpeg',
          visualLabel: item.cand.visualLabel,
          identitySlots: item.cand.identitySlots,
          rarityCues: item.cand.rarityCues,
          chaserStatus: item.cand.chaserStatus,
          isDeepRequery: false,
          ebayLookbackDays,
        });
        if (closed) return;
        liveQueries++;
        if (item.bypassReason) {
          single.valuation.cacheBypassReason = item.bypassReason;
        }
        const saved = pinPriceCache.saveValuation(
          single.updatedSlots,
          single.valuation
        );
        totalVerified++;
        sendEvent('pin_result', {
          pinId: item.cand.pinId,
          photoId: item.cand.photoId,
          valuation: saved,
        });
      } catch (singleErr) {
        if (closed) return;
        const message =
          singleErr instanceof Error
            ? singleErr.message
            : 'Live pricing lookup failed.';
        if (isQuotaFailure(singleErr)) {
          if (!quotaPaused) {
            quotaPaused = true;
            console.info(
              `[verify-stream] Quota reached after ${totalVerified} pins; pausing remaining queue.`
            );
            sendEvent('quota_paused', { error: message });
          }
          return;
        }
        console.info(`[verify-stream ${item.cand.pinId}] ${message}`);
        sendEvent('pin_error', {
          pinId: item.cand.pinId,
          photoId: item.cand.photoId,
          error: message,
        });
      }
    });

    // Concurrency 2 with quota circuit breaker balances fast board valuation with API limits
    await runWithConcurrency(tasks, 2);

    sendEvent('done', {
      totalVerified,
      cacheHits,
      staleHits,
      liveQueries,
      elapsedMs: Date.now() - start,
    });
    if (!closed) {
      res.end();
    }
  });

  app.get('/api/canvas-bundle', (_req, res) => {
    const canvasFile = path.resolve(
      process.cwd(),
      'gemini-canvas',
      'pinscout-canvas.html'
    );
    if (!fs.existsSync(canvasFile)) {
      res.status(404).json({ error: 'Gemini Canvas bundle not found.' });
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.sendFile(canvasFile);
  });

  app.get('/api/reference-image', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    try {
      const img = await fetchProxiedReferenceImage(rawUrl);
      if (!img) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', img.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(img.buffer);
    } catch {
      res.status(502).end();
    }
  });

  /**
   * Deep Re-Query: Unconditionally bypasses cache & performs blind visual re-identification
   * from a high-resolution crop for any pin the user taps and doubts.
   */
  app.post('/api/scan/requery', async (req, res) => {
    const start = Date.now();
    try {
      const body = req.body as RequeryRequest;
      if (!body?.pinId || !body?.photoId || !body?.cropBase64) {
        res
          .status(400)
          .json({ error: 'pinId, photoId, and cropBase64 are required.' });
        return;
      }

      if (body.previousCompositeKey) {
        pinPriceCache.invalidateKey(body.previousCompositeKey);
      }

      const ebayLookbackDays = clampEbayLookbackDays(body.ebayLookbackDays);
      const { valuation, updatedSlots } = await verifyPinCropWithGrounding({
        cropBase64: body.cropBase64,
        mimeType: body.mimeType || 'image/jpeg',
        rejectedTitle: body.previousLabel,
        userHint: body.userHint,
        isDeepRequery: true,
        ebayLookbackDays,
      });

      valuation.cacheBypassReason = 'user_requery';
      const saved = pinPriceCache.saveValuation(updatedSlots, valuation);

      res.json({
        pinId: body.pinId,
        photoId: body.photoId,
        valuation: saved,
        elapsedMs: Date.now() - start,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Deep pin re-query failed.';
      const status = isQuotaFailure(err) ? 429 : 500;
      console.info(`[POST /api/scan/requery] ${status}: ${message}`);
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/cache/stats', (_req, res) => {
    res.json(pinPriceCache.getStats());
  });

  app.post('/api/cache/invalidate', (req, res) => {
    const key = String(req.body?.compositeKey || '').trim();
    if (!key) {
      res.status(400).json({ error: 'compositeKey is required.' });
      return;
    }
    const removed = pinPriceCache.invalidateKey(key);
    res.json({ removed });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`PinScout server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
