# PinScout — Agent-Swarm Implementation Plan & Gemini Canvas Launch Guide

This plan prepares PinScout's versioned Requirements Document (`v1.1`), Agent-Swarm Implementation Blueprint, and lightweight zero-API-key **Gemini Canvas** standalone app inside the top-level **`gemini-canvas/`** directory for `https://github.com/jbass-vibe/disney-pin-valuator.git`.

---

## 1. Execution Target & Repository Layout

- **`gemini-canvas/REQUIREMENTS.md`**: Version-controlled Requirements Specification (`v1.0` -> `v1.1`) covering `REQ-01` through `REQ-14`.
- **`gemini-canvas/IMPLEMENTATION_PLAN.md`**: This Agent-Swarm blueprint and Canvas execution guide.
- **`gemini-canvas/pinscout-canvas.html`**: Self-contained, zero-Babel, zero-API-key (`<50 KB`) HTML5/CSS/ES-Module app built to run natively inside `gemini.google.com` Canvas using Canvas's first-party runtime proxy (`apiKey = ""`).
- **AI Studio Full-Stack App (`server.ts`, `server/`, `src/`)**: Code-split React SPA + Express backend with shared server-side cache, `503`/`429` exponential backoff + `gemini-3.1-flash-lite` fallback, burst-safe `2`-worker Stage 2 concurrency, and one-click **Copy / Download Canvas HTML** export.

---

## 2. How Users Execute PinScout in Gemini Canvas (Zero API Keys)

### Creator One-Time Publishing (~30 Seconds)
1. Copy `gemini-canvas/pinscout-canvas.html` (directly from the repository or via the **Copy Canvas HTML** button in PinScout's **Thresholds** tab).
2. Open **gemini.google.com**, enable **Canvas**, and prompt: *"Render this exact standalone HTML app verbatim in Canvas without modifying the code"* followed by the copied HTML.
3. Verify the live interactive preview (Canvas's first-party host proxy automatically authenticates `generateContent` requests with `apiKey = ""` against your signed-in Gemini account).
4. Click **Share & export → Share → Copy link** (`g.co/gemini/share/...`) and send the link to friends.

### Park Friend Execution (At Disneyland)
1. Open the `g.co/gemini/share/...` link in **Mobile Safari (iOS) or Chrome (Android)** rather than inside the native Gemini mobile app so the interactive Canvas preview and camera upload work smoothly.
2. Tap **Copy Canvas** if they want to pin a personal copy under their own Gemini account quota.
3. Because the standalone bundle is under `50 KB` with zero external CDNs or Babel compilation, it renders in `<150ms` even on congested park LTE.
4. Snap 1–6 photos of pin boards or lanyards, zoom `1×–4×` with pixel-locked tier overlays, tap any pin to view scrapper inspection tips or click **Re-Query Visual & Price**, and refresh locally cached prices older than 30 days.

---

## 3. Agent-Swarm Architecture & Resilience Design

1. **Wave 0 (Frozen Contracts & Git Versioning)**: Lock `IdentitySlots`, `DetectedPin`, `PinValuation`, `UserSettings`, and HTTP/SSE contracts; commit `gemini-canvas/REQUIREMENTS.md` and `gemini-canvas/IMPLEMENTATION_PLAN.md`.
2. **Wave 1A — Anti-Overfitting Cache Engine**: 100% cache-blind Stage 1; zero pre-seeded synthetic prices; strict 5-slot exact composite keys (`character|subject|seriesOrMaker|editionTier|distinctiveCue`); generic-key blocklist; high-confidence-only write gate; automatic bypass on high-value physical rarity cues; 30-day staleness calculation.
3. **Wave 1B — Resilient Gemini Pipeline (`503`/`429` Backoff + Fallback)**: Jittered backoff retry on `gemini-4-hydrogen` (`700ms`, `1100ms`) followed by automatic failover to `gemini-3.1-flash-lite`; `2`-worker concurrency cap on Stage 2 to avoid rate-limit bursts; friendly plain-English error normalization.
4. **Wave 1C — Client Image & Zoom Overlay Stage**: `1280px` Stage 1 downscaling, full-resolution `384px` / `512px` pin cropping, `1×–4×` pinch/wheel/double-tap/button zoom with inverse-scaled price/tier/scrapper/`30d+` badges.
5. **Wave 2 — Fast-Load SPA & Standalone Gemini Canvas Bundle**: Code-split secondary tabs (`React.lazy`), one-tap **Retry Scan** preserving loaded photos, and the `<50 KB` pure-ES `gemini-canvas/pinscout-canvas.html` standalone app.
