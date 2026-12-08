import crypto from 'crypto';
import { normalizeCountryCode } from '../utils/profilePrivacy';

export interface ServerGuestSession {
  id: string;
  token: string;
  tokenHash: string;
  nickname: string;
  avatar: string;
  languagePref: 'en' | 'bn';
  is18Verified: boolean;
  ageDeclarationAccepted: boolean;
  gender: string;
  country?: string;
  issuedAt: number;
  expiresAt: number;
  isRevoked: boolean;
  ipHash: string;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// In-memory session registry and rate limiter for local / container execution
const activeSessions = new Map<string, ServerGuestSession>();
const revokedTokenHashes = new Set<string>();
const ipRateLimits = new Map<string, { count: number; windowStart: number }>();

function getSecret(): string {
  const secret = process.env.GUEST_SESSION_SECRET;
  if (!secret || secret === 'voxanex_default_secure_entropy_salt_2026') {
    throw new Error('GUEST_SESSION_SECRET is missing or unsafe.');
  }
  return secret;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function signPayload(payloadString: string): string {
  return crypto.createHmac('sha256', getSecret()).update(payloadString).digest('hex');
}

export function createGuestSession(params: {
  nickname: string;
  avatar: string;
  languagePref: 'en' | 'bn';
  is18Verified: boolean;
  ageDeclarationAccepted?: boolean;
  ipAddress: string;
  gender?: string;
  country?: string;
}): { success: boolean; session?: ServerGuestSession; error?: string } {
  const cleanIp = params.ipAddress || '127.0.0.1';
  const ipHash = crypto.createHash('sha256').update(cleanIp).digest('hex');

  // Rate limit check: max 20 guest registrations per IP per 10 minutes
  const now = Date.now();
  const limitWindow = 10 * 60 * 1000;
  const ipRecord = ipRateLimits.get(ipHash) || { count: 0, windowStart: now };

  if (now - ipRecord.windowStart > limitWindow) {
    ipRecord.count = 0;
    ipRecord.windowStart = now;
  }

  if (ipRecord.count >= 20) {
    return {
      success: false,
      error: 'Rate limit exceeded: Too many guest sessions requested from this network. Try again later.',
    };
  }

  ipRecord.count += 1;
  ipRateLimits.set(ipHash, ipRecord);

  // Generate unique credentials
  const sessionId = crypto.randomUUID();
  const issuedAt = now;
  const expiresAt = now + SESSION_TTL_MS;
  const hasDeclared = Boolean(params.ageDeclarationAccepted ?? params.is18Verified);
  const normalizedCountry = normalizeCountryCode(params.country);

  const rawPayload = JSON.stringify({
    sid: sessionId,
    nick: params.nickname.slice(0, 24),
    av: params.avatar,
    lng: params.languagePref,
    v18: false,
    dec18: hasDeclared,
    gen: params.gender || 'prefer_not_to_say',
    ...(normalizedCountry ? { cty: normalizedCountry } : {}),
    iat: issuedAt,
    exp: expiresAt,
  });

  const base64Payload = Buffer.from(rawPayload).toString('base64url');
  const signature = signPayload(base64Payload);
  const token = `vx_gst_${base64Payload}.${signature}`;
  const tokenHash = hashToken(token);

  const sessionRecord: ServerGuestSession = {
    id: sessionId,
    token,
    tokenHash,
    nickname: params.nickname.slice(0, 24),
    avatar: params.avatar,
    languagePref: params.languagePref,
    is18Verified: false,
    ageDeclarationAccepted: hasDeclared,
    gender: params.gender || 'prefer_not_to_say',
    ...(normalizedCountry ? { country: normalizedCountry } : {}),
    issuedAt,
    expiresAt,
    isRevoked: false,
    ipHash,
  };

  activeSessions.set(sessionId, sessionRecord);
  return { success: true, session: sessionRecord };
}

export function validateGuestToken(token: string): {
  valid: boolean;
  session?: ServerGuestSession;
  reason?: string;
} {
  if (!token || !token.startsWith('vx_gst_')) {
    return { valid: false, reason: 'Malformed token prefix' };
  }

  const tokenHash = hashToken(token);
  if (revokedTokenHashes.has(tokenHash)) {
    return { valid: false, reason: 'Guest session has been revoked by security policy' };
  }

  const parts = token.slice('vx_gst_'.length).split('.');
  if (parts.length !== 2) {
    return { valid: false, reason: 'Invalid token structure' };
  }

  const [base64Payload, signature] = parts;
  const expectedSig = signPayload(base64Payload);

  try {
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return {
        valid: false,
        reason: 'Invalid token signature',
      };
    }

    const payloadJson = Buffer.from(base64Payload, 'base64url').toString('utf-8');
    const payload = JSON.parse(payloadJson);

    if (
      !payload ||
      typeof payload.sid !== 'string' ||
      !payload.sid ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp) ||
      Date.now() >= payload.exp
    ) {
      return { valid: false, reason: 'Guest session has expired' };
    }

    const activeEntry = activeSessions.get(payload.sid);
    if (activeEntry?.isRevoked) {
      return { valid: false, reason: 'Guest session has been revoked by security policy' };
    }

    // Fallback to payload if not in activeSessions Map
    const payloadCountry = normalizeCountryCode(payload.cty ?? payload.country);
    const session = activeEntry || {
        id: payload.sid,
        token,
        tokenHash,
        nickname: payload.nick,
        avatar: payload.av,
        languagePref: payload.lng,
        is18Verified: Boolean(payload.v18),
        ageDeclarationAccepted: Boolean(payload.dec18),
        gender: payload.gen,
        ...(payloadCountry ? { country: payloadCountry } : {}),
        issuedAt: payload.iat,
        expiresAt: payload.exp,
        isRevoked: false,
        ipHash: 'unknown_after_restart'
    };

    return {
      valid: true,
      session,
    };
  } catch {
    return {
      valid: false,
      reason: 'Malformed guest token payload',
    };
  }
}

export function updateGuestAgeDeclaration(
  token: string,
  accepted: boolean
): { success: boolean; session?: ServerGuestSession; oldTokenHash?: string; reason?: string } {
  const check = validateGuestToken(token);
  if (!check.valid || !check.session) {
    return { success: false, reason: check.reason || 'Invalid or expired guest token' };
  }
  const existing = check.session;
  const oldTokenHash = hashToken(token);
  const existingCountry = normalizeCountryCode(existing.country);
  const rawPayload = JSON.stringify({
    sid: existing.id,
    nick: existing.nickname,
    av: existing.avatar,
    lng: existing.languagePref,
    v18: false,
    dec18: accepted,
    gen: existing.gender || 'prefer_not_to_say',
    ...(existingCountry ? { cty: existingCountry } : {}),
    iat: existing.issuedAt,
    exp: existing.expiresAt,
  });
  const base64Payload = Buffer.from(rawPayload).toString('base64url');
  const signature = signPayload(base64Payload);
  const newToken = `vx_gst_${base64Payload}.${signature}`;
  const newTokenHash = hashToken(newToken);
  const updated: ServerGuestSession = {
    ...existing,
    token: newToken,
    tokenHash: newTokenHash,
    is18Verified: false,
    ageDeclarationAccepted: accepted,
  };
  revokedTokenHashes.add(oldTokenHash);
  activeSessions.set(existing.id, updated);
  return { success: true, session: updated, oldTokenHash };
}

export function clearSessions(): void {
  activeSessions.clear();
}

export function revokeGuestSession(sessionIdOrToken: string): boolean {
  if (sessionIdOrToken.startsWith('vx_gst_')) {
    const tokenHash = hashToken(sessionIdOrToken);
    revokedTokenHashes.add(tokenHash);
    return true;
  }

  const session = activeSessions.get(sessionIdOrToken);
  if (session) {
    session.isRevoked = true;
    revokedTokenHashes.add(session.tokenHash);
    return true;
  }
  return false;
}

export function updateGuestAvatar(userId: string, avatarUrl: string): boolean {
  const session = activeSessions.get(userId);
  if (!session) return false;
  session.avatar = avatarUrl;
  return true;
}

export function cleanupExpiredSessions(): number {
  const now = Date.now();
  let count = 0;
  for (const [id, session] of activeSessions.entries()) {
    if (session.expiresAt <= now || session.isRevoked) {
      activeSessions.delete(id);
      count++;
    }
  }
  return count;
}
