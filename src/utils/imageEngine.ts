export interface PreparedPhoto {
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
  // Keep up to 2400px in-memory full-res copy for razor-sharp pin crops
  const fullRes = renderScaledJpeg(img, 2400, 0.92);
  // Stage 1 triage: economical 1280px image
  const triage = renderScaledJpeg(img, 1280, 0.82);
  // History thumbnail / display preview: 1024px balanced quality
  const preview = renderScaledJpeg(img, 1024, 0.78);

  return {
    triageBase64: triage.base64,
    triageMimeType: 'image/jpeg',
    previewDataUrl: preview.dataUrl,
    fullResDataUrl: fullRes.dataUrl,
    naturalWidth: img.naturalWidth,
    naturalHeight: img.naturalHeight,
  };
}

export interface CropOptions {
  paddingRatio?: number;
  maxEdge?: number;
  quality?: number;
}

/**
 * Crops a single pin cleanly from the highest-resolution available photo using normalized [ymin, xmin, ymax, xmax] (0..1000).
 */
export async function cropPinFromPhoto(
  sourceDataUrl: string,
  box2d: [number, number, number, number],
  options: CropOptions = {}
): Promise<{ cropDataUrl: string; cropBase64: string; mimeType: string }> {
  const paddingRatio = options.paddingRatio ?? 0.16;
  const maxEdge = options.maxEdge ?? 384;
  const quality = options.quality ?? 0.9;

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

  const scale = Math.min(2, maxEdge / Math.max(cropW, cropH));
  const outW = Math.max(32, Math.round(cropW * scale));
  const outH = Math.max(32, Math.round(cropH * scale));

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
  };
}
