# Gemini Canvas Agent Setup & Execution Instructions — PinScout

This guide gives a **Gemini Canvas agent** (inside `gemini.google.com`) exact instructions to load, configure, preview, test, and share **PinScout** (`gemini-canvas/pinscout-canvas.html`) with **zero API key prompts** and **zero external build steps**.

---

## 1. Environment Architecture (Read First)

- **Target Artifact**: `gemini-canvas/pinscout-canvas.html` (self-contained single-file HTML5 + CSS + ES Module application, ~50 KB).
- **Zero External Dependencies**: Uses no `@babel/standalone`, no React/Tailwind CDNs, and no Node.js backend. Everything executes natively inside the Gemini Canvas iframe for sub-second loading on Disneyland mobile LTE.
- **First-Party Authentication (`apiKey = ""`)**:
  - Inside `gemini-canvas/pinscout-canvas.html`, `const apiKey = "";` is intentionally empty.
  - Gemini Canvas's first-party runtime proxy automatically authenticates `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` requests against the signed-in Gemini user's session.
  - **CRITICAL RULE FOR CANVAS AGENT**: **Do NOT** add any `<input>` field, modal, or settings section asking the user to enter an API key, and **do NOT** replace `const apiKey = "";` with a hardcoded key.

---

## 2. Instructions for the Gemini Canvas Agent

When launching or updating this app inside **Gemini Canvas**:

1. **Render Verbatim**:
   - Load the exact contents of `gemini-canvas/pinscout-canvas.html` into the active Gemini Canvas HTML preview pane without stripping the `<script type="module">` logic, CSS tokens, or two-stage pipeline.
   - Keep `const apiKey = "";` untouched so Canvas's host proxy handles authentication automatically.

2. **Model & Resilience Chain (Pre-Configured)**:
   - Always keep `?key=${encodeURIComponent(apiKey)}` on the `generateContent` URL (even when `apiKey = ""`), as Gemini Canvas's `scf.usercontent.goog` proxy matches that query parameter to inject first-party session auth.
   - `callGemini()` probes Canvas-allowlisted models in order (`gemini-2.5-flash` → `gemini-2.5-flash-preview-09-2025` → `gemini-3.1-flash-lite` → `gemini-2.5-flash-lite` → `gemini-4-hydrogen`), immediately failing over with zero delay on `400`/`403`/`404` and locking onto the first working model for the rest of the session.
   - **Do NOT** alter `tools: [{ googleSearch: {} }]` on Stage 2 / Re-Query calls (if Canvas returns `400`/`403`/`429` on Search grounding, the app automatically falls back to Gemini Vision Appraisal).

3. **Keep Anti-Overfitting Cache Isolation Intact**:
   - Stage 1 (`runTriage`) MUST remain 100% cache-blind (never inject `localStorage` cache keys or prior prices into the Stage 1 prompt).
   - Stage 2 (`lookupCache` / `saveCache`) MUST retain exact 5-slot composite keys (`character|subject|seriesOrMaker|editionTier|distinctiveCue`), `confidence === "high"` + grounded source write gating, rarity-cue auto-bypass, and the 30-day staleness threshold (`STALE_DAYS = 30`).

4. **Preserve Built-In Diagnostic Logging**:
   - Do **not** strip `logEvent()`, `buildDiagnosticBundle()`, `copyDiagnosticLog()`, `window.__PINSCOUT_LOGS__`, or the **Diagnostics & Debug Logs** card in the **Thresholds** tab.
   - These allow the user to export redacted JSON traces (model failovers, HTTP codes, timings, and errors — never photos or keys) back to Google AI Studio if anything fails in the Canvas sandbox. See `gemini-canvas/LOGGING_STRATEGY.md` for the full schema.

---

## 3. Verification Checklist (Test with Real Disneyland Board Photo)

After opening the Canvas preview:

1. **Fast Initial Render**: Verify the home viewfinder (**Take Photo** / **Upload Photos (1–6)**) renders immediately with zero console errors.
2. **Upload Test Photo**: Upload a multi-pin photo (such as `PXL_20261123_204208307_77b3178b.jpg` — a 28-pin 3-column Disneyland board):
   - Confirm Stage 1 locates pins across all 3 columns (`1`, `2`, `5`) and highlights top candidates (e.g., *Snow White 25 Years*, *Esmeralda Loungefly*, *Yzma Chibi*, *Angel Stitch*, *Minnie Duck*) within a few seconds.
   - Confirm Stage 2 streams sold price ranges (`$low–$high`), clickable source links, and `"Check Back"` scrapper check tips where applicable.
3. **Zoom & Synced Overlays**:
   - Pinch, scroll wheel, double-tap, or click `+` / `-` / `Fit` (`1.0×` to `4.0×`) and verify bounding boxes remain pixel-locked over each pin while badges stay readable.
4. **Click-to-Requery**:
   - Tap any pin marker (including a common dot), open `+ Add clue`, enter a hint (e.g. `25 Years` or `Loungefly`), and click **Re-Query Visual & Price** to confirm fresh live search execution bypassing local cache.
5. **30-Day Staleness, Thresholds & Debug Export**:
   - Open **Thresholds**, adjust `Good Find` (`$15+`) and `Grail` (`$30+`), and verify active overlays re-tier immediately with zero network calls.
   - Confirm **Diagnostics & Debug Logs → Copy Log Bundle** or **Show Raw Log** outputs the redacted JSON trace.

---

## 4. Sharing with Other Google Users

1. In the Gemini Canvas panel top-right, click **Share & export → Share → Copy link** (`g.co/gemini/share/...`).
2. Instruct friends at Disneyland to open that link in **Mobile Safari (iOS) or Chrome (Android)** (not inside the native Gemini mobile app) signed into their Google account, or click **Copy Canvas** to save a personal copy running under their own Gemini account.
