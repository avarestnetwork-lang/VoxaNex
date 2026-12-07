import {
  ConnectionRelationshipState,
  ParticipantProfilePreview,
  UserConnection,
} from '../types';

export interface CountryDisplayInfo {
  code: string;
  name: string;
  flag: string;
}

const KNOWN_COUNTRIES: Record<string, string> = {
  BD: 'Bangladesh',
  IN: 'India',
  PK: 'Pakistan',
  US: 'United States',
  GB: 'United Kingdom',
  UK: 'United Kingdom',
  CA: 'Canada',
  AU: 'Australia',
  AE: 'United Arab Emirates',
  SA: 'Saudi Arabia',
  QA: 'Qatar',
  KW: 'Kuwait',
  OM: 'Oman',
  MY: 'Malaysia',
  SG: 'Singapore',
  DE: 'Germany',
  FR: 'France',
  IT: 'Italy',
  ES: 'Spain',
  NL: 'Netherlands',
  JP: 'Japan',
  KR: 'South Korea',
  NP: 'Nepal',
  LK: 'Sri Lanka',
  BR: 'Brazil',
  ID: 'Indonesia',
  PH: 'Philippines',
  TH: 'Thailand',
  VN: 'Vietnam',
  TR: 'Turkey',
  EG: 'Egypt',
  NG: 'Nigeria',
  ZA: 'South Africa',
  MX: 'Mexico',
  PL: 'Poland',
  SE: 'Sweden',
  NO: 'Norway',
  DK: 'Denmark',
  CH: 'Switzerland',
  IE: 'Ireland',
  NZ: 'New Zealand',
  PT: 'Portugal',
};

const NAME_TO_ISO: Record<string, string> = Object.fromEntries(
  Object.entries(KNOWN_COUNTRIES)
    .filter(([code]) => code !== 'UK')
    .map(([code, name]) => [name.toLowerCase(), code])
);

function isoToFlagEmoji(isoCode: string): string {
  const upper = isoCode.toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return '';
  const first = upper.charCodeAt(0) - 65 + 0x1f1e6;
  const second = upper.charCodeAt(1) - 65 + 0x1f1e6;
  return String.fromCodePoint(first, second);
}

/**
 * Strictly resolve a country flag + display name ONLY when a real ISO-2 code
 * or known country name is provided. Never invent a default or fallback country.
 */
export function getCountryDisplay(rawCountry?: string | null): CountryDisplayInfo | null {
  if (typeof rawCountry !== 'string') return null;
  const trimmed = rawCountry.trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) {
    const normalizedIso = upper === 'UK' ? 'GB' : upper;
    const knownName = KNOWN_COUNTRIES[normalizedIso];
    if (knownName) {
      return {
        code: normalizedIso,
        name: knownName,
        flag: isoToFlagEmoji(normalizedIso),
      };
    }
    if (
      normalizedIso === 'ZZ' ||
      normalizedIso === 'XX' ||
      normalizedIso === 'AA' ||
      /^Q[M-Z]$/.test(normalizedIso) ||
      /^X[A-Z]$/.test(normalizedIso)
    ) {
      return null;
    }
    try {
      if (typeof Intl !== 'undefined' && typeof (Intl as any).DisplayNames === 'function') {
        const display = new (Intl as any).DisplayNames(['en'], { type: 'region' });
        const resolved = display.of(normalizedIso);
        if (resolved && resolved !== normalizedIso && !/unknown\s*region/i.test(resolved)) {
          return {
            code: normalizedIso,
            name: resolved,
            flag: isoToFlagEmoji(normalizedIso),
          };
        }
      }
    } catch {
      // Ignore Intl errors for unrecognized region codes
    }
    return null;
  }

  const matchedCode = NAME_TO_ISO[trimmed.toLowerCase()];
  if (matchedCode) {
    return {
      code: matchedCode,
      name: KNOWN_COUNTRIES[matchedCode],
      flag: isoToFlagEmoji(matchedCode),
    };
  }

  return null;
}

/**
 * Normalize a raw country code or known name strictly to uppercase ISO-3166 alpha-2.
 * Returns undefined for invalid, private, Tor (`T1`), or unknown placeholders (`XX`/`ZZ`).
 */
export function normalizeCountryCode(rawCountry?: string | null): string | undefined {
  const info = getCountryDisplay(rawCountry);
  return info ? info.code : undefined;
}

export const COUNTRY_OPTIONS: CountryDisplayInfo[] = Object.entries(KNOWN_COUNTRIES)
  .filter(([code]) => code !== 'UK')
  .map(([code, name]) => ({
    code,
    name,
    flag: isoToFlagEmoji(code),
  }))
  .sort((a, b) => a.name.localeCompare(b.name));

function readHeaderCaseInsensitive(
  headers: Headers | Record<string, string | string[] | undefined> | undefined,
  headerName: string
): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    const val = (headers as Headers).get(headerName);
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  }
  const targetLower = headerName.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (k.toLowerCase() === targetLower) {
      if (Array.isArray(v)) {
        const first = v[0];
        return typeof first === 'string' && first.trim() ? first.trim() : undefined;
      }
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    }
  }
  return undefined;
}

/**
 * Detect approximate ISO-3166 alpha-2 country from Cloudflare / reverse-proxy country headers.
 * Never reads or returns IP addresses or fine-grained coordinates.
 */
export function detectApproxCountryFromRequestHeaders(
  cfCountry?: unknown,
  headers?: Headers | Record<string, string | string[] | undefined>
): { countryCode: string; countryName: string; flag: string } | null {
  const candidates: (string | undefined)[] = [
    typeof cfCountry === 'string' ? cfCountry.trim() : undefined,
    readHeaderCaseInsensitive(headers, 'cf-ipcountry'),
    readHeaderCaseInsensitive(headers, 'x-vercel-ip-country'),
    readHeaderCaseInsensitive(headers, 'cloudfront-viewer-country'),
    readHeaderCaseInsensitive(headers, 'x-country-code'),
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const upper = candidate.toUpperCase();
    // Explicitly ignore Tor / unknown placeholders before region lookup
    if (upper === 'XX' || upper === 'ZZ' || upper === 'T1' || upper === 'AA') continue;
    const display = getCountryDisplay(upper);
    if (display) {
      return {
        countryCode: display.code,
        countryName: display.name,
        flag: display.flag,
      };
    }
  }

  return null;
}

/**
 * Sanitize a participant profile for display or API response.
 * Hidden or undisclosed fields (showAge === false, showGender === false, showCountry === false)
 * are strictly stripped so private values never leak to client or DOM.
 */
export function sanitizeParticipantPreview(
  input: ParticipantProfilePreview
): ParticipantProfilePreview {
  const showAge = input.showAge !== false;
  const showGender = input.showGender !== false;
  const showCountry = input.showCountry !== false;

  const validAge =
    showAge &&
    typeof input.age === 'number' &&
    Number.isFinite(input.age) &&
    input.age >= 18 &&
    input.age <= 120
      ? Math.floor(input.age)
      : undefined;

  const rawGender = typeof input.gender === 'string' ? input.gender.trim().toLowerCase() : '';
  const validGender =
    showGender &&
    rawGender &&
    rawGender !== 'prefer_not_to_say'
      ? rawGender
      : undefined;

  const countryDisplay = showCountry ? getCountryDisplay(input.country) : null;
  const validCountry = countryDisplay ? countryDisplay.code : undefined;

  const isStealth = input.onlineVisibility === 'stealth_invisible';

  return {
    id: input.id,
    nickname: input.nickname || 'User',
    avatar: input.avatar || '👤',
    isGuest: Boolean(input.isGuest),
    ...(validGender ? { gender: validGender } : {}),
    ...(validAge !== undefined ? { age: validAge } : {}),
    ...(validCountry ? { country: validCountry } : {}),
    ...(input.bio ? { bio: input.bio } : {}),
    ...(input.is18Verified === true ? { is18Verified: true } : {}),
    ...(isStealth
      ? { isOnline: false }
      : typeof input.isOnline === 'boolean'
      ? { isOnline: input.isOnline }
      : {}),
    ...(input.onlineVisibility ? { onlineVisibility: input.onlineVisibility } : {}),
    ...(input.relationshipState ? { relationshipState: input.relationshipState } : {}),
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
  };
}

export interface ResolveConnectionStateParams {
  connections: UserConnection[];
  currentUserId: string;
  targetUserId: string;
  targetIsGuest?: boolean;
  blockedIds?: Set<string> | string[];
}

/**
 * Resolve the connection relationship between the current viewer and a target member.
 */
export function resolveConnectionState(
  connectionsOrParams: UserConnection[] | ResolveConnectionStateParams,
  currentUserIdArg?: string,
  targetUserIdArg?: string,
  blockedIdsArg?: Set<string> | string[]
): {
  state: ConnectionRelationshipState;
  connectionId?: string;
  connection?: UserConnection;
} {
  const isParamsObj = !Array.isArray(connectionsOrParams);
  const connections = isParamsObj ? connectionsOrParams.connections : connectionsOrParams;
  const currentUserId = isParamsObj ? connectionsOrParams.currentUserId : currentUserIdArg || '';
  const targetUserId = isParamsObj ? connectionsOrParams.targetUserId : targetUserIdArg || '';
  const targetIsGuest = isParamsObj ? Boolean(connectionsOrParams.targetIsGuest) : false;
  const blockedIds = isParamsObj ? connectionsOrParams.blockedIds : blockedIdsArg;

  if (!currentUserId || !targetUserId || currentUserId === targetUserId) {
    return { state: currentUserId && currentUserId === targetUserId ? 'self' : 'none' };
  }

  if (blockedIds) {
    const isBlocked =
      blockedIds instanceof Set
        ? blockedIds.has(targetUserId)
        : Array.isArray(blockedIds) && blockedIds.includes(targetUserId);
    if (isBlocked) {
      return { state: 'blocked' };
    }
  }

  if (targetIsGuest || targetUserId.startsWith('guest_')) {
    return { state: 'guest_unavailable' };
  }

  const matched = connections.find(
    (c) =>
      (c.requesterId === currentUserId && c.recipientId === targetUserId) ||
      (c.requesterId === targetUserId && c.recipientId === currentUserId)
  );

  if (!matched) {
    return { state: 'none' };
  }

  if (matched.status === 'accepted') {
    return {
      state: 'accepted',
      connectionId: matched.id,
      connection: matched,
    };
  }

  if (matched.status === 'pending') {
    return {
      state:
        matched.requesterId === currentUserId ? 'outgoing_pending' : 'incoming_pending',
      connectionId: matched.id,
      connection: matched,
    };
  }

  return { state: 'none' };
}
