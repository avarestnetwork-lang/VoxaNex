/**
 * Safe VAST 2.0 / 3.0 / 4.x XML Parser & Tracking Coordinator
 * Zero script execution, strict HTTP(S) URL sanitization, single-fire tracking deduplication.
 */

export interface ParsedVastCreative {
  mediaFileUrl: string;
  mediaMimeType: string;
  clickThroughUrl?: string;
  clickTrackingUrls: string[];
  impressionUrls: string[];
  errorUrls: string[];
  trackingUrls: Record<string, string[]>;
  skipOffsetSeconds?: number;
  wrapperTagUri?: string;
}

export function isSafeHttpUrl(rawUrl: string | undefined | null): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function parseVastSkipOffset(rawOffset: string | null | undefined): number | undefined {
  if (!rawOffset || typeof rawOffset !== 'string') return undefined;
  const trimmed = rawOffset.trim();
  if (!trimmed) return undefined;
  const hmsMatch = trimmed.match(/^(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
  if (hmsMatch) {
    const h = Number(hmsMatch[1]);
    const m = Number(hmsMatch[2]);
    const s = Number(hmsMatch[3]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      return h * 3600 + m * 60 + s;
    }
  }
  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)s?$/);
  if (secMatch) {
    const sec = Math.round(Number(secMatch[1]));
    if (Number.isFinite(sec) && sec >= 0) return sec;
  }
  return undefined;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function extractTagContents(xml: string, tagName: string): string[] {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    results.push(decodeXmlEntities(match[1]));
  }
  return results;
}

/**
 * Parses VAST XML in browser (via DOMParser) or pure JS fallback in Worker/Node tests.
 */
export function parseVastXml(xmlText: string): ParsedVastCreative | null {
  if (!xmlText || typeof xmlText !== 'string' || !xmlText.includes('<VAST')) {
    return null;
  }

  // Prefer native DOMParser in browser environment
  if (typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      const xmlDoc = parser.parseFromString(xmlText, 'text/xml');
      if (xmlDoc.querySelector('parsererror')) {
        return null;
      }

      const impressionUrls = Array.from(xmlDoc.querySelectorAll('Impression'))
        .map((el) => (el.textContent || '').trim())
        .filter(isSafeHttpUrl);

      const errorUrls = Array.from(xmlDoc.querySelectorAll('Error'))
        .map((el) => (el.textContent || '').trim())
        .filter(isSafeHttpUrl);

      const trackingUrls: Record<string, string[]> = {};
      Array.from(xmlDoc.querySelectorAll('Tracking')).forEach((el) => {
        const evt = el.getAttribute('event');
        const url = (el.textContent || '').trim();
        if (evt && isSafeHttpUrl(url)) {
          if (!trackingUrls[evt]) trackingUrls[evt] = [];
          trackingUrls[evt].push(url);
        }
      });

      const clickThroughEl = xmlDoc.querySelector('ClickThrough');
      const rawClickThrough = clickThroughEl ? (clickThroughEl.textContent || '').trim() : undefined;
      const clickThroughUrl = isSafeHttpUrl(rawClickThrough) ? rawClickThrough : undefined;

      const clickTrackingUrls = Array.from(xmlDoc.querySelectorAll('ClickTracking'))
        .map((el) => (el.textContent || '').trim())
        .filter(isSafeHttpUrl);

      const linearEl = xmlDoc.querySelector('Linear');
      const skipOffsetSeconds = parseVastSkipOffset(linearEl?.getAttribute('skipoffset'));

      // Check Wrapper redirect if no MediaFile is directly embedded
      const mediaFiles = Array.from(xmlDoc.querySelectorAll('MediaFile'));
      const wrapperEl = xmlDoc.querySelector('Wrapper > VASTAdTagURI, VASTAdTagURI');
      const wrapperTagUri = wrapperEl ? (wrapperEl.textContent || '').trim() : '';

      let mediaFileUrl = '';
      let mediaMimeType = 'video/mp4';

      for (const mf of mediaFiles) {
        const type = (mf.getAttribute('type') || '').toLowerCase();
        const url = (mf.textContent || '').trim();
        if (
          isSafeHttpUrl(url) &&
          (type.includes('mp4') || type.includes('webm') || url.endsWith('.mp4') || url.endsWith('.webm'))
        ) {
          mediaFileUrl = url;
          mediaMimeType = type || (url.endsWith('.webm') ? 'video/webm' : 'video/mp4');
          break;
        }
      }

      if (!mediaFileUrl) {
        for (const mf of mediaFiles) {
          const fallbackUrl = (mf.textContent || '').trim();
          if (isSafeHttpUrl(fallbackUrl)) {
            mediaFileUrl = fallbackUrl;
            mediaMimeType = (mf.getAttribute('type') || 'video/mp4').toLowerCase();
            break;
          }
        }
      }

      if (!mediaFileUrl && isSafeHttpUrl(wrapperTagUri)) {
        return {
          mediaFileUrl: '',
          mediaMimeType: '',
          clickThroughUrl,
          clickTrackingUrls,
          impressionUrls,
          errorUrls,
          trackingUrls,
          skipOffsetSeconds,
          wrapperTagUri,
        };
      }

      if (!isSafeHttpUrl(mediaFileUrl)) {
        return null;
      }

      return {
        mediaFileUrl,
        mediaMimeType,
        clickThroughUrl,
        clickTrackingUrls,
        impressionUrls,
        errorUrls,
        trackingUrls,
        skipOffsetSeconds,
      };
    } catch {
      return null;
    }
  }

  // Lightweight safe fallback for Node test harness without DOMParser
  const impressionUrls = extractTagContents(xmlText, 'Impression').filter(isSafeHttpUrl);
  const errorUrls = extractTagContents(xmlText, 'Error').filter(isSafeHttpUrl);
  const clickThroughUrl = extractTagContents(xmlText, 'ClickThrough').find(isSafeHttpUrl);
  const clickTrackingUrls = extractTagContents(xmlText, 'ClickTracking').filter(isSafeHttpUrl);
  const trackingUrls: Record<string, string[]> = {};
  const trackRegex = /<Tracking\s+[^>]*event=["']([^"']+)["'][^>]*>([\s\S]*?)<\/Tracking>/gi;
  let trackMatch: RegExpExecArray | null;
  while ((trackMatch = trackRegex.exec(xmlText)) !== null) {
    const evt = trackMatch[1];
    const url = decodeXmlEntities(trackMatch[2]);
    if (evt && isSafeHttpUrl(url)) {
      if (!trackingUrls[evt]) trackingUrls[evt] = [];
      trackingUrls[evt].push(url);
    }
  }
  const linearMatch = xmlText.match(/<Linear\s+[^>]*skipoffset=["']([^"']+)["']/i);
  const skipOffsetSeconds = parseVastSkipOffset(linearMatch?.[1]);

  const wrapperTagUri = extractTagContents(xmlText, 'VASTAdTagURI').find(isSafeHttpUrl);
  const mediaMatches = extractTagContents(xmlText, 'MediaFile').filter(isSafeHttpUrl);
  const mediaFileUrl = mediaMatches[0] || '';

  if (!mediaFileUrl && wrapperTagUri) {
    return {
      mediaFileUrl: '',
      mediaMimeType: '',
      clickThroughUrl,
      clickTrackingUrls,
      impressionUrls,
      errorUrls,
      trackingUrls,
      skipOffsetSeconds,
      wrapperTagUri,
    };
  }
  if (!mediaFileUrl) return null;

  return {
    mediaFileUrl,
    mediaMimeType: mediaFileUrl.endsWith('.webm') ? 'video/webm' : 'video/mp4',
    clickThroughUrl,
    clickTrackingUrls,
    impressionUrls,
    errorUrls,
    trackingUrls,
    skipOffsetSeconds,
  };
}

/**
 * Fetches & resolves VAST XML (supporting up to 2 Wrapper hops) with timeout and graceful failure.
 */
export async function fetchAndResolveVast(
  vastUrl: string,
  options?: { timeoutMs?: number; signal?: AbortSignal; maxWrappers?: number }
): Promise<ParsedVastCreative | null> {
  if (!isSafeHttpUrl(vastUrl)) return null;
  const timeoutMs = options?.timeoutMs ?? 4500;
  const maxWrappers = options?.maxWrappers ?? 2;

  const mergedImpressions: string[] = [];
  const mergedErrors: string[] = [];
  const mergedClickTracking: string[] = [];
  const mergedTracking: Record<string, string[]> = {};

  let currentUrl: string | undefined = vastUrl;
  let hop = 0;

  while (currentUrl && hop <= maxWrappers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    options?.signal?.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const res = await fetch(currentUrl, {
        signal: controller.signal,
        headers: { Accept: 'application/xml, text/xml, */*' },
      });
      if (!res.ok) return null;
      const xml = await res.text();
      const parsed = parseVastXml(xml);
      if (!parsed) return null;

      mergedImpressions.push(...parsed.impressionUrls);
      mergedErrors.push(...parsed.errorUrls);
      mergedClickTracking.push(...parsed.clickTrackingUrls);
      for (const [evt, urls] of Object.entries(parsed.trackingUrls)) {
        if (!mergedTracking[evt]) mergedTracking[evt] = [];
        mergedTracking[evt].push(...urls);
      }

      if (parsed.mediaFileUrl) {
        return {
          ...parsed,
          impressionUrls: Array.from(new Set(mergedImpressions)),
          errorUrls: Array.from(new Set(mergedErrors)),
          clickTrackingUrls: Array.from(new Set(mergedClickTracking)),
          trackingUrls: mergedTracking,
        };
      }

      if (parsed.wrapperTagUri && isSafeHttpUrl(parsed.wrapperTagUri)) {
        currentUrl = parsed.wrapperTagUri;
        hop += 1;
        continue;
      }

      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  return null;
}

export class VastEventTracker {
  private fired = new Set<string>();
  private creative: ParsedVastCreative;
  private beaconSender: (url: string) => void;
  private onAuditEvent?: (eventName: string) => void;

  constructor(
    creative: ParsedVastCreative,
    beaconSender?: (url: string) => void,
    onAuditEvent?: (eventName: string) => void
  ) {
    this.creative = creative;
    this.beaconSender =
      beaconSender ||
      ((url: string) => {
        if (typeof Image !== 'undefined') {
          try {
            new Image().src = url;
          } catch {
            // ignore
          }
        }
      });
    this.onAuditEvent = onAuditEvent;
  }

  fireOnce(eventName: string): boolean {
    if (this.fired.has(eventName)) return false;
    this.fired.add(eventName);

    let urls: string[] = [];
    if (eventName === 'impression') {
      urls = this.creative.impressionUrls;
    } else if (eventName === 'error') {
      urls = this.creative.errorUrls;
    } else if (eventName === 'click') {
      urls = this.creative.clickTrackingUrls;
    } else {
      urls = this.creative.trackingUrls[eventName] || [];
    }

    for (const url of urls) {
      if (isSafeHttpUrl(url)) {
        this.beaconSender(url);
      }
    }
    this.onAuditEvent?.(eventName);
    return true;
  }

  hasFired(eventName: string): boolean {
    return this.fired.has(eventName);
  }
}
