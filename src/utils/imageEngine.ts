export interface PreparedPhoto {
  boardDetectBase64: string;
  triageBase64: string;
  triageMimeType: string;
  previewDataUrl: string;
  fullResDataUrl: string;
  naturalWidth: number;
  naturalHeight: number;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode image file.'));
    img.src = src;
  });
}

function renderScaledJpeg(
  img: HTMLImageElement,
  maxEdge: number,
  quality: number
): { dataUrl: string; base64: string } {
  const { naturalWidth: w, naturalHeight: h } = img;
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const targetW = Math.max(1, Math.round(w * scale));
  const targetH = Math.max(1, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const base64 = dataUrl.split(',')[1] || '';
  return { dataUrl, base64 };
}

function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });
}

export async function preparePhotoFromFile(file: File): Promise<PreparedPhoto> {
  const rawUrl = await fileToDataUrl(file);
  return preparePhotoFromDataUrl(rawUrl);
}

export async function preparePhotoFromUrl(url: string): Promise<PreparedPhoto> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Could not load sample board image (${resp.status}).`);
  }
  const blob = await resp.blob();
  const dataUrl = await fileToDataUrl(blob);
  return preparePhotoFromDataUrl(dataUrl);
}

export async function preparePhotoFromDataUrl(
  sourceDataUrl: string
): Promise<PreparedPhoto> {
  const img = await loadImageElement(sourceDataUrl);
  const maxDim = Math.max(img.naturalWidth, img.naturalHeight);
  const isStandardImage = /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(
    sourceDataUrl
  );

  // Keep original photo untouched whenever <= 4096px to avoid an extra lossy JPEG re-compression generation
  const fullResDataUrl =
    maxDim <= 4096 && isStandardImage
      ? sourceDataUrl
      : renderScaledJpeg(img, 4096, 0.96).dataUrl;

  // Step 1A: fast 1024px image to locate the pin board / lanyard region
  const boardDetect = renderScaledJpeg(img, 1024, 0.8);
  // Step 1B fallback (if board fills full frame): crisp 2048px full-scene image
  const triage = renderScaledJpeg(img, 2048, 0.9);
  // Display preview / history thumbnail: 1600px sharp preview
  const preview = renderScaledJpeg(img, 1600, 0.85);

  return {
    boardDetectBase64: boardDetect.base64,
    triageBase64: triage.base64,
    triageMimeType: 'image/jpeg',
    previewDataUrl: preview.dataUrl,
    fullResDataUrl,
    naturalWidth: img.naturalWidth,
    naturalHeight: img.naturalHeight,
  };
}

/**
 * Crops the detected pin board / lanyard region directly from the full-resolution photo
 * so Step 1B sees pins at 2x-3x higher pixel density, returning the exact applied box
 * in 0..1000 full-photo coordinates for lossless coordinate back-projection.
 */
export async function cropBoardRegion(
  sourceDataUrl: string,
  box2d: [number, number, number, number],
  padRatio = 0.04,
  maxEdge = 2048,
  quality = 0.9
): Promise<{
  base64: string;
  mimeType: string;
  appliedBox: [number, number, number, number];
  width: number;
  height: number;
}> {
  const img = await loadImageElement(sourceDataUrl);
  const w = img.naturalWidth;
  const h = img.naturalHeight;

  const [ymin, xmin, ymax, xmax] = box2d;
  const boxW = ((xmax - xmin) / 1000) * w;
  const boxH = ((ymax - ymin) / 1000) * h;

  const padX = boxW * padRatio;
  const padY = boxH * padRatio;

  const sx = Math.max(0, Math.floor((xmin / 1000) * w - padX));
  const sy = Math.max(0, Math.floor((ymin / 1000) * h - padY));
  const ex = Math.min(w, Math.ceil((xmax / 1000) * w + padX));
  const ey = Math.min(h, Math.ceil((ymax / 1000) * h + padY));

  const cropW = Math.max(64, ex - sx);
  const cropH = Math.max(64, ey - sy);
  const scale = Math.min(1, maxEdge / Math.max(cropW, cropH));
  const outW = Math.max(64, Math.round(cropW * scale));
  const outH = Math.max(64, Math.round(cropH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, cropW, cropH, 0, 0, outW, outH);

  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const base64 = dataUrl.split(',')[1] || '';

  return {
    base64,
    mimeType: 'image/jpeg',
    appliedBox: [
      (sy / h) * 1000,
      (sx / w) * 1000,
      (ey / h) * 1000,
      (ex / w) * 1000,
    ],
    width: outW,
    height: outH,
  };
}

export interface CropOptions {
  paddingRatio?: number;
  maxEdge?: number;
  quality?: number;
}

/**
 * Crops a single pin at native 1:1 pixel sharpness from the highest-resolution photo
 * using normalized [ymin, xmin, ymax, xmax] (0..1000). Avoids artificial bilinear upscaling blur.
 */
export async function cropPinFromPhoto(
  sourceDataUrl: string,
  box2d: [number, number, number, number],
  options: CropOptions = {}
): Promise<{ cropDataUrl: string; cropBase64: string; mimeType: string; width: number; height: number }> {
  const paddingRatio = options.paddingRatio ?? 0.08;
  const maxEdge = options.maxEdge ?? 768;
  const quality = options.quality ?? 0.96;

  const img = await loadImageElement(sourceDataUrl);
  const w = img.naturalWidth;
  const h = img.naturalHeight;

  const [ymin, xmin, ymax, xmax] = box2d;
  const boxW = ((xmax - xmin) / 1000) * w;
  const boxH = ((ymax - ymin) / 1000) * h;

  const padX = boxW * paddingRatio;
  const padY = boxH * paddingRatio;

  const sx = Math.max(0, Math.floor((xmin / 1000) * w - padX));
  const sy = Math.max(0, Math.floor((ymin / 1000) * h - padY));
  const ex = Math.min(w, Math.ceil((xmax / 1000) * w + padX));
  const ey = Math.min(h, Math.ceil((ymax / 1000) * h + padY));

  const cropW = Math.max(16, ex - sx);
  const cropH = Math.max(16, ey - sy);

  // Keep native 1:1 pixels (only gentle 1.25x lift if a pin is ultra-tiny <128px; never 2.5x bilinear blur)
  const maxDim = Math.max(cropW, cropH);
  const scale =
    maxDim < 128
      ? Math.min(1.25, 128 / maxDim)
      : Math.min(1, maxEdge / maxDim);
  const outW = Math.max(48, Math.round(cropW * scale));
  const outH = Math.max(48, Math.round(cropH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, cropW, cropH, 0, 0, outW, outH);

  const cropDataUrl = canvas.toDataURL('image/jpeg', quality);
  const cropBase64 = cropDataUrl.split(',')[1] || '';
  return {
    cropDataUrl,
    cropBase64,
    mimeType: 'image/jpeg',
    width: outW,
    height: outH,
  };
}
