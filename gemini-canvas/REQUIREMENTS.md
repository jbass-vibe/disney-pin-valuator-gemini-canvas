# PinScout — Product Requirements Specification

- **Version**: `v1.1`
- **Last Updated**: `2026-11-26`
- **Owner**: Joe Bass (`joe.bass@gmail.com`)
- **Status**: Approved Baseline (`v1.1` — Canvas Launch, Fast-Load & 503/429 Resilience)

---

## 1. Objective & Target Context

PinScout is a mobile-first, shareable web application for Disneyland pin collectors trading at cast member boards, trading tables, and kiosks. Users capture or upload one or more photos of pin boards, lanyards, or loose collections and receive fast, accurate, zoom-synchronized visual overlays identifying which pins are worth trading for based on real secondary-market pricing.

### Operational Constraints
- **Trading-Line Speed**: Users stand in moving queues; initial visual highlights must appear in 2–4 seconds, with live prices streaming immediately thereafter.
- **Daily Token Economy**: Users may scan dozens of pin boards per day (30–60+ photos/day); the system must minimize redundant vision and search tokens.
- **Accuracy First**: Minimizing both false negatives (missing a valuable pin) and false positives (labeling a cheap or counterfeit pin as high-value) is the single highest priority.
- **Outdoor Daylight & Weak Park LTE**: One-handed mobile touch usability (`>= 44px` hitboxes), high-contrast daylight legibility, and sub-second initial UI load on congested theme-park cellular networks.

---

## 2. Functional Requirements

### REQ-01: Multi-Photo Capture & Sample Boards
- Support smartphone camera capture and multi-file upload (1–6 photos per scan session, e.g., left/right sections of a large board or front/back of a lanyard).
- Provide built-in sample pin board images in the web preview so any user can immediately test the full pipeline before visiting the park.

### REQ-02: Visual Photo Overlay & Configurable Tiers
- Overlay bounding boxes, price callout labels, and tier indicators directly onto each uploaded photo.
- Support configurable dollar thresholds defaulting to:
  - **Good Find**: `$15+`
  - **Grail**: `$30+`
- Distinguish tiers using both icon/label and color (never hue alone).
- Adjusting dollar thresholds must re-tier active overlays instantaneously on the client with zero additional AI token calls.

### REQ-03: Interactive Photo Zoom with Synced Overlays
- Users must be able to zoom (`1×` to `4×`) and pan into photos (via pinch-to-zoom, scroll wheel, double-tap, drag, and accessible `+` / `-` / `Fit` buttons).
- Bounding boxes and pin indicators must remain 100% pixel-locked to the photo at every zoom level.
- Callout labels and border strokes must apply inverse scaling compensation so crowded pin boards remain crisp, readable, and tappable when zoomed in.

### REQ-04: Two-Stage Vision & Grounded Pricing Pipeline
- **Stage 1 (Fast Triage)**: Send a downscaled (`1280px` max edge) full-board image to `gemini-4-hydrogen` (`ThinkingLevel.LOW`) with strict JSON schema output returning normalized `[ymin, xmin, ymax, xmax]` (`0–1000`) boxes, structured 5-slot visual identity fields, `rarityCues`, and high-recall `triagePriority`.
- **Stage 2 (High-Res Crop Verification & Grounding)**: Extract original full-resolution crops (`384px`) strictly for Stage 1 candidates, check the price cache first, and stream uncached live Google Search grounded market valuations.
- Prioritize **recent eBay sold/completed sales** and reputable collector databases over inflated asking prices, returning conservative low/median/high USD estimates, confidence (`high` | `medium` | `low`), and clickable source URLs.

### REQ-05: Click-to-Requery Visual & Pricing Verification
- Clicking any pin overlay (Grail, Good, Common, or Low Confidence) opens the Pin Inspector with a **Re-Query Visual & Price** action.
- Re-Query extracts a fresh high-resolution (`512px`) crop from the original photo (with `Tight` or `Wider` context padding option and optional user text clue such as `"LE 300"` or `"Loungefly"`), unconditionally bypasses cache, and executes a fresh live Google Search verification.

### REQ-06: Anti-Overfitting Cache Isolation
To ensure caching never increases false positives or false negatives:
1. **Cache-Blind Stage 1**: Stage 1 vision must never receive cached pin names, cached prices, or prior history context.
2. **Zero Pre-Seeded Synthetic Prices**: The cache must never contain hardcoded or synthetic pin valuations.
3. **Strict Composite Exact Keys**: Cache lookups use a normalized 5-slot composite key (`character | subject | seriesOrMaker | editionTier | distinctiveCue`) requiring exact matches (no fuzzy/partial matching).
4. **High-Confidence Write Gate & Generic Blocklist**: Only `confidence === "high"` valuations with at least one grounded web source and a non-generic `seriesOrMaker` are cached; generic descriptions are blocked from reads and writes.
5. **Physical Rarity Cue Override**: If Stage 1 detects rarity cues (e.g., `LE` text, `pin-on-pin`, `hinged`, `spinner`, `jumbo`, `Loungefly`, `WDI`) while a cache entry reports `< $15`, the pipeline automatically bypasses the cache and runs live Stage 2 verification.

### REQ-07: 30-Day Cache Freshness & Refresh Controls
- Every cached valuation records its `verifiedAt` ISO timestamp and computes `ageDays` at read time.
- Cached entries older than **30 days** (`ageDays > 30`) are visibly marked stale (`>30d old`).
- Users have per-pin **Refresh Price (>30d)**, session-level **Refresh All Stale (>30d)**, and optional **Auto-refresh cached prices older than 30 days**.

### REQ-08: Scrapper / Counterfeit Risk Advisory
- Flag elevated or high counterfeit-risk pins with an explicit `"Check Back"` icon + text badge.
- Display 3 concise, 5-second physical inspection tips in the Pin Inspector (enamel dips, backstamp waffle pattern, edge roughness, color accuracy).

### REQ-09: Shareability & Persistence
- Zero sign-in required when sharing.
- In the AI Studio web deployment, verified valuations share a server-side cache (`data/pin-price-cache.json`), while personal scan sessions stay in browser `localStorage`.
- In the standalone Gemini Canvas bundle, both the anti-overfitting 30-day pin cache and scan history persist cleanly per browser in `localStorage`.

### REQ-12: 503 / 429 Upstream Resilience & Model Fallback
- Retry `gemini-4-hydrogen` with jittered exponential backoff on transient `503 UNAVAILABLE` and `429 RESOURCE_EXHAUSTED` spikes, then automatically fall back to `gemini-3.1-flash-lite`.
- Cap Stage 2 parallel concurrency to `2` workers with gentle pacing to avoid triggering rate-limit bursts.
- Never display raw JSON errors in the UI; keep loaded photo buffers intact and provide one-tap **Retry Scan** and per-pin retry buttons.

### REQ-13: Gemini Canvas First-Party Launch (Zero API Keys)
- Deliver a standalone, single-file HTML bundle (`gemini-canvas/pinscout-canvas.html`) engineered for first-party **Gemini Canvas** (`apiKey = ""` host proxy) so users run PinScout inside `gemini.google.com` on their own Gemini account with zero API key setup or key input fields.
- Include one-click **Copy Canvas HTML** and **Download Canvas HTML** export actions with 3-step launch instructions inside the app.

### REQ-14: Fast-Load Performance Budget
- Keep the standalone Gemini Canvas bundle under `50 KB` with zero runtime Babel/JSX transpilers (`@babel/standalone`) or blocking external scripts so initial paint occurs in `<150ms` even on congested park LTE.
- Lazy-load secondary views (`History`, `Thresholds`) and defer non-critical media in the AI Studio web app.

---

## 3. Revision History

| Version | Date | Summary |
| :--- | :--- | :--- |
| `v1.0` | 2026-11-26 | Initial approved baseline combining two-stage pipeline, configurable tiers, scrapper warnings, zoom-synced overlays, tap-to-requery, 30-day cache refresh, and anti-overfitting cache isolation. |
| `v1.1` | 2026-11-26 | Added `REQ-12` (503/429 backoff + `gemini-3.1-flash-lite` fallback & photo retry), `REQ-13` (first-party zero-API-key Gemini Canvas HTML bundle), and `REQ-14` (zero-Babel fast-load budget & lazy-loaded secondary views). |
