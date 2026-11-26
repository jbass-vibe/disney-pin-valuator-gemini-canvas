import dns from 'node:dns/promises';
import net from 'node:net';
import type { GroundingSource } from '../src/shared/contracts.ts';

const FETCH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MAX_REDIRECTS = 4;
const MAX_HTML_BYTES = 360 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (
      lower === '::1' ||
      lower === '::' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    ) {
      return true;
    }
    if (lower.startsWith('::ffff:')) {
      return isPrivateIpv4(lower.slice(7));
    }
    return false;
  }
  return true;
}

export async function validateSafePublicHttpsUrl(rawUrl: string): Promise<URL | null> {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /mercari\.com$/i.test(host) ||
    net.isIP(host) !== 0
  ) {
    return null;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length) return null;
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        return null;
      }
    }
  } catch {
    return null;
  }

  return parsed;
}

async function safeFetchWithRedirects(
  rawUrl: string,
  options: { method?: 'GET' | 'HEAD'; timeoutMs?: number; accept?: string } = {}
): Promise<{ response: Response; finalUrl: string } | null> {
  let currentUrl = rawUrl;
  const method = options.method || 'GET';
  const timeoutMs = options.timeoutMs ?? 3500;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validated = await validateSafePublicHttpsUrl(currentUrl);
    if (!validated) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(validated.toString(), {
        method,
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': FETCH_UA,
          Accept:
            options.accept ||
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      clearTimeout(timer);

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) return null;
        currentUrl = new URL(loc, validated.toString()).toString();
        continue;
      }
      return { response: resp, finalUrl: validated.toString() };
    } catch {
      clearTimeout(timer);
      return null;
    }
  }
  return null;
}

function isLikelyLogoOrJunkImage(url: string): boolean {
  return /favicon|logo|sprite|blank\.gif|placeholder|no-?image|default-avatar|avatar|ebaystatic\.com|mercari|s-l32\.|s-l48\.|s-l64\.|s-l96\.|\.svg(?:\?|$)/i.test(
    url
  );
}

function normalizeCandidateImageUrl(raw: string, baseUrl: string): string | null {
  if (!raw) return null;
  const decoded = raw
    .trim()
    .replace(/&amp;/g, '&')
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/');
  try {
    const abs = new URL(decoded, baseUrl);
    if (abs.protocol !== 'https:') return null;
    let out = abs.toString();
    // Upgrade tiny eBay thumbnails to crisp 500px photos for comparison
    if (abs.hostname.endsWith('ebayimg.com')) {
      out = out.replace(/\/s-l(140|200|225|300)\.(jpg|jpeg|png|webp)/i, '/s-l500.$2');
    }
    if (isLikelyLogoOrJunkImage(out)) return null;
    return out;
  } catch {
    return null;
  }
}

async function readTextCapped(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // Return partial HTML already read
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

function extractImageFromHtml(html: string, baseUrl: string): string | null {
  // 1. OpenGraph / Twitter image tags
  const metaRegex = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaRegex.exec(html)) !== null) {
    const tag = match[0];
    if (!/(?:property|name)\s*=\s*["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["']/i.test(tag)) {
      continue;
    }
    const contentMatch = tag.match(/content\s*=\s*["']([^"']+)["']/i);
    if (contentMatch?.[1]) {
      const img = normalizeCandidateImageUrl(contentMatch[1], baseUrl);
      if (img) return img;
    }
  }

  // 2. Direct eBay listing image URLs
  const ebayImgMatch = html.match(
    /https:\/\/i\.ebayimg\.com\/images\/g\/[A-Za-z0-9~_-]+\/s-l\d+\.(?:jpg|jpeg|png|webp)/i
  );
  if (ebayImgMatch?.[0]) {
    const img = normalizeCandidateImageUrl(ebayImgMatch[0], baseUrl);
    if (img) return img;
  }

  // 3. JSON-LD image URL
  const jsonLdImg = html.match(/"image"\s*:\s*(?:\[\s*)?"(https:\/\/[^"\\]+\.(?:jpg|jpeg|png|webp)[^"\\]*)"/i);
  if (jsonLdImg?.[1]) {
    const img = normalizeCandidateImageUrl(jsonLdImg[1], baseUrl);
    if (img) return img;
  }

  return null;
}

/* [EBAY_DISABLED] Keeping eBay search HTML parser & sold search URL builder intact for easy re-enabling later:
function extractFirstEbayItemFromSearchHtml(html: string): {
  imageUrl?: string;
  itemUrl?: string;
} {
  // Find first real eBay listing image on search results page
  const imgMatch = html.match(
    /https:\/\/i\.ebayimg\.com\/images\/g\/[A-Za-z0-9~_-]+\/s-l\d+\.(?:jpg|jpeg|png|webp)/i
  );
  const itemMatch = html.match(/https:\/\/www\.ebay\.com\/itm\/[0-9]+/i);
  const imageUrl = imgMatch?.[0]
    ? normalizeCandidateImageUrl(imgMatch[0], 'https://www.ebay.com') || undefined
    : undefined;
  return {
    imageUrl,
    itemUrl: itemMatch?.[0],
  };
}

export function buildEbaySoldSearchUrl(
  pinTitle: string,
  seriesOrEdition?: string,
  customQuery?: string
): string {
  const base = (customQuery || '').trim()
    ? customQuery!.trim()
    : [pinTitle, seriesOrEdition && !/unverified|unknown/i.test(seriesOrEdition) ? seriesOrEdition : '']
        .filter(Boolean)
        .join(' ');
  const cleaned = base
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const query = /\bpin\b/i.test(cleaned)
    ? cleaned
    : `${cleaned} disney pin`.trim();
  return `https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(query.slice(0, 95))}&LH_Sold=1&LH_Complete=1`;
}
*/

export function buildGoogleImageSearchUrl(
  pinTitle: string,
  seriesOrEdition?: string,
  customQuery?: string
): string {
  const base = (customQuery || '').trim()
    ? customQuery!.trim()
    : [pinTitle, seriesOrEdition && !/unverified|unknown/i.test(seriesOrEdition) ? seriesOrEdition : '']
        .filter(Boolean)
        .join(' ');
  const cleaned = base
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const query = /\bpin\b/i.test(cleaned)
    ? cleaned
    : `${cleaned} disney pin`.trim();
  return `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(`${query.slice(0, 95)} -site:mercari.com`)}`;
}

async function verifyDirectImageUrl(rawUrl: string): Promise<string | null> {
  if (isLikelyLogoOrJunkImage(rawUrl)) return null;
  const res = await safeFetchWithRedirects(rawUrl, {
    method: 'HEAD',
    timeoutMs: 2500,
    accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
  });
  if (!res) return null;
  const ct = (res.response.headers.get('content-type') || '').toLowerCase();
  if (res.response.ok && ct.startsWith('image/') && !ct.includes('svg')) {
    return res.finalUrl;
  }
  return null;
}

function hostnameLabel(rawUrl: string, fallback: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return fallback;
  }
}

export interface ResolvedReferenceImage {
  referenceImageUrl?: string;
  referenceImageSourceUrl?: string;
  referenceImageSourceTitle?: string;
  ebaySearchUrl?: string;
}

export interface GroundingImageCandidate {
  imageUri: string;
  sourceUri?: string;
  title?: string;
  domain?: string;
}

/**
 * Resolves a real visual reference photo from Google Image Search grounding (fast-path)
 * for side-by-side comparison in the Pin Inspector. Mercari is strictly excluded.
 */
export async function resolveReferenceImage(params: {
  pinTitle: string;
  seriesOrEdition?: string;
  modelImageUrl?: string;
  modelPageUrl?: string;
  ebaySearchQuery?: string;
  groundingImages?: GroundingImageCandidate[];
  sources: GroundingSource[];
}): Promise<ResolvedReferenceImage> {
  const googleImagesUrl = buildGoogleImageSearchUrl(
    params.pinTitle,
    params.seriesOrEdition,
    params.ebaySearchQuery
  );
  /* [EBAY_DISABLED]
  const ebaySearchUrl = buildEbaySoldSearchUrl(
    params.pinTitle,
    params.seriesOrEdition,
    params.ebaySearchQuery
  );
  */

  // 0. Fast-path: Use verified Google Image Search grounding chunk image immediately (0 extra HTTP hops)
  if (Array.isArray(params.groundingImages) && params.groundingImages.length > 0) {
    for (const gImg of params.groundingImages) {
      const normalized = normalizeCandidateImageUrl(gImg.imageUri, gImg.sourceUri || 'https://www.google.com');
      if (!normalized || /mercari\.com|\bmercari\b/i.test(`${normalized} ${gImg.sourceUri || ''} ${gImg.domain || ''} ${gImg.title || ''}`)) {
        continue;
      }
      const srcUrl =
        gImg.sourceUri && /^https:\/\//i.test(gImg.sourceUri) && !/mercari\.com/i.test(gImg.sourceUri)
          ? gImg.sourceUri
          : params.sources[0]?.uri || googleImagesUrl;
      return {
        referenceImageUrl: normalized,
        referenceImageSourceUrl: srcUrl,
        referenceImageSourceTitle: gImg.domain || hostnameLabel(srcUrl, 'Google Image Search'),
      };
    }
  }

  // 1. Verify direct image URL if Gemini observed one on a non-Mercari result
  if (
    params.modelImageUrl &&
    /^https:\/\//i.test(params.modelImageUrl.trim()) &&
    !/mercari\.com|\bmercari\b/i.test(params.modelImageUrl)
  ) {
    const verifiedImg = await verifyDirectImageUrl(params.modelImageUrl.trim());
    if (verifiedImg) {
      const srcUrl =
        params.modelPageUrl && /^https:\/\//i.test(params.modelPageUrl.trim()) && !/mercari\.com/i.test(params.modelPageUrl)
          ? params.modelPageUrl.trim()
          : params.sources[0]?.uri || googleImagesUrl;
      return {
        referenceImageUrl: verifiedImg,
        referenceImageSourceUrl: srcUrl,
        referenceImageSourceTitle: hostnameLabel(srcUrl, 'Google Image Search'),
      };
    }
  }

  // 2. Fast single-page check on the top grounding source (strict 1600ms timeout to keep valuation snappy)
  const candidatePages: Array<{ uri: string; title: string }> = [];
  if (
    params.modelPageUrl &&
    /^https:\/\//i.test(params.modelPageUrl.trim()) &&
    !/mercari\.com/i.test(params.modelPageUrl)
  ) {
    candidatePages.push({
      uri: params.modelPageUrl.trim(),
      title: hostnameLabel(params.modelPageUrl, 'Reference Page'),
    });
  }
  for (const s of params.sources) {
    if (!s.uri || /mercari\.com|\bmercari\b/i.test(`${s.uri} ${s.title}`)) continue;
    if (!candidatePages.some((c) => c.uri === s.uri)) {
      candidatePages.push({ uri: s.uri, title: s.title });
    }
  }

  for (const page of candidatePages.slice(0, 1)) {
    const fetched = await safeFetchWithRedirects(page.uri, { timeoutMs: 1600 });
    if (!fetched || !fetched.response.ok) continue;
    if (/mercari\.com/i.test(fetched.finalUrl)) continue;

    const ct = (fetched.response.headers.get('content-type') || '').toLowerCase();
    if (ct.startsWith('image/') && !ct.includes('svg')) {
      return {
        referenceImageUrl: fetched.finalUrl,
        referenceImageSourceUrl: fetched.finalUrl,
        referenceImageSourceTitle: hostnameLabel(fetched.finalUrl, page.title),
      };
    }
    if (!ct.includes('text/html')) continue;

    const html = await readTextCapped(fetched.response, MAX_HTML_BYTES);
    const imgUrl = extractImageFromHtml(html, fetched.finalUrl);
    if (imgUrl) {
      return {
        referenceImageUrl: imgUrl,
        referenceImageSourceUrl: fetched.finalUrl,
        referenceImageSourceTitle: hostnameLabel(fetched.finalUrl, page.title),
      };
    }
  }

  /* [EBAY_DISABLED] Step 3 eBay completed/sold HTML scrape commented out while using Google Image Search:
  const ebayFetch = await safeFetchWithRedirects(ebaySearchUrl, { timeoutMs: 3200 });
  if (ebayFetch && ebayFetch.response.ok) {
    const ct = (ebayFetch.response.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      const html = await readTextCapped(ebayFetch.response, MAX_HTML_BYTES);
      const found = extractFirstEbayItemFromSearchHtml(html);
      if (found.imageUrl) {
        return {
          referenceImageUrl: found.imageUrl,
          referenceImageSourceUrl: found.itemUrl || ebaySearchUrl,
          referenceImageSourceTitle: 'ebay.com',
          ebaySearchUrl,
        };
      }
    }
  }
  */

  return {
    referenceImageSourceUrl: googleImagesUrl,
    referenceImageSourceTitle: 'Google Images',
  };
}

/**
 * SSRF-safe server-side image proxy so hotlink/referer-protected eBay or PinPics photos
 * render reliably inside the Pin Inspector without exposing client headers.
 */
export async function fetchProxiedReferenceImage(
  rawUrl: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (!rawUrl || isLikelyLogoOrJunkImage(rawUrl)) return null;
  const fetched = await safeFetchWithRedirects(rawUrl, {
    method: 'GET',
    timeoutMs: 4500,
    accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
  });
  if (!fetched || !fetched.response.ok) return null;

  const ct = (fetched.response.headers.get('content-type') || '').toLowerCase();
  if (!ct.startsWith('image/') || ct.includes('svg')) return null;

  const contentLength = Number(fetched.response.headers.get('content-length') || 0);
  if (contentLength > MAX_IMAGE_BYTES) return null;

  if (!fetched.response.body) return null;
  const reader = fetched.response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    total += value.byteLength;
    if (total > MAX_IMAGE_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  if (total === 0) return null;

  return {
    buffer: Buffer.concat(chunks),
    contentType: ct.split(';')[0].trim(),
  };
}
