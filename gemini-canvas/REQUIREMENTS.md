# PinScout — Product Requirements Specification

- **Version**: `v1.6`
- **Last Updated**: `2026-11-26`
- **Owner**: Joe Bass (`joe.bass@gmail.com`)
- **Status**: Approved Baseline (`v1.6` — High-Recall Auto-Crop, Chaser Detection, Google Image Search Valuation & Speed Tuning)

---

## 1. Objective & Target Context

PinScout is a mobile-first, shareable web application for Disneyland pin collectors trading at cast member boards, trading tables, and kiosks. Users capture or upload one or more photos of pin boards, lanyards, or loose collections and receive fast, accurate, zoom-synchronized visual overlays identifying which pins are worth trading for based on real secondary-market pricing and collector rarity.

### Operational Constraints
- **Trading-Line Speed**: Users stand in moving queues; initial visual highlights must appear quickly, with live valuations streaming immediately thereafter across parallel workers.
- **Daily Token Economy**: Users may scan dozens of pin boards per day (30–60+ photos/day); the system must minimize redundant vision and search tokens while preserving full-board recall.
- **Accuracy First**: Minimizing both false negatives (missing a valuable pin or Chaser) and false positives (labeling a cheap or counterfeit pin as high-value) is the single highest priority.
- **Outdoor Daylight & Weak Park LTE**: One-handed mobile touch usability (`>= 44px` hitboxes), high-contrast daylight legibility, and sub-second initial UI load on congested theme-park cellular networks.
- **Gemini Canvas First-Party Priority**: The standalone single-file Gemini Canvas bundle (`gemini-canvas/pinscout-canvas.html`) is the primary deployment target, running directly inside `gemini.google.com` with zero API key setup.

---

## 2. Functional Requirements

### REQ-01: Multi-Photo Capture & Sample Boards
- Support smartphone camera capture and multi-file upload (1–6 photos per scan session, e.g., left/right sections of a large board or front/back of a lanyard).
- Preserve the original native high-resolution photo buffer (up to `4096px` max edge without double lossy JPEG re-encoding) so individual pin crops retain sharp enamel, text, and Hidden Mickey details.
- Provide built-in sample pin board images in the web preview so any user can immediately test the full pipeline before visiting the park.

### REQ-02: Visual Photo Overlay, Configurable Tiers, Chasers & Confidence Indicators
- Overlay bounding boxes, price callout labels, and tier indicators directly onto each uploaded photo.
- Support configurable dollar thresholds defaulting to:
  - **Good Find**: `$15+`
  - **Grail**: `$30+`
- **Automatic Chaser & Super Chaser Detection**: Explicitly identify and highlight **Chaser** (`chaser`, violet badge/border) and **Super Chaser** (`super_chaser`, magenta/fuchsia badge/border) pins **even when their estimated market value is below dollar thresholds**; always surface them on the photo overlay and in the **Top Trade Targets** summary.
- **Low-Confidence Visibility**: Display a clear `?` low-confidence indicator on price callout badges and a `"Verify"` badge in Top Trade Targets whenever `confidence === "low"`.
- Distinguish tiers and chaser badges using both icon/label and color (never hue alone).
- Adjusting dollar thresholds must re-tier active overlays instantaneously on the client with zero additional AI token calls.
- Provide scan queue controls including a **`Verify all pins on board (High Recall)`** toggle (enabled by default), **Stop** (abort in-flight Stage 2 verification), and **Verify N Unpriced** to price remaining unverified pins on demand.

### REQ-03: Interactive Photo Zoom with Synced Overlays
- Users must be able to zoom (`1×` to `4×`) and pan into photos (via pinch-to-zoom, scroll wheel, double-tap, drag, and accessible `+` / `-` / `Fit` buttons).
- Bounding boxes and pin indicators must remain 100% pixel-locked to the photo at every zoom level.
- **Zero-Drift Pan Clamping**: Pan translation must clamp strictly to the rendered image bounds and cleanly reset `(tx = 0, ty = 0)` at `1.0×` zoom so repeated overlay re-renders during streaming never shift or drift the photo off-center.
- Callout labels and border strokes must apply inverse scaling compensation so crowded pin boards remain crisp, readable, and tappable when zoomed in.

### REQ-04: High-Recall Two-Step Board Auto-Crop & Google Image Search Valuation Pipeline
- **Stage 1A (Fast Board/Lanyard Auto-Crop)**: Send a compact `1024px` preview (`ThinkingLevel.LOW`) to locate the tight bounding region containing all pins. When significant background clutter is present (bounding area `4%–78%` of frame), automatically crop the native full-res photo to the board region at `2048px` (`0.90` quality), boosting pin pixel density `2×–3×` before pin detection.
- **Stage 1B (High-Recall All-Pin Triage)**: Run a cache-blind, systematic row-by-row scan on the `2048px` board image (`ThinkingLevel.LOW`) with ultra-concise structured visual slots (`1–3` words per slot, `2–4` word `triageReason`) and **no artificial 6-pin cap**. Return normalized `[ymin, xmin, ymax, xmax]` (`0–1000`) boxes, `chaserStatus` (`none` | `chaser` | `super_chaser`), `rarityCues`, and `scanPriority` (`1` | `2` | `3`) so Chasers, Super Chasers, and highest-value candidates verify first.
- **Stage 2 (Native 1:1 High-Res Crops + Dedicated Google Image Search Valuation)**:
  - Extract native 1:1 high-resolution crops (`maxEdge: 768px`, `quality: 0.96`, `padding: 0.08`, avoiding artificial `2.5×` upscaling blur) directly from the preserved full-res photo.
  - Perform dedicated **1-pin-per-search** valuation using **Google Image Search + Web Search grounding** (`tools: [{ googleSearch: { searchTypes: { imageSearch: {}, webSearch: {} } } }]`, with automatic HTTP `400` fallback to standard `tools: [{ googleSearch: {} }]` on endpoints/models that do not accept `searchTypes`) using `ThinkingLevel.LOW` for fast per-pin turnaround.
  - Return conservative low/median/high USD market estimates, confidence (`high` | `medium` | `low`), `chaserStatus`, matched reference image URL, and clickable source URLs.
- **Strict Mercari Exclusion**: Strictly exclude `mercari.com` and Mercari listings, prices, grounding sources, reference images, and search links (`-site:mercari.com`) across prompts, parsers, and UI.
- **eBay Lookups Temporarily Commented Out (Preserved Intact)**: Previously implemented eBay completed/sold lookback logic (configurable `7–365d` window, default `90d`), eBay-specific prompts, eBay HTML reference scraping, and eBay UI links/controls are **commented out in place (`[EBAY_DISABLED]`)** across the server, web UI, and Canvas bundle so they can be restored quickly when needed.

### REQ-05: Pin Inspector Visual Match Comparison & Blind Re-Query
- Clicking any pin overlay (Super Chaser, Chaser, Grail, Good, Common, or Low Confidence) opens the Pin Inspector.
- **Side-by-Side Visual Match Comparison**: Display the user's cropped pin photo side-by-side next to the matched reference pin photo from Google Image Search grounding (using fast-path `chunk.image.imageUri` when returned, proxied via SSRF-safe `/api/reference-image` in the Express app, or rendered via direct HTTPS with a fallback Google Images search link in Gemini Canvas) so collectors can visually confirm the exact pin match before trading.
- **Blind Visual Re-Identification Re-Query**: The **Re-Query Visual & Price** action extracts a fresh high-resolution (`1024px`, `quality: 0.96`) crop from the original photo (with `Tight` `0.12` or `Wider` `0.24` padding and an optional user text clue such as `"LE 300"` or `"Loungefly"`), explicitly forbids anchoring on the prior wrong pin title, invalidates any cached entry for the old identity, and executes a live `ThinkingLevel.MEDIUM` Google Image Search visual re-identification and valuation.

### REQ-06: Anti-Overfitting Cache Isolation
To ensure caching never increases false positives or false negatives:
1. **Cache-Blind Stage 1**: Stage 1 vision must never receive cached pin names, cached prices, or prior history context.
2. **Zero Pre-Seeded Synthetic Prices**: The cache must never contain hardcoded or synthetic pin valuations.
3. **Strict Composite Exact Keys & Versioned Schema (`v4`)**: Cache lookups use a normalized 5-slot composite key (`character | subject | seriesOrMaker | editionTier | distinctiveCue`) namespaced with the active pricing source (`|gimg_v1`, schema version `4`, `pinscout_canvas_price_cache_v4`), requiring exact matches (no fuzzy/partial matching).
4. **High-Confidence Grounded Write Gate & Generic Blocklist**: Only `confidence === "high"` grounded valuations (`valuationSource !== "vision_estimate"`) with at least one non-Mercari web/image source and a non-generic `seriesOrMaker` are cached; ungrounded vision estimates are never cached and are capped at `medium` confidence.
5. **Physical Rarity & Chaser Cue Override**: If Stage 1 detects rarity cues (e.g., `LE` text, `pin-on-pin`, `hinged`, `spinner`, `jumbo`, `Loungefly`, `WDI`, `Chaser`, `Super Chaser`) while a cache entry reports `< $15` without Chaser status, the pipeline automatically bypasses the cache and runs live Stage 2 verification.

### REQ-07: 30-Day Cache Freshness & Refresh Controls
- Every cached valuation records its `verifiedAt` ISO timestamp and computes `ageDays` at read time.
- Cached entries older than **30 days** (`ageDays > 30`) are visibly marked stale (`>30d old`).
- Users have per-pin **Refresh Price (>30d)**, session-level **Refresh All Stale (>30d)**, and optional **Auto-refresh cached prices older than 30 days**.

### REQ-08: Scrapper / Counterfeit Risk Advisory
- Flag elevated or high counterfeit-risk pins with an explicit `"Check Back"` icon + text badge.
- Display 3 concise, 5-second physical inspection tips in the Pin Inspector (enamel dips, backstamp waffle pattern, edge roughness, color accuracy).

### REQ-09: Shareability & Persistence
- Zero sign-in required when sharing.
- In the AI Studio web deployment, verified valuations share a server-side cache (`data/pin-price-cache.json`, schema `v4`), while personal scan sessions stay in browser `localStorage`.
- In the standalone Gemini Canvas bundle, both the anti-overfitting 30-day pin cache (`pinscout_canvas_price_cache_v4`) and scan history persist cleanly per browser in `localStorage`.

### REQ-12: Capability-Ordered Model Failover Ladder, Quota Circuit Breaker & Fast Concurrency
- **Most-Capable to Least-Capable Model Ladder**: Prioritize Gemini Canvas first-party capability order with no deprecated or paid-only models:
  1. `gemini-4-hydrogen`
  2. `gemini-2.5-flash`
  3. `gemini-2.5-flash-preview-09-2025`
  4. `gemini-3.1-flash-lite`
  5. `gemini-2.5-flash-lite`
- **Resilience & Sticky Failover**: Retry transient `503`/`429` spikes with jittered backoff, apply per-model cooldowns on `429`/`400`/`403`/`404`, stick to the highest healthy working model while higher models cool down, and gracefully fall back to ungrounded Gemini Vision Appraisal during temporary Search grounding cooldowns (`60s`).
- **Quota Circuit Breaker**: If all models in the ladder are simultaneously rate-limited (`429 RESOURCE_EXHAUSTED`), trip the quota circuit breaker (`quota_paused` SSE event in Express / `quota_circuit_open` in Canvas), pause remaining unverified pins cleanly to `idle` instead of cascading errors, and let the user resume with one tap.
- **Fast Stage 2 Concurrency**: Run `4` concurrent Stage 2 workers (`80ms` stagger, `60ms` inter-pin delay) in Gemini Canvas and `2` concurrent workers (`100ms` stagger, `80ms` delay) in Express `/api/scan/verify-stream` for fast board completion without rate-limit thrashing.
- Never display raw JSON errors in the UI; keep loaded photo buffers intact and provide one-tap **Retry Scan** and per-pin retry buttons.

### REQ-13: Gemini Canvas First-Party Launch (Zero API Keys)
- Deliver a standalone, single-file HTML bundle (`gemini-canvas/pinscout-canvas.html`, currently `v1.6.0`) engineered as the primary first-party **Gemini Canvas** experience (`const apiKey = ""` host proxy) so users run PinScout inside `gemini.google.com` on their own Gemini account with zero API key setup or key input fields.
- Include one-click **Copy Canvas HTML** and **Download Canvas HTML** export actions with 3-step launch instructions inside the app.

### REQ-14: Fast-Load Performance Budget
- Keep the standalone Gemini Canvas bundle compact (`~110 KB` single self-contained HTML file) with zero runtime Babel/JSX transpilers (`@babel/standalone`) and zero blocking external CDN scripts so initial paint occurs immediately even on congested park LTE.
- Lazy-load secondary views (`History`, `Thresholds`) and defer non-critical media in the AI Studio web app.

### REQ-15: Built-In Redacted Diagnostic Logging (Gemini Canvas)
- Maintain an in-session ring-buffered diagnostic telemetry store (`sessionStorage`, `pinscout-canvas-diagnostic-v1`) inside the Gemini Canvas bundle recording app boot, image preparation, Stage 1/2 timings, Gemini model attempts/failovers, HTTP statuses, and sanitized errors.
- Automatically redact all base64 image payloads, data URLs, and auth tokens before storing or exporting logs.
- Expose a **Diagnostics** section inside Settings with one-tap **Copy Log Bundle**, **Download `.json`**, and an inline selectable textarea fallback for sandboxed iframes where `navigator.clipboard` is restricted.

---

## 3. Revision History

| Version | Date | Summary |
| :--- | :--- | :--- |
| `v1.0` | 2026-11-26 | Initial approved baseline combining two-stage pipeline, configurable tiers, scrapper warnings, zoom-synced overlays, tap-to-requery, 30-day cache refresh, and anti-overfitting cache isolation. |
| `v1.1` | 2026-11-26 | Added `REQ-12` (503/429 backoff + fallback & photo retry), `REQ-13` (first-party zero-API-key Gemini Canvas HTML bundle), and `REQ-14` (zero-Babel fast-load budget & lazy-loaded secondary views). |
| `v1.2` | 2026-11-26 | Fixed zoom/pan overlay drift (`REQ-03` strict pan clamping & `1.0×` reset) and added `REQ-15` (redacted `sessionStorage` diagnostics bundle in Gemini Canvas). |
| `v1.3` | 2026-11-26 | Added automatic Chaser / Super Chaser detection & highlighting regardless of dollar threshold (`REQ-02`), side-by-side reference photo comparison and blind high-res visual re-query (`REQ-05`), Mercari exclusion, and Hydrogen-first capability-ordered model ladder (`REQ-12`). |
| `v1.4` | 2026-11-26 | Replaced single-pass downscale with two-step Board Auto-Crop (`1024px` → `2048px`) and high-recall all-pin triage (`REQ-04`), preserved native `4096px` buffers for `768px` 1:1 pin crops, added `?` low-confidence callouts, and added `Verify all pins` / `Stop` / `Verify N Unpriced` controls (`REQ-02`). |
| `v1.5` | 2026-11-26 | Expanded capability-ordered 5-model failover ladder (`gemini-4-hydrogen` → `gemini-2.5-flash` → `gemini-2.5-flash-preview-09-2025` → `gemini-3.1-flash-lite` → `gemini-2.5-flash-lite`), added sticky working-model lock, Search grounding cooldown fallback, and quota circuit breaker (`REQ-12`). |
| `v1.6` | 2026-11-26 | Switched Stage 2 valuation to dedicated Google Image Search + Web Search grounding with strict Mercari exclusion (`REQ-04`, cache schema `v4` in `REQ-06`), temporarily commented out eBay lookup logic intact (`[EBAY_DISABLED]`), and accelerated Stage 1 & Stage 2 latency (`ThinkingLevel.LOW`, concise triage schema, fast-path image grounding, `4`-worker Canvas / `2`-worker Express concurrency). |
