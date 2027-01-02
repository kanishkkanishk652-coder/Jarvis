import type { LocationPrefs, SearchCitation } from '../types/jarvis';

export const COMMON_TIMEZONES: Array<{ value: string; label: string }> = [
  { value: 'Asia/Kolkata', label: 'Asia/Kolkata (IST)' },
  { value: 'UTC', label: 'UTC' },
  { value: 'Asia/Dubai', label: 'Asia/Dubai (GST)' },
  { value: 'Asia/Karachi', label: 'Asia/Karachi (PKT)' },
  { value: 'Asia/Dhaka', label: 'Asia/Dhaka (BST)' },
  { value: 'Asia/Kathmandu', label: 'Asia/Kathmandu (NPT)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (SGT)' },
  { value: 'Asia/Tokyo', label: 'Asia/Tokyo (JST)' },
  { value: 'Europe/London', label: 'Europe/London (GMT/BST)' },
  { value: 'Europe/Berlin', label: 'Europe/Berlin (CET)' },
  { value: 'America/New_York', label: 'America/New_York (ET)' },
  { value: 'America/Chicago', label: 'America/Chicago (CT)' },
  { value: 'America/Denver', label: 'America/Denver (MT)' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles (PT)' },
  { value: 'Australia/Sydney', label: 'Australia/Sydney (AET)' },
];

export function isValidIanaTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function detectBrowserTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidIanaTimezone(resolved)) return resolved;
  } catch {
    // ignore Intl errors
  }
  return 'UTC';
}

export function sanitizeLocationPrefs(raw: Partial<LocationPrefs> | null | undefined): LocationPrefs {
  const city = String(raw?.defaultCity ?? '')
    .replace(/[\x00-\x1f\x7f<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const rawTz = String(raw?.defaultTimezone ?? '')
    .replace(/[\x00-\x1f\x7f<>]+/g, '')
    .trim()
    .slice(0, 64);
  const defaultTimezone = isValidIanaTimezone(rawTz) ? rawTz : detectBrowserTimezone();
  return { defaultCity: city, defaultTimezone };
}

export function getShortTimezoneLabel(tz: string): string {
  const safeTz = isValidIanaTimezone(tz) ? tz : 'UTC';
  if (safeTz === 'Asia/Kolkata' || safeTz === 'Asia/Calcutta') return 'IST';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      timeZoneName: 'short',
    }).formatToParts(new Date());
    const abbr = parts.find((p) => p.type === 'timeZoneName')?.value;
    return abbr || safeTz;
  } catch {
    return safeTz;
  }
}

export function sanitizeSearchUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const normalized = parsed.toString();
    if (normalized.length > 2048) return null;
    return normalized;
  } catch {
    return null;
  }
}

export function sanitizeSearchCitations(raw: unknown): SearchCitation[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SearchCitation[] = [];
  for (const item of raw) {
    if (out.length >= 6) break;
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const url = sanitizeSearchUrl(rec.url);
    if (!url || seen.has(url)) continue;
    let host = '';
    try {
      host = new URL(url).hostname.replace(/^www\./i, '').slice(0, 80);
    } catch {
      host = '';
    }
    const rawTitle = String(rec.title ?? '')
      .replace(/[\x00-\x1f\x7f<>]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    const rawDomain = String(rec.domain ?? '')
      .replace(/[\x00-\x1f\x7f<>]+/g, '')
      .trim()
      .slice(0, 80);
    const isRedirectHost = host === 'vertexaisearch.cloud.google.com';
    const domain = rawDomain || (!isRedirectHost ? host : '');
    const title = rawTitle || domain || 'Web source';
    if (!title) continue;
    seen.add(url);
    out.push(domain ? { title, url, domain } : { title, url });
  }
  return out;
}

function safeUidSuffix(uid: string): string {
  return uid.replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 64) || 'anon';
}

export function readCachedLocationPrefs(uid: string): LocationPrefs {
  if (typeof window === 'undefined') {
    return { defaultCity: '', defaultTimezone: detectBrowserTimezone() };
  }
  try {
    const raw = window.localStorage.getItem(`jarvis_location_prefs_v1_${safeUidSuffix(uid)}`);
    if (!raw) return { defaultCity: '', defaultTimezone: detectBrowserTimezone() };
    return sanitizeLocationPrefs(JSON.parse(raw) as Partial<LocationPrefs>);
  } catch {
    return { defaultCity: '', defaultTimezone: detectBrowserTimezone() };
  }
}

export function writeCachedLocationPrefs(uid: string, prefs: LocationPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `jarvis_location_prefs_v1_${safeUidSuffix(uid)}`,
      JSON.stringify(sanitizeLocationPrefs(prefs))
    );
  } catch {
    // ignore storage errors
  }
}

export function clearCachedLocationPrefs(uid: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(`jarvis_location_prefs_v1_${safeUidSuffix(uid)}`);
  } catch {
    // ignore storage errors
  }
}
