# PinScout Gemini Canvas — Logging & Diagnostic Export Strategy

Because **Gemini Canvas** executes `gemini-canvas/pinscout-canvas.html` inside a sandboxed first-party iframe on `gemini.google.com` (often on mobile Safari/Chrome without DevTools), PinScout includes a built-in, zero-dependency structured diagnostic logger so you can export exact failure traces and paste them back into Google AI Studio for fast root-cause debugging.

---

## 1. What Is Captured (Structured Ring Buffer)

Every runtime event is recorded into a bounded **220-event ring buffer** (`sessionStorage` key `pinscout_canvas_diag_logs_v1`, plus in-memory fallback if storage is blocked):

| Scope | Events Captured | Why It Matters for Debugging |
|---|---|---|
| `boot` | `app_initialized` (`bundleVersion`, restored log count) | Confirms exact Canvas bundle version loaded |
| `runtime` | `window_error`, `unhandled_rejection` | Catches syntax, DOM, or iframe sandbox exceptions |
| `image` | `prepare_start`, `prepare_done`, `prepare_failed`, `crop_failed` | Shows file MIME type, byte size, natural dimensions, resize latency, and crop box coords |
| `gemini` | `request_attempt`, `response_ok`, `response_http_error`, `request_network_error`, `request_exhausted` | Traces every model attempt (`gemini-4-hydrogen` → `gemini-3.1-flash-lite` → `gemini-2.5-flash`) with `traceId`, `op`, `hasSearch`, `payloadBytes`, HTTP `status`, `ms`, `finishReason`, `blockReason`, `groundingChunks`, `usageMetadata`, and exact upstream `error.code` / `error.status` / `error.message` |
| `cache` | `lookup_bypass`, `save_written`, `save_skipped`, `save_storage_failed`, `invalidated` | Explains why a pin hit/missed cache or bypassed due to rarity-cue conflict or 30-day staleness |
| `stage1` | `triage_done`, `json_parse_failed`, `scan_photo_failed` | Reports total pins vs. candidates detected and truncated raw text if JSON parsing failed |
| `stage2` | `verify_start`, `batch_chunk_done`, `batch_search_quota_fallback_vision`, `search_quota_fallback_vision`, `pin_omitted_from_batch`, `single_parse_failed`, `batch_chunk_failed` | Diagnoses batched Stage 2 pricing, Google Search quota fallbacks, or omitted pins |
| `requery` | `start`, `done`, `failed`, `missing_source_image` | Traces manual click-to-requery calls and wider-crop/hint usage |

Each exported bundle also includes an automatic **Environment & Session Snapshot**:
- `env`: `inIframe`, `origin`, `isSecureContext`, `online`, `userAgent`, `viewport`, `dpr`, `maxTouchPoints`, `localStorageOk`, `sessionStorageOk`, `clipboardApi`, `apiKeyConfigured`
- `stateSummary`: active tab, zoom level, `currentError`, cache entry count, history count, threshold settings, and active photo/pin status counts.

---

## 2. Automatic Privacy & Payload Redaction

The logger **never** exports secrets or raw photo data:
- Raw base64 image strings and `data:image/*` URLs are stripped and replaced with length metadata (`[image_data_url len=...]`).
- Any accidental `?key=...`, `Bearer ...`, or `AIza...` pattern is scrubbed to `[REDACTED]`.
- Individual string values are truncated to 420 characters so the entire diagnostic bundle stays compact and paste-friendly in chat.

---

## 3. How to Export Logs from Gemini Canvas (3 Fallback Paths)

Sandboxed iframes (especially on iOS Safari) can restrict async clipboard or file downloads, so PinScout provides three guaranteed ways to extract the log bundle:

1. **One-Tap Error Shortcut**: Whenever an error banner or pin lookup error appears, tap **Copy Debug Log** (or **Copy Log** inside the Pin Inspector).
2. **Thresholds → Diagnostics & Debug Logs**:
   - **Copy Log Bundle**: Copies a paste-ready ` ```json ... ``` ` block (tries `navigator.clipboard.writeText`, falls back to `document.execCommand("copy")`, and if both are blocked by iframe policy, automatically opens the raw log box below).
   - **Download `.json`**: Saves `pinscout-canvas-logs-YYYY-MM-DDTHH-MM-SS.json`.
   - **Show Raw Log → Select All**: Displays the full paste-ready bundle in a read-only text box so you can always manually select and copy on any mobile browser.
3. **Desktop DevTools Power-User Helper**: Open DevTools targeting the Canvas iframe and run `copy(window.exportPinScoutLogs())` (or inspect `window.__PINSCOUT_LOGS__`).

---

## 4. How to Share Logs Here for Fastest Debugging

1. Reproduce the issue in Gemini Canvas.
2. Tap **Copy Debug Log** (from the error banner or **Thresholds → Diagnostics & Debug Logs**).
3. Paste the JSON block directly into this AI Studio chat along with 1 sentence describing what you tapped or expected to see.
4. Tap **Clear** in Diagnostics before starting a clean retest after a fix is deployed.

---

## 5. Quick Diagnostic Reading Guide

| Log Signal (`scope` / `event`) | Likely Cause | Fix Direction |
|---|---|---|
| `gemini` / `response_http_error` with `status: 403` or `401` | Canvas proxy did not inject auth (usually opened outside `gemini.google.com` or `apiKey` was altered) | Verify `const apiKey = "";` is untouched and run inside Gemini Canvas / shared `g.co/gemini/share/...` in Safari/Chrome |
| `gemini` / `response_http_error` with `status: 404` on `gemini-4-hydrogen` | Canvas proxy route only supports a subset of model aliases | Check which fallback model succeeded (`gemini-3.1-flash-lite` or `gemini-2.5-flash`) and reorder the `attempts` array |
| `stage2` / `batch_search_quota_fallback_vision` | Google Search grounding tool hit `429` quota | Expected graceful fallback to Vision Estimate; verify `mode: "vision_estimate"` completed |
| `gemini` / `request_network_error` (`TypeError: Failed to fetch`) | CORS / CSP restriction or offline LTE drop | Check `env.online`, `env.origin`, and `payloadBytes` (reduce image resolution if payload is too large) |
| `stage1` / `json_parse_failed` or `stage2` / `single_parse_failed` | Model returned markdown prose or truncated output (`finishReason: "MAX_TOKENS"`) | Inspect `preview` and `finishReason` in the log entry to tighten prompt or `extractJson` |
| `env.localStorageOk: false` | Strict private browsing or sandboxed iframe blocking storage | App runs in-memory; adjust storage-dependent features |
