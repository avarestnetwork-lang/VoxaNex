import { databaseService } from './services/databaseService';
import { getSupabaseClientFromEnv } from './lib/supabaseClient';
import { ROOMS_CONFIG } from './config/voxanexConfig';
import bcrypt from 'bcryptjs';
import {
  ChatMediaType,
  validateMediaBinary,
  validateMediaFileMetadata,
  ALLOWED_MEDIA_SPECS,
  normalizeMimeType,
  sanitizeDisplayFileName,
  isSafeMediaUrl,
  isValidChatMediaType,
} from './lib/mediaValidation';
import {
  createBroadcastRecord,
  listActiveRoomBroadcasts,
  getBroadcastById,
  markBroadcastPublished,
  renewBroadcastHeartbeat,
  endBroadcastRecord,
  normalizeBroadcastRoomId,
  sanitizePublishedTracks,
  deriveViewerIdentity,
  isValidViewerInstanceId,
  upsertBroadcastViewerLease,
  leaveBroadcastViewerLease,
} from './lib/broadcastRegistry';
import {
  CALL_RING_TIMEOUT_MS,
  reapStaleCalls,
  createDurableCallSession,
  getDurableCallById,
  acceptDurableCall,
  rejectDurableCall,
  endDurableCall,
  postDurableCallSignal,
  getActiveCallForUserDurable,
  getCallSignalsDurable,
  getMissedCallsForUserDurable,
  fetchCallParticipantSummaries,
  ALLOWED_SIGNAL_TYPES,
  AllowedSignalType,
} from './lib/callRegistry';
import {
  CallActivityMetadata,
  CallHistoryOutcome,
  deterministicCallHistoryMessageId,
  formatCallHistoryText,
  getCallHistoryNeutralContent,
} from './lib/callHistory';
import { isValidCallerTuneId, isValidRingtoneId } from './lib/callAudio';
import {
  buildAuditFailureResponse,
  GOVERNANCE_MIGRATION_FILE,
  handleWorkerAdminGovernanceRoute,
  isMissingRelationOrColumnError,
  recordAdminAuditLog,
  type AdminAuditWriteResult,
} from './lib/adminGovernance';
import {
  handleAdminVideoPlatformRoute,
  handleDynamicSitemapRequest,
  handlePublicVideoPlatformRoute,
} from './lib/videoPlatformApi';
import type { VideoR2Binding } from './lib/videoR2';
import {
  listDurableConnections,
  createDurableConnectionRequest,
  respondDurableConnectionRequest,
  deleteDurableConnection,
  getSanitizedProfilePreview,
} from './utils/connectionsPersistence';
import {
  detectApproxCountryFromRequestHeaders,
  normalizeCountryCode,
} from './utils/profilePrivacy';

/**
 * ChatLustora Cloudflare Workers Edge Entrypoint
 * Handles full-featured Edge SSE streaming, message persistence, presence tracking,
 * guest session authorization, and falls back to static assets.
 */

interface HubMessage {
  id: string;
  roomId?: string;
  conversationId?: string;
  senderId: string;
  senderNickname: string;
  senderAvatar: string;
  senderType: 'registered' | 'guest' | 'system';
  content: string;
  rawContent?: string;
  mediaUrl?: string;
  mediaType?: ChatMediaType;
  linkPreview?: {
    url: string;
    title?: string;
    description?: string;
    image?: string;
  };
  clientNonce?: string;
  timestamp: string;
  status: 'delivered';
}

interface PresenceMember {
  id: string;
  nickname: string;
  avatar: string;
  isGuest: boolean;
  lastSeen: number;
  gender?: string;
  country?: string;
  showCountry?: boolean;
}

interface GuestSession {
  id: string;
  token: string;
  nickname: string;
  avatar: string;
  gender?: string;
  country?: string;
  languagePref?: string;
  is18Verified?: boolean;
  ageDeclarationAccepted?: boolean;
  createdAt: number;
  expiresAt: number;
}

interface CachedMemberProfile {
  nickname?: string;
  avatarUrl?: string;
  deletedAt?: string | null;
  accountStatus?: string | null;
  hasStandingFields: boolean;
  hasProfileFields: boolean;
}

type AuthenticateRequestResult =
  | {
      verifiedUserId: string;
      isGuestCaller: boolean;
      guestSession?: GuestSession;
      memberGender?: string;
      memberCountry?: string;
      memberShowCountry?: boolean;
      memberAgeDeclarationAccepted?: boolean;
      memberIs18Verified?: boolean;
      cachedMemberProfile?: CachedMemberProfile;
    }
  | { errorResponse: Response };

// Strictly request-scoped coalescing (garbage collected when Request finishes; zero cross-request caching)
const requestAuthPromiseCache = new WeakMap<Request, Map<string, Promise<AuthenticateRequestResult>>>();

const workerRouteTelemetry = {
  startedAt: new Date().toISOString(),
  totalRequests: 0,
  categories: {
    chatRooms: 0,
    chatDm: 0,
    sseStreams: 0,
    webrtc: 0,
    broadcast: 0,
    videosPublic: 0,
    videosAuthOrWrite: 0,
    media: 0,
    authAndGuest: 0,
    admin: 0,
    sitemaps: 0,
    staticAssets: 0,
    otherApi: 0,
  },
  cacheHits: {
    sitemaps: 0,
    videosPublic: 0,
  },
};

const PUBLIC_VIDEO_CACHEABLE_PATHS = new Set([
  '/api/videos',
  '/api/videos/settings',
  '/api/videos/categories',
  '/api/videos/tags',
  '/api/videos/creators',
  '/api/videos/ad-settings',
]);

function recordWorkerRouteCategory(method: string, pathname: string): void {
  workerRouteTelemetry.totalRequests += 1;
  const clean = pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (clean === '/sitemap.xml' || clean === '/sitemap-videos.xml') {
    workerRouteTelemetry.categories.sitemaps += 1;
    return;
  }
  if (clean !== '/api' && !clean.startsWith('/api/')) {
    workerRouteTelemetry.categories.staticAssets += 1;
    return;
  }
  if (
    /^\/api\/chat\/(?:rooms|conversations|user)\/[^/]+\/events$/.test(clean) ||
    /^\/api\/webrtc\/events\/[^/]+$/.test(clean)
  ) {
    workerRouteTelemetry.categories.sseStreams += 1;
    return;
  }
  if (clean.startsWith('/api/chat/rooms')) {
    workerRouteTelemetry.categories.chatRooms += 1;
    return;
  }
  if (clean.startsWith('/api/chat/conversations') || clean.startsWith('/api/chat/user')) {
    workerRouteTelemetry.categories.chatDm += 1;
    return;
  }
  if (clean.startsWith('/api/webrtc')) {
    workerRouteTelemetry.categories.webrtc += 1;
    return;
  }
  if (clean.startsWith('/api/broadcast')) {
    workerRouteTelemetry.categories.broadcast += 1;
    return;
  }
  if (clean === '/api/videos' || clean.startsWith('/api/videos/')) {
    if (method === 'GET' && PUBLIC_VIDEO_CACHEABLE_PATHS.has(clean)) {
      workerRouteTelemetry.categories.videosPublic += 1;
    } else {
      workerRouteTelemetry.categories.videosAuthOrWrite += 1;
    }
    return;
  }
  if (clean.startsWith('/api/media') || clean.startsWith('/api/profile/avatar')) {
    workerRouteTelemetry.categories.media += 1;
    return;
  }
  if (clean === '/api/admin' || clean.startsWith('/api/admin/')) {
    workerRouteTelemetry.categories.admin += 1;
    return;
  }
  if (
    clean.startsWith('/api/guest') ||
    clean.startsWith('/api/auth') ||
    clean.startsWith('/api/connections') ||
    clean.startsWith('/api/profiles') ||
    clean.startsWith('/api/profile')
  ) {
    workerRouteTelemetry.categories.authAndGuest += 1;
    return;
  }
  workerRouteTelemetry.categories.otherApi += 1;
}

function getWorkerTelemetrySnapshot() {
  return {
    startedAt: workerRouteTelemetry.startedAt,
    uptimeSeconds: Math.max(0, Math.round((Date.now() - Date.parse(workerRouteTelemetry.startedAt)) / 1000)),
    totalRequests: workerRouteTelemetry.totalRequests,
    categories: { ...workerRouteTelemetry.categories },
    cacheHits: { ...workerRouteTelemetry.cacheHits },
  };
}

const ADULT_ROOM_IDENTIFIERS = new Set<string>(
  ROOMS_CONFIG.filter((r) => r.is18Plus).flatMap((r) => [
    r.slug.toLowerCase(),
    r.id.toLowerCase(),
    `room-${r.slug.toLowerCase()}`,
  ])
);

// Per-isolate optional SSE controller registry for low-latency same-isolate push;
// authoritative WebRTC call state & signals live durably in PostgreSQL + Supabase Realtime.
const workerUserSignalingStreams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();

function broadcastToWorkerUser(userId: string, eventName: string, data: any) {
  const controllers = workerUserSignalingStreams.get(userId);
  if (!controllers) return;
  const encoder = new TextEncoder();
  const message = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  const encoded = encoder.encode(message);
  for (const controller of controllers) {
    try {
      controller.enqueue(encoded);
    } catch {
      controllers.delete(controller);
    }
  }
}

function getSfuSubscriberSigningSecret(
  env: any,
  secretInfo: { secret: string | null; isDevFallback: boolean }
): string | null {
  const raw =
    normalizeCredentialValue(env?.SFU_TOKEN_SECRET) ||
    normalizeCredentialValue(env?.GUEST_SESSION_SECRET) ||
    (secretInfo?.secret ? secretInfo.secret.trim() : '');
  if (!raw) return null;
  return `chatlustora:sfu_subscriber_v1:${raw}`;
}

interface SfuSubscriberProofPayload {
  kind: 'sfu_subscriber';
  bid: string;
  sid: string;
  uid: string;
  pubSid: string;
  room: string;
  iat: number;
  exp: number;
}

async function signSubscriberSessionProof(
  payload: SfuSubscriberProofPayload,
  secret: string
): Promise<string> {
  const base64Payload = toBase64Url(JSON.stringify(payload));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(base64Payload));
  const sigHex = Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `vx_sub_v1_${base64Payload}.${sigHex}`;
}

async function verifySubscriberSessionProof(
  token: string | undefined | null,
  secret: string | null
): Promise<{ valid: boolean; payload?: SfuSubscriberProofPayload; reason?: string }> {
  if (!secret) {
    return { valid: false, reason: 'SFU subscriber token secret is not configured.' };
  }
  if (!token || typeof token !== 'string' || !token.startsWith('vx_sub_v1_')) {
    return { valid: false, reason: 'Missing or invalid subscriber proof prefix.' };
  }
  const raw = token.slice('vx_sub_v1_'.length);
  const dotIdx = raw.indexOf('.');
  if (dotIdx === -1) {
    return { valid: false, reason: 'Malformed subscriber proof structure.' };
  }
  const base64Payload = raw.slice(0, dotIdx);
  const signatureHex = raw.slice(dotIdx + 1);
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) {
    return { valid: false, reason: 'Malformed subscriber proof signature.' };
  }

  const sigBytes = new Uint8Array(signatureHex.match(/.{1,2}/g)!.map((b) => parseInt(b, 16)));
  const encoder = new TextEncoder();
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(base64Payload));
    if (!valid) {
      return { valid: false, reason: 'Invalid subscriber proof signature.' };
    }
    const parsed: any = JSON.parse(fromBase64Url(base64Payload));
    if (
      !parsed ||
      parsed.kind !== 'sfu_subscriber' ||
      typeof parsed.bid !== 'string' ||
      !parsed.bid ||
      typeof parsed.sid !== 'string' ||
      !parsed.sid ||
      typeof parsed.uid !== 'string' ||
      !parsed.uid ||
      typeof parsed.pubSid !== 'string' ||
      !parsed.pubSid ||
      typeof parsed.room !== 'string' ||
      !parsed.room ||
      typeof parsed.iat !== 'number' ||
      !Number.isFinite(parsed.iat) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp)
    ) {
      return { valid: false, reason: 'Incomplete subscriber proof claims.' };
    }
    const now = Date.now();
    if (parsed.iat > now + 60_000) {
      return { valid: false, reason: 'Subscriber proof issued in the future.' };
    }
    if (now >= parsed.exp) {
      return { valid: false, reason: 'Subscriber proof expired.' };
    }
    return { valid: true, payload: parsed as SfuSubscriberProofPayload };
  } catch {
    return { valid: false, reason: 'Subscriber proof verification error.' };
  }
}

function safeDecodeURIComponent(str: string): string {
  if (!str) return '';
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function isAdultRoom(roomIdOrSlug: string): boolean {
  if (!roomIdOrSlug) return false;
  const clean = safeDecodeURIComponent(roomIdOrSlug).trim().toLowerCase();
  if (!clean) return false;
  if (ADULT_ROOM_IDENTIFIERS.has(clean)) return true;
  return clean === 'sex' || clean === 'adult' || clean === 'adults' || clean.startsWith('adult-') || clean.startsWith('adult_') || clean.endsWith('-adult') || clean.endsWith('_adult');
}

function isAuthorizedForAdultRoom(authResult: {
  verifiedUserId: string;
  isGuestCaller: boolean;
  guestSession?: { is18Verified?: boolean; ageDeclarationAccepted?: boolean };
  memberAgeDeclarationAccepted?: boolean;
  memberIs18Verified?: boolean;
}): boolean {
  if (!authResult.isGuestCaller) {
    // Registered member authorization rule:
    // Trusted server/database verification (is_18_verified === true) OR user_metadata.ageDeclarationAccepted === true.
    return Boolean(authResult.memberIs18Verified || authResult.memberAgeDeclarationAccepted);
  }
  // Guest caller must have signed dec18 claim (ageDeclarationAccepted) or v18 claim (is18Verified)
  return Boolean(authResult.guestSession?.ageDeclarationAccepted || authResult.guestSession?.is18Verified);
}

const VALID_PROFILE_GENDERS = new Set(['male', 'female', 'couple', 'other', 'non_binary', 'prefer_not_to_say']);

function normalizeVerifiedGender(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  return VALID_PROFILE_GENDERS.has(clean) ? clean : undefined;
}

function getGuestSecret(env: any): { secret: string | null; isDevFallback: boolean } {
  // GUEST_SESSION_SECRET is the ONLY accepted Worker signing-secret binding.
  // VITE_GUEST_SESSION_SECRET and hardcoded defaults are strictly prohibited.
  const secretValue = env?.GUEST_SESSION_SECRET;
  const isDevFallback = env?.ENVIRONMENT === 'development' || env?.DEV === true;
  if (typeof secretValue === 'string' && secretValue.trim().length > 0) {
    return { secret: secretValue.trim(), isDevFallback };
  }
  return { 
    secret: null, 
    isDevFallback 
  };
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(base64url: string): string {
  let base64 = base64url.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) base64 += '=';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function signGuestToken(payload: any, secret: string): Promise<string> {
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('GUEST_SESSION_SECRET is required to sign guest tokens.');
  }
  const cleanSecret = secret.trim();
  const base64Payload = toBase64Url(JSON.stringify(payload));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(cleanSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(base64Payload));
  const sigBytes = Array.from(new Uint8Array(sigBuffer));
  const sigHex = sigBytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `vx_gst_${base64Payload}.${sigHex}`;
}

async function computeTokenHash(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyGuestToken(
  token: string | undefined,
  secretInfo: { secret: string | null; isDevFallback?: boolean },
  dbEnv?: { supabaseUrl?: string; supabaseServiceKey?: string }
): Promise<{ valid: boolean; session?: GuestSession; reason?: string; isConfigError?: boolean }> {
  if (!secretInfo.secret || typeof secretInfo.secret !== 'string' || secretInfo.secret.trim().length === 0) {
    return { valid: false, reason: 'Server configuration error: GUEST_SESSION_SECRET is missing.' };
  }
  const cleanSecret = secretInfo.secret.trim();

  if (!token || !token.startsWith('vx_gst_')) {
    return { valid: false, reason: 'Malformed token prefix' };
  }

  // Reject local simulation tokens
  if (token.startsWith('vx_gst_local_') || token.includes('_local_')) {
    return { valid: false, reason: 'Local simulation tokens are prohibited.' };
  }

  const raw = token.slice('vx_gst_'.length);
  const dotIdx = raw.indexOf('.');
  if (dotIdx === -1) {
    return { valid: false, reason: 'Invalid token structure' };
  }

  const base64Payload = raw.slice(0, dotIdx);
  const signatureHex = raw.slice(dotIdx + 1);

  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) {
    return { valid: false, reason: 'Malformed signature' };
  }

  const sigBytes = new Uint8Array(signatureHex.match(/.{1,2}/g)!.map((b) => parseInt(b, 16)));
  const encoder = new TextEncoder();

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(cleanSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(base64Payload));
    if (!valid) {
      return { valid: false, reason: 'Invalid cryptographic signature' };
    }

    const payloadJson = fromBase64Url(base64Payload);
    const p = JSON.parse(payloadJson);

    // Required Remediation 1: Require p.sid to be a valid UUID string
    if (
      !p.sid ||
      typeof p.sid !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.sid)
    ) {
      return { valid: false, reason: 'Malformed or invalid session ID in token.' };
    }

    // Required Remediation 3: Strict timestamp and expiry validation
    if (
      typeof p.exp !== 'number' ||
      !Number.isFinite(p.exp) ||
      Date.now() >= p.exp
    ) {
      return { valid: false, reason: 'Guest session expired or invalid expiry timestamp.' };
    }

    if (
      typeof p.iat !== 'number' ||
      !Number.isFinite(p.iat) ||
      p.iat > Date.now() + 60000
    ) {
      return { valid: false, reason: 'Invalid token issuance timestamp.' };
    }

    // Mandatory durable revocation & existence verification against public.guest_sessions
    if (!dbEnv?.supabaseUrl || !dbEnv?.supabaseServiceKey) {
      if (!secretInfo.isDevFallback) {
        return { valid: false, isConfigError: true, reason: 'Server configuration error: Database bindings missing in production.' };
      }
      return { valid: false, reason: 'Database configuration missing for guest session verification.' };
    }

    const tokenHash = await computeTokenHash(token);
    let canonicalRow: any = null;
    try {
      const baseQuery = `${dbEnv.supabaseUrl}/rest/v1/guest_sessions?session_token_hash=eq.${encodeURIComponent(tokenHash)}`;
      let res = await fetch(`${baseQuery}&select=id,session_token_hash,is_revoked,expires_at,avatar,nickname`, {
        headers: {
          'apikey': dbEnv.supabaseServiceKey,
          'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
        },
      });

      if (!res.ok) {
        const errText = await res.clone().text().catch(() => '');
        if (isMissingColumnError(res.status, errText, 'avatar') || isMissingColumnError(res.status, errText, 'nickname')) {
          res = await fetch(`${baseQuery}&select=id,session_token_hash,is_revoked,expires_at`, {
            headers: {
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
          });
        }
      }

      if (!res.ok) {
        console.error(`[Worker] Guest session DB verification failed HTTP ${res.status}`);
        return { valid: false, reason: `Database verification failed (HTTP ${res.status})` };
      }

      let rows: any;
      try {
        rows = await res.json();
      } catch {
        return { valid: false, reason: 'Malformed JSON response from database.' };
      }

      if (!Array.isArray(rows)) {
        return { valid: false, reason: 'Invalid database response: expected an array.' };
      }

      if (rows.length !== 1) {
        return { valid: false, reason: rows.length === 0 ? 'Guest session not found or unregistered.' : 'Ambiguous session: multiple records matched.' };
      }

      canonicalRow = rows[0];

      if (!canonicalRow || typeof canonicalRow !== 'object') {
        return { valid: false, reason: 'Invalid canonical session record.' };
      }

      // Explicitly enforce row.id === p.sid
      if (canonicalRow.id !== p.sid || typeof canonicalRow.id !== 'string') {
        return { valid: false, reason: 'Session identity mismatch.' };
      }

      // Explicitly enforce session_token_hash match
      if (canonicalRow.session_token_hash !== tokenHash) {
        return { valid: false, reason: 'Token hash verification mismatch.' };
      }

      if (canonicalRow.is_revoked !== false) {
        guestSessions.delete(token);
        return { valid: false, reason: 'Guest session has been revoked or revocation status is invalid.' };
      }

      // Authoritative database expiry validation
      const dbExpiresAt = canonicalRow.expires_at
        ? new Date(canonicalRow.expires_at).getTime()
        : NaN;

      if (!Number.isFinite(dbExpiresAt) || Date.now() >= dbExpiresAt) {
        guestSessions.delete(token);
        return { valid: false, reason: 'Guest session expired in database.' };
      }
    } catch (dbErr: any) {
      console.error('[Worker] Guest session DB lookup exception:', dbErr);
      return { valid: false, reason: 'Database error verifying session revocation.' };
    }

    // Construct session using canonical database identity & persisted avatar/nickname
    const payloadCountry = normalizeCountryCode(p.cty ?? p.country);
    const session: GuestSession = {
      id: canonicalRow.id,
      token,
      nickname: canonicalRow.nickname || p.nick || p.nickname || 'Guest_User',
      avatar: canonicalRow.avatar || p.av || p.avatar || '⚡',
      gender: p.gen || p.gender,
      ...(payloadCountry ? { country: payloadCountry } : {}),
      languagePref: p.lng || p.languagePref || 'en',
      is18Verified: Boolean(canonicalRow.is_18_verified),
      ageDeclarationAccepted: Boolean(p.dec18 ?? p.ageDeclarationAccepted),
      createdAt: p.iat,
      expiresAt: p.exp,
    };

    return { valid: true, session };
  } catch (err: any) {
    return { valid: false, reason: 'Token verification exception: ' + (err.message || 'Malformed') };
  }
}

export async function signAdminToken(payload: any, secret: string): Promise<string> {
  if (!secret || typeof secret !== 'string' || secret.trim().length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters.');
  }
  const fullPayload = {
    ...payload,
    iss: 'chatlustora-admin-auth',
    aud: 'chatlustora-admin-console',
  };
  const base64Payload = toBase64Url(JSON.stringify(fullPayload));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(base64Payload));
  const sigBytes = Array.from(new Uint8Array(sigBuffer));
  const sigHex = sigBytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `vx_adm_${base64Payload}.${sigHex}`;
}

export interface AdminTokenVerifyResult {
  valid: boolean;
  payload?: any;
  reason?: string;
  code?: 'MISSING_SECRET' | 'INVALID_TOKEN' | 'FORBIDDEN_ROLE';
}

export async function verifyAdminTokenDetailed(
  token: string | undefined,
  secret: string | undefined
): Promise<AdminTokenVerifyResult> {
  if (!secret || typeof secret !== 'string' || secret.trim().length < 32) {
    return { valid: false, reason: 'Server configuration error: Invalid JWT_SECRET.', code: 'MISSING_SECRET' };
  }
  if (!token || typeof token !== 'string' || !token.startsWith('vx_adm_')) {
    return { valid: false, reason: 'Missing or invalid token prefix.', code: 'INVALID_TOKEN' };
  }

  const raw = token.slice('vx_adm_'.length);
  const dotIdx = raw.indexOf('.');
  if (dotIdx === -1) return { valid: false, reason: 'Invalid token structure.', code: 'INVALID_TOKEN' };

  const base64Payload = raw.slice(0, dotIdx);
  const signatureHex = raw.slice(dotIdx + 1);

  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) {
    return { valid: false, reason: 'Malformed signature.', code: 'INVALID_TOKEN' };
  }

  const sigBytes = new Uint8Array(signatureHex.match(/.{1,2}/g)!.map((b) => parseInt(b, 16)));
  const encoder = new TextEncoder();

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(base64Payload));
    if (!valid) return { valid: false, reason: 'Invalid signature.', code: 'INVALID_TOKEN' };

    const payload = JSON.parse(fromBase64Url(base64Payload));
    const now = Date.now();

    if (typeof payload?.sub !== 'string' || payload.sub.trim().length === 0) {
      return { valid: false, reason: 'Invalid subject.', code: 'INVALID_TOKEN' };
    }

    if (payload.iss !== 'chatlustora-admin-auth') {
      return { valid: false, reason: 'Invalid issuer.', code: 'INVALID_TOKEN' };
    }

    if (payload.aud !== 'chatlustora-admin-console') {
      return { valid: false, reason: 'Invalid audience.', code: 'INVALID_TOKEN' };
    }

    if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) {
      return { valid: false, reason: 'Invalid timestamps.', code: 'INVALID_TOKEN' };
    }

    if (payload.iat > now + 60000) {
      return { valid: false, reason: 'Token issued in the future.', code: 'INVALID_TOKEN' };
    }

    if (now >= payload.exp) {
      return { valid: false, reason: 'Session expired.', code: 'INVALID_TOKEN' };
    }

    const maxLife = 8 * 60 * 60 * 1000;
    if (payload.exp - payload.iat > maxLife + 5000) {
      return { valid: false, reason: 'Session lifetime exceeds limit.', code: 'INVALID_TOKEN' };
    }

    if (payload.role !== 'admin' && payload.role !== 'super_user' && payload.role !== 'moderator') {
      return { valid: false, reason: 'Incorrect role.', code: 'FORBIDDEN_ROLE' };
    }

    return { valid: true, payload };
  } catch {
    return { valid: false, reason: 'Token verification failed.', code: 'INVALID_TOKEN' };
  }
}

export async function verifyAdminToken(
  token: string | undefined,
  secret: string | undefined
): Promise<{ valid: boolean; payload?: any; reason?: string }> {
  const result = await verifyAdminTokenDetailed(token, secret);
  return {
    valid: result.valid,
    ...(result.payload !== undefined ? { payload: result.payload } : {}),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
  };
}

function parseCookieHeader(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    if (key) {
      cookies[key] = safeDecodeURIComponent(rawVal);
    }
  }
  return cookies;
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    const aVal = i < aBytes.length ? aBytes[i] : 0;
    const bVal = i < bBytes.length ? bBytes[i] : 0;
    diff |= aVal ^ bVal;
  }
  return diff === 0;
}

function adminNoStoreHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Cache-Control': 'private, no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  };
}

function extractAdminTokenFromRequest(request: Request): string | undefined {
  const cookies = parseCookieHeader(request.headers.get('Cookie') || '');
  if (cookies['admin_token']) {
    return cookies['admin_token'];
  }
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  return undefined;
}

function validateAdminCsrf(request: Request, url: URL, env: WorkerEnv): Response | null {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
    return null;
  }

  const secFetchSite = request.headers.get('Sec-Fetch-Site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return jsonResponse(
      { success: false, error: 'Forbidden: Cross-site request denied.' },
      403,
      adminNoStoreHeaders()
    );
  }

  const isDev = isRecognizedDevMode(env);
  const allowedOrigins = buildAllowedCorsOrigins(env);
  const isSameHttpsOrDevOrigin = (parsedOrigin: string): boolean => {
    if (allowedOrigins.has(parsedOrigin)) return true;
    if (parsedOrigin === url.origin) {
      return url.protocol === 'https:' || (isDev && isLoopbackHost(url.hostname));
    }
    return false;
  };

  if (request.headers.has('Origin')) {
    const rawOrigin = request.headers.get('Origin') || '';
    const parsedOrigin = parseExactOrigin(rawOrigin.trim(), isDev);
    if (!parsedOrigin || !isSameHttpsOrDevOrigin(parsedOrigin)) {
      return jsonResponse(
        { success: false, error: 'Forbidden: Untrusted Origin rejected.' },
        403,
        adminNoStoreHeaders()
      );
    }
  } else if (request.headers.has('Referer')) {
    const rawReferer = request.headers.get('Referer') || '';
    let refererOrigin = '';
    try {
      refererOrigin = new URL(rawReferer.trim()).origin;
    } catch {
      refererOrigin = '';
    }
    const parsedRefererOrigin = parseExactOrigin(refererOrigin, isDev);
    if (!parsedRefererOrigin || !isSameHttpsOrDevOrigin(parsedRefererOrigin)) {
      return jsonResponse(
        { success: false, error: 'Forbidden: Untrusted Referer rejected.' },
        403,
        adminNoStoreHeaders()
      );
    }
  }

  return null;
}

function createDefaultWorkerPlatformSettings() {
  return {
    featureFlags: {
      randomMatchingEnabled: true,
      webRtcCallingEnabled: true,
      guestAccessEnabled: true,
      banglaAdultLoungeEnabled: true,
      publicRoomChatEnabled: true,
      communityForumEnabled: true,
    },
    rateLimits: {
      maxRoomMessagesPerMinute: 30,
      maxDmsPerMinute: 20,
      maxCallsPerFiveMinutes: 10,
      maxGuestSessionsPerHour: 20,
    },
    contentPolicy: {
      autoFilterOffensiveTerms: true,
      requireApprovalForForumPosts: false,
      quarantineAdultKeywords: true,
      strictAgeGateMandatory: true,
      requireThirdPartyAgeProof: false,
    },
    retention: {
      guestSessionRetentionHours: 24,
      roomMessageRetentionDays: 30,
      callLogRetentionDays: 7,
      auditLogRetentionDays: 90,
    },
  };
}

async function authenticateRequest(
  request: Request,
  url: URL,
  guestSecretInfo: { secret: string | null; isDevFallback: boolean },
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string; supabaseAnonKey?: string },
  supabaseClient?: any,
  env?: any,
  bodyToken?: string
): Promise<AuthenticateRequestResult> {
  const authHeader = request.headers.get('Authorization');
  const bearerToken = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  const headerGuestToken = bearerToken && bearerToken.startsWith('vx_gst_') ? bearerToken : null;
  const memberJwt = bearerToken && !bearerToken.startsWith('vx_gst_') ? bearerToken : null;
  const effectiveBodyToken = bodyToken && bodyToken.startsWith('vx_gst_') ? bodyToken : null;

  const reqCacheKey = memberJwt
    ? `member:${memberJwt}`
    : `${headerGuestToken || ''}|${effectiveBodyToken || ''}`;
  let perReqMap = requestAuthPromiseCache.get(request);
  if (!perReqMap) {
    perReqMap = new Map();
    requestAuthPromiseCache.set(request, perReqMap);
  }
  const existingAuthPromise = perReqMap.get(reqCacheKey);
  if (existingAuthPromise) {
    const cachedRes = await existingAuthPromise;
    return 'errorResponse' in cachedRes
      ? { errorResponse: cachedRes.errorResponse.clone() }
      : cachedRes;
  }

  const computePromise = (async (): Promise<AuthenticateRequestResult> => {
    // Registered member priority
    if (memberJwt) {
      if (!dbEnv.supabaseUrl && !guestSecretInfo.isDevFallback) {
        return {
          errorResponse: jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing in production.',
          }, 503)
        };
      }

      let verifiedUserId: string | null = null;
      let verifiedMemberGender: string | undefined;
      let verifiedMemberCountry: string | undefined;
      let verifiedMemberShowCountry = true;
      let memberAgeDeclarationAccepted = false;
      let memberIs18Verified = false;
      let cachedMemberProfile: CachedMemberProfile | undefined;

      if (dbEnv.supabaseUrl) {
        try {
          const userRes = await fetch(`${dbEnv.supabaseUrl}/auth/v1/user`, {
            headers: {
              'apikey': dbEnv.supabaseAnonKey || dbEnv.supabaseServiceKey || '',
              'Authorization': `Bearer ${memberJwt}`,
            },
          });
          if (userRes.ok) {
            const userData: any = await userRes.json();
            if (userData && userData.id) {
              verifiedUserId = userData.id;
              verifiedMemberGender = normalizeVerifiedGender(userData?.user_metadata?.gender);
              verifiedMemberCountry = normalizeCountryCode(userData?.user_metadata?.country);
              verifiedMemberShowCountry =
                userData?.user_metadata?.showCountry !== false &&
                userData?.user_metadata?.show_country !== false;
              memberAgeDeclarationAccepted = Boolean(
                userData?.user_metadata?.ageDeclarationAccepted === true ||
                userData?.user_metadata?.age_declaration_accepted === true
              );
              // SECURITY: Never trust mutable user_metadata for trusted third-party 18+ verification.
              // memberIs18Verified MUST come strictly from PostgreSQL profiles.is_18_verified.
              memberIs18Verified = false;
            }
          }

          if (verifiedUserId) {
            try {
              const profHeaders = {
                'apikey': dbEnv.supabaseServiceKey || dbEnv.supabaseAnonKey || '',
                'Authorization': `Bearer ${dbEnv.supabaseServiceKey || dbEnv.supabaseAnonKey || ''}`,
              };
              let profRes = await fetch(
                `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(verifiedUserId)}&select=is_18_verified,nickname,avatar_url,deleted_at,account_status`,
                { headers: profHeaders }
              );
              if (!profRes.ok) {
                const errText = await profRes.clone().text().catch(() => '');
                if (
                  isMissingColumnError(profRes.status, errText, 'account_status') ||
                  isMissingColumnError(profRes.status, errText, 'deleted_at') ||
                  isMissingColumnError(profRes.status, errText, 'nickname') ||
                  isMissingColumnError(profRes.status, errText, 'avatar_url')
                ) {
                  profRes = await fetch(
                    `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(verifiedUserId)}&select=is_18_verified`,
                    { headers: profHeaders }
                  );
                }
              }
              if (profRes.ok) {
                const rows: any = await profRes.json().catch(() => []);
                if (Array.isArray(rows) && rows.length > 0) {
                  const row = rows[0] || {};
                  memberIs18Verified = Boolean(row.is_18_verified === true);
                  const hasStandingFields = 'deleted_at' in row || 'account_status' in row;
                  const hasProfileFields = 'nickname' in row || 'avatar_url' in row;
                  if (hasStandingFields || hasProfileFields) {
                    cachedMemberProfile = {
                      nickname: typeof row.nickname === 'string' && row.nickname ? row.nickname : undefined,
                      avatarUrl: typeof row.avatar_url === 'string' && row.avatar_url ? row.avatar_url : undefined,
                      deletedAt: row.deleted_at ?? null,
                      accountStatus: row.account_status ?? null,
                      hasStandingFields,
                      hasProfileFields,
                    };
                  }
                }
              }
            } catch {
              // Leave memberIs18Verified = false (fail closed)
            }
          }
        } catch (err) {
          console.warn('[Worker] Supabase member verification fetch exception:', err);
        }
      }

      if (!verifiedUserId && supabaseClient) {
        try {
          const { data: userData, error: userErr } = await supabaseClient.auth.getUser(memberJwt);
          if (!userErr && userData?.user?.id) {
            verifiedUserId = userData.user.id;
            verifiedMemberGender = normalizeVerifiedGender(userData.user?.user_metadata?.gender);
            verifiedMemberCountry = normalizeCountryCode(userData.user?.user_metadata?.country);
            verifiedMemberShowCountry =
              userData.user?.user_metadata?.showCountry !== false &&
              userData.user?.user_metadata?.show_country !== false;
            memberAgeDeclarationAccepted = Boolean(
              userData.user?.user_metadata?.ageDeclarationAccepted === true ||
              userData.user?.user_metadata?.age_declaration_accepted === true
            );
            memberIs18Verified = false;
          }
          if (verifiedUserId && typeof supabaseClient.from === 'function') {
            const { data: profData } = await supabaseClient.from('profiles').select('is_18_verified').eq('id', verifiedUserId).single();
            if (profData) {
              memberIs18Verified = Boolean(profData.is_18_verified === true);
            }
          }
        } catch {
          // Leave memberIs18Verified = false (fail closed)
        }
      }

      if (verifiedUserId) {
        return {
          verifiedUserId,
          isGuestCaller: false,
          memberGender: verifiedMemberGender,
          memberCountry: verifiedMemberCountry,
          memberShowCountry: verifiedMemberShowCountry,
          memberAgeDeclarationAccepted,
          memberIs18Verified,
          cachedMemberProfile,
        };
      }

      // If a member JWT was provided but could not be verified, reject immediately.
      // Do not fallback to guest authentication to prevent silent downgrades.
      return {
        errorResponse: jsonResponse({
          success: false,
          error: 'Unauthorized: Invalid or expired member authentication token.',
        }, 401)
      };
    }

    // Guest token handling
    const finalGuestToken = headerGuestToken || effectiveBodyToken;

    if (finalGuestToken) {
      // If both exist, they must match
      if (headerGuestToken && effectiveBodyToken && headerGuestToken !== effectiveBodyToken) {
        return {
          errorResponse: jsonResponse({
            success: false,
            error: 'Conflicting guest authentication tokens in header and body.',
          }, 400)
        };
      }

      const authCheck = await verifyGuestToken(finalGuestToken, guestSecretInfo, dbEnv);
      if (!authCheck.valid || !authCheck.session) {
        const status = (authCheck as any).isConfigError ? 503 : 401;
        return {
          errorResponse: jsonResponse({
            success: false,
            error: (authCheck as any).isConfigError
              ? authCheck.reason
              : `Unauthorized: ${authCheck.reason || 'Invalid or expired guest session token.'}`,
          }, status)
        };
      }
      return { verifiedUserId: authCheck.session.id, isGuestCaller: true, guestSession: authCheck.session };
    }

    return {
      errorResponse: jsonResponse({
        success: false,
        error: 'Unauthorized: Authentication required.',
      }, 401)
    };
  })();

  perReqMap.set(reqCacheKey, computePromise);
  const resolved = await computePromise;
  return 'errorResponse' in resolved
    ? { errorResponse: resolved.errorResponse.clone() }
    : resolved;
}

async function fetchMemberProfile(
  userId: string,
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string },
  cachedProfile?: CachedMemberProfile
): Promise<{ nickname: string; avatar: string }> {
  const fallback = { nickname: 'User', avatar: '👤' };
  if (cachedProfile?.hasProfileFields) {
    return {
      nickname: cachedProfile.nickname || fallback.nickname,
      avatar: cachedProfile.avatarUrl || fallback.avatar,
    };
  }
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) return fallback;
  try {
    const res = await fetch(`${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=nickname,avatar_url`, {
      headers: {
        'apikey': dbEnv.supabaseServiceKey,
        'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
      },
    });
    if (res.ok) {
      const rows: any = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return {
          nickname: rows[0].nickname || fallback.nickname,
          avatar: rows[0].avatar_url || fallback.avatar,
        };
      }
    }
  } catch (err) {
    console.error('[Worker] Error fetching member profile:', err);
  }
  return fallback;
}

const AVATAR_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlaceholderAvatarValue(avatar?: string | null): boolean {
  const trimmed = (avatar || '').trim();
  return !trimmed || trimmed === '👤' || trimmed === '⚡' || trimmed === '🤖' || trimmed === '👻';
}

async function enrichMessagesWithLiveAvatars<
  T extends { senderId?: string; senderAvatar?: string; senderNickname?: string; isSystem?: boolean }
>(
  messages: T[],
  rawRows: any[],
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string }
): Promise<T[]> {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) return messages;

  const userIds = new Set<string>();
  const guestIds = new Set<string>();
  for (const row of rawRows) {
    if (row?.sender_user_id && typeof row.sender_user_id === 'string' && AVATAR_UUID_REGEX.test(row.sender_user_id)) {
      userIds.add(row.sender_user_id);
    }
    if (row?.sender_guest_id && typeof row.sender_guest_id === 'string') {
      guestIds.add(row.sender_guest_id);
    }
  }

  const profileMap = new Map<string, { nickname?: string; avatar?: string }>();
  const headers = {
    apikey: dbEnv.supabaseServiceKey,
    Authorization: `Bearer ${dbEnv.supabaseServiceKey}`,
  };

  const fetches: Promise<void>[] = [];
  if (userIds.size > 0) {
    const encodedIds = Array.from(userIds).slice(0, 100).map((id) => encodeURIComponent(id)).join(',');
    fetches.push(
      fetch(`${dbEnv.supabaseUrl}/rest/v1/profiles?id=in.(${encodedIds})&select=id,nickname,avatar_url`, { headers })
        .then(async (res) => {
          if (!res.ok) return;
          const rows: any = await res.json().catch(() => []);
          if (Array.isArray(rows)) {
            for (const r of rows) {
              if (r?.id) {
                profileMap.set(r.id, {
                  nickname: r.nickname || undefined,
                  avatar: r.avatar_url || undefined,
                });
              }
            }
          }
        })
        .catch(() => {})
    );
  }
  if (guestIds.size > 0) {
    const encodedGuestIds = Array.from(guestIds).slice(0, 100).map((id) => encodeURIComponent(id)).join(',');
    fetches.push(
      fetch(`${dbEnv.supabaseUrl}/rest/v1/guest_sessions?id=in.(${encodedGuestIds})&select=id,nickname,avatar`, { headers })
        .then(async (res) => {
          if (!res.ok) return;
          const rows: any = await res.json().catch(() => []);
          if (Array.isArray(rows)) {
            for (const r of rows) {
              if (r?.id) {
                profileMap.set(r.id, {
                  nickname: r.nickname || undefined,
                  avatar: r.avatar || undefined,
                });
              }
            }
          }
        })
        .catch(() => {})
    );
  }

  if (fetches.length === 0) return messages;
  await Promise.all(fetches);

  return messages.map((msg) => {
    if (msg.isSystem || !msg.senderId) return msg;
    const live = profileMap.get(msg.senderId);
    if (!live) return msg;
    const resolvedAvatar = !isPlaceholderAvatarValue(live.avatar)
      ? live.avatar!
      : (msg.senderAvatar || live.avatar || '👤');
    return {
      ...msg,
      senderNickname: live.nickname || msg.senderNickname,
      senderAvatar: resolvedAvatar,
    };
  });
}

async function enforceActiveAccountStanding(
  verifiedUserId: string,
  isGuestCaller: boolean,
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string },
  scope: 'all' | 'rooms' | 'direct_messages' | 'matching' | 'calls' = 'all',
  cachedProfile?: CachedMemberProfile
): Promise<Response | null> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey || !verifiedUserId) {
    return null;
  }

  const serviceHeaders = {
    apikey: dbEnv.supabaseServiceKey,
    Authorization: `Bearer ${dbEnv.supabaseServiceKey}`,
  };

  // 1. Registered members: check soft deactivation (deleted_at) and account_status
  if (!isGuestCaller) {
    if (cachedProfile?.hasStandingFields) {
      if (cachedProfile.deletedAt || cachedProfile.accountStatus === 'deactivated') {
        return jsonResponse(
          {
            success: false,
            code: 'ACCOUNT_DEACTIVATED',
            error: 'Forbidden: Account has been deactivated.',
          },
          403
        );
      }
      if (cachedProfile.accountStatus === 'banned') {
        return jsonResponse(
          {
            success: false,
            code: 'ACCOUNT_BANNED',
            error: 'Forbidden: Account is permanently banned.',
          },
          403
        );
      }
    } else {
      try {
        let profRes = await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(verifiedUserId)}&select=id,deleted_at,account_status`,
          { headers: serviceHeaders }
        );
        if (!profRes.ok) {
          const errText = await profRes.text().catch(() => '');
          if (isMissingColumnError(profRes.status, errText, 'account_status')) {
            profRes = await fetch(
              `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(verifiedUserId)}&select=id,deleted_at`,
              { headers: serviceHeaders }
            );
          }
        }
        if (profRes.ok) {
          const rows: any = await profRes.json().catch(() => []);
          if (Array.isArray(rows) && rows.length === 1) {
            const prof = rows[0];
            if (prof?.deleted_at || prof?.account_status === 'deactivated') {
              return jsonResponse(
                {
                  success: false,
                  code: 'ACCOUNT_DEACTIVATED',
                  error: 'Forbidden: Account has been deactivated.',
                },
                403
              );
            }
            if (prof?.account_status === 'banned') {
              return jsonResponse(
                {
                  success: false,
                  code: 'ACCOUNT_BANNED',
                  error: 'Forbidden: Account is permanently banned.',
                },
                403
              );
            }
          }
        }
      } catch {
        // Non-fatal in minimal test mocks
      }
    }
  }

  // 2. Check active sanctions in public.user_restrictions
  try {
    const restrRes = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/user_restrictions?user_id=eq.${encodeURIComponent(verifiedUserId)}&active=eq.true&select=restriction_type,scope,expires_at`,
      { headers: serviceHeaders }
    );
    if (restrRes.ok) {
      const rows: any = await restrRes.json().catch(() => []);
      const nowMs = Date.now();
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (!r) continue;
          if (r.expires_at) {
            const expMs = new Date(r.expires_at).getTime();
            if (Number.isFinite(expMs) && expMs <= nowMs) continue;
          }
          const rScope = String(r.scope || 'all').toLowerCase();
          if (rScope !== 'all' && rScope !== scope) continue;
          const rType = String(r.restriction_type || '').toLowerCase();
          if (rType === 'banned_permanent' || rType === 'muted' || rType.startsWith('suspended')) {
            return jsonResponse(
              {
                success: false,
                code: 'ACCOUNT_RESTRICTED',
                error:
                  rType === 'banned_permanent'
                    ? 'Forbidden: Account is permanently banned.'
                    : `Forbidden: Account is currently restricted (${rType}).`,
              },
              403
            );
          }
        }
      }
    }
  } catch {
    // Non-fatal in minimal test mocks
  }

  return null;
}

// Global in-memory maps for Edge instance
const roomMessages = new Map<string, HubMessage[]>();
const roomPresence = new Map<string, Map<string, PresenceMember>>();
const roomTyping = new Map<string, Map<string, { nickname: string; expiresAt: number }>>();
const guestSessions = new Map<string, GuestSession>();
const activeAccountDeletions = new Set<string>();
const adminLoginAttempts = new Map<string, { attempts: number; windowStart: number }>();
let workerPlatformSettings = createDefaultWorkerPlatformSettings();
// NOTE: Per-isolate upload rate limit tracking (25 uploads / 60s per user/guest).
// Not synchronized across Cloudflare edge isolates; supplement with Cloudflare WAF /
// Rate Limiting rules if global coordination across pops/isolates is required.
const uploadRateLimits = new Map<string, { count: number; windowStart: number }>();

const UPLOAD_RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const UPLOAD_RATE_LIMIT_MAX_REQUESTS = 25;

export interface R2ObjectPutOptions {
  httpMetadata?: {
    contentType?: string;
    contentDisposition?: string;
    cacheControl?: string;
  };
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBody {
  body: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer | string;
  size?: number;
  httpMetadata?: {
    contentType?: string;
    contentDisposition?: string;
    cacheControl?: string;
  };
  customMetadata?: Record<string, string>;
}

export interface R2BucketBinding {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: R2ObjectPutOptions
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(keys: string | string[]): Promise<void | boolean>;
}

export interface WorkerEnv {
  CHAT_MEDIA?: R2BucketBinding;
  VIDEO_MEDIA?: VideoR2Binding;
  VIDEO_R2_ACCOUNT_ID?: string;
  VIDEO_R2_BUCKET_NAME?: string;
  VIDEO_R2_ACCESS_KEY_ID?: string;
  VIDEO_R2_SECRET_ACCESS_KEY?: string;
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  GUEST_SESSION_SECRET?: string;
  BACKEND_URL?: string;
  ALLOWED_ORIGINS?: string;
  ENVIRONMENT?: string;
  DEV?: boolean;
  ADMIN_USER?: string;
  ADMIN_PASS_HASH?: string;
  JWT_SECRET?: string;
  [key: string]: any;
}

function checkAndConsumeUploadRateLimit(rateKey: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  if (uploadRateLimits.size > 500 || Math.random() < 0.05) {
    for (const [k, entry] of uploadRateLimits.entries()) {
      if (now - entry.windowStart >= UPLOAD_RATE_LIMIT_WINDOW_MS) {
        uploadRateLimits.delete(k);
      }
    }
  }

  let record = uploadRateLimits.get(rateKey);
  if (!record || now - record.windowStart >= UPLOAD_RATE_LIMIT_WINDOW_MS) {
    uploadRateLimits.set(rateKey, { count: 1, windowStart: now });
    return { allowed: true };
  }

  if (record.count >= UPLOAD_RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((record.windowStart + UPLOAD_RATE_LIMIT_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  record.count += 1;
  return { allowed: true };
}

function buildSafeContentDisposition(
  rawFileName: string,
  fallbackExt: string,
  category?: 'image' | 'audio' | 'video' | 'document'
): string {
  const cleaned = sanitizeDisplayFileName(rawFileName || `media.${fallbackExt}`)
    .replace(/["\\;\r\n]/g, '_');
  const dispositionType = category === 'document' ? 'attachment' : 'inline';
  return `${dispositionType}; filename="${cleaned}"`;
}

// Active SSE client streams per room & conversation (using ReadableStreamDefaultController for synchronous non-promise enqueuing)
const roomStreams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
const conversationMessages = new Map<string, HubMessage[]>();
const conversationStreams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
const userDMStreams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
const conversationTyping = new Map<string, Map<string, { nickname: string; expiresAt: number }>>();
const conversationReadState = new Map<string, Map<string, { readUntilId: string; readAt: string }>>();

const DEFAULT_PRODUCTION_CORS_ORIGIN = 'https://chatlustora.com';
const DEV_ALLOWED_CORS_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:8787',
  'http://127.0.0.1:8787',
] as const;

const NATIVE_CORS_METHODS = ['GET', 'POST', 'OPTIONS'] as const;
const PROXIED_CORS_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const NATIVE_CORS_HEADERS = [
  'Content-Type',
  'Authorization',
  'Accept',
  'X-Guest-Token',
  'X-Context-Type',
  'X-Context-Id',
  'X-File-Name',
  'X-Idempotency-Key',
  'X-Requested-With',
] as const;
const PROXIED_CORS_HEADERS = [
  ...NATIVE_CORS_HEADERS,
  'X-User-Role',
  'X-User-Id',
] as const;

function isRecognizedDevMode(env?: WorkerEnv): boolean {
  return env?.ENVIRONMENT === 'development' || env?.DEV === true;
}

function isLoopbackHost(hostname: string): boolean {
  const cleanHost = hostname.toLowerCase();
  return cleanHost === 'localhost' || cleanHost === '127.0.0.1' || cleanHost === '[::1]';
}

function parseExactOrigin(rawOrigin: string, allowHttpLoopback: boolean): string | null {
  if (!rawOrigin || typeof rawOrigin !== 'string') return null;
  if (rawOrigin !== rawOrigin.trim()) return null;
  const lower = rawOrigin.toLowerCase();
  if (lower === 'null' || rawOrigin.includes('*')) return null;

  try {
    const parsed = new URL(rawOrigin);
    if (parsed.username || parsed.password) return null;
    if (parsed.origin !== rawOrigin) return null;
    if (parsed.protocol === 'https:') {
      return parsed.origin;
    }
    if (allowHttpLoopback && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function buildAllowedCorsOrigins(env?: WorkerEnv): Set<string> {
  const isDev = isRecognizedDevMode(env);
  const origins = new Set<string>([DEFAULT_PRODUCTION_CORS_ORIGIN]);

  if (isDev) {
    for (const devOrigin of DEV_ALLOWED_CORS_ORIGINS) {
      origins.add(devOrigin);
    }
  }

  if (typeof env?.ALLOWED_ORIGINS === 'string' && env.ALLOWED_ORIGINS.trim().length > 0) {
    for (const candidate of env.ALLOWED_ORIGINS.split(',')) {
      const parsed = parseExactOrigin(candidate.trim(), isDev);
      if (parsed) {
        origins.add(parsed);
      }
    }
  }

  return origins;
}

function isWorkerNativeEndpoint(pathname: string): boolean {
  const normalized = pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  if (
    normalized === '/api/health' ||
    normalized === '/api/geo/country' ||
    normalized === '/api/admin' ||
    normalized.startsWith('/api/admin/') ||
    normalized === '/api/media/upload' ||
    normalized === '/api/media/upload/validate' ||
    normalized === '/api/media/schema-status' ||
    normalized === '/api/chat/conversations'
  ) {
    return true;
  }
  if (/^\/api\/media\/[^/]+$/.test(normalized)) return true;
  if (/^\/api\/guest\/(session|validate|revoke)$/.test(normalized)) return true;
  if (/^\/api\/auth\/(delete-account|data-export|profile\/update)$/.test(normalized)) return true;
  if (/^\/api\/chat\/user\/[^/]+\/events$/.test(normalized)) return true;
  if (/^\/api\/chat\/rooms\/[^/]+\/(events|messages|presence|typing)$/.test(normalized)) return true;
  if (/^\/api\/chat\/conversations\/[^/]+\/(events|messages|typing|read)$/.test(normalized)) return true;
  if (/^\/api\/broadcast\/.+/.test(normalized)) return true;
  if (/^\/api\/webrtc\/.+/.test(normalized)) return true;
  if (normalized === '/api/videos' || normalized.startsWith('/api/videos/')) return true;
  return false;
}

interface ResolvedCorsPolicy {
  hasOriginHeader: boolean;
  allowedOrigin: string | null;
  allowedMethods: readonly string[];
  allowedHeaders: readonly string[];
}

function resolveCorsPolicy(
  request: Request,
  env: WorkerEnv | undefined,
  pathname: string
): ResolvedCorsPolicy {
  const isDev = isRecognizedDevMode(env);
  const rawOrigin = request.headers.get('Origin');
  const allowedSet = buildAllowedCorsOrigins(env);

  let allowedOrigin: string | null = null;
  if (rawOrigin !== null) {
    const parsedOrigin = parseExactOrigin(rawOrigin, isDev);
    if (parsedOrigin && allowedSet.has(parsedOrigin)) {
      allowedOrigin = parsedOrigin;
    }
  }

  const normalized = pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
  const isAdminCrudRoute =
    (normalized === '/api/admin' || normalized.startsWith('/api/admin/')) &&
    normalized !== '/api/admin/login' &&
    normalized !== '/api/admin/me' &&
    normalized !== '/api/admin/logout';
  const isProxiedNonNative =
    Boolean(env?.BACKEND_URL) &&
    (normalized === '/api' || normalized.startsWith('/api/')) &&
    !isWorkerNativeEndpoint(normalized);
  const allowCrudMethods = isAdminCrudRoute || isProxiedNonNative;
  return {
    hasOriginHeader: rawOrigin !== null,
    allowedOrigin,
    allowedMethods: allowCrudMethods ? PROXIED_CORS_METHODS : NATIVE_CORS_METHODS,
    allowedHeaders: isProxiedNonNative ? PROXIED_CORS_HEADERS : NATIVE_CORS_HEADERS,
  };
}

function mergeVaryOrigin(headers: Headers): void {
  const existing = headers.get('Vary');
  if (!existing || !existing.trim()) {
    headers.set('Vary', 'Origin');
    return;
  }
  const tokens = existing
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.some((part) => part.toLowerCase() === 'origin' || part === '*')) {
    return;
  }
  headers.set('Vary', [...tokens, 'Origin'].join(', '));
}

function stripCorsHeaders(headers: Headers): void {
  headers.delete('Access-Control-Allow-Origin');
  headers.delete('Access-Control-Allow-Methods');
  headers.delete('Access-Control-Allow-Headers');
  headers.delete('Access-Control-Allow-Credentials');
  headers.delete('Access-Control-Expose-Headers');
  headers.delete('Access-Control-Max-Age');
}

function handleCorsPreflight(
  request: Request,
  pathname: string,
  env: WorkerEnv | undefined
): Response {
  const policy = resolveCorsPolicy(request, env, pathname);
  const headers = new Headers();
  mergeVaryOrigin(headers);

  if (!policy.hasOriginHeader || !policy.allowedOrigin) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
    return new Response(
      JSON.stringify({
        success: false,
        error: 'Forbidden: Cross-origin request from untrusted origin denied.',
      }),
      { status: 403, headers }
    );
  }

  const reqMethod = request.headers.get('Access-Control-Request-Method');
  if (reqMethod) {
    const normalizedReqMethod = reqMethod.trim().toUpperCase();
    if (!policy.allowedMethods.includes(normalizedReqMethod)) {
      headers.set('Content-Type', 'application/json; charset=utf-8');
      headers.set('Allow', policy.allowedMethods.join(', '));
      return new Response(
        JSON.stringify({
          success: false,
          error: 'Method Not Allowed for CORS preflight.',
        }),
        { status: 405, headers }
      );
    }
  }

  headers.set('Access-Control-Allow-Origin', policy.allowedOrigin);
  headers.set('Access-Control-Allow-Methods', policy.allowedMethods.join(', '));
  headers.set('Access-Control-Allow-Headers', policy.allowedHeaders.join(', '));
  headers.set('Access-Control-Max-Age', '86400');

  return new Response(null, { status: 204, headers });
}

function applyCorsToApiResponse(
  response: Response,
  request: Request,
  env: WorkerEnv | undefined,
  pathname: string
): Response {
  const headers = new Headers(response.headers);
  stripCorsHeaders(headers);
  mergeVaryOrigin(headers);

  const policy = resolveCorsPolicy(request, env, pathname);
  if (policy.allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', policy.allowedOrigin);
    headers.set('Access-Control-Allow-Methods', policy.allowedMethods.join(', '));
    headers.set('Access-Control-Allow-Headers', policy.allowedHeaders.join(', '));
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mediaErrorResponse(error: string, status: number): Response {
  return jsonResponse(
    { success: false, error },
    status,
    {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }
  );
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function broadcastToRoom(roomId: string, eventName: string, data: unknown) {
  const controllers = roomStreams.get(roomId);
  if (!controllers || controllers.size === 0) return;

  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  const encoder = new TextEncoder();
  const encoded = encoder.encode(payload);

  for (const controller of Array.from(controllers)) {
    try {
      controller.enqueue(encoded);
    } catch {
      controllers.delete(controller);
    }
  }
}

function broadcastToConversation(convId: string, eventName: string, data: unknown) {
  const controllers = conversationStreams.get(convId);
  if (!controllers || controllers.size === 0) return;

  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  const encoder = new TextEncoder();
  const encoded = encoder.encode(payload);

  for (const controller of Array.from(controllers)) {
    try {
      controller.enqueue(encoded);
    } catch {
      controllers.delete(controller);
    }
  }
}

function broadcastToUser(userId: string, eventName: string, data: unknown) {
  const controllers = userDMStreams.get(userId);
  if (!controllers || controllers.size === 0) return;

  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  const encoder = new TextEncoder();
  const encoded = encoder.encode(payload);

  for (const controller of Array.from(controllers)) {
    try {
      controller.enqueue(encoded);
    } catch {
      controllers.delete(controller);
    }
  }
}

function sanitizeContent(input: string): string {
  if (!input) return '';
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
    .trim();
}

const MAX_MEDIA_REQUEST_BODY_BYTES = 15 * 1024 * 1024; // 15 MB
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readBoundedRequestBody(
  request: Request,
  maxBytes: number = MAX_MEDIA_REQUEST_BODY_BYTES
): Promise<{ success: true; bytes: Uint8Array } | { success: false; status: 413 | 400; error: string }> {
  const contentLength = request.headers.get('content-length');
  if (contentLength) {
    const parsedLen = parseInt(contentLength, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return {
        success: false,
        status: 413,
        error: `Payload Too Large: Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
      };
    }
  }

  if (!request.body) {
    return { success: false, status: 400, error: 'Empty request body.' };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    if (typeof (request.body as any).getReader === 'function') {
      const reader = (request.body as any).getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel('Request body exceeded limit').catch(() => {});
            return {
              success: false,
              status: 413,
              error: `Payload Too Large: Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
            };
          }
          chunks.push(value);
        }
      }
    } else {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > maxBytes) {
        return {
          success: false,
          status: 413,
          error: `Payload Too Large: Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
        };
      }
      return { success: true, bytes: new Uint8Array(buf) };
    }
  } catch {
    return { success: false, status: 400, error: 'Malformed or interrupted request stream.' };
  }

  if (totalBytes === 0) {
    return { success: false, status: 400, error: 'Empty request body.' };
  }

  if (chunks.length === 1) {
    return { success: true, bytes: chunks[0] };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { success: true, bytes: combined };
}

function isMissingColumnError(status: number, bodyText: string, columnName: string): boolean {
  if (status !== 400 && status !== 404) return false;
  const lower = (bodyText || '').toLowerCase();
  return (
    lower.includes(columnName.toLowerCase()) &&
    (lower.includes('does not exist') ||
      lower.includes('42703') ||
      lower.includes('pgrst204') ||
      lower.includes('schema cache') ||
      lower.includes('could not find'))
  );
}

async function verifyConversationParticipant(
  conversationId: string,
  authResult: { verifiedUserId: string; isGuestCaller: boolean },
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string }
): Promise<{ authorized: boolean; errorResponse?: Response }> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Service Unavailable: Supabase configuration required for conversation authorization.',
      }, 503),
    };
  }

  const cleanConvId = (conversationId || '').trim();
  if (!cleanConvId || !UUID_REGEX.test(cleanConvId)) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Invalid conversation identifier format.',
      }, 400),
    };
  }

  try {
    const partsUrl = `${dbEnv.supabaseUrl}/rest/v1/conversation_participants?conversation_id=eq.${encodeURIComponent(cleanConvId)}&select=user_id,guest_id`;
    let partsRes = await fetch(partsUrl, {
      headers: {
        'apikey': dbEnv.supabaseServiceKey,
        'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
      },
    });

    if (!partsRes.ok) {
      const errText = await partsRes.text().catch(() => '');
      if (isMissingColumnError(partsRes.status, errText, 'guest_id')) {
        partsRes = await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/conversation_participants?conversation_id=eq.${encodeURIComponent(cleanConvId)}&select=user_id`,
          {
            headers: {
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
          }
        );
      } else {
        return {
          authorized: false,
          errorResponse: jsonResponse({
            success: false,
            error: `Database error verifying conversation membership (HTTP ${partsRes.status}).`,
          }, 502),
        };
      }
    }

    if (!partsRes.ok) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: `Database error verifying conversation membership (HTTP ${partsRes.status}).`,
        }, 502),
      };
    }

    const rows: any[] = await partsRes.json().catch(() => null as any);
    if (!Array.isArray(rows)) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: 'Invalid participant data format.',
        }, 502),
      };
    }

    const verifiedId = authResult.verifiedUserId;
    const isGuest = authResult.isGuestCaller;

    // Strict identity separation:
    // Registered members must match only user_id (and NOT guest_id)
    // Guests must match only guest_id (and NOT user_id)
    let callerFound = false;
    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const hasUserId = typeof r.user_id === 'string' && r.user_id.trim().length > 0;
      const hasGuestId = typeof r.guest_id === 'string' && r.guest_id.trim().length > 0;

      // Reject invalid participant records where both or neither are populated
      if ((hasUserId && hasGuestId) || (!hasUserId && !hasGuestId)) continue;

      if (isGuest) {
        if (hasGuestId && r.guest_id.trim() === verifiedId) {
          callerFound = true;
          break;
        }
      } else {
        if (hasUserId && r.user_id.trim() === verifiedId) {
          callerFound = true;
          break;
        }
      }
    }

    if (!callerFound) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: 'Forbidden: Caller is not an authorized participant in this conversation.',
        }, 403),
      };
    }

    return { authorized: true };
  } catch (err: any) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Database error verifying conversation membership.',
      }, 503),
    };
  }
}

async function verifyCallConversationMembership(
  conversationId: string,
  initiatorId: string,
  calleeId: string,
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string }
): Promise<{
  authorized: boolean;
  initiatorIsGuest?: boolean;
  calleeIsGuest?: boolean;
  errorResponse?: Response;
}> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Service Unavailable: Supabase configuration required for call authorization.',
      }, 503),
    };
  }

  const cleanConvId = (conversationId || '').trim();
  const cleanInitiatorId = (initiatorId || '').trim();
  const cleanCalleeId = (calleeId || '').trim();

  if (!cleanConvId || !UUID_REGEX.test(cleanConvId)) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Invalid conversation identifier format.',
      }, 400),
    };
  }

  if (!cleanInitiatorId || !UUID_REGEX.test(cleanInitiatorId) || !cleanCalleeId || !UUID_REGEX.test(cleanCalleeId)) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Invalid participant user identifier format.',
      }, 400),
    };
  }

  if (cleanInitiatorId === cleanCalleeId) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Initiator and callee must be distinct participants.',
      }, 400),
    };
  }

  try {
    const partsUrl = `${dbEnv.supabaseUrl}/rest/v1/conversation_participants?conversation_id=eq.${encodeURIComponent(cleanConvId)}&select=user_id,guest_id`;
    let partsRes = await fetch(partsUrl, {
      headers: {
        'apikey': dbEnv.supabaseServiceKey,
        'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
      },
    });

    if (!partsRes.ok) {
      const errText = await partsRes.text().catch(() => '');
      if (isMissingColumnError(partsRes.status, errText, 'guest_id')) {
        partsRes = await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/conversation_participants?conversation_id=eq.${encodeURIComponent(cleanConvId)}&select=user_id`,
          {
            headers: {
              'apikey': dbEnv.supabaseServiceKey,
              'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
            },
          }
        );
      } else {
        return {
          authorized: false,
          errorResponse: jsonResponse({
            success: false,
            error: `Database error verifying call participants (HTTP ${partsRes.status}).`,
          }, 502),
        };
      }
    }

    if (!partsRes.ok) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: `Database error verifying call participants (HTTP ${partsRes.status}).`,
        }, 502),
      };
    }

    const rows: any[] = await partsRes.json().catch(() => null as any);
    if (!Array.isArray(rows)) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: 'Invalid participant data format.',
        }, 502),
      };
    }

    let initiatorFound = false;
    let calleeFound = false;
    let initiatorIsGuest = false;
    let calleeIsGuest = false;

    for (const r of rows) {
      if (!r || typeof r !== 'object') continue;
      const hasUserId = typeof r.user_id === 'string' && r.user_id.trim().length > 0;
      const hasGuestId = typeof r.guest_id === 'string' && r.guest_id.trim().length > 0;

      // Reject invalid participant records where both or neither are populated
      if ((hasUserId && hasGuestId) || (!hasUserId && !hasGuestId)) continue;

      if (hasUserId) {
        if (r.user_id.trim() === cleanInitiatorId) {
          initiatorFound = true;
        }
        if (r.user_id.trim() === cleanCalleeId) {
          calleeFound = true;
        }
      } else if (hasGuestId) {
        if (r.guest_id.trim() === cleanInitiatorId) {
          initiatorFound = true;
          initiatorIsGuest = true;
        }
        if (r.guest_id.trim() === cleanCalleeId) {
          calleeFound = true;
          calleeIsGuest = true;
        }
      }
    }

    if (!initiatorFound) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: 'Forbidden: Caller is not an authorized participant in this conversation.',
        }, 403),
      };
    }

    if (!calleeFound) {
      return {
        authorized: false,
        errorResponse: jsonResponse({
          success: false,
          error: 'Forbidden: Callee is not an authorized participant in this conversation.',
        }, 403),
      };
    }

    return {
      authorized: true,
      initiatorIsGuest,
      calleeIsGuest,
    };
  } catch (err: any) {
    return {
      authorized: false,
      errorResponse: jsonResponse({
        success: false,
        error: 'Database error verifying call conversation membership.',
      }, 503),
    };
  }
}

function sanitizeIceServers(candidate: any): any[] {
  if (!candidate) return [];
  let list: any[] = [];
  if (Array.isArray(candidate)) {
    list = candidate;
  } else if (Array.isArray(candidate?.iceServers)) {
    list = candidate.iceServers;
  } else if (candidate?.iceServers && typeof candidate.iceServers === 'object') {
    list = [candidate.iceServers];
  } else if (typeof candidate === 'object' && candidate.urls) {
    list = [candidate];
  }

  const valid: any[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    let rawUrls = entry.urls;
    if (typeof rawUrls === 'string') rawUrls = [rawUrls];
    if (!Array.isArray(rawUrls) || rawUrls.length === 0) continue;
    const validUrls: string[] = [];
    for (const u of rawUrls) {
      if (typeof u === 'string') {
        const trimmed = u.trim();
        if (/^(stun|turn|turns):/i.test(trimmed)) {
          validUrls.push(trimmed);
        }
      }
    }
    if (validUrls.length === 0) continue;

    const hasTurnUrl = validUrls.some((u) => /^turns?:/i.test(u));
    const cleanUsername = typeof entry.username === 'string' && entry.username.trim() ? entry.username.trim() : undefined;
    const cleanCredential = typeof entry.credential === 'string' && entry.credential.trim() ? entry.credential.trim() : undefined;

    if (hasTurnUrl && (!cleanUsername || !cleanCredential)) {
      const stunOnlyUrls = validUrls.filter((u) => /^stun:/i.test(u));
      if (stunOnlyUrls.length === 0) continue;
      valid.push({ urls: stunOnlyUrls.length === 1 ? stunOnlyUrls[0] : stunOnlyUrls });
      continue;
    }

    const sanitizedEntry: any = { urls: validUrls.length === 1 ? validUrls[0] : validUrls };
    if (cleanUsername) sanitizedEntry.username = cleanUsername;
    if (cleanCredential) sanitizedEntry.credential = cleanCredential;
    valid.push(sanitizedEntry);
  }
  return valid;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: any): Promise<Response> {
    const url = new URL(request.url);
    recordWorkerRouteCategory(request.method, url.pathname);

    const isApiRoute = url.pathname === '/api' || url.pathname.startsWith('/api/');

    // Handle CORS preflight strictly for /api/* routes (exact origin allowlist, method check, Vary: Origin)
    if (request.method === 'OPTIONS' && isApiRoute) {
      return handleCorsPreflight(request, url.pathname, env);
    }

    if (isApiRoute) {
      const apiResponse = await handleApiFetch(request, url, env, ctx);
      return applyCorsToApiResponse(apiResponse, request, env, url.pathname);
    }

    if (
      request.method === 'GET' &&
      (url.pathname === '/sitemap.xml' || url.pathname === '/sitemap-videos.xml')
    ) {
      const baseSupabaseUrl = normalizeSupabaseBaseUrl(env?.SUPABASE_URL || env?.VITE_SUPABASE_URL || '');
      const supabaseServiceKey = normalizeCredentialValue(env?.SUPABASE_SERVICE_ROLE_KEY);
      const sitemapRes = await handleDynamicSitemapRequest(
        url.pathname,
        {
          baseSupabaseUrl,
          supabaseServiceKey,
          onCacheHit: () => {
            workerRouteTelemetry.cacheHits.sitemaps += 1;
          },
        },
        request,
        ctx
      );
      if (sitemapRes) return sitemapRes;
    }

    // Static Assets fallback (Vite SPA)
    if (env?.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404 && request.method === 'GET') {
        const indexUrl = new URL('/', request.url);
        return env.ASSETS.fetch(new Request(indexUrl, request));
      }
      return assetRes;
    }

    return new Response('Not Found', { status: 404 });
  },
};

function normalizeSupabaseBaseUrl(raw?: string): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

function normalizeCredentialValue(raw?: string): string {
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

function inspectJwtRoleSafe(token: string): string | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(fromBase64Url(parts[1]));
    return typeof payload?.role === 'string' ? payload.role.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

async function deriveIdempotentUploadId(params: {
  idempotencyKey: string;
  userId: string;
  contextType: string;
  contextId: string;
}): Promise<string> {
  const input = `${params.userId}|${params.contextType}|${params.contextId}|${params.idempotencyKey}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `med_idem_${hex}`;
}

interface MediaDbErrorClassification {
  status: 400 | 409 | 502 | 503;
  code: string;
  pgCode?: string;
  diagnosticReason: string;
  userMessage: string;
}

function classifyMediaDbInsertError(httpStatus: number, rawBodyText: string): MediaDbErrorClassification {
  let parsed: any = null;
  if (rawBodyText) {
    try {
      parsed = JSON.parse(rawBodyText);
    } catch {
      parsed = null;
    }
  }
  const pgCode = typeof parsed?.code === 'string' ? parsed.code.trim() : '';
  const msgLower = String(parsed?.message || rawBodyText || '').toLowerCase();

  // 1. Invalid / expired / malformed Supabase credentials
  if (
    msgLower.includes('invalid api key') ||
    msgLower.includes('no api key found') ||
    msgLower.includes('jwt expired') ||
    msgLower.includes('invalid jwt') ||
    msgLower.includes('bad_jwt') ||
    (httpStatus === 401 && !msgLower.includes('row-level security') && !msgLower.includes('permission'))
  ) {
    return {
      status: 503,
      code: 'MEDIA_DB_CREDENTIALS_INVALID',
      pgCode: pgCode || undefined,
      diagnosticReason: 'supabase_credentials_invalid_or_expired',
      userMessage: 'Media metadata service credentials are invalid or expired; uploaded object was cleaned up.',
    };
  }

  // 2. Database authorization / RLS denial
  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    pgCode === '42501' ||
    msgLower.includes('row-level security') ||
    msgLower.includes('permission denied')
  ) {
    return {
      status: 503,
      code: 'MEDIA_DB_PERMISSION_DENIED',
      pgCode: pgCode || undefined,
      diagnosticReason: 'rls_or_role_permission_denied',
      userMessage: 'Failed to persist media metadata due to database authorization policy; uploaded object was cleaned up.',
    };
  }

  // 3. Missing column / schema drift (distinguished clearly from missing table)
  if (
    pgCode === 'PGRST204' ||
    pgCode === '42703' ||
    (msgLower.includes('could not find') && msgLower.includes('column'))
  ) {
    return {
      status: 503,
      code: 'MEDIA_DB_COLUMN_MISSING',
      pgCode: pgCode || undefined,
      diagnosticReason: 'media_uploads_column_missing_or_schema_cache_stale',
      userMessage: 'Media metadata storage schema column is missing or outdated; uploaded object was cleaned up.',
    };
  }

  // 4. Missing table or unrefreshed PostgREST schema cache (preserves exact code/message on 404/PGRST205/42P01)
  if (
    httpStatus === 404 ||
    pgCode === 'PGRST205' ||
    pgCode === '42P01' ||
    msgLower.includes('does not exist') ||
    msgLower.includes('schema cache')
  ) {
    return {
      status: 503,
      code: 'MEDIA_DB_SCHEMA_MISSING',
      pgCode: pgCode || undefined,
      diagnosticReason: msgLower.includes('schema cache')
        ? 'postgrest_schema_cache_missing_media_uploads'
        : 'media_uploads_table_missing_or_404',
      userMessage: 'Media metadata storage schema is unavailable or missing migration; uploaded object was cleaned up.',
    };
  }

  // 5. Duplicate / conflict
  if (httpStatus === 409 || pgCode === '23505' || msgLower.includes('duplicate key')) {
    return {
      status: 409,
      code: 'MEDIA_DB_CONFLICT',
      pgCode: pgCode || undefined,
      diagnosticReason: 'duplicate_media_id',
      userMessage: 'Media metadata record conflict occurred; uploaded object was cleaned up.',
    };
  }

  // 6. Invalid input syntax / type mismatch (e.g. non-integer size, invalid text)
  if (pgCode === '22P02' || msgLower.includes('invalid input syntax')) {
    return {
      status: 400,
      code: 'MEDIA_DB_INVALID_TYPE',
      pgCode: pgCode || undefined,
      diagnosticReason: 'postgres_invalid_input_syntax',
      userMessage: 'Media metadata payload contained an invalid column data type; uploaded object was cleaned up.',
    };
  }

  // 7. Check constraint / NOT NULL violation (e.g. legacy mime_type or file_size_bytes constraint)
  if (
    httpStatus === 400 ||
    httpStatus === 422 ||
    pgCode === '23514' ||
    pgCode === '23502' ||
    msgLower.includes('check constraint') ||
    msgLower.includes('violates')
  ) {
    return {
      status: 400,
      code: 'MEDIA_DB_CONSTRAINT_FAILED',
      pgCode: pgCode || undefined,
      diagnosticReason: msgLower.includes('mime_type')
        ? 'mime_type_check_constraint_outdated_or_rejected'
        : msgLower.includes('file_size')
        ? 'file_size_check_constraint_rejected'
        : 'check_or_not_null_constraint_failed',
      userMessage: 'Media metadata failed database schema validation; uploaded object was cleaned up.',
    };
  }

  return {
    status: 502,
    code: 'MEDIA_DB_UPSTREAM_FAILURE',
    pgCode: pgCode || undefined,
    diagnosticReason: 'supabase_upstream_error',
    userMessage: 'Failed to persist media metadata; uploaded object was cleaned up.',
  };
}

export interface MediaSchemaStatusResult {
  schemaReady: boolean;
  statusCode: 200 | 400 | 409 | 502 | 503;
  code: string;
  pgCode?: string;
  diagnosticReason: string;
  checkedColumns: string[];
}

export async function verifyMediaMetadataSchema(
  baseSupabaseUrl: string,
  supabaseServiceKey: string
): Promise<MediaSchemaStatusResult> {
  const expectedColumns = [
    'id',
    'uploader_id',
    'file_name',
    'file_size_bytes',
    'mime_type',
    'media_url',
    'is_flagged',
    'created_at',
  ];

  if (!baseSupabaseUrl || !supabaseServiceKey) {
    return {
      schemaReady: false,
      statusCode: 503,
      code: 'MEDIA_DB_BINDINGS_MISSING',
      diagnosticReason: 'missing_supabase_worker_bindings',
      checkedColumns: expectedColumns,
    };
  }

  const serviceJwtRole = inspectJwtRoleSafe(supabaseServiceKey);
  if (serviceJwtRole === 'anon' || serviceJwtRole === 'authenticated') {
    return {
      schemaReady: false,
      statusCode: 503,
      code: 'MEDIA_DB_ROLE_MISCONFIGURED',
      diagnosticReason: `service_key_has_${serviceJwtRole}_role`,
      checkedColumns: expectedColumns,
    };
  }

  try {
    const probeUrl = `${baseSupabaseUrl}/rest/v1/media_uploads?select=${expectedColumns.join(',')}&limit=0`;
    const probeRes = await fetch(probeUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'apikey': supabaseServiceKey,
        'Authorization': `Bearer ${supabaseServiceKey}`,
      },
    });

    if (probeRes.ok) {
      return {
        schemaReady: true,
        statusCode: 200,
        code: 'MEDIA_DB_SCHEMA_READY',
        diagnosticReason: 'media_uploads_table_and_columns_verified',
        checkedColumns: expectedColumns,
      };
    }

    const bodyText = await probeRes.text().catch(() => '');
    const classified = classifyMediaDbInsertError(probeRes.status, bodyText);
    return {
      schemaReady: false,
      statusCode: classified.status,
      code: classified.code,
      pgCode: classified.pgCode,
      diagnosticReason: classified.diagnosticReason,
      checkedColumns: expectedColumns,
    };
  } catch {
    return {
      schemaReady: false,
      statusCode: 503,
      code: 'MEDIA_DB_NETWORK_EXCEPTION',
      diagnosticReason: 'supabase_schema_probe_network_error',
      checkedColumns: expectedColumns,
    };
  }
}

async function handleApiFetch(request: Request, url: URL, env: WorkerEnv, ctx: any): Promise<Response> {
    const supabaseClient = getSupabaseClientFromEnv(env);
    const guestSecretInfo = getGuestSecret(env);

    // Resolve explicit Supabase Worker runtime env bindings (normalized without trailing slashes/whitespace)
    const baseSupabaseUrl = normalizeSupabaseBaseUrl(env?.SUPABASE_URL || env?.VITE_SUPABASE_URL || '');
    const supabaseAnonKey = normalizeCredentialValue(env?.SUPABASE_ANON_KEY);
    const supabaseServiceKey = normalizeCredentialValue(env?.SUPABASE_SERVICE_ROLE_KEY);

    // -------------------------------------------------------------------------
    // 0. ADULT ROOM SECURITY GATE (Enforced regardless of BACKEND_URL proxy)
    // -------------------------------------------------------------------------
    const roomPathMatch = url.pathname.match(/^\/api\/chat\/rooms\/([^/]+)/);
    if (roomPathMatch) {
      const rawRoomId = safeDecodeURIComponent(roomPathMatch[1]);

      if (isAdultRoom(rawRoomId)) {
        const guestTokenParam = url.searchParams.get('guestToken') || request.headers.get('x-guest-token');
        let bodyGuestToken: string | undefined = undefined;

        if (['POST', 'PUT', 'PATCH'].includes(request.method)) {
          try {
            const bodyCopy: any = await request.clone().json();
            if (bodyCopy && typeof bodyCopy.guestToken === 'string') {
              bodyGuestToken = bodyCopy.guestToken;
            }
          } catch {
            // Ignore JSON parse error; authenticateRequest handles malformed/missing payloads safely
          }
        }

        const authResult = await authenticateRequest(
          request,
          url,
          guestSecretInfo,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
          supabaseClient,
          env,
          bodyGuestToken || guestTokenParam || undefined
        );

        if ('errorResponse' in authResult) {
          return authResult.errorResponse;
        }

        if (!isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Age declaration or verification required for adult room operations.',
          }, 403);
        }
      }
    }

    // -------------------------------------------------------------------------
    // ADMIN AUTHENTICATION & FAIL-CLOSED WORKER-SIDE AUTHORIZATION GATE
    // -------------------------------------------------------------------------
    const normalizedAdminPath = url.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';

    if (normalizedAdminPath === '/api/admin' || normalizedAdminPath.startsWith('/api/admin/')) {
      // 1. POST /api/admin/login
      if (normalizedAdminPath === '/api/admin/login') {
        if (request.method !== 'POST') {
          return jsonResponse(
            { success: false, error: 'Method Not Allowed' },
            405,
            adminNoStoreHeaders({ Allow: 'POST' })
          );
        }

        const csrfError = validateAdminCsrf(request, url, env);
        if (csrfError) return csrfError;

        try {
          const ip =
            request.headers.get('CF-Connecting-IP')?.trim() ||
            request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
            'unknown';
          const now = Date.now();
          const windowMs = 15 * 60 * 1000;

          // NOTE: This rate limiting is per-isolate (local to the current edge instance).
          // It protects against rapid-fire brute force within an isolate, but is not globally
          // synchronized across Cloudflare edge PoPs; use Cloudflare WAF Rate Limiting rules for global enforcement.
          if (adminLoginAttempts.size > 500 || Math.random() < 0.1) {
            for (const [entryIp, entry] of adminLoginAttempts.entries()) {
              if (now - entry.windowStart > windowMs) adminLoginAttempts.delete(entryIp);
            }
          }
          if (adminLoginAttempts.size > 2000) {
            const oldestKey = adminLoginAttempts.keys().next().value;
            if (oldestKey) adminLoginAttempts.delete(oldestKey);
          }

          let record = adminLoginAttempts.get(ip);
          if (record && now - record.windowStart > windowMs) {
            adminLoginAttempts.delete(ip);
            record = undefined;
          }

          if (record && record.attempts >= 5) {
            const retryAfterSec = Math.max(1, Math.ceil((record.windowStart + windowMs - now) / 1000));
            return jsonResponse(
              { success: false, error: 'Too many login attempts. Please try again later.' },
              429,
              adminNoStoreHeaders({ 'Retry-After': String(retryAfterSec) })
            );
          }

          const body: any = await request.json().catch(() => null);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return jsonResponse({ success: false, error: 'Invalid input.' }, 400, adminNoStoreHeaders());
          }
          const { username, password } = body;

          if (typeof username !== 'string' || typeof password !== 'string') {
            return jsonResponse({ success: false, error: 'Invalid input.' }, 400, adminNoStoreHeaders());
          }

          if (username.length > 100 || password.length > 256) {
            return jsonResponse({ success: false, error: 'Input too long.' }, 400, adminNoStoreHeaders());
          }

          const configUser = typeof env.ADMIN_USER === 'string' ? env.ADMIN_USER.trim() : '';
          const configHash = typeof env.ADMIN_PASS_HASH === 'string' ? env.ADMIN_PASS_HASH.trim() : '';
          const configSuperUser = typeof env.SUPERUSER_USER === 'string' ? env.SUPERUSER_USER.trim() : (typeof env.SUPER_USER_USER === 'string' ? env.SUPER_USER_USER.trim() : '');
          const configSuperHash = typeof env.SUPERUSER_PASS_HASH === 'string' ? env.SUPERUSER_PASS_HASH.trim() : (typeof env.SUPER_USER_PASS_HASH === 'string' ? env.SUPER_USER_PASS_HASH.trim() : '');
          const configModUser = typeof env.MODERATOR_USER === 'string' ? env.MODERATOR_USER.trim() : '';
          const configModHash = typeof env.MODERATOR_PASS_HASH === 'string' ? env.MODERATOR_PASS_HASH.trim() : '';
          const jwtSecret = typeof env.JWT_SECRET === 'string' ? env.JWT_SECRET : '';

          if (!jwtSecret || jwtSecret.trim().length < 32) {
            console.error('[Admin] Missing or weak server-side JWT_SECRET configuration.');
            return jsonResponse({ success: false, error: 'Authentication unavailable.' }, 503, adminNoStoreHeaders());
          }

          if (username.trim().length === 0 || password.length === 0) {
            return jsonResponse(
              { success: false, error: 'Username and password are required.' },
              400,
              adminNoStoreHeaders()
            );
          }

          const cleanUser = username.trim();
          let matchedRole: 'super_user' | 'admin' | 'moderator' | null = null;
          let matchedUser: string = cleanUser;

          // 1. Check Super User env credentials
          if (configSuperUser && configSuperHash && constantTimeEqual(cleanUser, configSuperUser)) {
            try {
              if (await bcrypt.compare(password, configSuperHash)) {
                matchedRole = 'super_user';
                matchedUser = configSuperUser;
              }
            } catch (err) {
              console.error('[Admin] Super user password comparison error:', err);
            }
          }

          // 2. Check Admin env credentials
          if (!matchedRole && configUser && configHash && constantTimeEqual(cleanUser, configUser)) {
            try {
              if (await bcrypt.compare(password, configHash)) {
                matchedRole = 'admin';
                matchedUser = configUser;
              }
            } catch (err) {
              console.error('[Admin] Admin password comparison error:', err);
            }
          }

          // 3. Check Moderator env credentials
          if (!matchedRole && configModUser && configModHash && constantTimeEqual(cleanUser, configModUser)) {
            try {
              if (await bcrypt.compare(password, configModHash)) {
                matchedRole = 'moderator';
                matchedUser = configModUser;
              }
            } catch (err) {
              console.error('[Admin] Moderator password comparison error:', err);
            }
          }

          // 4. Check Database / Supabase accounts for elevated staff (super_user / admin / moderator)
          if (!matchedRole && baseSupabaseUrl && (supabaseAnonKey || supabaseServiceKey)) {
            try {
              const authRes = await fetch(`${baseSupabaseUrl}/auth/v1/token?grant_type=password`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  apikey: supabaseAnonKey || supabaseServiceKey,
                },
                body: JSON.stringify({ email: cleanUser, password }),
              });

              if (authRes.ok) {
                const authData: any = await authRes.json().catch(() => null);
                if (authData?.user?.id) {
                  const profRes = await fetch(
                    `${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authData.user.id)}&select=role,nickname`,
                    {
                      headers: {
                        apikey: supabaseServiceKey || supabaseAnonKey,
                        Authorization: `Bearer ${supabaseServiceKey || supabaseAnonKey}`,
                      },
                    }
                  );
                  if (profRes.ok) {
                    const profRows: any = await profRes.json().catch(() => []);
                    const prof = Array.isArray(profRows) && profRows[0];
                    if (prof && (prof.role === 'super_user' || prof.role === 'admin' || prof.role === 'moderator')) {
                      matchedRole = prof.role;
                      matchedUser = prof.nickname || cleanUser;
                    }
                  }
                }
              }
            } catch (err) {
              console.error('[Admin] Supabase staff login verification error:', err);
            }
          }

          if (!matchedRole) {
            const current = adminLoginAttempts.get(ip) || { attempts: 0, windowStart: now };
            adminLoginAttempts.set(ip, {
              attempts: current.attempts + 1,
              windowStart: current.windowStart,
            });
            return jsonResponse({ success: false, error: 'Invalid credentials.' }, 401, adminNoStoreHeaders());
          }

          // Success: reset attempts
          adminLoginAttempts.delete(ip);

          const sessionDuration = 8 * 60 * 60 * 1000; // 8 hours
          const payload = {
            sub: matchedUser,
            role: matchedRole,
            iat: now,
            exp: now + sessionDuration,
          };

          const token = await signAdminToken(payload, jwtSecret);
          const cookie = `admin_token=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${8 * 3600}`;

          return jsonResponse({ success: true, user: { username: matchedUser, role: matchedRole } }, 200, adminNoStoreHeaders({ 'Set-Cookie': cookie }));
        } catch {
          return jsonResponse({ success: false, error: 'Internal error.' }, 500, adminNoStoreHeaders());
        }
      }

      // 2. GET /api/admin/me
      if (normalizedAdminPath === '/api/admin/me') {
        if (request.method !== 'GET') {
          return jsonResponse(
            { success: false, error: 'Method Not Allowed' },
            405,
            adminNoStoreHeaders({ Allow: 'GET' })
          );
        }

        const token = extractAdminTokenFromRequest(request);
        const verify = await verifyAdminToken(token, env.JWT_SECRET);

        if (!verify.valid) {
          return jsonResponse({ success: false, error: 'Unauthorized' }, 401, adminNoStoreHeaders());
        }

        return jsonResponse(
          {
            success: true,
            user: {
              username: verify.payload.sub,
              role: verify.payload.role || 'admin',
              sessionStatus: 'active',
              issuedAt: verify.payload.iat ? new Date(verify.payload.iat).toISOString() : undefined,
              expiresAt: verify.payload.exp ? new Date(verify.payload.exp).toISOString() : undefined,
            },
          },
          200,
          adminNoStoreHeaders()
        );
      }

      // 3. POST /api/admin/logout
      if (normalizedAdminPath === '/api/admin/logout') {
        if (request.method !== 'POST') {
          return jsonResponse(
            { success: false, error: 'Method Not Allowed' },
            405,
            adminNoStoreHeaders({ Allow: 'POST' })
          );
        }

        const csrfError = validateAdminCsrf(request, url, env);
        if (csrfError) return csrfError;

        const logoutToken = extractAdminTokenFromRequest(request);
        const logoutVerify = await verifyAdminTokenDetailed(logoutToken, env.JWT_SECRET);
        let auditRecorded: boolean | undefined = undefined;
        if (logoutVerify.valid && baseSupabaseUrl && supabaseServiceKey) {
          const actorName = String(logoutVerify.payload?.sub || 'Admin');
          const auditResult = await recordAdminAuditLog(
            baseSupabaseUrl,
            supabaseServiceKey,
            actorName,
            'admin_logout',
            'admin_session',
            actorName,
            { method: 'manual_logout' }
          );
          auditRecorded = auditResult.ok;
        }

        const cookie = `admin_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
        return jsonResponse(
          {
            success: true,
            ...(auditRecorded !== undefined ? { auditRecorded } : {}),
          },
          200,
          adminNoStoreHeaders({ 'Set-Cookie': cookie })
        );
      }

      // 4. ALL OTHER /api/admin/* ENDPOINTS: Strict Fail-Closed Admin Gate + CSRF + Native Handlers
      const adminMutationCsrfError = validateAdminCsrf(request, url, env);
      if (adminMutationCsrfError) return adminMutationCsrfError;

      const adminToken = extractAdminTokenFromRequest(request);
      const adminAuth = await verifyAdminTokenDetailed(adminToken, env.JWT_SECRET);
      if (!adminAuth.valid) {
        if (adminAuth.code === 'FORBIDDEN_ROLE') {
          return jsonResponse(
            { success: false, error: 'Forbidden: Administrator privileges required.' },
            403,
            adminNoStoreHeaders()
          );
        }
        return jsonResponse({ success: false, error: 'Unauthorized' }, 401, adminNoStoreHeaders());
      }

      const verifiedAdminUsername = String(adminAuth.payload?.sub || 'Admin');
      const isDevMode = isRecognizedDevMode(env);
      const hasSupabaseAdminDb = Boolean(baseSupabaseUrl && supabaseServiceKey);

      const supabaseAdminFetch = async (
        relativePath: string,
        init: RequestInit = {}
      ): Promise<Response> => {
        const headers = new Headers(init.headers || {});
        headers.set('Accept', 'application/json');
        headers.set('apikey', supabaseServiceKey);
        headers.set('Authorization', `Bearer ${supabaseServiceKey}`);
        if (init.body && !headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
        return fetch(`${baseSupabaseUrl}/rest/v1/${relativePath}`, {
          ...init,
          headers,
        });
      };

      const recordWorkerAdminAudit = async (
        action: string,
        targetType: string,
        targetId: string,
        details: Record<string, any>
      ): Promise<AdminAuditWriteResult> => {
        return recordAdminAuditLog(
          baseSupabaseUrl,
          supabaseServiceKey,
          verifiedAdminUsername,
          action,
          targetType,
          targetId,
          details
        );
      };

      // Strict Super User governance authorization check
      if (
        normalizedAdminPath === '/api/admin/super-users' ||
        normalizedAdminPath.startsWith('/api/admin/super-users/')
      ) {
        if (adminAuth.payload?.role !== 'super_user') {
          return jsonResponse(
            { success: false, error: 'Forbidden: Super User privilege required.' },
            403,
            adminNoStoreHeaders()
          );
        }
      }

      // Delegate Control Center Governance Routes (Overview, Health, Members, Moderators, Super Users, Broadcasts, Immutable Audit Logs)
      const governanceRes = await handleWorkerAdminGovernanceRoute(request, url, normalizedAdminPath, {
        baseSupabaseUrl,
        supabaseServiceKey,
        supabaseAnonKey,
        verifiedAdminUsername,
        isDevMode,
        env,
        getSettings: () => workerPlatformSettings,
        setSettings: (next) => {
          workerPlatformSettings = next;
        },
        onBroadcastEnded: (roomId, broadcastId, reason) => {
          broadcastToRoom(roomId, 'broadcast_ended', {
            broadcastId,
            roomId,
            reason,
          });
        },
        getEdgeTelemetrySnapshot: () => getWorkerTelemetrySnapshot(),
      });
      if (governanceRes) {
        return governanceRes;
      }

      // Admin-only Video Platform Moderation, Reports & VAST Ad Configuration
      const adminVideoRes = await handleAdminVideoPlatformRoute(request, url, normalizedAdminPath, {
        baseSupabaseUrl,
        supabaseServiceKey,
        verifiedAdminUsername,
        isDevMode,
        env,
        noStoreHeaders: adminNoStoreHeaders(),
      });
      if (adminVideoRes) {
        return adminVideoRes;
      }

      // GET /api/admin/settings & POST /api/admin/settings
      if (normalizedAdminPath === '/api/admin/settings') {
        if (request.method === 'GET') {
          return jsonResponse({ success: true, settings: workerPlatformSettings }, 200, adminNoStoreHeaders());
        }
        if (request.method === 'POST') {
          const body: any = await request.json().catch(() => null);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return jsonResponse({ success: false, error: 'Invalid settings payload.' }, 400, adminNoStoreHeaders());
          }
          const nextFeatureFlags = { ...workerPlatformSettings.featureFlags };
          if (body.featureFlags && typeof body.featureFlags === 'object') {
            for (const key of Object.keys(nextFeatureFlags) as Array<keyof typeof nextFeatureFlags>) {
              if (typeof body.featureFlags[key] === 'boolean') {
                nextFeatureFlags[key] = body.featureFlags[key];
              }
            }
          }
          const nextRateLimits = { ...workerPlatformSettings.rateLimits };
          if (body.rateLimits && typeof body.rateLimits === 'object') {
            for (const key of Object.keys(nextRateLimits) as Array<keyof typeof nextRateLimits>) {
              const val = body.rateLimits[key];
              if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
                nextRateLimits[key] = Math.floor(val);
              }
            }
          }
          const nextContentPolicy = { ...workerPlatformSettings.contentPolicy };
          if (body.contentPolicy && typeof body.contentPolicy === 'object') {
            for (const key of Object.keys(nextContentPolicy) as Array<keyof typeof nextContentPolicy>) {
              if (typeof body.contentPolicy[key] === 'boolean') {
                nextContentPolicy[key] = body.contentPolicy[key];
              }
            }
          }
          const nextRetention = { ...workerPlatformSettings.retention };
          if (body.retention && typeof body.retention === 'object') {
            for (const key of Object.keys(nextRetention) as Array<keyof typeof nextRetention>) {
              const val = body.retention[key];
              if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
                nextRetention[key] = Math.floor(val);
              }
            }
          }
          const previousSettings = workerPlatformSettings;
          workerPlatformSettings = {
            featureFlags: nextFeatureFlags,
            rateLimits: nextRateLimits,
            contentPolicy: nextContentPolicy,
            retention: nextRetention,
          };
          let auditRecorded = false;
          if (hasSupabaseAdminDb) {
            const auditResult = await recordWorkerAdminAudit('update_platform_settings', 'settings', 'global', {
              updatedKeys: Object.keys(body),
            });
            if (!auditResult.ok) {
              workerPlatformSettings = previousSettings;
              return buildAuditFailureResponse(auditResult, {
                rolledBack: true,
                mutationApplied: false,
                partialAction:
                  'Platform settings change was rolled back because mandatory audit logging failed.',
              });
            }
            auditRecorded = true;
          }
          return jsonResponse(
            { success: true, auditRecorded, settings: workerPlatformSettings },
            200,
            adminNoStoreHeaders()
          );
        }
        return jsonResponse({ success: false, error: 'Method Not Allowed' }, 405, adminNoStoreHeaders({ Allow: 'GET, POST' }));
      }

      // GET /api/admin/age-assurance/config & POST /api/admin/age-assurance/revoke
      if (normalizedAdminPath === '/api/admin/age-assurance/config' && request.method === 'GET') {
        return jsonResponse(
          {
            success: true,
            config: {
              minimumAge: 18,
              selfDeclarationAllowed: true,
              thirdPartyProvider: 'local_declaration_only',
              strictEnforcement: workerPlatformSettings.contentPolicy.strictAgeGateMandatory,
              disclaimerVersion: 'v2.0-dhaka-int-2026',
              bangladeshLawsAcknowledged: true,
              internationalCompliance: {
                ukOnlineSafetyAct: true,
                avmsdCompliant: true,
                coppaStrict: true,
              },
            },
          },
          200,
          adminNoStoreHeaders()
        );
      }

      if (normalizedAdminPath === '/api/admin/age-assurance/revoke' && request.method === 'POST') {
        if (!hasSupabaseAdminDb) {
          return jsonResponse(
            { success: false, error: 'Database service unavailable.' },
            503,
            adminNoStoreHeaders()
          );
        }
        const body: any = await request.json().catch(() => null);
        const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
        const reason = typeof body?.reason === 'string' ? body.reason.trim() : 'Compliance revocation';
        if (!userId) {
          return jsonResponse({ success: false, error: 'userId is required.' }, 400, adminNoStoreHeaders());
        }
        const revokeRes = await supabaseAdminFetch(
          `age_assurance_records?user_id=eq.${encodeURIComponent(userId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ status: 'revoked', notes: reason, updated_at: new Date().toISOString() }),
          }
        );
        if (!revokeRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to revoke age verification.' }, 502, adminNoStoreHeaders());
        }
        const auditResult = await recordWorkerAdminAudit('revoke_age_verification', 'user', userId, { reason });
        if (!auditResult.ok) {
          return buildAuditFailureResponse(auditResult, {
            rolledBack: false,
            mutationApplied: true,
            partialAction:
              'Age verification status was revoked, but mandatory audit logging failed. Record this action manually.',
          });
        }
        return jsonResponse({ success: true, auditRecorded: true }, 200, adminNoStoreHeaders());
      }

      // GET /api/admin/metrics
      if (normalizedAdminPath === '/api/admin/metrics' && request.method === 'GET') {
        if (!hasSupabaseAdminDb) {
          return jsonResponse(
            {
              success: true,
              metrics: {
                openReports: 0,
                activeRestrictions: 0,
                pendingAppeals: 0,
                auditLogsCount: 0,
              },
            },
            200,
            adminNoStoreHeaders()
          );
        }
        try {
          const [repRes, restRes, appRes] = await Promise.all([
            supabaseAdminFetch('reports?status=in.(received,investigating)&select=id'),
            supabaseAdminFetch('user_restrictions?active=eq.true&select=id'),
            supabaseAdminFetch('moderation_appeals?status=eq.pending&select=id'),
          ]);
          const reps = repRes.ok ? ((await repRes.json().catch(() => [])) as any[]) : [];
          const rests = restRes.ok ? ((await restRes.json().catch(() => [])) as any[]) : [];
          const apps = appRes.ok ? ((await appRes.json().catch(() => [])) as any[]) : [];
          return jsonResponse(
            {
              success: true,
              metrics: {
                openReports: Array.isArray(reps) ? reps.length : 0,
                activeRestrictions: Array.isArray(rests) ? rests.length : 0,
                pendingAppeals: Array.isArray(apps) ? apps.length : 0,
              },
            },
            200,
            adminNoStoreHeaders()
          );
        } catch {
          return jsonResponse({ success: false, error: 'Failed to load metrics.' }, 502, adminNoStoreHeaders());
        }
      }

      // GET /api/admin/reports
      if (normalizedAdminPath === '/api/admin/reports' && request.method === 'GET') {
        if (!hasSupabaseAdminDb) {
          if (isDevMode) {
            return jsonResponse({ success: true, reports: [] }, 200, adminNoStoreHeaders());
          }
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const dbRes = await supabaseAdminFetch('reports?select=*&order=created_at.desc&limit=100');
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to load reports.' }, 502, adminNoStoreHeaders());
        }
        const rows = (await dbRes.json().catch(() => [])) as any[];
        const reports = (Array.isArray(rows) ? rows : []).map((row) => ({
          id: row.id,
          targetType: row.target_type || 'user',
          targetId: row.reported_user_id || row.reported_message_id || row.reported_room_id || row.id,
          reportedTarget: row.reported_target_text || row.reported_user_id || 'Unknown',
          reportedUserId: row.reported_user_id || undefined,
          category: row.category || 'other',
          reasonText: row.details || '',
          evidenceSnapshot: row.evidence_snapshot || undefined,
          timestamp: row.created_at || new Date().toISOString(),
          status: row.status || 'received',
          actionTaken: row.action_taken || 'none',
          moderatorNotes: row.moderator_notes || undefined,
          reviewedBy: row.reviewer || row.resolved_by || undefined,
          reviewedAt: row.resolved_at || undefined,
        }));
        return jsonResponse({ success: true, reports }, 200, adminNoStoreHeaders());
      }

      // PATCH /api/admin/reports/:id or POST /api/admin/reports/:id/status
      const reportUpdateMatch = normalizedAdminPath.match(/^\/api\/admin\/reports\/([^/]+?)(?:\/status)?$/);
      if (reportUpdateMatch && (request.method === 'PATCH' || request.method === 'POST')) {
        if (!hasSupabaseAdminDb) {
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const reportId = safeDecodeURIComponent(reportUpdateMatch[1]);
        const body: any = await request.json().catch(() => null);
        const status = typeof body?.status === 'string' ? body.status.trim() : '';
        if (!['received', 'investigating', 'action_taken', 'resolved', 'dismissed'].includes(status)) {
          return jsonResponse({ success: false, error: 'Invalid report status.' }, 400, adminNoStoreHeaders());
        }
        const actionTaken = typeof body?.actionTaken === 'string' ? body.actionTaken.trim() : 'none';
        const moderatorNotes = typeof body?.moderatorNotes === 'string' ? body.moderatorNotes.slice(0, 1000) : undefined;
        const dbRes = await supabaseAdminFetch(`reports?id=eq.${encodeURIComponent(reportId)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status,
            action_taken: actionTaken,
            ...(moderatorNotes !== undefined ? { moderator_notes: moderatorNotes } : {}),
            reviewer: verifiedAdminUsername,
            resolved_at: new Date().toISOString(),
          }),
        });
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to update report.' }, 502, adminNoStoreHeaders());
        }
        const auditResult = await recordWorkerAdminAudit(
          status === 'dismissed' ? 'dismiss_report' : 'resolve_report',
          'report',
          reportId,
          { status, actionTaken }
        );
        if (!auditResult.ok) {
          return buildAuditFailureResponse(auditResult, {
            rolledBack: false,
            mutationApplied: true,
            partialAction:
              'Report status was updated, but mandatory audit logging failed. Record this review manually.',
          });
        }
        return jsonResponse({ success: true, auditRecorded: true }, 200, adminNoStoreHeaders());
      }

      // GET /api/admin/restrictions & POST /api/admin/restrictions
      if (normalizedAdminPath === '/api/admin/restrictions') {
        if (request.method === 'GET') {
          if (!hasSupabaseAdminDb) {
            if (isDevMode) {
              return jsonResponse({ success: true, restrictions: [] }, 200, adminNoStoreHeaders());
            }
            return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
          }
          const dbRes = await supabaseAdminFetch('user_restrictions?select=*&order=imposed_at.desc&limit=100');
          if (!dbRes.ok) {
            return jsonResponse({ success: false, error: 'Failed to load restrictions.' }, 502, adminNoStoreHeaders());
          }
          const rows = (await dbRes.json().catch(() => [])) as any[];
          const restrictions = (Array.isArray(rows) ? rows : []).map((row) => ({
            id: row.id,
            userId: row.user_id,
            userNickname: row.user_id,
            type: row.restriction_type,
            scope: row.scope || 'all',
            reason: row.reason,
            imposedBy: row.imposed_by || 'Moderation Team',
            imposedAt: row.imposed_at,
            expiresAt: row.expires_at || undefined,
            active: Boolean(row.active),
            liftedAt: row.lifted_at || undefined,
            liftedBy: row.lifted_by || undefined,
            liftReason: row.lift_reason || undefined,
          }));
          return jsonResponse({ success: true, restrictions }, 200, adminNoStoreHeaders());
        }
        if (request.method === 'POST') {
          if (!hasSupabaseAdminDb) {
            return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
          }
          const body: any = await request.json().catch(() => null);
          const userId = typeof body?.userId === 'string' ? body.userId.trim() : '';
          const type = typeof body?.type === 'string' ? body.type.trim() : '';
          const scope = typeof body?.scope === 'string' ? body.scope.trim() : 'all';
          const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
          if (
            !userId ||
            !reason ||
            !['warning', 'muted', 'suspended_24h', 'suspended_7d', 'suspended_30d', 'banned_permanent'].includes(type)
          ) {
            return jsonResponse({ success: false, error: 'Valid userId, type, and reason are required.' }, 400, adminNoStoreHeaders());
          }
          const durationHours =
            type === 'muted'
              ? 1
              : type === 'suspended_24h'
                ? 24
                : type === 'suspended_7d'
                  ? 24 * 7
                  : type === 'suspended_30d'
                    ? 24 * 30
                    : null;
          const expiresAt = durationHours ? new Date(Date.now() + durationHours * 3600_000).toISOString() : null;
          const dbRes = await supabaseAdminFetch('user_restrictions', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              user_id: userId,
              restriction_type: type,
              scope,
              reason,
              imposed_by: verifiedAdminUsername,
              expires_at: expiresAt,
              active: true,
            }),
          });
          if (!dbRes.ok) {
            const errText = await dbRes.text().catch(() => '');
            if (isMissingRelationOrColumnError(dbRes.status, errText, 'user_restrictions')) {
              return jsonResponse(
                {
                  success: false,
                  migrationRequired: true,
                  migrationFile: GOVERNANCE_MIGRATION_FILE,
                  error: 'Database migration required: public.user_restrictions table is not provisioned yet.',
                },
                503,
                adminNoStoreHeaders()
              );
            }
            return jsonResponse({ success: false, error: 'Failed to impose restriction.' }, 502, adminNoStoreHeaders());
          }
          const inserted = (await dbRes.json().catch(() => [])) as any[];
          const row = Array.isArray(inserted) ? inserted[0] : inserted;
          const auditResult = await recordWorkerAdminAudit('impose_restriction', 'user', userId, { type, scope, reason });
          if (!auditResult.ok) {
            let rolledBack = false;
            if (row?.id) {
              const rbDel = await supabaseAdminFetch(`user_restrictions?id=eq.${encodeURIComponent(row.id)}`, {
                method: 'DELETE',
              }).catch(() => null);
              rolledBack = Boolean(rbDel?.ok);
            }
            return buildAuditFailureResponse(auditResult, {
              rolledBack,
              mutationApplied: !rolledBack,
              partialAction: rolledBack
                ? 'User restriction was rolled back because mandatory audit logging failed.'
                : 'User restriction was imposed, but mandatory audit logging and automatic rollback failed.',
            });
          }
          return jsonResponse(
            {
              success: true,
              auditRecorded: true,
              restriction: row
                ? {
                    id: row.id,
                    userId: row.user_id,
                    userNickname: body?.userNickname || row.user_id,
                    type: row.restriction_type,
                    scope: row.scope,
                    reason: row.reason,
                    imposedBy: row.imposed_by,
                    imposedAt: row.imposed_at,
                    expiresAt: row.expires_at || undefined,
                    active: Boolean(row.active),
                  }
                : undefined,
            },
            200,
            adminNoStoreHeaders()
          );
        }
        return jsonResponse({ success: false, error: 'Method Not Allowed' }, 405, adminNoStoreHeaders({ Allow: 'GET, POST' }));
      }

      // POST /api/admin/restrictions/:id/lift
      const liftRestrictionMatch = normalizedAdminPath.match(/^\/api\/admin\/restrictions\/([^/]+)\/lift$/);
      if (liftRestrictionMatch && request.method === 'POST') {
        if (!hasSupabaseAdminDb) {
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const targetId = safeDecodeURIComponent(liftRestrictionMatch[1]);
        const body: any = await request.json().catch(() => ({}));
        const reason = typeof body?.reason === 'string' ? body.reason.trim() : 'Lifted by administrator';
        const filterField = UUID_REGEX.test(targetId)
          ? `or=(id.eq.${encodeURIComponent(targetId)},user_id.eq.${encodeURIComponent(targetId)})`
          : `user_id=eq.${encodeURIComponent(targetId)}`;
        const dbRes = await supabaseAdminFetch(`user_restrictions?${filterField}&active=eq.true`, {
          method: 'PATCH',
          body: JSON.stringify({
            active: false,
            lifted_at: new Date().toISOString(),
            lifted_by: verifiedAdminUsername,
            lift_reason: reason,
          }),
        });
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to lift restriction.' }, 502, adminNoStoreHeaders());
        }
        const auditResult = await recordWorkerAdminAudit('lift_restriction', 'user', targetId, { reason });
        if (!auditResult.ok) {
          return buildAuditFailureResponse(auditResult, {
            rolledBack: false,
            mutationApplied: true,
            partialAction:
              'User restriction was lifted, but mandatory audit logging failed. Record this action manually.',
          });
        }
        return jsonResponse({ success: true, auditRecorded: true }, 200, adminNoStoreHeaders());
      }

      // GET /api/admin/appeals
      if (normalizedAdminPath === '/api/admin/appeals' && request.method === 'GET') {
        if (!hasSupabaseAdminDb) {
          if (isDevMode) {
            return jsonResponse({ success: true, appeals: [] }, 200, adminNoStoreHeaders());
          }
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const dbRes = await supabaseAdminFetch('moderation_appeals?select=*&order=created_at.desc&limit=100');
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to load appeals.' }, 502, adminNoStoreHeaders());
        }
        const rows = (await dbRes.json().catch(() => [])) as any[];
        const appeals = (Array.isArray(rows) ? rows : []).map((row) => ({
          id: row.id,
          restrictionId: row.restriction_id,
          userId: row.user_id,
          userNickname: row.user_id,
          statement: row.statement,
          createdAt: row.created_at,
          status: row.status,
          reviewedBy: row.reviewed_by || undefined,
          reviewNotes: row.review_notes || undefined,
          reviewedAt: row.reviewed_at || undefined,
        }));
        return jsonResponse({ success: true, appeals }, 200, adminNoStoreHeaders());
      }

      // POST /api/admin/appeals/:id/review
      const appealReviewMatch = normalizedAdminPath.match(/^\/api\/admin\/appeals\/([^/]+)\/review$/);
      if (appealReviewMatch && request.method === 'POST') {
        if (!hasSupabaseAdminDb) {
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const appealId = safeDecodeURIComponent(appealReviewMatch[1]);
        const body: any = await request.json().catch(() => null);
        const status = body?.status === 'accepted' || body?.status === 'rejected' ? body.status : null;
        if (!status) {
          return jsonResponse({ success: false, error: 'Valid appeal status (accepted/rejected) required.' }, 400, adminNoStoreHeaders());
        }
        const notes = typeof body?.notes === 'string' ? body.notes.slice(0, 1000) : '';
        const dbRes = await supabaseAdminFetch(`moderation_appeals?id=eq.${encodeURIComponent(appealId)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            status,
            reviewed_by: verifiedAdminUsername,
            review_notes: notes,
            reviewed_at: new Date().toISOString(),
          }),
        });
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to review appeal.' }, 502, adminNoStoreHeaders());
        }
        const rows = (await dbRes.json().catch(() => [])) as any[];
        const appealRow = Array.isArray(rows) ? rows[0] : rows;
        if (status === 'accepted' && appealRow?.restriction_id) {
          const liftRes = await supabaseAdminFetch(`user_restrictions?id=eq.${encodeURIComponent(appealRow.restriction_id)}`, {
            method: 'PATCH',
            body: JSON.stringify({
              active: false,
              lifted_at: new Date().toISOString(),
              lifted_by: verifiedAdminUsername,
              lift_reason: notes || 'Appeal accepted',
            }),
          });
          if (!liftRes.ok) {
            return jsonResponse(
              {
                success: false,
                partialFailure: true,
                mutationApplied: true,
                reconciliationRequired: true,
                error: 'Appeal was marked accepted, but lifting the linked user restriction failed.',
              },
              502,
              adminNoStoreHeaders()
            );
          }
        }
        const auditResult = await recordWorkerAdminAudit('review_appeal', 'appeal', appealId, { status, notes });
        if (!auditResult.ok) {
          return buildAuditFailureResponse(auditResult, {
            rolledBack: false,
            mutationApplied: true,
            partialAction:
              'Appeal review was recorded, but mandatory audit logging failed. Record this action manually.',
          });
        }
        return jsonResponse({ success: true, auditRecorded: true }, 200, adminNoStoreHeaders());
      }

      // GET /api/admin/media & DELETE /api/admin/media/:id
      if (normalizedAdminPath === '/api/admin/media' && request.method === 'GET') {
        if (!hasSupabaseAdminDb) {
          if (isDevMode) {
            return jsonResponse({ success: true, media: [] }, 200, adminNoStoreHeaders());
          }
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const dbRes = await supabaseAdminFetch('media_uploads?select=*&order=created_at.desc&limit=100');
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to list media.' }, 502, adminNoStoreHeaders());
        }
        const rows = (await dbRes.json().catch(() => [])) as any[];
        return jsonResponse({ success: true, media: Array.isArray(rows) ? rows : [] }, 200, adminNoStoreHeaders());
      }

      const adminMediaDeleteMatch = normalizedAdminPath.match(/^\/api\/admin\/media\/([^/]+)$/);
      if (adminMediaDeleteMatch && request.method === 'DELETE') {
        if (!hasSupabaseAdminDb) {
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const mediaId = safeDecodeURIComponent(adminMediaDeleteMatch[1]);
        if (env?.CHAT_MEDIA) {
          await env.CHAT_MEDIA.delete(`media/objects/${mediaId}`).catch(() => {});
        }
        const dbRes = await supabaseAdminFetch(`media_uploads?id=eq.${encodeURIComponent(mediaId)}`, {
          method: 'DELETE',
        });
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to delete media metadata.' }, 502, adminNoStoreHeaders());
        }
        const auditResult = await recordWorkerAdminAudit('delete_media', 'media', mediaId, {});
        if (!auditResult.ok) {
          return buildAuditFailureResponse(auditResult, {
            rolledBack: false,
            mutationApplied: true,
            partialAction:
              'Media record was deleted, but mandatory audit logging failed. Record this action manually.',
          });
        }
        return jsonResponse({ success: true, auditRecorded: true }, 200, adminNoStoreHeaders());
      }

      // /api/admin/rooms & /api/admin/rooms/:id
      if (normalizedAdminPath === '/api/admin/rooms') {
        if (request.method === 'GET') {
          if (!hasSupabaseAdminDb) {
            return jsonResponse({ success: true, rooms: ROOMS_CONFIG }, 200, adminNoStoreHeaders());
          }
          const dbRes = await supabaseAdminFetch('rooms_dynamic?select=*&order=created_at.asc');
          const rows = dbRes.ok ? ((await dbRes.json().catch(() => [])) as any[]) : [];
          return jsonResponse(
            { success: true, rooms: Array.isArray(rows) && rows.length > 0 ? rows : ROOMS_CONFIG },
            200,
            adminNoStoreHeaders()
          );
        }
        if (request.method === 'POST') {
          if (!hasSupabaseAdminDb) {
            return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
          }
          const body: any = await request.json().catch(() => null);
          if (!body?.id || !body?.slug) {
            return jsonResponse({ success: false, error: 'Room id and slug required.' }, 400, adminNoStoreHeaders());
          }
          const dbRes = await supabaseAdminFetch('rooms_dynamic', {
            method: 'POST',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              id: String(body.id),
              slug: String(body.slug),
              name_en: String(body.name?.en || body.name_en || body.slug),
              name_bn: String(body.name?.bn || body.name_bn || body.slug),
              description_en: String(body.description?.en || body.description_en || ''),
              description_bn: String(body.description?.bn || body.description_bn || ''),
              category: String(body.category || 'social'),
              language: String(body.language || 'en'),
              modes: Array.isArray(body.modes) ? body.modes : ['text'],
              is_18_plus: Boolean(body.is18Plus),
              requires_account: Boolean(body.requiresAccount),
              country: body.country || null,
              region: body.region || null,
            }),
          });
          if (!dbRes.ok) {
            return jsonResponse({ success: false, error: 'Failed to create room.' }, 502, adminNoStoreHeaders());
          }
          const created = await dbRes.json().catch(() => null);
          return jsonResponse({ success: true, room: Array.isArray(created) ? created[0] : created }, 200, adminNoStoreHeaders());
        }
      }

      const adminRoomIdMatch = normalizedAdminPath.match(/^\/api\/admin\/rooms\/([^/]+)$/);
      if (adminRoomIdMatch) {
        if (!hasSupabaseAdminDb) {
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const roomId = safeDecodeURIComponent(adminRoomIdMatch[1]);
        if (request.method === 'PUT') {
          const body: any = await request.json().catch(() => null);
          if (!body || typeof body !== 'object') {
            return jsonResponse({ success: false, error: 'Invalid room update payload.' }, 400, adminNoStoreHeaders());
          }
          const dbRes = await supabaseAdminFetch(`rooms_dynamic?id=eq.${encodeURIComponent(roomId)}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({
              ...(body.name?.en ? { name_en: String(body.name.en) } : {}),
              ...(body.name?.bn ? { name_bn: String(body.name.bn) } : {}),
              ...(body.description?.en ? { description_en: String(body.description.en) } : {}),
              ...(body.description?.bn ? { description_bn: String(body.description.bn) } : {}),
              ...(typeof body.is18Plus === 'boolean' ? { is_18_plus: body.is18Plus } : {}),
              updated_at: new Date().toISOString(),
            }),
          });
          if (!dbRes.ok) {
            return jsonResponse({ success: false, error: 'Failed to update room.' }, 502, adminNoStoreHeaders());
          }
          const updated = await dbRes.json().catch(() => []);
          if (!Array.isArray(updated) || updated.length === 0) {
            return jsonResponse({ success: false, error: 'Room not found.' }, 404, adminNoStoreHeaders());
          }
          return jsonResponse({ success: true, room: updated[0] }, 200, adminNoStoreHeaders());
        }
        if (request.method === 'DELETE') {
          const dbRes = await supabaseAdminFetch(`rooms_dynamic?id=eq.${encodeURIComponent(roomId)}`, {
            method: 'DELETE',
          });
          if (!dbRes.ok) {
            return jsonResponse({ success: false, error: 'Failed to delete room.' }, 502, adminNoStoreHeaders());
          }
          return jsonResponse({ success: true }, 200, adminNoStoreHeaders());
        }
      }

      // PUT /api/admin/guides/:slug
      const adminGuideMatch = normalizedAdminPath.match(/^\/api\/admin\/guides\/([^/]+)$/);
      if (adminGuideMatch && request.method === 'PUT') {
        if (!hasSupabaseAdminDb) {
          return jsonResponse({ success: false, error: 'Database service unavailable.' }, 503, adminNoStoreHeaders());
        }
        const slug = safeDecodeURIComponent(adminGuideMatch[1]);
        const body: any = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
          return jsonResponse({ success: false, error: 'Invalid guide payload.' }, 400, adminNoStoreHeaders());
        }
        const dbRes = await supabaseAdminFetch(`community_guides?slug=eq.${encodeURIComponent(slug)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            ...(body.title?.en ? { title_en: String(body.title.en) } : {}),
            ...(body.title?.bn ? { title_bn: String(body.title.bn) } : {}),
            ...(body.summary?.en ? { summary_en: String(body.summary.en) } : {}),
            ...(body.summary?.bn ? { summary_bn: String(body.summary.bn) } : {}),
            ...(Array.isArray(body.sections) ? { sections: body.sections } : {}),
            last_updated: new Date().toISOString(),
          }),
        });
        if (!dbRes.ok) {
          return jsonResponse({ success: false, error: 'Failed to update guide.' }, 502, adminNoStoreHeaders());
        }
        const rows = (await dbRes.json().catch(() => [])) as any[];
        return jsonResponse({ success: true, guide: Array.isArray(rows) ? rows[0] : rows }, 200, adminNoStoreHeaders());
      }

      return jsonResponse(
        {
          success: false,
          error: 'Not Found: Admin API endpoint is not implemented.',
          path: normalizedAdminPath,
        },
        404,
        adminNoStoreHeaders()
      );
    }

    // -------------------------------------------------------------------------
    // R2 MEDIA UPLOAD, VALIDATION & SECURE RETRIEVAL ENDPOINTS (PHASE 1.1 REMEDIATION)
    // -------------------------------------------------------------------------

    // GET /api/media/schema-status (Read-only authenticated schema verification & diagnostics)
    if (url.pathname === '/api/media/schema-status' && request.method === 'GET') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      if (!env?.CHAT_MEDIA) {
        return jsonResponse({
          success: false,
          schemaReady: false,
          r2Bound: false,
          code: 'MEDIA_R2_BINDING_MISSING',
          diagnosticReason: 'missing_r2_binding',
        }, 503);
      }

      const schemaCheck = await verifyMediaMetadataSchema(baseSupabaseUrl, supabaseServiceKey);
      return jsonResponse({
        success: schemaCheck.schemaReady,
        schemaReady: schemaCheck.schemaReady,
        r2Bound: true,
        code: schemaCheck.code,
        pgCode: schemaCheck.pgCode || null,
        diagnosticReason: schemaCheck.diagnosticReason,
        checkedColumns: schemaCheck.checkedColumns,
      }, schemaCheck.schemaReady ? 200 : schemaCheck.statusCode);
    }

    // POST /api/media/upload/validate
    if (url.pathname === '/api/media/upload/validate' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const { fileName, fileSize, mimeType, contextType, contextId } = body;
        
        if (contextType && contextType !== 'room' && contextType !== 'conversation') {
          return jsonResponse({ valid: false, error: 'Invalid contextType. Must be room or conversation.' }, 400);
        }

        if (contextType === 'conversation' && contextId) {
          const partCheck = await verifyConversationParticipant(
            contextId,
            authResult,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey }
          );
          if (!partCheck.authorized) {
            return partCheck.errorResponse!;
          }
        }

        if (contextType === 'room' && contextId && isAdultRoom(contextId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({ valid: false, error: 'Age verification required for adult rooms.' }, 403);
        }

        const meta = validateMediaFileMetadata({
          fileName,
          fileSize: Number(fileSize),
          mimeType,
          inferMimeFromExtIfEmpty: true,
        });
        return jsonResponse(meta, meta.valid ? 200 : 400);
      } catch (err: any) {
        return jsonResponse({ valid: false, error: 'Invalid validation request payload.' }, 400);
      }
    }

    // POST /api/media/upload
    if (url.pathname === '/api/media/upload' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      const uploadStandingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        authResult.isGuestCaller,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (uploadStandingBlock) return uploadStandingBlock;

      if (!env?.CHAT_MEDIA) {
        return jsonResponse({
          success: false,
          error: 'R2 storage binding CHAT_MEDIA is not configured in Cloudflare Worker environment.',
        }, 503);
      }

      const rateKey = `${authResult.isGuestCaller ? 'guest' : 'member'}:${authResult.verifiedUserId}`;
      const rateCheck = checkAndConsumeUploadRateLimit(rateKey);
      if (!rateCheck.allowed) {
        return jsonResponse(
          {
            success: false,
            error: 'Too many uploads. Please wait a moment before uploading again.',
          },
          429,
          { 'Retry-After': String(rateCheck.retryAfterSec || 60) }
        );
      }

      const boundedResult = await readBoundedRequestBody(request, MAX_MEDIA_REQUEST_BODY_BYTES);
      if (!boundedResult.success) {
        return jsonResponse({ success: false, error: boundedResult.error }, boundedResult.status);
      }

      try {
        let fileBytes: Uint8Array | null = null;
        let fileName = '';
        let fileSize = 0;
        let mimeType = 'application/octet-stream';
        let contextType = 'room';
        let contextId = 'general';

        const contentTypeHeader = (request.headers.get('content-type') || '').toLowerCase();
        if (contentTypeHeader.includes('multipart/form-data')) {
          if (!contentTypeHeader.includes('boundary=')) {
            return jsonResponse({ success: false, error: 'Malformed multipart upload payload: missing boundary.' }, 400);
          }
          let formData: FormData;
          try {
            const syntheticResponse = new Response(boundedResult.bytes as unknown as BodyInit, {
              headers: { 'Content-Type': request.headers.get('content-type') || contentTypeHeader },
            });
            formData = await syntheticResponse.formData();
          } catch {
            return jsonResponse({ success: false, error: 'Malformed multipart form-data upload payload.' }, 400);
          }

          const fileField = formData.get('file');
          if (!fileField || typeof fileField === 'string' || typeof (fileField as any).arrayBuffer !== 'function') {
            return jsonResponse({ success: false, error: 'No valid file provided in multipart form data.' }, 400);
          }

          const uploadedFile = fileField as File;
          fileName = uploadedFile.name || '';
          fileSize = uploadedFile.size;
          mimeType = uploadedFile.type || 'application/octet-stream';
          const arrayBuf = await uploadedFile.arrayBuffer();
          fileBytes = new Uint8Array(arrayBuf);

          const rawContextType = formData.get('contextType');
          const rawContextId = formData.get('contextId');
          contextType = typeof rawContextType === 'string' ? rawContextType.trim() : 'room';
          if (rawContextId === null) {
            contextId = 'general';
          } else if (typeof rawContextId === 'string') {
            contextId = rawContextId.trim();
          } else {
            contextId = '';
          }
        } else if (contentTypeHeader.includes('application/json')) {
          let body: any;
          try {
            const text = new TextDecoder().decode(boundedResult.bytes);
            body = JSON.parse(text);
          } catch {
            return jsonResponse({ success: false, error: 'Malformed JSON upload payload.' }, 400);
          }

          fileName = typeof body?.fileName === 'string' ? body.fileName : '';
          mimeType = typeof body?.mimeType === 'string' ? body.mimeType : 'application/octet-stream';
          contextType = typeof body?.contextType === 'string' ? body.contextType.trim() : 'room';
          contextId = body?.contextId === undefined ? 'general' : typeof body.contextId === 'string' ? body.contextId.trim() : '';

          if (typeof body?.base64Data === 'string' && body.base64Data.length > 0) {
            try {
              const binStr = atob(body.base64Data);
              fileBytes = new Uint8Array(binStr.length);
              for (let i = 0; i < binStr.length; i++) {
                fileBytes[i] = binStr.charCodeAt(i);
              }
              fileSize = fileBytes.byteLength;
            } catch {
              return jsonResponse({ success: false, error: 'Malformed base64 media payload.' }, 400);
            }
          }
        } else {
          fileBytes = boundedResult.bytes;
          fileName = url.searchParams.get('fileName') || request.headers.get('x-file-name') || '';
          mimeType = contentTypeHeader || 'application/octet-stream';
          contextType = (url.searchParams.get('contextType') || request.headers.get('x-context-type') || 'room').trim();
          const rawCtxId = url.searchParams.get('contextId') ?? request.headers.get('x-context-id');
          contextId = rawCtxId === null ? 'general' : rawCtxId.trim();
        }

        if (contextType !== 'room' && contextType !== 'conversation') {
          return jsonResponse({ success: false, error: 'Invalid contextType. Must be room or conversation.' }, 400);
        }

        if (!contextId || typeof contextId !== 'string' || contextId.trim().length === 0) {
          return jsonResponse({ success: false, error: 'Invalid or missing contextId.' }, 400);
        }

        // Fail-closed authorization checks
        if (contextType === 'conversation') {
          const participantCheck = await verifyConversationParticipant(
            contextId,
            authResult,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey }
          );
          if (!participantCheck.authorized) {
            return participantCheck.errorResponse!;
          }
        } else if (contextType === 'room') {
          if (isAdultRoom(contextId) && !isAuthorizedForAdultRoom(authResult)) {
            return jsonResponse({ success: false, error: 'Age verification required to upload media to adult rooms.' }, 403);
          }
        }

        if (!fileBytes || fileBytes.byteLength === 0) {
          return jsonResponse({ success: false, error: 'No file data provided in upload request.' }, 400);
        }

        if (fileBytes.byteLength > MAX_MEDIA_REQUEST_BODY_BYTES) {
          return jsonResponse({ success: false, error: 'Payload Too Large: File exceeds 15 MB limit.' }, 413);
        }

        const binValidation = validateMediaBinary({
          fileName,
          mimeType,
          bytes: fileBytes,
        });

        if (!binValidation.valid || !binValidation.canonicalMime || !binValidation.extension || !binValidation.chatMediaType) {
          return jsonResponse({ success: false, error: binValidation.error || 'Binary validation failed.' }, 400);
        }

        // Require valid server-side Supabase credentials in production to store media metadata
        if ((!baseSupabaseUrl || !supabaseServiceKey) && !guestSecretInfo.isDevFallback) {
          return jsonResponse({
            success: false,
            error: 'Service Unavailable: Database bindings missing for media metadata persistence.',
            code: 'MEDIA_DB_BINDINGS_MISSING',
            stage: 'config',
          }, 503);
        }

        if (supabaseServiceKey) {
          const serviceJwtRole = inspectJwtRoleSafe(supabaseServiceKey);
          if (serviceJwtRole === 'anon' || serviceJwtRole === 'authenticated') {
            console.error('[Worker][media-upload] Misconfigured SUPABASE_SERVICE_ROLE_KEY role detected:', {
              role: serviceJwtRole,
            });
            return jsonResponse({
              success: false,
              error: 'Service Unavailable: Media metadata service-role credential is misconfigured.',
              code: 'MEDIA_DB_ROLE_MISCONFIGURED',
              stage: 'config',
            }, 503);
          }
        }

        const sanitizedFileName = (binValidation.sanitizedOriginalName || `media.${binValidation.extension}`)
          .trim()
          .slice(0, 255) || `media.${binValidation.extension}`;
        const maxAllowedFileBytes = Math.min(binValidation.maxSizeBytes || 10485760, 10485760);
        if (!Number.isInteger(fileBytes.byteLength) || fileBytes.byteLength <= 0 || fileBytes.byteLength > maxAllowedFileBytes) {
          return jsonResponse({
            success: false,
            error: 'Invalid media payload size for metadata persistence.',
            code: 'MEDIA_INVALID_SIZE',
            stage: 'validation',
          }, 400);
        }

        const rawIdempotencyKey = (request.headers.get('x-idempotency-key') || '').trim();
        const validIdempotencyKey = /^[a-zA-Z0-9_-]{8,96}$/.test(rawIdempotencyKey) ? rawIdempotencyKey : '';
        const requestId = crypto.randomUUID().slice(0, 12);

        const uploadId = validIdempotencyKey
          ? await deriveIdempotentUploadId({
              idempotencyKey: validIdempotencyKey,
              userId: authResult.verifiedUserId,
              contextType,
              contextId,
            })
          : `med_${crypto.randomUUID()}`;
        const objectKey = `media/objects/${uploadId}`;
        const sanitizedUrl = `/api/media/${uploadId}`;
        const contentDisposition = buildSafeContentDisposition(
          sanitizedFileName,
          binValidation.extension,
          binValidation.category
        );

        // Idempotent replay pre-check: if caller retries with same X-Idempotency-Key and record + R2 object already exist cleanly, return it without duplicate insert
        if (validIdempotencyKey && baseSupabaseUrl && supabaseServiceKey) {
          try {
            const replayCheckRes = await fetch(
              `${baseSupabaseUrl}/rest/v1/media_uploads?id=eq.${encodeURIComponent(uploadId)}&select=id,uploader_id,file_name,file_size_bytes,mime_type,media_url,is_flagged`,
              {
                headers: {
                  'apikey': supabaseServiceKey,
                  'Authorization': `Bearer ${supabaseServiceKey}`,
                },
              }
            );
            if (replayCheckRes.ok) {
              const replayRows: any = await replayCheckRes.json().catch(() => null);
              if (Array.isArray(replayRows) && replayRows.length === 1) {
                const existing = replayRows[0];
                if (existing?.uploader_id !== authResult.verifiedUserId) {
                  return jsonResponse({
                    success: false,
                    error: 'Idempotency conflict: Media identifier owned by another user.',
                    code: 'MEDIA_IDEMPOTENCY_FORBIDDEN',
                    stage: 'idempotency',
                  }, 409);
                }
                if (existing?.is_flagged === true) {
                  return jsonResponse({
                    success: false,
                    error: 'Forbidden: This media asset has been flagged by moderation.',
                    code: 'MEDIA_FLAGGED',
                    stage: 'moderation',
                  }, 403);
                }
                const existingObj = await env.CHAT_MEDIA.get(objectKey).catch(() => null);
                if (existingObj && existingObj.body) {
                  return jsonResponse({
                    success: true,
                    idempotentReplay: true,
                    media: {
                      uploadId,
                      url: existing.media_url || sanitizedUrl,
                      mediaType: binValidation.chatMediaType,
                      mimeType: existing.mime_type || binValidation.canonicalMime,
                      fileName: existing.file_name || sanitizedFileName,
                      fileSize: Number(existing.file_size_bytes) || fileBytes.byteLength,
                    },
                  }, 200);
                }
              }
            }
          } catch (replayErr) {
            console.warn('[Worker][media-upload] Idempotency pre-check skipped:', { requestId });
          }
        }

        const customMetadata = {
          mediaId: uploadId,
          contextType,
          contextId,
          ownerType: authResult.isGuestCaller ? 'guest' : 'member',
          ownerId: authResult.verifiedUserId,
          canonicalMime: binValidation.canonicalMime,
          extension: binValidation.extension,
          originalFileName: sanitizedFileName,
          fileSize: String(fileBytes.byteLength),
          uploadedAt: new Date().toISOString(),
          metadataVersion: '1.2',
        };

        try {
          await env.CHAT_MEDIA.put(objectKey, fileBytes, {
            httpMetadata: {
              contentType: binValidation.canonicalMime,
              contentDisposition,
            },
            customMetadata,
          });
        } catch (r2Err: any) {
          console.error('[Worker][media-upload] R2 put failed:', {
            requestId,
            uploadId,
            stage: 'r2_put',
            message: r2Err?.message || 'Storage write failure',
          });
          return jsonResponse({
            success: false,
            error: 'Storage write failure while saving media to Cloudflare R2.',
            code: 'MEDIA_R2_WRITE_FAILED',
            stage: 'r2_put',
            requestId,
          }, 502);
        }

        // Persist metadata in Supabase public.media_uploads; rollback scoped R2 object on any failure
        if (baseSupabaseUrl && supabaseServiceKey) {
          let metadataPersisted = false;
          let existingRowPreserved = false;
          let failureClassification: MediaDbErrorClassification = {
            status: 502,
            code: 'MEDIA_DB_UPSTREAM_FAILURE',
            diagnosticReason: 'unknown_upstream_failure',
            userMessage: 'Failed to persist media metadata; uploaded object was cleaned up.',
          };

          try {
            const dbRes = await fetch(`${baseSupabaseUrl}/rest/v1/media_uploads`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
                'Prefer': 'return=representation',
              },
              body: JSON.stringify({
                id: uploadId,
                uploader_id: authResult.verifiedUserId,
                file_name: sanitizedFileName,
                file_size_bytes: fileBytes.byteLength,
                mime_type: binValidation.canonicalMime,
                media_url: sanitizedUrl,
                is_flagged: false,
              }),
            });

            const dbBodyText = await dbRes.text().catch(() => '');

            if (dbRes.ok) {
              let parsedBody: any = null;
              if (dbBodyText && dbBodyText.trim().length > 0) {
                try {
                  parsedBody = JSON.parse(dbBodyText);
                } catch {
                  parsedBody = null;
                }
              }

              if (Array.isArray(parsedBody) && parsedBody.length === 1 && parsedBody[0]?.id === uploadId) {
                metadataPersisted = true;
              } else if (parsedBody && !Array.isArray(parsedBody) && typeof parsedBody === 'object' && parsedBody.id === uploadId) {
                metadataPersisted = true;
              } else if (dbRes.status === 201 || dbRes.status === 200 || dbRes.status === 204) {
                // Verify via explicit read-back when PostgREST omits representation payload
                const verifyRes = await fetch(
                  `${baseSupabaseUrl}/rest/v1/media_uploads?id=eq.${encodeURIComponent(uploadId)}&select=id,uploader_id,is_flagged`,
                  {
                    headers: {
                      'apikey': supabaseServiceKey,
                      'Authorization': `Bearer ${supabaseServiceKey}`,
                    },
                  }
                ).catch(() => null);
                if (verifyRes && verifyRes.ok) {
                  const verifyRows: any = await verifyRes.json().catch(() => null);
                  if (Array.isArray(verifyRows) && verifyRows.length === 1 && verifyRows[0]?.id === uploadId) {
                    metadataPersisted = true;
                  }
                }
                if (!metadataPersisted) {
                  failureClassification = {
                    status: 502,
                    code: 'MEDIA_DB_INVALID_RESPONSE',
                    diagnosticReason: 'postgrest_empty_insert_readback_not_found',
                    userMessage: 'Failed to confirm media metadata persistence; uploaded object was cleaned up.',
                  };
                  console.error('[Worker][media-upload] Unexpected Supabase insert response shape:', {
                    requestId,
                    uploadId,
                    httpStatus: dbRes.status,
                  });
                }
              }
            } else {
              failureClassification = classifyMediaDbInsertError(dbRes.status, dbBodyText);

              // On 409 / 23505 duplicate key when retrying with same idempotency key, verify matching ownership safely
              if (failureClassification.status === 409 && validIdempotencyKey) {
                const conflictRes = await fetch(
                  `${baseSupabaseUrl}/rest/v1/media_uploads?id=eq.${encodeURIComponent(uploadId)}&select=id,uploader_id,file_size_bytes,mime_type,is_flagged`,
                  {
                    headers: {
                      'apikey': supabaseServiceKey,
                      'Authorization': `Bearer ${supabaseServiceKey}`,
                    },
                  }
                ).catch(() => null);
                if (conflictRes && conflictRes.ok) {
                  const rows: any = await conflictRes.json().catch(() => null);
                  if (
                    Array.isArray(rows) &&
                    rows.length === 1 &&
                    rows[0]?.uploader_id === authResult.verifiedUserId &&
                    rows[0]?.is_flagged === false
                  ) {
                    metadataPersisted = true;
                    existingRowPreserved = true;
                  } else if (Array.isArray(rows) && rows.length === 1) {
                    existingRowPreserved = true;
                  }
                }
              }

              if (!metadataPersisted) {
                console.error('[Worker][media-upload] Supabase media_uploads insert failed:', {
                  requestId,
                  uploadId,
                  stage: 'db_insert',
                  httpStatus: dbRes.status,
                  code: failureClassification.code,
                  pgCode: failureClassification.pgCode || null,
                  diagnosticReason: failureClassification.diagnosticReason,
                });
              }
            }
          } catch (dbErr: any) {
            failureClassification = {
              status: 502,
              code: 'MEDIA_DB_NETWORK_EXCEPTION',
              diagnosticReason: 'supabase_insert_network_exception',
              userMessage: 'Failed to persist media metadata due to database connection error; uploaded object was cleaned up.',
            };
            console.error('[Worker][media-upload] Supabase media_uploads insert exception:', {
              requestId,
              uploadId,
              stage: 'db_insert',
              message: dbErr?.name || 'NetworkException',
            });
          }

          if (!metadataPersisted) {
            let cleanupSucceeded = false;
            if (!existingRowPreserved) {
              try {
                await env.CHAT_MEDIA.delete(objectKey);
                cleanupSucceeded = true;
              } catch (cleanupErr: any) {
                cleanupSucceeded = false;
                console.error('[Worker][media-upload] R2 rollback delete failed after DB metadata error:', {
                  requestId,
                  uploadId,
                  stage: 'r2_rollback',
                  dbCode: failureClassification.code,
                  cleanupError: cleanupErr?.name || 'R2DeleteError',
                });
              }
            }
            const errorMsg = existingRowPreserved
              ? failureClassification.userMessage
              : cleanupSucceeded
              ? failureClassification.userMessage
              : `${failureClassification.userMessage.replace(/; uploaded object was cleaned up\.$/, '')}; R2 cleanup also failed.`;
            return jsonResponse({
              success: false,
              error: errorMsg,
              code: failureClassification.code,
              pgCode: failureClassification.pgCode || undefined,
              diagnosticReason: failureClassification.diagnosticReason,
              stage: 'db_insert',
              requestId,
              cleanupAttempted: !existingRowPreserved,
              cleanupSucceeded: existingRowPreserved ? undefined : cleanupSucceeded,
            }, failureClassification.status);
          }
        }

        const mediaAsset = {
          uploadId,
          url: sanitizedUrl,
          mediaType: binValidation.chatMediaType,
          mimeType: binValidation.canonicalMime,
          fileName: sanitizedFileName,
          fileSize: fileBytes.byteLength,
        };

        return jsonResponse({
          success: true,
          media: mediaAsset,
        }, 200);
      } catch (err: any) {
        console.error('[Worker][media-upload] Unhandled upload processing error:', {
          message: err?.name || 'InternalError',
        });
        return jsonResponse({ success: false, error: 'Internal error processing media upload.' }, 500);
      }
    }

    // GET /api/media/:id
    const mediaGetMatch = url.pathname.match(/^\/api\/media\/([^/]+)$/);
    if (mediaGetMatch && request.method === 'GET') {
      const mediaIdOrFileName = safeDecodeURIComponent(mediaGetMatch[1]);

      if (!env?.CHAT_MEDIA) {
        return mediaErrorResponse('R2 storage binding CHAT_MEDIA is not configured.', 503);
      }

      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );
      if ('errorResponse' in authResult) {
        const errHeaders = new Headers(authResult.errorResponse.headers);
        errHeaders.set('Cache-Control', 'private, no-store');
        errHeaders.set('X-Content-Type-Options', 'nosniff');
        return new Response(authResult.errorResponse.body, {
          status: authResult.errorResponse.status,
          statusText: authResult.errorResponse.statusText,
          headers: errHeaders,
        });
      }

      if (
        !mediaIdOrFileName ||
        mediaIdOrFileName.includes('..') ||
        mediaIdOrFileName.startsWith('.') ||
        !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?$/.test(mediaIdOrFileName)
      ) {
        return mediaErrorResponse('Invalid media asset identifier.', 400);
      }

      const cleanId = mediaIdOrFileName.split('.')[0];
      if (!cleanId || !/^[a-zA-Z0-9_-]{3,128}$/.test(cleanId)) {
        return mediaErrorResponse('Invalid media asset identifier.', 400);
      }

      try {
        const objectKey = `media/objects/${cleanId}`;
        const matchedObj = await env.CHAT_MEDIA.get(objectKey);

        if (!matchedObj || !matchedObj.body) {
          return mediaErrorResponse('Media object not found.', 404);
        }

        const meta = matchedObj.customMetadata || {};

        // 1. Strict metadata validation: accept only exact context types
        const rawContextType = typeof meta.contextType === 'string' ? meta.contextType.trim() : '';
        if (rawContextType !== 'room' && rawContextType !== 'conversation') {
          return mediaErrorResponse('Malformed or unsupported media context type.', 400);
        }
        const contextType = rawContextType as 'room' | 'conversation';

        // 2. Reject missing, empty, or malformed contextId
        const contextId = typeof meta.contextId === 'string' ? meta.contextId.trim() : '';
        if (!contextId) {
          return mediaErrorResponse('Missing or empty media context identifier.', 400);
        }

        // 3. Mandatory metadata version enforcement (storage contract requires exactly '1.2')
        if (
          typeof meta.metadataVersion !== 'string' ||
          meta.metadataVersion.trim() !== '1.2'
        ) {
          return mediaErrorResponse('Malformed, missing, or unsupported media metadata version.', 400);
        }

        // 4. Context-specific fail-closed authorization checks
        const isAdultContext = contextType === 'room' && isAdultRoom(contextId);
        if (contextType === 'conversation') {
          // Require valid conversation UUID
          if (!UUID_REGEX.test(contextId)) {
            return mediaErrorResponse('Invalid conversation identifier format.', 400);
          }

          const participantCheck = await verifyConversationParticipant(
            contextId,
            authResult,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey }
          );
          if (!participantCheck.authorized) {
            const errRes = participantCheck.errorResponse!;
            const errHeaders = new Headers(errRes.headers);
            errHeaders.set('Cache-Control', 'private, no-store');
            errHeaders.set('X-Content-Type-Options', 'nosniff');
            return new Response(errRes.body, {
              status: errRes.status,
              statusText: errRes.statusText,
              headers: errHeaders,
            });
          }
        } else if (isAdultContext) {
          if (!isAuthorizedForAdultRoom(authResult)) {
            return mediaErrorResponse('Age verification required to view media from adult rooms.', 403);
          }
        }

        // 5. Fail-closed moderation verification against public.media_uploads
        if (!baseSupabaseUrl || !supabaseServiceKey) {
          if (!guestSecretInfo.isDevFallback) {
            return mediaErrorResponse(
              'Service Unavailable: Database configuration required to verify media moderation status.',
              503
            );
          }
        } else {
          let flagRes: Response;
          try {
            const flagCheckUrl = `${baseSupabaseUrl}/rest/v1/media_uploads?id=eq.${encodeURIComponent(cleanId)}&select=id,is_flagged`;
            flagRes = await fetch(flagCheckUrl, {
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
              },
            });
          } catch (err) {
            console.error('[Worker] Media moderation lookup network exception:', err);
            return mediaErrorResponse('Service Unavailable: Unable to verify media moderation status.', 503);
          }

          if (!flagRes.ok) {
            console.error(`[Worker] Media moderation lookup failed HTTP ${flagRes.status}`);
            return mediaErrorResponse('Bad Gateway: Failed to verify media moderation status.', 502);
          }

          const flagRows: any = await flagRes.json().catch(() => null);
          if (!Array.isArray(flagRows)) {
            return mediaErrorResponse('Bad Gateway: Invalid media moderation metadata response.', 502);
          }

          if (flagRows.length === 0) {
            return mediaErrorResponse('Media metadata record not found.', 404);
          }

          if (flagRows.length !== 1) {
            return mediaErrorResponse('Bad Gateway: Ambiguous media moderation metadata.', 502);
          }

          const moderationRow = flagRows[0];
          if (
            !moderationRow ||
            typeof moderationRow !== 'object' ||
            moderationRow.id !== cleanId ||
            typeof moderationRow.is_flagged !== 'boolean'
          ) {
            return mediaErrorResponse('Bad Gateway: Malformed media moderation record.', 502);
          }

          if (moderationRow.is_flagged === true) {
            return mediaErrorResponse('Forbidden: This media asset is unavailable due to moderation.', 403);
          }
        }

        // 6. Validate stored Content-Type against allowlist and emit safe security headers
        const rawStoredContentType = matchedObj.httpMetadata?.contentType || meta.canonicalMime || '';
        const normalizedStoredMime = normalizeMimeType(rawStoredContentType);
        const allowedSpec = normalizedStoredMime ? ALLOWED_MEDIA_SPECS[normalizedStoredMime] : undefined;
        if (!allowedSpec) {
          return mediaErrorResponse('Unsupported or unsafe media content type.', 400);
        }

        const safeContentType =
          allowedSpec.canonicalMime === 'audio/mp3' ? 'audio/mpeg' : allowedSpec.canonicalMime;
        const safeDisposition = buildSafeContentDisposition(
          typeof meta.originalFileName === 'string' && meta.originalFileName.trim()
            ? meta.originalFileName
            : `${cleanId}.${allowedSpec.allowedExts[0]}`,
          allowedSpec.allowedExts[0],
          allowedSpec.category
        );

        const headers = new Headers();
        headers.set('Content-Type', safeContentType);
        headers.set('Content-Disposition', safeDisposition);
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Content-Security-Policy', "default-src 'none'; sandbox");

        if (contextType === 'conversation' || isAdultContext) {
          headers.set('Cache-Control', 'private, no-store');
        } else {
          headers.set('Cache-Control', 'public, max-age=86400');
        }

        return new Response(matchedObj.body as BodyInit, {
          status: 200,
          headers,
        });
      } catch (err: any) {
        console.error('[Worker] R2 Media Retrieval Error:', err);
        return mediaErrorResponse('Error retrieving media object.', 500);
      }
    }

    // Optional proxy to external backend if configured
    if (env?.BACKEND_URL && url.pathname.startsWith('/api/')) {
      try {
        const targetUrl = new URL(url.pathname + url.search, env.BACKEND_URL);
        const proxyReq = new Request(targetUrl.toString(), {
          method: request.method,
          headers: request.headers,
          body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
          redirect: 'follow',
        });
        const proxyRes = await fetch(proxyReq);
        const headers = new Headers(proxyRes.headers);
        return new Response(proxyRes.body, {
          status: proxyRes.status,
          statusText: proxyRes.statusText,
          headers,
        });
      } catch (err) {
        console.warn('Backend proxy unreachable, falling back to edge worker logic', err);
      }
    }

    // -------------------------------------------------------------------------
    // VIDEO PLATFORM API ENDPOINTS (Supabase + Private R2 Fail-Closed)
    // -------------------------------------------------------------------------
    let videoReqCachedProfile: { userId: string; profile?: CachedMemberProfile } | null = null;
    const videoRouteResponse = await handlePublicVideoPlatformRoute(request, url, {
      baseSupabaseUrl,
      supabaseServiceKey,
      supabaseAnonKey,
      isDevMode: isRecognizedDevMode(env),
      env,
      execCtx: ctx,
      onPublicCacheHit: (bucket) => {
        if (bucket === 'sitemaps') workerRouteTelemetry.cacheHits.sitemaps += 1;
        else workerRouteTelemetry.cacheHits.videosPublic += 1;
      },
      authenticateRequest: async (req, u) => {
        const res = await authenticateRequest(
          req,
          u,
          guestSecretInfo,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
          supabaseClient,
          env
        );
        if (!('errorResponse' in res)) {
          videoReqCachedProfile = { userId: res.verifiedUserId, profile: res.cachedMemberProfile };
        }
        return res;
      },
      enforceActiveAccountStanding: (uid, isGuest, scope) =>
        enforceActiveAccountStanding(
          uid,
          isGuest,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
          scope,
          videoReqCachedProfile?.userId === uid ? videoReqCachedProfile.profile : undefined
        ),
      isAuthorizedForAdultRoom,
      checkAdminCookieOrHeader: async (req) => {
        const token = extractAdminTokenFromRequest(req);
        if (!token) return null;
        const verified = await verifyAdminTokenDetailed(token, env.JWT_SECRET);
        return verified.valid ? String(verified.payload?.sub || 'Admin') : null;
      },
    });
    if (videoRouteResponse) {
      return videoRouteResponse;
    }

    // Health check endpoint
    if (url.pathname === '/api/health') {
      return jsonResponse({
        status: 'healthy',
        app: 'ChatLustora',
        platform: 'Cloudflare Workers (Edge)',
        timestamp: new Date().toISOString(),
      });
    }

    // Approximate ISO-3166 alpha-2 country lookup from CDN headers (never exposes IP/coordinates)
    if (url.pathname === '/api/geo/country' && request.method === 'GET') {
      const detected = detectApproxCountryFromRequestHeaders((request as any).cf?.country, request.headers);
      return jsonResponse({
        success: true,
        countryCode: detected?.countryCode || null,
        countryName: detected?.countryName || null,
        flag: detected?.flag || null,
      });
    }

    // -------------------------------------------------------------------------
    // 1. SSE LIVE EVENT STREAM: USER DM EVENTS
    // -------------------------------------------------------------------------
    const userSseMatch = url.pathname.match(/^\/api\/chat\/user\/([^/]+)\/events\/?$/);
    if (userSseMatch && request.method === 'GET') {
      const userId = decodeURIComponent(userSseMatch[1]);

      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );

      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      if (authResult.verifiedUserId !== userId) {
        return jsonResponse({
          success: false,
          error: 'Unauthorized: Cannot subscribe to another user\'s direct message stream.',
        }, 403);
      }

      let intervalId: any = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (!userDMStreams.has(userId)) {
            userDMStreams.set(userId, new Set());
          }
          const controllers = userDMStreams.get(userId)!;
          controllers.add(controller);

          const encoder = new TextEncoder();
          try {
            controller.enqueue(encoder.encode(`event: connected\ndata: {"status":"connected","userId":"${userId}"}\n\n`));
          } catch {
            if (intervalId) clearInterval(intervalId);
            controllers.delete(controller);
          }

          intervalId = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
            } catch {
              if (intervalId) clearInterval(intervalId);
              if (streamController) controllers.delete(streamController);
            }
          }, 15000);
        },
        cancel(reason) {
          if (intervalId) clearInterval(intervalId);
          const controllers = userDMStreams.get(userId);
          if (controllers && streamController) {
            controllers.delete(streamController);
            if (controllers.size === 0) {
              userDMStreams.delete(userId);
            }
          }
        },
      });

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    }

    // -------------------------------------------------------------------------
    // 1B. SSE LIVE EVENT STREAM: ROOM EVENTS
    // -------------------------------------------------------------------------
    const sseMatch = url.pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/events\/?$/);
    if (sseMatch && request.method === 'GET') {
      const roomId = safeDecodeURIComponent(sseMatch[1]);

      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );

      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      if (isAdultRoom(roomId) && !isAuthorizedForAdultRoom(authResult)) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Age declaration or verification required for adult room operations.',
        }, 403);
      }

      let intervalId: any = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (!roomStreams.has(roomId)) {
            roomStreams.set(roomId, new Set());
          }
          const controllers = roomStreams.get(roomId)!;
          controllers.add(controller);

          const encoder = new TextEncoder();
          try {
            controller.enqueue(encoder.encode(`event: connected\ndata: {"status":"connected","roomId":"${roomId}"}\n\n`));
          } catch {
            if (intervalId) clearInterval(intervalId);
            controllers.delete(controller);
          }

          intervalId = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
            } catch {
              if (intervalId) clearInterval(intervalId);
              if (streamController) controllers.delete(streamController);
            }
          }, 15000);
        },
        cancel(reason) {
          if (intervalId) clearInterval(intervalId);
          const controllers = roomStreams.get(roomId);
          if (controllers && streamController) {
            controllers.delete(streamController);
            if (controllers.size === 0) {
              roomStreams.delete(roomId);
            }
          }
        },
      });

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    }

    // -------------------------------------------------------------------------
    // 2. ROOM MESSAGES: /api/chat/rooms/:roomId/messages
    // -------------------------------------------------------------------------
    const messagesMatch = url.pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/messages$/);
    if (messagesMatch) {
      const roomId = safeDecodeURIComponent(messagesMatch[1]);

      // GET: Retrieve message history
      if (request.method === 'GET') {
        const limitParam = parseInt(url.searchParams.get('limit') || '50', 10);
        const limit = Math.min(Math.max(limitParam, 1), 100);
        const before = url.searchParams.get('before');

        if (isAdultRoom(roomId)) {
          const guestTokenParam = url.searchParams.get('guestToken') || request.headers.get('x-guest-token');
          const authResult = await authenticateRequest(
            request,
            url,
            guestSecretInfo,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
            supabaseClient,
            env,
            guestTokenParam || undefined
          );

          if ('errorResponse' in authResult) {
            return authResult.errorResponse;
          }

          if (!isAuthorizedForAdultRoom(authResult)) {
            return jsonResponse({
              success: false,
              error: 'Forbidden: Age declaration or verification required for adult room operations.',
            }, 403);
          }
        }

        const readKey = supabaseServiceKey || supabaseAnonKey;
        if (baseSupabaseUrl && readKey) {
          try {
            // Resolve slug to real UUID for database query
            const resolvedRoom = await databaseService.resolveRoomIdDetailed(roomId, supabaseClient);
            let realRoomId = resolvedRoom.id || roomId;

            if (!resolvedRoom.resolved && !UUID_REGEX.test(realRoomId)) {
              const cleanSlug = roomId.replace(/^room-/, '');
              const roomLookupRes = await fetch(
                `${baseSupabaseUrl}/rest/v1/chat_rooms?slug=eq.${encodeURIComponent(cleanSlug)}&select=id`,
                {
                  headers: {
                    'apikey': readKey,
                    'Authorization': `Bearer ${readKey}`,
                  },
                }
              );
              if (roomLookupRes.ok) {
                const roomLookupData: any = await roomLookupRes.json().catch(() => null);
                const firstRow = Array.isArray(roomLookupData) ? roomLookupData[0] : roomLookupData;
                if (firstRow?.id) {
                  realRoomId = firstRow.id;
                }
              }
            }

            let restUrl = `${baseSupabaseUrl}/rest/v1/messages?room_id=eq.${encodeURIComponent(realRoomId)}&order=created_at.desc&limit=${limit}`;
            if (before) {
              restUrl += `&created_at=lt.${encodeURIComponent(before)}`;
            }

            const headers: Record<string, string> = {
              'apikey': readKey,
            };
            if (supabaseServiceKey) {
              // Worker has already enforced room & adult-room authorization; use privileged key so guests without Supabase JWTs can read history
              headers['Authorization'] = `Bearer ${supabaseServiceKey}`;
            } else {
              const reqAuth = request.headers.get('Authorization') || '';
              const rawBearer = reqAuth.startsWith('Bearer ') ? reqAuth.slice(7).trim() : '';
              const isValidMemberJwt = Boolean(rawBearer && !rawBearer.startsWith('vx_gst_') && rawBearer.split('.').length === 3);
              headers['Authorization'] = `Bearer ${isValidMemberJwt ? rawBearer : readKey}`;
            }

            const res = await fetch(restUrl, { headers });
            if (!res.ok) {
              const errStatus = res.status;
              console.error(`[Worker] Supabase room history fetch failed HTTP ${errStatus}`);
              return jsonResponse(
                { success: false, error: `Database error fetching room history (HTTP ${errStatus}).` },
                502
              );
            }

            const data = await res.json().catch(() => null as any);
            if (!Array.isArray(data)) {
              console.error('[Worker] Supabase room history returned malformed JSON payload');
              return jsonResponse(
                { success: false, error: 'Database error: malformed room history response.' },
                502
              );
            }

            const orderedRows = [...data].reverse();
            const rawMessages = orderedRows.map((m: any) => ({
              id: m.id,
              roomId: m.room_id,
              senderId: m.sender_user_id || m.sender_guest_id || 'anonymous',
              senderNickname: m.sender_nickname,
              senderAvatar: m.sender_avatar,
              content: m.content,
              mediaUrl: m.media_url,
              mediaType: m.media_type,
              linkPreview: m.link_preview,
              clientNonce: m.client_nonce,
              timestamp: m.created_at,
              isSystem: m.is_system || false,
              status: 'delivered',
            }));
            const messages = await enrichMessagesWithLiveAvatars(rawMessages, orderedRows, {
              supabaseUrl: baseSupabaseUrl,
              supabaseServiceKey,
            });

            return jsonResponse({ success: true, messages, source: 'database' });
          } catch (e) {
            console.error('[Worker] Supabase room history fetch exception:', e);
            return jsonResponse(
              { success: false, error: 'Database error fetching room message history.' },
              502
            );
          }
        }

        if (!guestSecretInfo.isDevFallback) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing in production.',
          }, 503);
        }

        // Local dev fallback only when database bindings are unconfigured
        let list = roomMessages.get(roomId) || [];
        if (before) {
          const beforeMs = new Date(before).getTime();
          if (Number.isFinite(beforeMs)) {
            list = list.filter((m) => new Date(m.timestamp).getTime() < beforeMs);
          }
        }
        const roomMembersMap = roomPresence.get(roomId);
        const paginated = list.slice(-limit).map((m) => {
          const live = !(m as any).isSystem && m.senderId ? roomMembersMap?.get(m.senderId) : undefined;
          if (!live || isPlaceholderAvatarValue(live.avatar)) return m;
          return {
            ...m,
            senderAvatar: live.avatar,
            senderNickname: live.nickname || m.senderNickname,
          };
        });
        return jsonResponse({ success: true, messages: paginated, source: 'memory' });
      }

      // POST: Send new message
      if (request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const {
            content,
            mediaUrl,
            mediaType,
            linkPreview,
            clientNonce,
            senderId: clientSenderId,
            senderType: clientSenderType,
            guestToken: bodyGuestToken,
          } = body || {};

          // 1. Authenticate Request (Deterministic precedence)
          const authResult = await authenticateRequest(
            request,
            url,
            guestSecretInfo,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
            supabaseClient,
            env,
            bodyGuestToken
          );

          if ('errorResponse' in authResult) {
            return authResult.errorResponse;
          }

          if (isAdultRoom(roomId) && !isAuthorizedForAdultRoom(authResult)) {
            return jsonResponse({
              success: false,
              error: 'Forbidden: Age declaration or verification required for adult room operations.',
            }, 403);
          }

          const { verifiedUserId, isGuestCaller, guestSession } = authResult;

          const roomStandingBlock = await enforceActiveAccountStanding(
            verifiedUserId,
            isGuestCaller,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
            'rooms',
            authResult.cachedMemberProfile
          );
          if (roomStandingBlock) return roomStandingBlock;

          // 2. Validate senderType
          const senderType = clientSenderType || 'guest';
          if (!['registered', 'guest'].includes(senderType)) {
             return jsonResponse({ success: false, error: 'Bad Request: Missing or invalid senderType.' }, 400);
          }

          // Cross-check declared type and verified identity
          if (isGuestCaller && senderType !== 'guest') {
             return jsonResponse({ success: false, error: 'Forbidden: Guest session cannot claim registered identity.' }, 403);
          }
          if (!isGuestCaller && senderType !== 'registered') {
             return jsonResponse({ success: false, error: 'Forbidden: Registered session cannot be downgraded to guest identity.' }, 403);
          }

          // 3. Identity Spoofing Check
          if (clientSenderId && clientSenderId !== verifiedUserId) {
             return jsonResponse({ success: false, error: 'Forbidden: Sender identity mismatch (spoofing attempt rejected).' }, 403);
          }

          if (!content && !mediaUrl) {
            return jsonResponse({ success: false, error: 'Message content or media is required.' }, 400);
          }

          if (mediaUrl && !isSafeMediaUrl(mediaUrl)) {
            return jsonResponse({ success: false, error: 'Invalid or unsafe media URL.' }, 400);
          }

          if (mediaType && !isValidChatMediaType(mediaType)) {
            return jsonResponse({ success: false, error: 'Invalid mediaType.' }, 400);
          }

          // 4. Derive Identity from Verified Source (Zero-trust fallback)
          let verifiedNickname: string;
          let verifiedAvatar: string;

          if (isGuestCaller && guestSession) {
            verifiedNickname = guestSession.nickname;
            verifiedAvatar = guestSession.avatar;
          } else {
            const profile = await fetchMemberProfile(
              verifiedUserId,
              { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
              authResult.cachedMemberProfile
            );
            verifiedNickname = profile.nickname;
            verifiedAvatar = profile.avatar;
          }

          const cleanContent = sanitizeContent(content || '');

          const message: HubMessage = {
            id: crypto.randomUUID(),
            roomId,
            senderId: verifiedUserId,
            senderNickname: verifiedNickname,
            senderAvatar: verifiedAvatar,
            senderType: isGuestCaller ? 'guest' : 'registered',
            content: cleanContent,
            rawContent: content,
            mediaUrl,
            mediaType,
            linkPreview,
            clientNonce,
            timestamp: new Date().toISOString(),
            status: 'delivered',
          };

          // 5. Atomic Persistence-before-Broadcast
          let isInserted = true;
          if (baseSupabaseUrl && supabaseServiceKey) {
             const result = await databaseService.atomicMessage({
                id: message.id,
                roomId: roomId,
                senderUserId: isGuestCaller ? undefined : verifiedUserId,
                senderGuestId: isGuestCaller ? verifiedUserId : undefined,
                senderNickname: verifiedNickname,
                senderAvatar: verifiedAvatar,
                content: cleanContent,
                clientNonce: clientNonce,
                mediaUrl,
                mediaType,
                linkPreview
             }, supabaseClient);

             if (!result.success) {
               return jsonResponse({
                 success: false,
                 error: result.error || 'Database persistence failed.'
               }, 500);
             }

             isInserted = result.inserted;

             // Use the confirmed canonical message from DB
             if (result.message) {
               message.id = result.message.id;
               message.timestamp = result.message.timestamp;
               message.content = result.message.content;
               message.senderNickname = result.message.senderNickname;
               message.senderAvatar = result.message.senderAvatar;
             }
          } else if (!guestSecretInfo.isDevFallback) {
            return jsonResponse({
              success: false,
              error: 'Server configuration error: Database bindings missing in production.'
            }, 503);
          }

          const rtDiag: any = {
              platform: 'Cloudflare Worker',
              hasSupabaseUrl: !!env?.SUPABASE_URL,
              hasServiceRoleKey: !!env?.SUPABASE_SERVICE_ROLE_KEY,
              supabaseClientReady: !!supabaseClient,
              senderType: isGuestCaller ? 'guest' : 'registered'
          };

          // 6. Update Local Map & Broadcast (Only for newly inserted messages)
          if (isInserted) {
            if (!roomMessages.has(roomId)) {
              roomMessages.set(roomId, []);
            }
            const list = roomMessages.get(roomId)!;

            list.push(message);
            if (list.length > 500) {
              list.shift();
            }

            broadcastToRoom(roomId, 'new_message', message);

            const rtPromise = (async () => {
                if (!supabaseClient) return;
                try {
                    await databaseService.broadcastMessage(roomId, message as any, supabaseClient);
                } catch (e: any) {
                    console.warn(`[Worker] Supabase RT broadcast failed for room ${roomId}:`, e);
                }
            })();

            if (ctx?.waitUntil) {
                ctx.waitUntil(rtPromise);
            }
          }

          return jsonResponse({
            success: true,
            message,
            serverDiag: rtDiag
          });

        } catch (err: any) {
          return jsonResponse({ success: false, error: 'Failed to process message: ' + (err.message || 'Malformed body') }, 400);
        }
      }
    }

    // -------------------------------------------------------------------------
    // 3. ROOM PRESENCE: /api/chat/rooms/:roomId/presence
    // -------------------------------------------------------------------------
    const presenceMatch = url.pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/presence$/);
    if (presenceMatch) {
      const roomId = safeDecodeURIComponent(presenceMatch[1]);

      if (!roomPresence.has(roomId)) {
        roomPresence.set(roomId, new Map());
      }
      const membersMap = roomPresence.get(roomId)!;

      if (request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const { id, action, status, guestToken: bodyGuestToken } = body || {};

          // 1. Authenticate Request
          const authResult = await authenticateRequest(
            request,
            url,
            guestSecretInfo,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
            supabaseClient,
            env,
            bodyGuestToken
          );

          if ('errorResponse' in authResult) {
            return authResult.errorResponse;
          }

          if (isAdultRoom(roomId) && !isAuthorizedForAdultRoom(authResult)) {
            return jsonResponse({
              success: false,
              error: 'Forbidden: Age declaration or verification required for adult room operations.',
            }, 403);
          }

          // 2. Reject mismatched client ID
          if (id && id !== authResult.verifiedUserId) {
            return jsonResponse({
              success: false,
              error: 'Forbidden: Identity mismatch in presence update.',
            }, 403);
          }

          // 3. Handle leave / offline (remove only authenticated caller)
          if (action === 'leave' || status === 'offline') {
            membersMap.delete(authResult.verifiedUserId);
            const currentMembers = Array.from(membersMap.values());
            broadcastToRoom(roomId, 'presence_update', currentMembers);
            // Broadcast to other worker instances via Supabase
            await databaseService.broadcastMessage(roomId, {
              id: 'presence_sync',
              roomId,
              content: JSON.stringify(currentMembers),
              senderNickname: 'system',
              senderAvatar: '⚡',
              timestamp: new Date().toISOString()
            } as any);
            return jsonResponse({ success: true, members: currentMembers });
          }

          // 4. Derive Authoritative Identity
          let verifiedNickname: string;
          let verifiedAvatar: string;
          let verifiedGender: string | undefined;
          let verifiedCountry: string | undefined;
          let verifiedShowCountry = true;

          if (authResult.isGuestCaller && authResult.guestSession) {
            verifiedNickname = authResult.guestSession.nickname || 'Guest';
            verifiedAvatar = authResult.guestSession.avatar || '⚡';
            verifiedGender = normalizeVerifiedGender(authResult.guestSession.gender);
            verifiedCountry = normalizeCountryCode(authResult.guestSession.country);
          } else {
            const profile = await fetchMemberProfile(
              authResult.verifiedUserId,
              {
                supabaseUrl: baseSupabaseUrl,
                supabaseServiceKey,
              },
              authResult.cachedMemberProfile
            );
            verifiedNickname = profile.nickname;
            verifiedAvatar = profile.avatar;
            verifiedGender = authResult.memberGender; // Authoritative Supabase user_metadata gender; undefined if unavailable (never fabricated)
            verifiedShowCountry = authResult.memberShowCountry !== false;
            verifiedCountry = verifiedShowCountry
              ? normalizeCountryCode(authResult.memberCountry)
              : undefined;
          }

          membersMap.set(authResult.verifiedUserId, {
            id: authResult.verifiedUserId,
            nickname: verifiedNickname,
            avatar: verifiedAvatar,
            isGuest: authResult.isGuestCaller,
            gender: verifiedGender,
            ...(verifiedCountry ? { country: verifiedCountry } : {}),
            ...(verifiedShowCountry === false ? { showCountry: false } : {}),
            lastSeen: Date.now(),
          });

          // 5. Clean up stale members > 45s
          const now = Date.now();
          for (const [mid, m] of membersMap.entries()) {
            if (now - m.lastSeen > 45000) {
              membersMap.delete(mid);
            }
          }

          const currentMembers = Array.from(membersMap.values());
          broadcastToRoom(roomId, 'presence_update', currentMembers);

          return jsonResponse({ success: true, members: currentMembers });
        } catch (err: any) {
          return jsonResponse({ success: false, error: err.message || 'Presence update failed' }, 500);
        }
      }

      if (request.method === 'GET') {
        if (isAdultRoom(roomId)) {
          const guestTokenParam = url.searchParams.get('guestToken') || request.headers.get('x-guest-token');
          const authResult = await authenticateRequest(
            request,
            url,
            guestSecretInfo,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
            supabaseClient,
            env,
            guestTokenParam || undefined
          );

          if ('errorResponse' in authResult) {
            return authResult.errorResponse;
          }

          if (!isAuthorizedForAdultRoom(authResult)) {
            return jsonResponse({
              success: false,
              error: 'Forbidden: Age declaration or verification required for adult room operations.',
            }, 403);
          }
        }

        const now = Date.now();
        const active = Array.from(membersMap.values()).filter((m) => now - m.lastSeen <= 45000);
        return jsonResponse({ success: true, members: active });
      }
    }

    // -------------------------------------------------------------------------
    // 4. ROOM TYPING: /api/chat/rooms/:roomId/typing
    // -------------------------------------------------------------------------
    const typingMatch = url.pathname.match(/^\/api\/chat\/rooms\/([^/]+)\/typing$/);
    if (typingMatch && request.method === 'POST') {
      const roomId = safeDecodeURIComponent(typingMatch[1]);
      try {
        const body: any = await request.json().catch(() => ({}));
        const { memberId, isTyping, guestToken: bodyGuestToken } = body || {};

        // 1. Authenticate Request
        const authResult = await authenticateRequest(
          request,
          url,
          guestSecretInfo,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
          supabaseClient,
          env,
          bodyGuestToken
        );

        if ('errorResponse' in authResult) {
          return authResult.errorResponse;
        }

        if (isAdultRoom(roomId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Age declaration or verification required for adult room operations.',
          }, 403);
        }

        // 2. Reject mismatched member ID
        if (memberId && memberId !== authResult.verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Identity mismatch in typing update.',
          }, 403);
        }

        // 3. Derive Authoritative Nickname
        let verifiedNickname: string;
        if (authResult.isGuestCaller && authResult.guestSession) {
          verifiedNickname = authResult.guestSession.nickname || 'Guest';
        } else {
          const profile = await fetchMemberProfile(
            authResult.verifiedUserId,
            {
              supabaseUrl: baseSupabaseUrl,
              supabaseServiceKey,
            },
            authResult.cachedMemberProfile
          );
          verifiedNickname = profile.nickname;
        }

        if (!roomTyping.has(roomId)) {
          roomTyping.set(roomId, new Map());
        }
        const typersMap = roomTyping.get(roomId)!;

        if (isTyping) {
          typersMap.set(authResult.verifiedUserId, { nickname: verifiedNickname, expiresAt: Date.now() + 3000 });
        } else {
          typersMap.delete(authResult.verifiedUserId);
        }

        const now = Date.now();
        for (const [tid, t] of typersMap.entries()) {
          if (now > t.expiresAt) typersMap.delete(tid);
        }

        const activeTypers = Array.from(typersMap.values()).map((t) => t.nickname);
        broadcastToRoom(roomId, 'typing_update', { typers: activeTypers });

        return jsonResponse({ success: true });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err.message || 'Typing update failed' }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 5. DIRECT 1-ON-1 CONVERSATION ENDPOINTS
    // -------------------------------------------------------------------------

    // GET /api/chat/conversations/list: Server-backed conversation discovery
    if (url.pathname === '/api/chat/conversations/list' && request.method === 'GET') {
      const userIdParam = url.searchParams.get('userId');
      const guestTokenParam = url.searchParams.get('guestToken') || request.headers.get('x-guest-token');
      const authHeader = request.headers.get('Authorization');
      const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

      const guestToken = guestTokenParam || (bearerToken && bearerToken.startsWith('vx_gst_') ? bearerToken : null);
      const memberJwt = !guestToken && bearerToken && !bearerToken.startsWith('vx_gst_') ? bearerToken : null;

      let verifiedUserId: string | null = null;
      if (guestToken) {
        const authCheck = await verifyGuestToken(guestToken, guestSecretInfo, { supabaseUrl: baseSupabaseUrl, supabaseServiceKey });
        if (authCheck.valid && authCheck.session) {
          verifiedUserId = authCheck.session.id;
        }
      } else if (memberJwt) {
        if (baseSupabaseUrl) {
          try {
            const userRes = await fetch(`${baseSupabaseUrl}/auth/v1/user`, {
              headers: { 'apikey': supabaseAnonKey || supabaseServiceKey, 'Authorization': `Bearer ${memberJwt}` },
            });
            if (userRes.ok) {
              const u = (await userRes.json()) as { id?: string };
              if (u?.id) verifiedUserId = u.id;
            }
          } catch {}
        }
        if (!verifiedUserId && guestSecretInfo.isDevFallback) {
          try {
            const parts = memberJwt.split('.');
            if (parts.length === 3) {
              const p = JSON.parse(fromBase64Url(parts[1]));
              verifiedUserId = p.sub || p.id;
            }
          } catch {}
        }
      }

      if (!verifiedUserId) {
        return jsonResponse({ success: false, error: 'Unauthorized: Authentication required to list conversations.' }, 401);
      }

      const userId = userIdParam || verifiedUserId;
      if (userId !== verifiedUserId) {
        return jsonResponse({ success: false, error: 'Unauthorized: Cannot list conversations for another user.' }, 403);
      }
      
      if (baseSupabaseUrl && supabaseServiceKey) {
        try {
          const isGuestCaller = Boolean(guestToken);
          const participantFilter = isGuestCaller
            ? `guest_id=eq.${encodeURIComponent(userId)}`
            : `user_id=eq.${encodeURIComponent(userId)}`;
          const convListRestUrl = `${baseSupabaseUrl}/rest/v1/conversation_participants?${participantFilter}&select=conversation_id`;
          const res = await fetch(convListRestUrl, {
            headers: {
              'apikey': supabaseServiceKey,
              'Authorization': `Bearer ${supabaseServiceKey}`,
            },
          });

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            if (isGuestCaller && isMissingColumnError(res.status, errText, 'guest_id')) {
              return jsonResponse({ success: true, conversations: [], conversationDetails: [] });
            }
            console.error(`[Worker] Supabase conv list failed HTTP ${res.status}`);
            return jsonResponse(
              { success: false, error: `Database error listing conversations (HTTP ${res.status}).` },
              500
            );
          }

          const data = await res.json().catch(() => null as any);
          if (!Array.isArray(data)) {
            return jsonResponse({ success: false, error: 'Database error parsing conversation list.' }, 500);
          }

          const userConvs = Array.from(
            new Set(data.map((p: any) => p?.conversation_id).filter((id): id is string => typeof id === 'string' && id.length > 0))
          );

          if (userConvs.length === 0) {
            return jsonResponse({ success: true, conversations: [], conversationDetails: [] });
          }

          // Enrich conversationDetails cleanly (best-effort metadata + latest message)
          const encodedConvIds = userConvs.map((id) => encodeURIComponent(id)).join(',');
          const serviceHeaders = {
            'apikey': supabaseServiceKey,
            'Authorization': `Bearer ${supabaseServiceKey}`,
          };

          const partnerByConv = new Map<string, { id: string; isGuest: boolean }>();
          try {
            let allPartsRes = await fetch(
              `${baseSupabaseUrl}/rest/v1/conversation_participants?conversation_id=in.(${encodedConvIds})&select=conversation_id,user_id,guest_id`,
              { headers: serviceHeaders }
            );
            if (!allPartsRes.ok) {
              const errText = await allPartsRes.text().catch(() => '');
              if (isMissingColumnError(allPartsRes.status, errText, 'guest_id')) {
                allPartsRes = await fetch(
                  `${baseSupabaseUrl}/rest/v1/conversation_participants?conversation_id=in.(${encodedConvIds})&select=conversation_id,user_id`,
                  { headers: serviceHeaders }
                );
              }
            }
            if (allPartsRes.ok) {
              const partRows = await allPartsRes.json().catch(() => []);
              if (Array.isArray(partRows)) {
                for (const row of partRows) {
                  if (!row?.conversation_id) continue;
                  const regId = typeof row.user_id === 'string' ? row.user_id.trim() : '';
                  const gstId = typeof row.guest_id === 'string' ? row.guest_id.trim() : '';
                  if (regId && regId !== userId) {
                    partnerByConv.set(row.conversation_id, { id: regId, isGuest: false });
                  } else if (gstId && gstId !== userId) {
                    partnerByConv.set(row.conversation_id, { id: gstId, isGuest: true });
                  }
                }
              }
            }
          } catch {
            // non-fatal enrichment failure
          }

          const regPartnerIds = Array.from(
            new Set(Array.from(partnerByConv.values()).filter((p) => !p.isGuest).map((p) => p.id))
          );
          const guestPartnerIds = Array.from(
            new Set(Array.from(partnerByConv.values()).filter((p) => p.isGuest).map((p) => p.id))
          );

          const profileMap = new Map<string, { nickname?: string; avatar_url?: string }>();
          if (regPartnerIds.length > 0) {
            try {
              const encodedPartnerIds = regPartnerIds.map((id) => encodeURIComponent(id)).join(',');
              const profRes = await fetch(
                `${baseSupabaseUrl}/rest/v1/profiles?id=in.(${encodedPartnerIds})&select=id,nickname,avatar_url`,
                { headers: serviceHeaders }
              );
              if (profRes.ok) {
                const profRows = await profRes.json().catch(() => []);
                if (Array.isArray(profRows)) {
                  for (const p of profRows) {
                    if (p?.id) profileMap.set(p.id, p);
                  }
                }
              }
            } catch {
              // ignore
            }
          }

          const guestProfileMap = new Map<string, { nickname?: string; avatar?: string }>();
          if (guestPartnerIds.length > 0) {
            try {
              const encodedGuestIds = guestPartnerIds.map((id) => encodeURIComponent(id)).join(',');
              const gstRes = await fetch(
                `${baseSupabaseUrl}/rest/v1/guest_sessions?id=in.(${encodedGuestIds})&select=id,nickname,avatar`,
                { headers: serviceHeaders }
              );
              if (gstRes.ok) {
                const gstRows = await gstRes.json().catch(() => []);
                if (Array.isArray(gstRows)) {
                  for (const g of gstRows) {
                    if (g?.id) guestProfileMap.set(g.id, g);
                  }
                }
              }
            } catch {
              // ignore
            }
          }

          const latestMsgByConv = new Map<string, any>();
          try {
            const msgRes = await fetch(
              `${baseSupabaseUrl}/rest/v1/messages?conversation_id=in.(${encodedConvIds})&order=created_at.desc&select=id,conversation_id,sender_user_id,sender_guest_id,sender_nickname,sender_avatar,content,media_type,is_system,link_preview,created_at`,
              { headers: serviceHeaders }
            );
            if (msgRes.ok) {
              const msgRows = await msgRes.json().catch(() => []);
              if (Array.isArray(msgRows)) {
                for (const m of msgRows) {
                  if (m?.conversation_id && !latestMsgByConv.has(m.conversation_id)) {
                    latestMsgByConv.set(m.conversation_id, m);
                  }
                }
              }
            }
          } catch {
            // ignore
          }

          const conversationDetails = userConvs.map((cId) => {
            const partner = partnerByConv.get(cId);
            const partnerId = partner?.id || '';
            const prof = partner && !partner.isGuest ? profileMap.get(partner.id) : undefined;
            const gst = partner && partner.isGuest ? guestProfileMap.get(partner.id) : undefined;
            const latest = latestMsgByConv.get(cId);
            const latestSenderId = latest?.sender_user_id || latest?.sender_guest_id || '';
            const lastMessage =
              latest?.is_system && latest?.link_preview?.callActivity
                ? formatCallHistoryText(latest.link_preview.callActivity, userId, 'en')
                : (latest?.content || (latest?.media_type ? `[${latest.media_type}]` : ''));
            const lastMessageTimestamp = latest?.created_at || new Date(0).toISOString();

            return {
              id: cId,
              partnerId,
              partnerNickname:
                prof?.nickname ||
                gst?.nickname ||
                (latestSenderId && latestSenderId === partnerId ? latest?.sender_nickname : undefined) ||
                (partnerId ? `User ${partnerId.slice(0, 6)}` : 'Direct Chat'),
              partnerAvatar:
                prof?.avatar_url ||
                gst?.avatar ||
                (latestSenderId && latestSenderId === partnerId ? latest?.sender_avatar : undefined) ||
                '👤',
              partnerIsGuest: partner?.isGuest,
              lastMessage,
              lastMessageTimestamp,
              unreadCount: 0,
            };
          });

          conversationDetails.sort(
            (a, b) => new Date(b.lastMessageTimestamp).getTime() - new Date(a.lastMessageTimestamp).getTime()
          );

          return jsonResponse({
            success: true,
            conversations: conversationDetails.map((d) => d.id),
            conversationDetails,
          });
        } catch (e) {
          console.error('Supabase conv list error:', e);
          return jsonResponse({ success: false, error: 'Database error' }, 500);
        }
      }

      // In production / staging, fail closed if database bindings are missing
      if (!guestSecretInfo.isDevFallback) {
        return jsonResponse({
          success: false,
          error: 'Server configuration error: Database bindings missing in production.',
        }, 503);
      }

      // Fallback for local development testing mode only
      const userConvs: string[] = [];
      for (const convId of conversationMessages.keys()) {
        if (convId.includes(userId)) {
          userConvs.push(convId);
        }
      }
      return jsonResponse({ success: true, conversations: userConvs });
    }

    // POST /api/chat/conversations: Initialize or get conversation ID
    if (url.pathname === '/api/chat/conversations' && request.method === 'POST') {
      try {
        const guestTokenParam = url.searchParams.get('guestToken') || request.headers.get('x-guest-token');
        const authHeader = request.headers.get('Authorization');
        const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
        const guestToken = guestTokenParam || (bearerToken && bearerToken.startsWith('vx_gst_') ? bearerToken : null);
        const memberJwt = !guestToken && bearerToken && !bearerToken.startsWith('vx_gst_') ? bearerToken : null;

        let verifiedUserId: string | null = null;
        let callerType: 'registered' | 'guest' | null = null;
        if (guestToken) {
          const authCheck = await verifyGuestToken(guestToken, guestSecretInfo, { supabaseUrl: baseSupabaseUrl, supabaseServiceKey });
          if (authCheck.valid && authCheck.session) {
            verifiedUserId = authCheck.session.id;
            callerType = 'guest';
          }
        } else if (memberJwt) {
          if (baseSupabaseUrl) {
            try {
              const userRes = await fetch(`${baseSupabaseUrl}/auth/v1/user`, {
                headers: { 'apikey': supabaseAnonKey || supabaseServiceKey, 'Authorization': `Bearer ${memberJwt}` },
              });
              if (userRes.ok) {
                const u = (await userRes.json()) as { id?: string };
                if (u?.id) {
                  verifiedUserId = u.id;
                  callerType = 'registered';
                }
              }
            } catch {}
          }
          if (!verifiedUserId && guestSecretInfo.isDevFallback) {
            try {
              const parts = memberJwt.split('.');
              if (parts.length === 3) {
                const p = JSON.parse(fromBase64Url(parts[1]));
                verifiedUserId = p.sub || p.id;
                if (verifiedUserId) {
                  callerType = 'registered';
                }
              }
            } catch {}
          }
        }

        if (!verifiedUserId || !callerType) {
          return jsonResponse({ success: false, error: 'Unauthorized: Authentication required.' }, 401);
        }

        const convCreateStandingBlock = await enforceActiveAccountStanding(
          verifiedUserId,
          callerType === 'guest',
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
          'direct_messages'
        );
        if (convCreateStandingBlock) return convCreateStandingBlock;

        const body: any = await request.json().catch(() => ({}));
        const { userId: bodyUserId, partnerId } = body || {};
        const userId = bodyUserId || verifiedUserId;

        if (userId !== verifiedUserId) {
          return jsonResponse({ success: false, error: 'Unauthorized: User ID mismatch.' }, 403);
        }
        if (!partnerId || typeof partnerId !== 'string') {
          return jsonResponse({ success: false, error: 'Partner ID is required.' }, 400);
        }

        let dbConvId: string = '';
        let convId: string = '';

        if (baseSupabaseUrl && supabaseServiceKey) {
          try {
            // Authoritative partner identity classification from database
            let resolvedPartnerType: 'registered' | 'guest' | null = null;
            let resolvedPartnerId: string = partnerId;

            // 1. Check if partnerId exists in public.guest_sessions
            const checkGuestRes = await fetch(
              `${baseSupabaseUrl}/rest/v1/guest_sessions?id=eq.${encodeURIComponent(partnerId)}&select=id,is_revoked,expires_at`,
              {
                headers: {
                  'apikey': supabaseServiceKey,
                  'Authorization': `Bearer ${supabaseServiceKey}`,
                },
              }
            );

            if (!checkGuestRes.ok) {
              const errText = await checkGuestRes.text().catch(() => '');
              console.error(`[Worker] Partner guest check failed HTTP ${checkGuestRes.status}:`, errText);
              return jsonResponse({ success: false, error: `Database error verifying partner identity (HTTP ${checkGuestRes.status}).` }, 500);
            }

            const guestRows: any = await checkGuestRes.json().catch(() => []);
            if (Array.isArray(guestRows) && guestRows.length > 0) {
              const guestRow = guestRows[0];
              if (guestRow.is_revoked) {
                return jsonResponse({ success: false, error: 'Partner guest session has been revoked.' }, 400);
              }
              const dbExpiresAt = guestRow.expires_at ? new Date(guestRow.expires_at).getTime() : NaN;
              if (!Number.isFinite(dbExpiresAt) || Date.now() >= dbExpiresAt) {
                return jsonResponse({ success: false, error: 'Partner guest session has expired.' }, 400);
              }
              resolvedPartnerType = 'guest';
              resolvedPartnerId = guestRow.id;
            } else {
              // 2. Not found in guest_sessions -> Check public.profiles
              const checkProfileRes = await fetch(
                `${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(partnerId)}&select=id`,
                {
                  headers: {
                    'apikey': supabaseServiceKey,
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                  },
                }
              );

              if (!checkProfileRes.ok) {
                const errText = await checkProfileRes.text().catch(() => '');
                console.error(`[Worker] Partner profile check failed HTTP ${checkProfileRes.status}:`, errText);
                return jsonResponse({ success: false, error: `Database error verifying partner profile (HTTP ${checkProfileRes.status}).` }, 500);
              }

              const profileRows: any = await checkProfileRes.json().catch(() => []);
              if (Array.isArray(profileRows) && profileRows.length > 0) {
                resolvedPartnerType = 'registered';
                resolvedPartnerId = profileRows[0].id;
              }
            }

            if (!resolvedPartnerType) {
              return jsonResponse({ success: false, error: 'Partner identity could not be verified or user does not exist.' }, 400);
            }

            dbConvId = await databaseService.getDeterministicConvId(verifiedUserId, resolvedPartnerId);
            convId = `conv_${[verifiedUserId, resolvedPartnerId].sort().join('_')}`;

            // Create or upsert conversation row
            const convRes = await fetch(`${baseSupabaseUrl}/rest/v1/conversations`, {
              method: 'POST',
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
                'Content-Type': 'application/json',
                'Prefer': 'resolution=ignore-duplicates'
              },
              body: JSON.stringify({ id: dbConvId })
            });

            if (!convRes.ok) {
              const errText = await convRes.text().catch(() => '');
              console.error(`[Worker] Conversation creation failed HTTP ${convRes.status}:`, errText);
              return jsonResponse({ success: false, error: `Database error creating conversation (HTTP ${convRes.status}).` }, 500);
            }

            const participants: Array<{ id: string; type: 'registered' | 'guest' }> = [
              { id: verifiedUserId, type: callerType },
              { id: resolvedPartnerId, type: resolvedPartnerType },
            ];

            for (const p of participants) {
              const payload: any = { conversation_id: dbConvId };
              if (p.type === 'guest') {
                payload.guest_id = p.id;
              } else {
                payload.user_id = p.id;
              }

              const filter = p.type === 'guest'
                ? `conversation_id=eq.${encodeURIComponent(dbConvId)}&guest_id=eq.${encodeURIComponent(p.id)}`
                : `conversation_id=eq.${encodeURIComponent(dbConvId)}&user_id=eq.${encodeURIComponent(p.id)}`;

              const checkRes = await fetch(
                `${baseSupabaseUrl}/rest/v1/conversation_participants?${filter}&select=id`,
                {
                  headers: {
                    'apikey': supabaseServiceKey,
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                  },
                }
              );

              if (!checkRes.ok) {
                const errText = await checkRes.text().catch(() => '');
                if (p.type === 'guest' && isMissingColumnError(checkRes.status, errText, 'guest_id')) {
                  return jsonResponse({
                    success: false,
                    error: 'Guest direct messaging persistence requires database guest_id column support.',
                  }, 501);
                }
                console.error(`[Worker] Participant check failed HTTP ${checkRes.status}:`, errText);
                return jsonResponse({ success: false, error: `Database error verifying conversation participant (HTTP ${checkRes.status}).` }, 500);
              }

              const existingRows: any = await checkRes.json().catch(() => []);
              const exists = Array.isArray(existingRows) && existingRows.length > 0;

              if (!exists) {
                const insertRes = await fetch(`${baseSupabaseUrl}/rest/v1/conversation_participants`, {
                  method: 'POST',
                  headers: {
                    'apikey': supabaseServiceKey,
                    'Authorization': `Bearer ${supabaseServiceKey}`,
                    'Content-Type': 'application/json',
                    'Prefer': 'resolution=ignore-duplicates',
                  },
                  body: JSON.stringify(payload)
                });

                if (!insertRes.ok) {
                  // Concurrent insert race condition handling: re-verify if participant row was persisted concurrently
                  let recheckRes = await fetch(
                    `${baseSupabaseUrl}/rest/v1/conversation_participants?${filter}&select=conversation_id,user_id,guest_id`,
                    {
                      headers: {
                        'apikey': supabaseServiceKey,
                        'Authorization': `Bearer ${supabaseServiceKey}`,
                      },
                    }
                  );

                  if (!recheckRes.ok && p.type === 'registered') {
                    const reErrText = await recheckRes.text().catch(() => '');
                    if (isMissingColumnError(recheckRes.status, reErrText, 'guest_id')) {
                      recheckRes = await fetch(
                        `${baseSupabaseUrl}/rest/v1/conversation_participants?${filter}&select=conversation_id,user_id`,
                        {
                          headers: {
                            'apikey': supabaseServiceKey,
                            'Authorization': `Bearer ${supabaseServiceKey}`,
                          },
                        }
                      );
                    }
                  }

                  let recheckExists = false;
                  if (recheckRes.ok) {
                    try {
                      const recheckRows: any = await recheckRes.json();
                      if (Array.isArray(recheckRows)) {
                        recheckExists = recheckRows.some((row: any) => {
                          if (!row || typeof row !== 'object') return false;
                          const matchesConv = row.conversation_id === dbConvId;
                          const matchesId = p.type === 'guest'
                            ? row.guest_id === p.id
                            : row.user_id === p.id;
                          return matchesConv && matchesId;
                        });
                      }
                    } catch {
                      recheckExists = false;
                    }
                  }

                  if (!recheckExists) {
                    const errText = await insertRes.text().catch(() => '');
                    console.error(`[Worker] Participant insertion failed HTTP ${insertRes.status}:`, errText);
                    return jsonResponse({ success: false, error: `Database error adding participant (HTTP ${insertRes.status}).` }, 500);
                  }
                }
              }
            }
          } catch (e: any) {
            console.error('[Worker] Error initializing conversation in DB:', e);
            return jsonResponse({ success: false, error: 'Database error initializing conversation' }, 500);
          }
        } else if (!guestSecretInfo.isDevFallback) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing in production.',
          }, 503);
        } else {
          dbConvId = await databaseService.getDeterministicConvId(verifiedUserId, partnerId);
          convId = `conv_${[verifiedUserId, partnerId].sort().join('_')}`;
        }

        if (!conversationMessages.has(convId)) {
          conversationMessages.set(convId, []);
        }
        if (!conversationMessages.has(dbConvId)) {
          conversationMessages.set(dbConvId, []);
        }

        return jsonResponse({ success: true, conversationId: dbConvId, slug: convId });
      } catch {
        return jsonResponse({ success: false, error: 'Malformed conversation request' }, 400);
      }
    }

async function authorizeConversationAccess(
  convIdParam: string,
  verifiedUserId: string,
  isGuestCaller: boolean,
  dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string },
  guestSecretInfo: { isDevFallback: boolean }
): Promise<
  | { authorized: true; dbConvId: string; convSlug: string; recipientId: string }
  | { authorized: false; errorResponse: Response }
> {
  const uuidFullRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let requestedSlugRecipientId: string | null = null;
  let convSlug: string = '';
  let dbConvId: string = '';

  if (convIdParam.startsWith('conv_')) {
    const idWithoutPrefix = convIdParam.slice('conv_'.length);
    const parts = idWithoutPrefix.split('_');

    if (parts.length !== 2) {
      return {
        authorized: false,
        errorResponse: jsonResponse({ success: false, error: 'Invalid conversation slug format.' }, 400),
      };
    }

    const [id1, id2] = parts;
    if (!uuidFullRegex.test(id1) || !uuidFullRegex.test(id2)) {
      return {
        authorized: false,
        errorResponse: jsonResponse({ success: false, error: 'Invalid participant identifier in conversation slug.' }, 400),
      };
    }

    if (id1 === id2) {
      return {
        authorized: false,
        errorResponse: jsonResponse({ success: false, error: 'Invalid conversation slug: Duplicate participant identifiers.' }, 400),
      };
    }

    if (id1 !== verifiedUserId && id2 !== verifiedUserId) {
      return {
        authorized: false,
        errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Authenticated caller is not a participant in this conversation slug.' }, 403),
      };
    }

    requestedSlugRecipientId = id1 === verifiedUserId ? id2 : id1;
    convSlug = `conv_${[id1, id2].sort().join('_')}`;
    dbConvId = await databaseService.getDeterministicConvId(verifiedUserId, requestedSlugRecipientId);
  } else if (uuidFullRegex.test(convIdParam)) {
    dbConvId = convIdParam;
  } else {
    return {
      authorized: false,
      errorResponse: jsonResponse({ success: false, error: 'Invalid conversation identifier format.' }, 400),
    };
  }

  // Database verification (Strictly Read-Only)
  if (dbEnv.supabaseUrl && dbEnv.supabaseServiceKey) {
    try {
      const partsUrl = `${dbEnv.supabaseUrl}/rest/v1/conversation_participants?conversation_id=eq.${encodeURIComponent(dbConvId)}&select=user_id,guest_id`;
      let partsRes = await fetch(partsUrl, {
        headers: {
          'apikey': dbEnv.supabaseServiceKey,
          'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
        },
      });

      if (!partsRes.ok) {
        const errText = await partsRes.text().catch(() => '');
        if (isMissingColumnError(partsRes.status, errText, 'guest_id')) {
          partsRes = await fetch(
            `${dbEnv.supabaseUrl}/rest/v1/conversation_participants?conversation_id=eq.${encodeURIComponent(dbConvId)}&select=user_id`,
            {
              headers: {
                'apikey': dbEnv.supabaseServiceKey,
                'Authorization': `Bearer ${dbEnv.supabaseServiceKey}`,
              },
            }
          );
        } else {
          console.error(`[Worker] Participant lookup HTTP error ${partsRes.status}`);
          return {
            authorized: false,
            errorResponse: jsonResponse({ success: false, error: `Database error verifying membership (HTTP ${partsRes.status}).` }, 500),
          };
        }
      }

      if (!partsRes.ok) {
        console.error(`[Worker] Participant lookup HTTP error ${partsRes.status}`);
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: `Database error verifying membership (HTTP ${partsRes.status}).` }, 500),
        };
      }

      let rows: any;
      try {
        rows = await partsRes.json();
      } catch (err) {
        console.error('[Worker] Participant JSON parse error:', err);
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Database error parsing participant records.' }, 500),
        };
      }

      if (!Array.isArray(rows)) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Invalid participant data format.' }, 403),
        };
      }

      if (rows.length !== 2) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Conversation must have exactly two participant records.' }, 403),
        };
      }

      const verifiedParticipantIds: string[] = [];
      let callerFound = false;

      for (const row of rows) {
        if (!row || typeof row !== 'object') {
          return {
            authorized: false,
            errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Invalid participant record format.' }, 403),
          };
        }

        const hasUserId = typeof row.user_id === 'string' && row.user_id.trim().length > 0;
        const hasGuestId = typeof row.guest_id === 'string' && row.guest_id.trim().length > 0;

        // Reject rows where both columns are populated or both columns are null/invalid
        if ((hasUserId && hasGuestId) || (!hasUserId && !hasGuestId)) {
          return {
            authorized: false,
            errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Participant record must have exactly one identity column populated.' }, 403),
          };
        }

        const identityId = hasUserId ? row.user_id.trim() : row.guest_id.trim();
        if (!uuidFullRegex.test(identityId)) {
          return {
            authorized: false,
            errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Invalid identity identifier in participant record.' }, 403),
          };
        }

        // Require authenticated caller to match the correct identity column
        if (identityId === verifiedUserId) {
          if (isGuestCaller && !hasGuestId) {
            return {
              authorized: false,
              errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Guest caller identity mismatch with user_id column.' }, 403),
            };
          }
          if (!isGuestCaller && !hasUserId) {
            return {
              authorized: false,
              errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Registered caller identity mismatch with guest_id column.' }, 403),
            };
          }
          callerFound = true;
        }

        verifiedParticipantIds.push(identityId);
      }

      if (!callerFound) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Authenticated caller is not a participant in this conversation.' }, 403),
        };
      }

      // Reject duplicate participant identities
      const uniqueIds = Array.from(new Set(verifiedParticipantIds));
      if (uniqueIds.length !== 2) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Conversation participant identities must be distinct.' }, 403),
        };
      }

      // Derive actual recipient from database records
      const dbRecipientId = verifiedParticipantIds.find((id) => id !== verifiedUserId);
      if (!dbRecipientId) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Recipient participant not found in conversation.' }, 403),
        };
      }

      // If a slug was requested, the slug's recipient must match the DB's recipient
      if (requestedSlugRecipientId && requestedSlugRecipientId !== dbRecipientId) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Conversation slug does not match database participants.' }, 403),
        };
      }

      // Verify the dbConvId matches the deterministic UUID for (verifiedUserId, dbRecipientId)
      const expectedDbConvId = await databaseService.getDeterministicConvId(verifiedUserId, dbRecipientId);
      if (dbConvId !== expectedDbConvId) {
        return {
          authorized: false,
          errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Conversation UUID mismatch.' }, 403),
        };
      }

      const canonicalSlug = `conv_${[verifiedUserId, dbRecipientId].sort().join('_')}`;
      return { authorized: true, dbConvId, convSlug: canonicalSlug, recipientId: dbRecipientId };
    } catch (err) {
      console.error('[Worker] DB authorization exception:', err);
      return {
        authorized: false,
        errorResponse: jsonResponse({ success: false, error: 'Database authorization error.' }, 500),
      };
    }
  } else if (!guestSecretInfo.isDevFallback) {
    return {
      authorized: false,
      errorResponse: jsonResponse({ success: false, error: 'Server configuration error: Database bindings missing in production.' }, 503),
    };
  } else {
    // Local development fallback
    const recipientId = requestedSlugRecipientId || 'dev_partner';
    if (convSlug && (convSlug.includes(verifiedUserId) || dbConvId.includes(verifiedUserId))) {
      return { authorized: true, dbConvId, convSlug, recipientId };
    }
    return {
      authorized: false,
      errorResponse: jsonResponse({ success: false, error: 'Unauthorized: Not a member of this conversation.' }, 403),
    };
  }
}

    // GET /api/chat/conversations/:id/events: SSE Stream for conversation
    const convEventsMatch = url.pathname.match(/^\/api\/chat\/conversations\/([^/]+)\/events\/?$/);
    if (convEventsMatch && request.method === 'GET') {
      const convIdParam = decodeURIComponent(convEventsMatch[1]);

      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );

      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      const verifiedUserId = authResult.verifiedUserId;
      const isGuestCaller = authResult.isGuestCaller;

      const authAccess = await authorizeConversationAccess(
        convIdParam,
        verifiedUserId,
        isGuestCaller,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        guestSecretInfo
      );

      if (!authAccess.authorized) {
        return authAccess.errorResponse;
      }

      const { dbConvId, convSlug } = authAccess;
      const convId = convSlug || convIdParam;

      let intervalId: any = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (!conversationStreams.has(convId)) {
            conversationStreams.set(convId, new Set());
          }
          conversationStreams.get(convId)!.add(controller);

          if (dbConvId && dbConvId !== convId) {
            if (!conversationStreams.has(dbConvId)) {
              conversationStreams.set(dbConvId, new Set());
            }
            conversationStreams.get(dbConvId)!.add(controller);
          }

          const encoder = new TextEncoder();
          try {
            controller.enqueue(encoder.encode(`event: connected\ndata: {"status":"connected","convId":"${convId}"}\n\n`));
          } catch {
            if (intervalId) clearInterval(intervalId);
            conversationStreams.get(convId)?.delete(controller);
            if (dbConvId) conversationStreams.get(dbConvId)?.delete(controller);
          }

          intervalId = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
            } catch {
              if (intervalId) clearInterval(intervalId);
              if (streamController) {
                conversationStreams.get(convId)?.delete(streamController);
                if (dbConvId) conversationStreams.get(dbConvId)?.delete(streamController);
              }
            }
          }, 15000);
        },
        cancel() {
          if (intervalId) clearInterval(intervalId);
          if (streamController) {
            const controllers = conversationStreams.get(convId);
            if (controllers) {
              controllers.delete(streamController);
              if (controllers.size === 0) conversationStreams.delete(convId);
            }
            if (dbConvId) {
              const dbControllers = conversationStreams.get(dbConvId);
              if (dbControllers) {
                dbControllers.delete(streamController);
                if (dbControllers.size === 0) conversationStreams.delete(dbConvId);
              }
            }
          }
        },
      });

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    }

    // /api/chat/conversations/:id/messages: History and Sending
    const convMessagesMatch = url.pathname.match(/^\/api\/chat\/conversations\/([^/]+)\/messages$/);
    if (convMessagesMatch) {
      const convId = decodeURIComponent(convMessagesMatch[1]);

      if (request.method === 'GET') {
        const guestTokenParam = url.searchParams.get('guestToken') || request.headers.get('x-guest-token');
        const authResult = await authenticateRequest(
          request,
          url,
          guestSecretInfo,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
          supabaseClient,
          env,
          guestTokenParam || undefined
        );

        if ('errorResponse' in authResult) {
          return authResult.errorResponse;
        }

        const { verifiedUserId, isGuestCaller } = authResult;
        const clientSuppliedUserId = url.searchParams.get('userId');

        if (clientSuppliedUserId && clientSuppliedUserId !== verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Client user ID does not match authenticated identity.',
          }, 403);
        }

        const authAccess = await authorizeConversationAccess(
          convId,
          verifiedUserId,
          isGuestCaller,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
          guestSecretInfo
        );

        if (!authAccess.authorized) {
          return authAccess.errorResponse;
        }

        const { dbConvId, convSlug } = authAccess;

        // Fetch history using server-side Supabase service-role key
        if (baseSupabaseUrl && supabaseServiceKey) {
          try {
            const convMessagesRestUrl = `${baseSupabaseUrl}/rest/v1/messages?conversation_id=eq.${encodeURIComponent(dbConvId)}&order=created_at.asc`;
            const headers: Record<string, string> = {
              'apikey': supabaseServiceKey,
              'Authorization': `Bearer ${supabaseServiceKey}`,
            };

            const res = await fetch(convMessagesRestUrl, { headers });
            if (!res.ok) {
              const errText = await res.text().catch(() => '');
              console.error(`[Worker] Supabase message history fetch failed HTTP ${res.status}:`, errText);
              return jsonResponse({ success: false, error: 'Database error fetching message history' }, 500);
            }

            let data: any;
            try {
              data = await res.json();
            } catch (jsonErr) {
              console.error('[Worker] JSON parse error fetching message history:', jsonErr);
              return jsonResponse({
                success: false,
                error: 'Database error parsing message history response.',
              }, 500);
            }

            if (!Array.isArray(data)) {
              console.error('[Worker] Message history response is not an array:', data);
              return jsonResponse({
                success: false,
                error: 'Database error fetching message history.',
              }, 500);
            }

            const rawMessages = data.map((m: any) => ({
              id: m.id,
              conversationId: convSlug || convId,
              senderId: m.is_system ? 'system' : (m.sender_user_id || m.sender_guest_id || 'anonymous'),
              senderNickname: m.is_system ? 'System' : m.sender_nickname,
              senderAvatar: m.is_system ? '🤖' : m.sender_avatar,
              senderType: m.is_system ? 'system' : (m.sender_user_id ? 'registered' : 'guest'),
              content: m.content,
              mediaUrl: m.media_url,
              mediaType: m.media_type,
              linkPreview: m.link_preview,
              clientNonce: m.client_nonce,
              timestamp: m.created_at,
              isSystem: Boolean(m.is_system),
              isDirect: true,
              status: 'delivered',
            }));
            const messages = await enrichMessagesWithLiveAvatars(rawMessages, data, {
              supabaseUrl: baseSupabaseUrl,
              supabaseServiceKey,
            });
            return jsonResponse({ success: true, messages });
          } catch (e) {
            console.error('Supabase DM fetch error:', e);
            return jsonResponse({ success: false, error: 'Database error' }, 500);
          }
        }

        // In production, fail closed if database bindings are missing
        if (!guestSecretInfo.isDevFallback) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing in production.',
          }, 503);
        }

        // In development / local testing fallback, return from in-memory store
        const localMessages = conversationMessages.get(convId) || (dbConvId !== convId ? conversationMessages.get(dbConvId) : null) || [];
        return jsonResponse({ success: true, messages: localMessages });
      }

      if (request.method === 'POST') {
        try {
          const body: any = await request.json().catch(() => ({}));
          const {
            senderId: clientSenderId,
            recipientId: clientRecipientId,
            content,
            mediaUrl,
            mediaType,
            linkPreview,
            clientNonce,
            guestToken: bodyGuestToken,
          } = body || {};

          // 1. Authenticate Request
          const authResult = await authenticateRequest(
            request,
            url,
            guestSecretInfo,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
            supabaseClient,
            env,
            bodyGuestToken
          );

          if ('errorResponse' in authResult) {
            return authResult.errorResponse;
          }

          const { verifiedUserId, isGuestCaller, guestSession } = authResult;

          const dmStandingBlock = await enforceActiveAccountStanding(
            verifiedUserId,
            isGuestCaller,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
            'direct_messages',
            authResult.cachedMemberProfile
          );
          if (dmStandingBlock) return dmStandingBlock;

          // 2. Validate senderType
          const clientSenderType = body?.senderType;
          if (clientSenderType && !['registered', 'guest'].includes(clientSenderType)) {
             return jsonResponse({ success: false, error: 'Bad Request: Invalid senderType.' }, 400);
          }
          if (isGuestCaller && clientSenderType === 'registered') {
             return jsonResponse({ success: false, error: 'Forbidden: Guest session cannot claim registered identity.' }, 403);
          }
          if (!isGuestCaller && clientSenderType === 'guest') {
             return jsonResponse({ success: false, error: 'Forbidden: Registered session cannot be downgraded to guest identity.' }, 403);
          }

          // 3. Identity Spoofing Check
          if (clientSenderId && clientSenderId !== verifiedUserId) {
             return jsonResponse({ success: false, error: 'Forbidden: Sender identity mismatch (spoofing attempt rejected).' }, 403);
          }

          if (!content && !mediaUrl) {
            return jsonResponse({ success: false, error: 'Message content or media is required.' }, 400);
          }

          if (mediaUrl && !isSafeMediaUrl(mediaUrl)) {
            return jsonResponse({ success: false, error: 'Invalid or unsafe media URL.' }, 400);
          }

          if (mediaType && !isValidChatMediaType(mediaType)) {
            return jsonResponse({ success: false, error: 'Invalid mediaType.' }, 400);
          }

          // 4. Authorize conversation access strictly against database
          const authAccess = await authorizeConversationAccess(
            convId,
            verifiedUserId,
            isGuestCaller,
            { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
            guestSecretInfo
          );

          if (!authAccess.authorized) {
            return authAccess.errorResponse;
          }

          const { dbConvId, convSlug, recipientId: authorizedRecipientId } = authAccess;

          // 5. Recipient mismatch check if recipientId was passed in POST body
          if (clientRecipientId && authorizedRecipientId && clientRecipientId !== authorizedRecipientId) {
            return jsonResponse({ success: false, error: 'Forbidden: Recipient identity mismatch.' }, 403);
          }

          const resolvedRecipientId = clientRecipientId || authorizedRecipientId;

          // 6. Identity Resolution (Zero-trust)
          let verifiedNickname: string;
          let verifiedAvatar: string;

          if (isGuestCaller && guestSession) {
            verifiedNickname = guestSession.nickname;
            verifiedAvatar = guestSession.avatar;
          } else {
            const profile = await fetchMemberProfile(
              verifiedUserId,
              { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
              authResult.cachedMemberProfile
            );
            verifiedNickname = profile.nickname;
            verifiedAvatar = profile.avatar;
          }

          const cleanContent = sanitizeContent(content || '');
          const message: HubMessage = {
            id: crypto.randomUUID(),
            conversationId: convSlug || convId,
            senderId: verifiedUserId,
            senderNickname: verifiedNickname,
            senderAvatar: verifiedAvatar,
            senderType: isGuestCaller ? 'guest' : 'registered',
            content: cleanContent,
            rawContent: content,
            mediaUrl,
            mediaType,
            linkPreview,
            clientNonce,
            timestamp: new Date().toISOString(),
            status: 'delivered',
          };

          // 7. Atomic Persistence
          let isInserted = true;
          if (baseSupabaseUrl && supabaseServiceKey) {
             await fetch(`${baseSupabaseUrl}/rest/v1/conversations`, {
               method: 'POST',
               headers: {
                 'apikey': supabaseServiceKey,
                 'Authorization': `Bearer ${supabaseServiceKey}`,
                 'Content-Type': 'application/json',
                 'Prefer': 'resolution=ignore-duplicates'
               },
               body: JSON.stringify({ id: dbConvId, type: 'direct' })
             }).catch(() => {});

             const result = await databaseService.atomicMessage({
                id: message.id,
                conversationId: dbConvId,
                senderUserId: isGuestCaller ? undefined : verifiedUserId,
                senderGuestId: isGuestCaller ? verifiedUserId : undefined,
                senderNickname: verifiedNickname,
                senderAvatar: verifiedAvatar,
                content: cleanContent,
                clientNonce: clientNonce,
                mediaUrl,
                mediaType,
                linkPreview
             }, supabaseClient);

             if (!result.success) {
                return jsonResponse({ success: false, error: result.error || 'Database DM persistence failed.' }, 500);
             }

             isInserted = result.inserted;

             if (result.message) {
               message.id = result.message.id;
               message.timestamp = result.message.timestamp;
               message.content = result.message.content;
               message.senderNickname = result.message.senderNickname;
               message.senderAvatar = result.message.senderAvatar;
             }
          } else if (!guestSecretInfo.isDevFallback) {
             return jsonResponse({
               success: false,
               error: 'Server configuration error: Database bindings missing in production.'
             }, 503);
          }

          // 8. Broadcast and Local State (Only on genuine new insertions)
          if (isInserted) {
              try {
                  broadcastToConversation(convSlug || convId, 'new_dm', message);
                  if (dbConvId && dbConvId !== (convSlug || convId)) {
                    broadcastToConversation(dbConvId, 'new_dm', message);
                  }
                  if (resolvedRecipientId) {
                    broadcastToUser(resolvedRecipientId, 'incoming_dm', { conversationId: convSlug || convId, message });
                  }
              } catch (sseErr: any) {
                  console.warn(`[VX-DM] Local SSE broadcast error:`, sseErr);
              }

              const broadcastPromise = (async () => {
                  if (!supabaseClient) return;
                  try {
                    await Promise.all([
                        databaseService.broadcastDM(convSlug || convId, resolvedRecipientId, message as any, supabaseClient),
                        resolvedRecipientId ? databaseService.broadcastToUser(resolvedRecipientId, 'incoming_dm', { conversationId: convSlug || convId, message }, supabaseClient) : Promise.resolve()
                    ]);
                  } catch (e: any) {
                    console.error(`[VX-DM] Supabase broadcast fatal error:`, e);
                  }
              })();

              if (ctx?.waitUntil) {
                  ctx.waitUntil(broadcastPromise);
              } else {
                  await broadcastPromise;
              }

              // Store in in-memory map
              if (!conversationMessages.has(convId)) {
                conversationMessages.set(convId, []);
              }
              const localList = conversationMessages.get(convId)!;
              localList.push(message);
              if (localList.length > 500) localList.shift();
          }

          return jsonResponse({ success: true, message, isInserted });

        } catch (err: any) {
          return jsonResponse({ success: false, error: 'Failed to deliver message: ' + (err.message || 'Unknown error') }, 400);
        }
      }
        }

    // POST /api/chat/conversations/:id/typing
    const convTypingMatch = url.pathname.match(/^\/api\/chat\/conversations\/([^/]+)\/typing$/);
    if (convTypingMatch && request.method === 'POST') {
      const convIdParam = decodeURIComponent(convTypingMatch[1]);
      try {
        const body: any = await request.json().catch(() => ({}));
        const { memberId, isTyping, guestToken: bodyGuestToken } = body || {};

        // 1. Authenticate Request
        const authResult = await authenticateRequest(
          request,
          url,
          guestSecretInfo,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
          supabaseClient,
          env,
          bodyGuestToken
        );

        if ('errorResponse' in authResult) {
          return authResult.errorResponse;
        }

        const { verifiedUserId, isGuestCaller, guestSession } = authResult;

        // 2. Reject client identity spoofing / forgery
        if (memberId && memberId !== verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Cannot report typing for another participant (identity mismatch).',
          }, 403);
        }

        // 3. Authorize Conversation Access
        const authAccess = await authorizeConversationAccess(
          convIdParam,
          verifiedUserId,
          isGuestCaller,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
          guestSecretInfo
        );

        if (!authAccess.authorized) {
          return authAccess.errorResponse;
        }

        // 4. Derive authoritative participant nickname
        let verifiedNickname: string;
        if (isGuestCaller && guestSession) {
          verifiedNickname = guestSession.nickname || 'Guest';
        } else {
          const profile = await fetchMemberProfile(
            verifiedUserId,
            {
              supabaseUrl: baseSupabaseUrl,
              supabaseServiceKey,
            },
            authResult.cachedMemberProfile
          );
          verifiedNickname = profile.nickname || 'User';
        }

        const canonicalConvId = authAccess.convSlug || authAccess.dbConvId;
        if (!conversationTyping.has(canonicalConvId)) {
          conversationTyping.set(canonicalConvId, new Map());
        }
        const typersMap = conversationTyping.get(canonicalConvId)!;

        if (isTyping) {
          typersMap.set(verifiedUserId, { nickname: verifiedNickname, expiresAt: Date.now() + 3000 });
        } else {
          typersMap.delete(verifiedUserId);
        }

        const now = Date.now();
        for (const [tid, t] of typersMap.entries()) {
          if (now > t.expiresAt) typersMap.delete(tid);
        }

        const activeTypers = Array.from(typersMap.values()).map((t) => t.nickname);
        const typingPayload = {
          typers: activeTypers,
          userId: verifiedUserId,
          nickname: verifiedNickname,
          isTyping: Boolean(isTyping),
        };
        broadcastToConversation(canonicalConvId, 'dm_typing', typingPayload);
        if (authAccess.dbConvId && authAccess.dbConvId !== canonicalConvId) {
          broadcastToConversation(authAccess.dbConvId, 'dm_typing', typingPayload);
        }

        return jsonResponse({ success: true });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err.message || 'Typing update failed' }, 500);
      }
    }

    // POST /api/chat/conversations/:id/read
    const convReadMatch = url.pathname.match(/^\/api\/chat\/conversations\/([^/]+)\/read$/);
    if (convReadMatch && request.method === 'POST') {
      const convIdParam = decodeURIComponent(convReadMatch[1]);
      try {
        const body: any = await request.json().catch(() => ({}));
        const { userId, messageId, guestToken: bodyGuestToken } = body || {};

        // 1. Authenticate Request
        const authResult = await authenticateRequest(
          request,
          url,
          guestSecretInfo,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
          supabaseClient,
          env,
          bodyGuestToken
        );

        if ('errorResponse' in authResult) {
          return authResult.errorResponse;
        }

        const { verifiedUserId, isGuestCaller } = authResult;

        // 2. Reject client identity spoofing / forgery
        if (userId && userId !== verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Cannot report read receipt for another user (identity mismatch).',
          }, 403);
        }

        // 3. Authorize Conversation Access
        const authAccess = await authorizeConversationAccess(
          convIdParam,
          verifiedUserId,
          isGuestCaller,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
          guestSecretInfo
        );

        if (!authAccess.authorized) {
          return authAccess.errorResponse;
        }

        const { dbConvId, convSlug } = authAccess;
        const canonicalConvId = convSlug || dbConvId;

        // 4. Validate messageId
        if (!messageId || typeof messageId !== 'string' || messageId.trim().length === 0) {
          return jsonResponse({
            success: false,
            error: 'Message ID is required.',
          }, 400);
        }

        // 5. Database message ownership verification (must belong to this conversation)
        if (baseSupabaseUrl && supabaseServiceKey) {
          try {
            const msgQueryUrl = `${baseSupabaseUrl}/rest/v1/messages?id=eq.${encodeURIComponent(messageId.trim())}&conversation_id=eq.${encodeURIComponent(dbConvId)}&select=id,conversation_id`;
            const msgRes = await fetch(msgQueryUrl, {
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
              },
            });

            if (!msgRes.ok) {
              console.error(`[Worker] Message lookup HTTP error ${msgRes.status}`);
              return jsonResponse({
                success: false,
                error: `Database error verifying message (HTTP ${msgRes.status}).`,
              }, 500);
            }

            const msgRows: any = await msgRes.json();
            if (!Array.isArray(msgRows) || msgRows.length !== 1) {
              return jsonResponse({
                success: false,
                error: 'Bad Request: Message does not belong to this conversation.',
              }, 400);
            }
          } catch (err: any) {
            console.error('[Worker] DB message verification exception:', err);
            return jsonResponse({
              success: false,
              error: 'Database error verifying message.',
            }, 500);
          }
        } else if (!guestSecretInfo.isDevFallback) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing in production.',
          }, 503);
        } else {
          // Dev fallback: verify message in in-memory message history
          const memMsgs = conversationMessages.get(dbConvId) || conversationMessages.get(canonicalConvId) || [];
          const found = memMsgs.some((m) => m.id === messageId);
          if (!found) {
            return jsonResponse({
              success: false,
              error: 'Bad Request: Message does not belong to this conversation.',
            }, 400);
          }
        }

        // 6. Update in-memory read state
        if (!conversationReadState.has(canonicalConvId)) {
          conversationReadState.set(canonicalConvId, new Map());
        }
        const readMap = conversationReadState.get(canonicalConvId)!;
        const readAt = new Date().toISOString();
        readMap.set(verifiedUserId, { readUntilId: messageId, readAt });

        // 7. Broadcast dm_read to canonical conversation identifier
        const readPayload = {
          userId: verifiedUserId,
          readerId: verifiedUserId,
          messageId,
          readAt,
        };

        broadcastToConversation(canonicalConvId, 'dm_read', readPayload);
        if (dbConvId && dbConvId !== canonicalConvId) {
          broadcastToConversation(dbConvId, 'dm_read', readPayload);
        }

        return jsonResponse({ success: true, messageId, readerId: verifiedUserId });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err.message || 'Read receipt failed' }, 500);
      }
    }

    // -------------------------------------------------------------------------
    // 6. GUEST SESSION ENDPOINTS
    // -------------------------------------------------------------------------
    if (url.pathname === '/api/guest/session' && request.method === 'POST') {
      try {
        const body: any = await request.json();
        const { nickname, avatar, gender, languagePref, is18Verified, ageDeclarationAccepted, country: bodyCountry } = body || {};

        const sessionId = crypto.randomUUID();
        const issuedAt = Date.now();
        const expiresAt = issuedAt + 24 * 60 * 60 * 1000;

        // User explicit 18+ declaration & consent.
        // Recorded as a signed token claim (dec18), but NEVER as trusted verification (v18 / is_18_verified).
        const hasDeclared = Boolean(ageDeclarationAccepted ?? is18Verified);
        const resolvedCountry =
          normalizeCountryCode(bodyCountry) ||
          detectApproxCountryFromRequestHeaders((request as any).cf?.country, request.headers)?.countryCode;

        const payload = {
          sid: sessionId,
          nick: (nickname || 'Guest_User').slice(0, 24),
          av: avatar || '⚡',
          gen: gender || 'prefer_not_to_say',
          ...(resolvedCountry ? { cty: resolvedCountry } : {}),
          lng: languagePref || 'en',
          v18: false,
          dec18: hasDeclared,
          iat: issuedAt,
          exp: expiresAt,
        };

        if (!guestSecretInfo.secret) {
          console.error('[Worker] Guest session creation failed: GUEST_SESSION_SECRET is unconfigured.');
          return jsonResponse({
            success: false,
            error: 'Guest session creation failed: Missing required environment configuration.',
          }, 500);
        }

        if (!baseSupabaseUrl || !supabaseServiceKey) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing.',
          }, 503);
        }

        const token = await signGuestToken(payload, guestSecretInfo.secret);
        const tokenHash = await computeTokenHash(token);

        const guestSessionRecord = {
          id: sessionId,
          session_token_hash: tokenHash,
          nickname: payload.nick,
          avatar: payload.av,
          language_pref: payload.lng,
          is_18_verified: false,
          verified_at: null,
          expires_at: new Date(expiresAt).toISOString(),
          is_revoked: false,
        };

        try {
          const dbRes = await fetch(`${baseSupabaseUrl}/rest/v1/guest_sessions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'apikey': supabaseServiceKey,
              'Authorization': `Bearer ${supabaseServiceKey}`,
              'Prefer': 'return=representation',
            },
            body: JSON.stringify(guestSessionRecord),
          });

          if (!dbRes.ok) {
            console.error(`[Worker] Supabase guest session insert failed HTTP ${dbRes.status}`);
            return jsonResponse({
              success: false,
              error: `Database session registration failed (HTTP ${dbRes.status}).`
            }, 500);
          }

          let insertedRows: any;
          try {
            insertedRows = await dbRes.json();
          } catch (jsonErr) {
            console.error(`[Worker] Supabase guest session insert JSON parse error HTTP ${dbRes.status}`);
            return jsonResponse({
              success: false,
              error: 'Database session registration failed: Invalid response format.'
            }, 500);
          }

          if (!Array.isArray(insertedRows) || insertedRows.length !== 1) {
            console.error(`[Worker] Supabase guest session insert returned unexpected row count (${Array.isArray(insertedRows) ? insertedRows.length : 'non-array'}) HTTP ${dbRes.status}`);
            return jsonResponse({
              success: false,
              error: 'Database session registration failed: Row persistence unconfirmed.'
            }, 500);
          }

          const insertedRow = insertedRows[0];
          const dbExpiresAt = insertedRow?.expires_at ? new Date(insertedRow.expires_at).getTime() : NaN;

          if (
            !insertedRow ||
            insertedRow.id !== sessionId ||
            insertedRow.session_token_hash !== tokenHash ||
            insertedRow.is_revoked !== false ||
            !Number.isFinite(dbExpiresAt) ||
            Date.now() >= dbExpiresAt ||
            Math.abs(dbExpiresAt - expiresAt) > 5000
          ) {
            console.error(`[Worker] Supabase guest session insert returned invalid row representation HTTP ${dbRes.status}`);
            return jsonResponse({
              success: false,
              error: 'Database session registration failed: Persisted row state invalid.'
            }, 500);
          }
        } catch (dbErr: any) {
          console.error('[Worker] Supabase guest session insert exception:', dbErr);
          return jsonResponse({
            success: false,
            error: 'Database error: Unable to register guest session.'
          }, 500);
        }

        const session: GuestSession = {
          id: sessionId,
          token,
          nickname: payload.nick,
          avatar: payload.av,
          gender: payload.gen,
          ...(resolvedCountry ? { country: resolvedCountry } : {}),
          languagePref: payload.lng,
          is18Verified: false,
          ageDeclarationAccepted: payload.dec18,
          createdAt: issuedAt,
          expiresAt: expiresAt,
        };

        guestSessions.set(token, session);

        return jsonResponse({ success: true, session });
      } catch (err: any) {
        return jsonResponse({ success: false, error: 'Malformed guest registration' }, 400);
      }
    }

    if (url.pathname === '/api/guest/session/age-declaration' && request.method === 'POST') {
      try {
        const body: any = await request.json().catch(() => ({}));
        const authHeader = request.headers.get('Authorization');
        const bearerToken = authHeader && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : null;
        const rawToken =
          (typeof body?.token === 'string' && body.token.trim()) ||
          (typeof body?.guestToken === 'string' && body.guestToken.trim()) ||
          (bearerToken && bearerToken.startsWith('vx_gst_') ? bearerToken : null);

        if (!rawToken) {
          return jsonResponse({ success: false, error: 'Unauthorized: Valid guest session token is required.' }, 401);
        }

        const rawAccepted = body?.accepted ?? body?.ageDeclarationAccepted;
        if (typeof rawAccepted !== 'boolean') {
          return jsonResponse({ success: false, error: 'Bad Request: Boolean age declaration status is required.' }, 400);
        }

        if (!guestSecretInfo.secret) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Missing required environment configuration.',
          }, 500);
        }

        if (!baseSupabaseUrl || !supabaseServiceKey) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing.',
          }, 503);
        }

        const dbEnv = { supabaseUrl: baseSupabaseUrl, supabaseServiceKey };
        const authCheck = await verifyGuestToken(rawToken, guestSecretInfo, dbEnv);
        if (!authCheck.valid || !authCheck.session) {
          const status = authCheck.isConfigError ? 503 : 401;
          return jsonResponse({
            success: false,
            error: authCheck.isConfigError
              ? authCheck.reason
              : `Unauthorized: ${authCheck.reason || 'Invalid or expired guest session.'}`,
          }, status);
        }

        const existing = authCheck.session;
        const oldTokenHash = await computeTokenHash(rawToken);
        const existingCountry = normalizeCountryCode(existing.country);
        const newPayload = {
          sid: existing.id,
          nick: existing.nickname,
          av: existing.avatar,
          gen: existing.gender || 'prefer_not_to_say',
          ...(existingCountry ? { cty: existingCountry } : {}),
          lng: existing.languagePref || 'en',
          v18: false,
          dec18: rawAccepted,
          iat: existing.createdAt,
          exp: existing.expiresAt,
        };

        const newToken = await signGuestToken(newPayload, guestSecretInfo.secret);
        const newTokenHash = await computeTokenHash(newToken);

        const patchRes = await fetch(
          `${baseSupabaseUrl}/rest/v1/guest_sessions?id=eq.${encodeURIComponent(existing.id)}&session_token_hash=eq.${encodeURIComponent(oldTokenHash)}&is_revoked=eq.false`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': supabaseServiceKey,
              'Authorization': `Bearer ${supabaseServiceKey}`,
              'Prefer': 'return=representation',
            },
            body: JSON.stringify({
              session_token_hash: newTokenHash,
              last_active_at: new Date().toISOString(),
            }),
          }
        );

        if (!patchRes.ok) {
          return jsonResponse({
            success: false,
            error: `Database age declaration update failed (HTTP ${patchRes.status}).`,
          }, 500);
        }

        const patchedRows: any = await patchRes.json().catch(() => null);
        if (!Array.isArray(patchedRows) || patchedRows.length !== 1 || patchedRows[0]?.session_token_hash !== newTokenHash) {
          return jsonResponse({
            success: false,
            error: 'Unauthorized: Guest session is no longer active for update.',
          }, 401);
        }

        guestSessions.delete(rawToken);
        const updatedSession: GuestSession = {
          id: existing.id,
          token: newToken,
          nickname: existing.nickname,
          avatar: existing.avatar,
          gender: existing.gender,
          ...(existingCountry ? { country: existingCountry } : {}),
          languagePref: existing.languagePref,
          is18Verified: false,
          ageDeclarationAccepted: rawAccepted,
          createdAt: existing.createdAt,
          expiresAt: existing.expiresAt,
        };
        guestSessions.set(newToken, updatedSession);

        return jsonResponse({ success: true, session: updatedSession });
      } catch {
        return jsonResponse({ success: false, error: 'Malformed age declaration request.' }, 400);
      }
    }

    if (url.pathname === '/api/guest/validate') {
      const token = url.searchParams.get('token') || (request.method === 'POST' ? ((await request.json().catch(() => ({}))) as any)?.token : null);
      if (token) {
        const authCheck = await verifyGuestToken(token, guestSecretInfo, { supabaseUrl: baseSupabaseUrl, supabaseServiceKey });
        if (authCheck.valid && authCheck.session) {
          return jsonResponse({ success: true, valid: true, session: authCheck.session });
        }
        return jsonResponse({ success: false, valid: false, error: authCheck.reason || 'Invalid guest token' }, 401);
      }
      return jsonResponse({ success: false, valid: false, error: 'Token is required' }, 400);
    }

    if (url.pathname === '/api/guest/revoke' && request.method === 'POST') {
      try {
        const body: any = await request.json().catch(() => ({}));
        const token = body?.token;
        if (!token || typeof token !== 'string' || !token.startsWith('vx_gst_')) {
          return jsonResponse({ success: false, error: 'Valid guest token is required for revocation.' }, 400);
        }

        guestSessions.delete(token);

        if (!baseSupabaseUrl || !supabaseServiceKey) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing.',
          }, 503);
        }

        const tokenHash = await computeTokenHash(token);

        try {
          const dbRes = await fetch(`${baseSupabaseUrl}/rest/v1/guest_sessions?session_token_hash=eq.${encodeURIComponent(tokenHash)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': supabaseServiceKey,
              'Authorization': `Bearer ${supabaseServiceKey}`,
              'Prefer': 'return=representation',
            },
            body: JSON.stringify({
              is_revoked: true,
              revoked_at: new Date().toISOString(),
            }),
          });

          if (!dbRes.ok) {
            const errText = await dbRes.text().catch(() => '');
            console.error(`[Worker] Supabase guest session revoke failed HTTP ${dbRes.status}:`, errText);
            return jsonResponse({
              success: false,
              error: `Database session revocation failed (HTTP ${dbRes.status}).`
            }, 500);
          }

          const rows: any = await dbRes.json().catch(() => []);
          if (!Array.isArray(rows) || rows.length === 0) {
            // Check if already revoked (idempotent logout)
            const checkRes = await fetch(`${baseSupabaseUrl}/rest/v1/guest_sessions?session_token_hash=eq.${encodeURIComponent(tokenHash)}&select=id,is_revoked`, {
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
              },
            });
            if (checkRes.ok) {
              const existingRows: any = await checkRes.json().catch(() => []);
              if (Array.isArray(existingRows) && existingRows.length > 0) {
                if (existingRows[0].is_revoked === true) {
                  return jsonResponse({ success: true, message: 'Session already revoked.' });
                }
                return jsonResponse({ success: false, error: 'Database revocation was not applied.' }, 500);
              }
              return jsonResponse({ success: false, error: 'Session not found for revocation.' }, 404);
            }
            return jsonResponse({ success: false, error: 'Database error verifying revocation status.' }, 500);
          }

          if (rows[0]?.is_revoked === true) {
            return jsonResponse({ success: true });
          }
          return jsonResponse({ success: false, error: 'Database revocation was not applied.' }, 500);
        } catch (dbErr: any) {
          console.error('[Worker] Supabase guest session revoke exception:', dbErr);
          return jsonResponse({
            success: false,
            error: 'Database error: Unable to revoke guest session.'
          }, 500);
        }
      } catch (err: any) {
        return jsonResponse({ success: false, error: 'Malformed revocation request.' }, 400);
      }
    }

    // -------------------------------------------------------------------------
    // 6. AUTHENTICATED ACCOUNT DELETION ENDPOINT
    // -------------------------------------------------------------------------
    if (url.pathname === '/api/auth/delete-account' && request.method === 'POST') {
      try {
        const authHeader = request.headers.get('Authorization');
        const bearerToken = authHeader && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : null;

        if (!bearerToken || bearerToken.startsWith('vx_gst_') || bearerToken === 'local-session-token') {
          return jsonResponse({
            success: false,
            error: 'Unauthorized: Valid member authentication token required.',
          }, 401);
        }

        // Validate Bearer JWT token structure (3 dot-separated components)
        if (bearerToken.split('.').length !== 3) {
          return jsonResponse({
            success: false,
            error: 'Unauthorized: Malformed member authentication token format.',
          }, 401);
        }

        // Fail closed if server-side database configuration is unconfigured
        if (!baseSupabaseUrl || !supabaseServiceKey) {
          return jsonResponse({
            success: false,
            error: 'Server configuration error: Database bindings missing.',
          }, 503);
        }

        let verifiedUserId: string | null = null;

        // 1. Authoritative identity verification via Supabase Auth GET /auth/v1/user
        try {
          const userRes = await fetch(`${baseSupabaseUrl}/auth/v1/user`, {
            headers: {
              'apikey': supabaseAnonKey || supabaseServiceKey,
              'Authorization': `Bearer ${bearerToken}`,
            },
          });
          if (userRes.ok) {
            const userData: any = await userRes.json().catch(() => null);
            if (userData?.id) {
              verifiedUserId = userData.id;
            }
          }
        } catch (err) {
          console.warn('[Worker] Supabase member verification fetch exception:', err);
        }

        // 2. Fallback verification using Supabase client if available
        if (!verifiedUserId && supabaseClient) {
          try {
            const { data: userData, error: userErr } = await supabaseClient.auth.getUser(bearerToken);
            if (!userErr && userData?.user?.id) {
              verifiedUserId = userData.user.id;
            }
          } catch {
            // ignore
          }
        }

        if (!verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Unauthorized: Invalid or expired member session token.',
          }, 401);
        }

        // Validate client-supplied userId against server-verified token identity (prevent spoofing)
        const body: any = await request.json().catch(() => ({}));
        const { userId: clientUserId } = body || {};
        if (clientUserId && clientUserId !== verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Client user ID does not match authenticated token identity (spoofing rejected).',
          }, 403);
        }

        // Isolate-local in-flight concurrency guard
        if (activeAccountDeletions.has(verifiedUserId)) {
          return jsonResponse({
            success: false,
            error: 'Account deletion operation is already in progress.',
          }, 409);
        }

        activeAccountDeletions.add(verifiedUserId);
        try {
          const adminHeaders: Record<string, string> = {
            'apikey': supabaseServiceKey,
            'Authorization': `Bearer ${supabaseServiceKey}`,
            'Content-Type': 'application/json',
          };

          // 1. Anonymize user safety reports (preserve moderation records, scrub reporter personal identity)
          try {
            const reportsRes = await fetch(`${baseSupabaseUrl}/rest/v1/reports?reporter_user_id=eq.${encodeURIComponent(verifiedUserId)}`, {
              method: 'PATCH',
              headers: adminHeaders,
              body: JSON.stringify({ reporter_user_id: null }),
            });
            if (!reportsRes.ok) {
              const errText = await reportsRes.text().catch(() => '');
              console.error(`[Worker] Reports anonymization failed HTTP ${reportsRes.status}:`, errText);
              return jsonResponse({
                success: false,
                error: `Account deletion failed during reports anonymization (HTTP ${reportsRes.status}). Deletion sequence aborted.`,
              }, 500);
            }
          } catch (err: any) {
            console.error('[Worker] Reports anonymization network exception:', err);
            return jsonResponse({
              success: false,
              error: 'Account deletion failed: Network exception during reports anonymization. Deletion sequence aborted.',
            }, 500);
          }

          // 2. Anonymize user messages (preserve room/conversation message history, scrub sender personal identity)
          try {
            const messagesRes = await fetch(`${baseSupabaseUrl}/rest/v1/messages?sender_user_id=eq.${encodeURIComponent(verifiedUserId)}`, {
              method: 'PATCH',
              headers: adminHeaders,
              body: JSON.stringify({
                sender_user_id: null,
                sender_nickname: 'Deleted User',
                sender_avatar: '👤',
                client_nonce: null,
              }),
            });
            if (!messagesRes.ok) {
              const errText = await messagesRes.text().catch(() => '');
              console.error(`[Worker] Messages anonymization failed HTTP ${messagesRes.status}:`, errText);
              return jsonResponse({
                success: false,
                error: `Account deletion failed during messages anonymization (HTTP ${messagesRes.status}). Deletion sequence aborted.`,
              }, 500);
            }
          } catch (err: any) {
            console.error('[Worker] Messages anonymization network exception:', err);
            return jsonResponse({
              success: false,
              error: 'Account deletion failed: Network exception during messages anonymization. Deletion sequence aborted.',
            }, 500);
          }

          // 3. Delete user participation records from conversation_participants
          try {
            const partRes = await fetch(`${baseSupabaseUrl}/rest/v1/conversation_participants?user_id=eq.${encodeURIComponent(verifiedUserId)}`, {
              method: 'DELETE',
              headers: adminHeaders,
            });
            if (!partRes.ok) {
              const errText = await partRes.text().catch(() => '');
              console.error(`[Worker] Conversation participants deletion failed HTTP ${partRes.status}:`, errText);
              return jsonResponse({
                success: false,
                error: `Account deletion failed during conversation participants cleanup (HTTP ${partRes.status}). Deletion sequence aborted.`,
              }, 500);
            }
          } catch (err: any) {
            console.error('[Worker] Conversation participants cleanup network exception:', err);
            return jsonResponse({
              success: false,
              error: 'Account deletion failed: Network exception during conversation participants cleanup. Deletion sequence aborted.',
            }, 500);
          }

          // 4. Delete public user profile row from public.profiles
          try {
            const profileRes = await fetch(`${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(verifiedUserId)}`, {
              method: 'DELETE',
              headers: adminHeaders,
            });
            if (!profileRes.ok) {
              const errText = await profileRes.text().catch(() => '');
              console.error(`[Worker] Profile deletion failed HTTP ${profileRes.status}:`, errText);
              return jsonResponse({
                success: false,
                error: `Account deletion failed during profile cleanup (HTTP ${profileRes.status}). Deletion sequence aborted.`,
              }, 500);
            }
          } catch (err: any) {
            console.error('[Worker] Profile cleanup network exception:', err);
            return jsonResponse({
              success: false,
              error: 'Account deletion failed: Network exception during profile cleanup. Deletion sequence aborted.',
            }, 500);
          }

          // 5. Permanently delete user from Supabase Auth via administrative endpoint
          try {
            const authAdminRes = await fetch(`${baseSupabaseUrl}/auth/v1/admin/users/${encodeURIComponent(verifiedUserId)}`, {
              method: 'DELETE',
              headers: adminHeaders,
            });

            if (!authAdminRes.ok && authAdminRes.status !== 404) {
              const errText = await authAdminRes.text().catch(() => '');
              console.error(`[Worker] Administrative Auth user deletion failed HTTP ${authAdminRes.status}:`, errText);
              return jsonResponse({
                success: false,
                error: `Account deletion failed during administrative authentication purge (HTTP ${authAdminRes.status}). Partial deletion aborted.`,
              }, 500);
            }
          } catch (err: any) {
            console.error('[Worker] Auth admin user deletion network exception:', err);
            return jsonResponse({
              success: false,
              error: 'Account deletion failed: Network exception during Auth user purge.',
            }, 500);
          }

          return jsonResponse({
            success: true,
            message: 'Account and associated profile data successfully deleted.',
          });
        } finally {
          activeAccountDeletions.delete(verifiedUserId);
        }
      } catch (err: any) {
        return jsonResponse({
          success: false,
          error: 'Malformed account deletion request.',
        }, 400);
      }
    }

    // -------------------------------------------------------------------------
    // PROFILE PICTURE UPLOAD & ACCESS ENDPOINTS
    // -------------------------------------------------------------------------

    // POST /api/profile/avatar/upload
    if (url.pathname === '/api/profile/avatar/upload' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      if (!env?.CHAT_MEDIA) {
        return jsonResponse({ success: false, error: 'Storage service unavailable.' }, 503);
      }

      if (!baseSupabaseUrl || !supabaseServiceKey) {
        return jsonResponse({ success: false, error: 'Server configuration error: Persistence bindings unavailable.' }, 503);
      }

      const standingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        authResult.isGuestCaller,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (standingBlock) return standingBlock;

      const userId = authResult.verifiedUserId;
      if (!userId || !/^[a-zA-Z0-9_-]{1,128}$/.test(userId)) {
        return jsonResponse({ success: false, error: 'Invalid authenticated user identifier.' }, 400);
      }

      // Reject explicit cross-user upload attempts before reading body
      const requestedTargetUserId =
        url.searchParams.get('userId') ||
        url.searchParams.get('targetUserId') ||
        request.headers.get('x-user-id') ||
        request.headers.get('x-target-user-id');
      if (requestedTargetUserId && requestedTargetUserId.trim() !== userId) {
        return jsonResponse({ success: false, error: 'Forbidden: Cannot modify another user profile picture.' }, 403);
      }

      const boundedResult = await readBoundedRequestBody(request, 6 * 1024 * 1024);
      if (!boundedResult.success) {
        return jsonResponse({ success: false, error: boundedResult.error }, boundedResult.status);
      }

      try {
        let fileBytes: Uint8Array | null = null;
        let fileName = 'avatar.jpg';
        let mimeType = 'image/jpeg';

        const contentTypeHeader = (request.headers.get('content-type') || '').toLowerCase();
        if (contentTypeHeader.includes('multipart/form-data')) {
          const syntheticResponse = new Response(boundedResult.bytes as unknown as BodyInit, {
            headers: { 'Content-Type': request.headers.get('content-type') || contentTypeHeader },
          });
          const formData = await syntheticResponse.formData();

          const formTargetId = formData.get('userId') || formData.get('targetUserId');
          if (typeof formTargetId === 'string' && formTargetId.trim() && formTargetId.trim() !== userId) {
            return jsonResponse({ success: false, error: 'Forbidden: Cannot modify another user profile picture.' }, 403);
          }

          const fileField = formData.get('file');
          if (!fileField || typeof fileField === 'string' || typeof (fileField as any).arrayBuffer !== 'function') {
            return jsonResponse({ success: false, error: 'No valid file provided in upload request.' }, 400);
          }
          const uploadedFile = fileField as File;
          fileName = uploadedFile.name || 'avatar.jpg';
          mimeType = uploadedFile.type || 'image/jpeg';
          fileBytes = new Uint8Array(await uploadedFile.arrayBuffer());
        } else {
          fileBytes = boundedResult.bytes;
          mimeType = contentTypeHeader || 'image/jpeg';
          const defaultExtByMime =
            mimeType.includes('png') ? 'png' :
            mimeType.includes('webp') ? 'webp' :
            mimeType.includes('gif') ? 'gif' : 'jpg';
          fileName = url.searchParams.get('fileName') || request.headers.get('x-file-name') || `avatar.${defaultExtByMime}`;
        }

        if (!fileBytes || fileBytes.byteLength === 0) {
          return jsonResponse({ success: false, error: 'No file data provided.' }, 400);
        }

        if (fileBytes.byteLength > 5 * 1024 * 1024) {
          return jsonResponse({ success: false, error: 'File exceeds 5 MB size limit.' }, 413);
        }

        const binValidation = validateMediaBinary({
          fileName,
          mimeType,
          bytes: fileBytes,
          imageOnly: true,
        });

        if (!binValidation.valid || !binValidation.canonicalMime || binValidation.category !== 'image') {
          return jsonResponse({ success: false, error: binValidation.error || 'Invalid image file or unsupported format.' }, 400);
        }

        const chatMediaBucket = env.CHAT_MEDIA;
        const objectKey = `avatars/objects/${userId}`;

        // Snapshot previous R2 object so a failed metadata update preserves the existing working avatar
        let previousSnapshot: { bytes: Uint8Array; httpMetadata: any; customMetadata: any } | null = null;
        try {
          const existingObj = await chatMediaBucket.get(objectKey);
          if (existingObj && existingObj.body) {
            const existingBytes =
              existingObj.body instanceof Uint8Array
                ? new Uint8Array(existingObj.body)
                : new Uint8Array(await new Response(existingObj.body as unknown as BodyInit).arrayBuffer());
            if (existingBytes.byteLength > 0) {
              previousSnapshot = {
                bytes: existingBytes,
                httpMetadata: existingObj.httpMetadata || {},
                customMetadata: existingObj.customMetadata || {},
              };
            }
          }
        } catch {
          previousSnapshot = null;
        }

        try {
          await chatMediaBucket.put(objectKey, fileBytes, {
            httpMetadata: {
              contentType: binValidation.canonicalMime,
              cacheControl: 'public, max-age=86400',
            },
            customMetadata: {
              userId,
              uploadedAt: new Date().toISOString(),
              metadataVersion: '1.3',
            },
          });
        } catch (r2Err) {
          console.error('[Worker] Avatar R2 put failure:', r2Err);
          return jsonResponse({ success: false, error: 'Storage service failed to save profile picture.' }, 500);
        }

        const rollbackR2 = async () => {
          try {
            if (previousSnapshot) {
              await chatMediaBucket.put(objectKey, previousSnapshot.bytes, {
                httpMetadata: previousSnapshot.httpMetadata,
                customMetadata: previousSnapshot.customMetadata,
              });
            } else {
              await chatMediaBucket.delete(objectKey);
            }
          } catch (rollbackErr) {
            console.error('[Worker] Avatar R2 rollback failure:', rollbackErr);
          }
        };

        const avatarUrl = `/api/profile/avatar/${userId}?v=${Date.now()}`;
        const serviceHeaders = {
          'Content-Type': 'application/json',
          'apikey': supabaseServiceKey,
          'Authorization': `Bearer ${supabaseServiceKey}`,
          'Prefer': 'return=representation',
        };

        let persistenceConfirmed = false;
        try {
          if (authResult.isGuestCaller) {
            const patchRes = await fetch(`${baseSupabaseUrl}/rest/v1/guest_sessions?id=eq.${encodeURIComponent(userId)}`, {
              method: 'PATCH',
              headers: serviceHeaders,
              body: JSON.stringify({ avatar: avatarUrl }),
            });
            if (patchRes.ok) {
              const rows: any = await patchRes.json().catch(() => null);
              if (Array.isArray(rows) && rows.length === 1 && rows[0]?.avatar === avatarUrl) {
                persistenceConfirmed = true;
              }
            } else {
              console.error(`[Worker] Guest avatar DB PATCH failed HTTP ${patchRes.status}`);
            }
          } else {
            const patchRes = await fetch(`${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`, {
              method: 'PATCH',
              headers: serviceHeaders,
              body: JSON.stringify({ avatar_url: avatarUrl, updated_at: new Date().toISOString() }),
            });
            if (patchRes.ok) {
              const rows: any = await patchRes.json().catch(() => null);
              if (Array.isArray(rows) && rows.length === 1 && rows[0]?.avatar_url === avatarUrl) {
                persistenceConfirmed = true;
              }
            } else {
              console.error(`[Worker] Member avatar DB PATCH failed HTTP ${patchRes.status}`);
            }
          }
        } catch (dbErr) {
          console.error('[Worker] Avatar metadata DB persistence exception:', dbErr);
          persistenceConfirmed = false;
        }

        if (!persistenceConfirmed) {
          await rollbackR2();
          return jsonResponse({ success: false, error: 'Failed to persist profile picture metadata.' }, 500);
        }

        if (authResult.isGuestCaller) {
          for (const cachedSession of guestSessions.values()) {
            if (cachedSession.id === userId) {
              cachedSession.avatar = avatarUrl;
            }
          }
        }
        for (const membersMap of roomPresence.values()) {
          const existingMember = membersMap.get(userId);
          if (existingMember) {
            existingMember.avatar = avatarUrl;
          }
        }

        return jsonResponse({ success: true, avatarUrl });
      } catch (err: any) {
        console.error('[Worker] Avatar upload exception:', err);
        return jsonResponse({ success: false, error: 'Internal error processing avatar upload.' }, 500);
      }
    }

    // GET /api/profile/avatar/:userId
    const avatarGetMatch = url.pathname.match(/^\/api\/profile\/avatar\/([^/]+)$/);
    if (avatarGetMatch && request.method === 'GET') {
      const targetUserId = safeDecodeURIComponent(avatarGetMatch[1] || '');
      const cleanUserId = targetUserId.split('?')[0];

      if (!env?.CHAT_MEDIA) {
        return new Response('R2 storage binding not configured.', { status: 503 });
      }

      if (!cleanUserId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanUserId)) {
        return new Response('Invalid user identifier.', { status: 400 });
      }

      try {
        const objectKey = `avatars/objects/${cleanUserId}`;
        const matchedObj = await env.CHAT_MEDIA.get(objectKey);

        if (!matchedObj || !matchedObj.body) {
          return new Response('Avatar not found.', { status: 404 });
        }

        const contentType = matchedObj.httpMetadata?.contentType || 'image/jpeg';
        const headers = new Headers();
        headers.set('Content-Type', contentType);
        headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=3600');
        headers.set('X-Content-Type-Options', 'nosniff');

        return new Response(matchedObj.body as unknown as BodyInit, { status: 200, headers });
      } catch (err) {
        console.error('[Worker] Avatar fetch exception:', err);
        return new Response('Error retrieving avatar.', { status: 500 });
      }
    }

    // -------------------------------------------------------------------------
    // 6B. AUTHENTICATED DATA EXPORT ENDPOINT
    // -------------------------------------------------------------------------
    if (url.pathname === '/api/auth/data-export' && request.method === 'GET') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );

      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      if (authResult.isGuestCaller) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Data export is only available for registered members.',
        }, 403);
      }

      // Authoritative profile fetch
      const profile = await fetchMemberProfile(
        authResult.verifiedUserId,
        {
          supabaseUrl: baseSupabaseUrl,
          supabaseServiceKey,
        },
        authResult.cachedMemberProfile
      );

      return jsonResponse({
        success: true,
        export: {
          user: {
            id: authResult.verifiedUserId,
            ...profile,
          },
          exportedAt: new Date().toISOString(),
          platform: 'ChatLustora',
        },
      });
    }

    // -------------------------------------------------------------------------
    // 6C. AUTHENTICATED PROFILE UPDATE ENDPOINT (Audit Layer)
    // -------------------------------------------------------------------------
    if (url.pathname === '/api/auth/profile/update' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient
      );

      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      if (authResult.isGuestCaller) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Profile updates via this endpoint are restricted to registered members.',
        }, 403);
      }

      const profileStandingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        false,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (profileStandingBlock) return profileStandingBlock;

      try {
        const body: any = await request.json();
        const { updates } = body || {};

        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
          return jsonResponse({ success: false, error: 'Bad Request: Missing update payload.' }, 400);
        }

        // Fail closed if database bindings missing
        if (!baseSupabaseUrl || !supabaseServiceKey) {
          return jsonResponse({ success: false, error: 'Server configuration error: Database bindings missing.' }, 503);
        }

        // Generic profile updates validate types and never modify trusted verification or role fields.
        const allowedUpdates: Record<string, unknown> = {
          updated_at: new Date().toISOString(),
        };

        if (updates.nickname !== undefined) {
          if (typeof updates.nickname !== 'string' || updates.nickname.trim().length === 0) {
            return jsonResponse({ success: false, error: 'Bad Request: Invalid nickname.' }, 400);
          }
          allowedUpdates.nickname = updates.nickname.trim().slice(0, 32);
        }
        if (updates.bio !== undefined) {
          if (typeof updates.bio !== 'string') {
            return jsonResponse({ success: false, error: 'Bad Request: Invalid bio format.' }, 400);
          }
          allowedUpdates.bio = updates.bio.slice(0, 255);
        }
        if (updates.avatar !== undefined || updates.avatar_url !== undefined) {
          const rawAvatar = updates.avatar !== undefined ? updates.avatar : updates.avatar_url;
          if (rawAvatar === null || rawAvatar === '' || rawAvatar === '👤') {
            allowedUpdates.avatar_url = '👤';
          } else if (typeof rawAvatar === 'string') {
            const trimmed = rawAvatar.trim();
            if (trimmed.startsWith('/api/profile/avatar/')) {
              const expectedPath = `/api/profile/avatar/${encodeURIComponent(authResult.verifiedUserId)}`;
              const altExpectedPath = `/api/profile/avatar/${authResult.verifiedUserId}`;
              if (!trimmed.startsWith(expectedPath) && !trimmed.startsWith(altExpectedPath)) {
                return jsonResponse({ success: false, error: 'Forbidden: Cannot set avatar to another user identifier.' }, 403);
              }
              allowedUpdates.avatar_url = trimmed.slice(0, 500);
            } else if (trimmed.length <= 8 && !trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('<') && !trimmed.includes(':') && !trimmed.includes('.')) {
              allowedUpdates.avatar_url = trimmed;
            } else {
              return jsonResponse({ success: false, error: 'Bad Request: Invalid avatar format.' }, 400);
            }
          } else {
            return jsonResponse({ success: false, error: 'Bad Request: Invalid avatar format.' }, 400);
          }
        }
        if (updates.safeFilterEnabled !== undefined) {
          if (typeof updates.safeFilterEnabled !== 'boolean') {
            return jsonResponse({ success: false, error: 'Bad Request: safeFilterEnabled must be boolean.' }, 400);
          }
          allowedUpdates.safe_filter_enabled = updates.safeFilterEnabled;
        }
        if (updates.notificationSounds !== undefined) {
          if (typeof updates.notificationSounds !== 'boolean') {
            return jsonResponse({ success: false, error: 'Bad Request: notificationSounds must be boolean.' }, 400);
          }
          allowedUpdates.notification_sounds = updates.notificationSounds;
        }
        if (updates.audioCallEnabled !== undefined) {
          if (typeof updates.audioCallEnabled !== 'boolean') {
            return jsonResponse({ success: false, error: 'Bad Request: audioCallEnabled must be boolean.' }, 400);
          }
          allowedUpdates.audio_call_enabled = updates.audioCallEnabled;
        }
        if (updates.videoCallEnabled !== undefined) {
          if (typeof updates.videoCallEnabled !== 'boolean') {
            return jsonResponse({ success: false, error: 'Bad Request: videoCallEnabled must be boolean.' }, 400);
          }
          allowedUpdates.video_call_enabled = updates.videoCallEnabled;
        }

        const metadataUpdates: Record<string, unknown> = {};
        let hasMetadataUpdates = false;
        if (updates.country !== undefined) {
          if (updates.country === null || updates.country === '') {
            metadataUpdates.country = null;
            hasMetadataUpdates = true;
          } else if (typeof updates.country === 'string') {
            const normalizedCty = normalizeCountryCode(updates.country);
            if (!normalizedCty) {
              return jsonResponse({ success: false, error: 'Bad Request: Invalid country code.' }, 400);
            }
            metadataUpdates.country = normalizedCty;
            hasMetadataUpdates = true;
          } else {
            return jsonResponse({ success: false, error: 'Bad Request: Invalid country format.' }, 400);
          }
        }
        if (updates.showCountry !== undefined) {
          if (typeof updates.showCountry !== 'boolean') {
            return jsonResponse({ success: false, error: 'Bad Request: showCountry must be boolean.' }, 400);
          }
          metadataUpdates.showCountry = updates.showCountry;
          hasMetadataUpdates = true;
        }
        if (updates.callerTune !== undefined) {
          if (!isValidCallerTuneId(updates.callerTune)) {
            return jsonResponse({ success: false, error: 'Bad Request: Invalid callerTune selection.' }, 400);
          }
          metadataUpdates.callerTune = updates.callerTune;
          hasMetadataUpdates = true;
        }
        if (updates.ringtone !== undefined) {
          if (!isValidRingtoneId(updates.ringtone)) {
            return jsonResponse({ success: false, error: 'Bad Request: Invalid ringtone selection.' }, 400);
          }
          metadataUpdates.ringtone = updates.ringtone;
          hasMetadataUpdates = true;
        }

        if (Object.keys(allowedUpdates).length <= 1 && !hasMetadataUpdates) {
          return jsonResponse({ success: false, error: 'Bad Request: No valid profile fields provided.' }, 400);
        }

        let updatedRow: any = null;
        if (Object.keys(allowedUpdates).length > 1) {
          // Perform authoritative update strictly scoped to the verifiedUserId.
          // Use 'Prefer: return=representation' to verify the target row was actually affected.
          const res = await fetch(`${baseSupabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(authResult.verifiedUserId)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'apikey': supabaseServiceKey,
              'Authorization': `Bearer ${supabaseServiceKey}`,
              'Prefer': 'return=representation',
            },
            body: JSON.stringify(allowedUpdates),
          });

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            console.error(`[Worker] Profile update failed HTTP ${res.status}:`, errText);
            return jsonResponse({ success: false, error: `Profile update failed (HTTP ${res.status}).` }, 500);
          }

          const updatedRows: any = await res.json().catch(() => []);
          if (!Array.isArray(updatedRows) || updatedRows.length !== 1) {
            console.warn(`[Worker] Profile update for ${authResult.verifiedUserId} affected ${Array.isArray(updatedRows) ? updatedRows.length : 0} rows.`);
            return jsonResponse({
              success: false,
              error: 'Profile update failed: Identity record not found or inaccessible.',
            }, 404);
          }
          updatedRow = updatedRows[0];
        }

        if (hasMetadataUpdates) {
          try {
            const adminUserUrl = `${baseSupabaseUrl}/auth/v1/admin/users/${encodeURIComponent(authResult.verifiedUserId)}`;
            const existingRes = await fetch(adminUserUrl, {
              headers: {
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
              },
            });
            const existingUser: any = existingRes.ok ? await existingRes.json().catch(() => null) : null;
            const existingMeta =
              existingUser?.user_metadata && typeof existingUser.user_metadata === 'object'
                ? existingUser.user_metadata
                : {};
            const mergedMeta: Record<string, unknown> = { ...existingMeta };
            for (const [k, v] of Object.entries(metadataUpdates)) {
              if (v === null) {
                delete mergedMeta[k];
              } else {
                mergedMeta[k] = v;
              }
            }
            const metaRes = await fetch(adminUserUrl, {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/json',
                'apikey': supabaseServiceKey,
                'Authorization': `Bearer ${supabaseServiceKey}`,
              },
              body: JSON.stringify({ user_metadata: mergedMeta }),
            });
            if (!metaRes.ok) {
              return jsonResponse({ success: false, error: `Profile metadata update failed (HTTP ${metaRes.status}).` }, 500);
            }
          } catch {
            return jsonResponse({ success: false, error: 'Profile metadata update failed.' }, 500);
          }
        }

        // Keep live roomPresence cache in sync immediately across rooms
        for (const membersMap of roomPresence.values()) {
          const existingMember = membersMap.get(authResult.verifiedUserId);
          if (existingMember) {
            if (typeof allowedUpdates.nickname === 'string') existingMember.nickname = allowedUpdates.nickname;
            if (typeof allowedUpdates.avatar_url === 'string') existingMember.avatar = allowedUpdates.avatar_url;
            if (typeof metadataUpdates.showCountry === 'boolean') {
              existingMember.showCountry = metadataUpdates.showCountry;
              if (metadataUpdates.showCountry === false) {
                delete existingMember.country;
              }
            }
            if (metadataUpdates.country === null) {
              delete existingMember.country;
            } else if (typeof metadataUpdates.country === 'string' && existingMember.showCountry !== false) {
              existingMember.country = metadataUpdates.country;
            }
          }
        }

        const prefResponse: Record<string, unknown> = {
          ...(updatedRow
            ? {
                audioCallEnabled: updatedRow.audio_call_enabled !== false,
                videoCallEnabled: updatedRow.video_call_enabled !== false,
              }
            : {}),
          ...(metadataUpdates.callerTune !== undefined ? { callerTune: metadataUpdates.callerTune } : {}),
          ...(metadataUpdates.ringtone !== undefined ? { ringtone: metadataUpdates.ringtone } : {}),
        };

        return jsonResponse({
          success: true,
          message: 'Profile updated successfully.',
          ...(Object.keys(prefResponse).length > 0 ? { preferences: prefResponse } : {}),
        });
      } catch (err: any) {
        return jsonResponse({ success: false, error: 'Malformed profile update request.' }, 400);
      }
    }

    // -------------------------------------------------------------------------
    // WEBRTC SIGNALING & CALLING API ROUTES
    // -------------------------------------------------------------------------

    // GET /api/webrtc/ice-servers
    if (url.pathname === '/api/webrtc/ice-servers' && request.method === 'GET') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const stunServers = [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
      ];

      const turnTokenId = normalizeCredentialValue(env?.TURN_TOKEN_ID);
      const turnApiToken = normalizeCredentialValue(env?.TURN_API_TOKEN);

      if (turnTokenId && turnApiToken) {
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), 4000);
        try {
          const turnRes = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(turnTokenId)}/credentials/generate-ice-servers`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${turnApiToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ ttl: 86400 }),
            signal: abortController.signal,
          });

          if (turnRes.ok) {
            const turnData: any = await turnRes.json().catch(() => null);
            const sanitizedTurnServers = sanitizeIceServers(turnData);
            if (sanitizedTurnServers.length > 0) {
              const turnConfigured = sanitizedTurnServers.some((s: any) => {
                const u = Array.isArray(s.urls) ? s.urls : [s.urls];
                return u.some((item: string) => /^turns?:/i.test(item)) && Boolean(s.username && s.credential);
              });
              return jsonResponse({
                success: true,
                turnConfigured,
                iceServers: [...stunServers, ...sanitizedTurnServers],
              });
            }
          }
        } catch {
          // Fall back to static TURN or STUN on network, timeout, or API failure
        } finally {
          clearTimeout(timeoutId);
        }
      }

      const turnUrl = normalizeCredentialValue(env?.TURN_SERVER_URL);
      const turnUsername = normalizeCredentialValue(env?.TURN_USERNAME);
      const turnCredential = normalizeCredentialValue(env?.TURN_CREDENTIAL);
      const servers: any[] = [...stunServers];
      let staticTurnConfigured = false;
      if (turnUrl && turnUsername && turnCredential) {
        const rawUrls = turnUrl.split(',').map((s: string) => s.trim()).filter(Boolean);
        const sanitizedStaticTurn = sanitizeIceServers([
          {
            urls: rawUrls,
            username: turnUsername,
            credential: turnCredential,
          },
        ]);
        if (sanitizedStaticTurn.length > 0) {
          servers.push(...sanitizedStaticTurn);
          staticTurnConfigured = sanitizedStaticTurn.some((s: any) => {
            const u = Array.isArray(s.urls) ? s.urls : [s.urls];
            return u.some((item: string) => /^turns?:/i.test(item)) && Boolean(s.username && s.credential);
          });
        }
      }

      return jsonResponse({ success: true, turnConfigured: staticTurnConfigured, iceServers: servers });
    }

    // GET /api/webrtc/signaling/:userId/events
    const webrtcSseMatch = url.pathname.match(/^\/api\/webrtc\/signaling\/([^/]+)\/events\/?$/);
    if (webrtcSseMatch && request.method === 'GET') {
      const targetUserId = decodeURIComponent(webrtcSseMatch[1]);
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;
      if (authResult.verifiedUserId !== targetUserId) {
        return jsonResponse({ success: false, error: 'Unauthorized: Cannot subscribe to another user\'s signaling stream.' }, 403);
      }

      let intervalId: any = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (!workerUserSignalingStreams.has(targetUserId)) {
            workerUserSignalingStreams.set(targetUserId, new Set());
          }
          const controllers = workerUserSignalingStreams.get(targetUserId)!;
          controllers.add(controller);

          const encoder = new TextEncoder();
          try {
            controller.enqueue(encoder.encode(`event: connected\ndata: {"status":"connected","userId":"${targetUserId}"}\n\n`));
          } catch {
            if (intervalId) clearInterval(intervalId);
            controllers.delete(controller);
          }

          intervalId = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
            } catch {
              if (intervalId) clearInterval(intervalId);
              if (streamController) controllers.delete(streamController);
            }
          }, 15000);
        },
        cancel() {
          if (intervalId) clearInterval(intervalId);
          const controllers = workerUserSignalingStreams.get(targetUserId);
          if (controllers && streamController) {
            controllers.delete(streamController);
            if (controllers.size === 0) {
              workerUserSignalingStreams.delete(targetUserId);
            }
          }
        },
      });

      return new Response(readable, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    }

    const getCallDbEnv = () => ({
      supabaseUrl: baseSupabaseUrl,
      supabaseServiceKey,
    });

    const dispatchWebRTCEvent = async (targetUserId: string, eventName: string, data: any) => {
      try {
        broadcastToWorkerUser(targetUserId, eventName, data);
      } catch {
        // Non-fatal same-isolate SSE error
      }

      if (!supabaseClient || !targetUserId) return;
      const realtimePromise = databaseService
        .broadcastWebRTCEvent(targetUserId, eventName, data, supabaseClient)
        .catch(() => 'error');

      if (ctx?.waitUntil) {
        ctx.waitUntil(realtimePromise);
      } else {
        await realtimePromise;
      }
    };

    const recordAndBroadcastCallHistory = async (
      dbEnv: { supabaseUrl?: string; supabaseServiceKey?: string },
      supabaseClient: any,
      call: any,
      outcome: CallHistoryOutcome,
      durationSeconds?: number
    ) => {
      if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey || !call || !call.callId || !call.conversationId) return;
      const meta: CallActivityMetadata = {
        callId: call.callId,
        mediaKind: call.mediaKind || 'audio',
        outcome,
        initiator: call.initiator,
        callee: call.callee,
        durationSeconds: durationSeconds ?? call.durationSeconds ?? 0,
        endedReason: call.endedReason,
      };
      const messageId = deterministicCallHistoryMessageId(call.callId);
      const neutralContent = getCallHistoryNeutralContent(meta, 'en');
      const nowIso = new Date().toISOString();

      const msgRecord = {
        id: messageId,
        conversation_id: call.conversationId,
        sender_user_id: null,
        sender_guest_id: null,
        sender_nickname: 'System',
        sender_avatar: '🤖',
        is_system: true,
        content: neutralContent,
        link_preview: { callActivity: meta },
        created_at: call.endedAt ? new Date(call.endedAt).toISOString() : nowIso,
      };

      try {
        const res = await fetch(`${dbEnv.supabaseUrl}/rest/v1/messages`, {
          method: 'POST',
          headers: {
            apikey: dbEnv.supabaseServiceKey,
            Authorization: `Bearer ${dbEnv.supabaseServiceKey}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=ignore-duplicates,return=representation',
          },
          body: JSON.stringify(msgRecord),
        });

        if (res.ok) {
          const rows = await res.json().catch(() => []);
          if (Array.isArray(rows) && rows.length > 0) {
            const message: any = {
              id: messageId,
              conversationId: call.conversationId,
              senderId: 'system',
              senderNickname: 'System',
              senderAvatar: '🤖',
              senderType: 'system',
              content: neutralContent,
              linkPreview: { callActivity: meta },
              timestamp: msgRecord.created_at,
              isSystem: true,
              isDirect: true,
              status: 'delivered',
            };

            broadcastToConversation(call.conversationId, 'new_dm', message);
            if (call.initiator?.id) {
              broadcastToUser(call.initiator.id, 'incoming_dm', { conversationId: call.conversationId, message });
            }
            if (call.callee?.id) {
              broadcastToUser(call.callee.id, 'incoming_dm', { conversationId: call.conversationId, message });
            }

            if (supabaseClient) {
              await Promise.all([
                databaseService.broadcastDM(call.conversationId, call.initiator?.id, message, supabaseClient).catch(() => {}),
                databaseService.broadcastDM(call.conversationId, call.callee?.id, message, supabaseClient).catch(() => {}),
                databaseService.broadcastToUser(call.initiator?.id, 'incoming_dm', { conversationId: call.conversationId, message }, supabaseClient).catch(() => {}),
                databaseService.broadcastToUser(call.callee?.id, 'incoming_dm', { conversationId: call.conversationId, message }, supabaseClient).catch(() => {}),
              ]).catch(() => {});
            }
          }
        }
      } catch (e) {
        console.error('[Worker] recordAndBroadcastCallHistory error:', e);
      }
    };

    const emitTimedOutCallEvents = async (timedOutCalls?: any[]) => {
      if (!Array.isArray(timedOutCalls) || timedOutCalls.length === 0) return;
      const ringTimeoutSec = Math.round(CALL_RING_TIMEOUT_MS / 1000);
      for (const tc of timedOutCalls) {
        await recordAndBroadcastCallHistory(getCallDbEnv(), supabaseClient, tc, 'no_answer', 0);
        const timeoutPayload = {
          callId: tc.callId,
          conversationId: tc.conversationId,
          initiator: tc.initiator,
          callee: tc.callee,
          mediaKind: tc.mediaKind || 'audio',
          outcome: tc.outcome || 'no_answer',
          startedAt: tc.startedAt,
          endedAt: tc.endedAt,
          reason: tc.endedReason || `Missed call (no answer after ${ringTimeoutSec}s)`,
          timestamp: new Date().toISOString(),
        };
        await Promise.all([
          tc?.initiator?.id ? dispatchWebRTCEvent(tc.initiator.id, 'call_timeout', timeoutPayload) : Promise.resolve(),
          tc?.callee?.id ? dispatchWebRTCEvent(tc.callee.id, 'call_timeout', timeoutPayload) : Promise.resolve(),
        ]);
      }
    };

    // POST /api/webrtc/call/initiate
    if (url.pathname === '/api/webrtc/call/initiate' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      try {
        const body: any = await request.json();
        const { calleeId, mediaKind, conversationId } = body;
        const initiatorId = authResult.verifiedUserId;

        if (!calleeId || typeof calleeId !== 'string' || initiatorId === calleeId.trim()) {
          return jsonResponse({ success: false, error: 'Invalid callee specification.' }, 400);
        }

        const cleanCalleeId = calleeId.trim();

        if (mediaKind !== undefined && mediaKind !== 'audio' && mediaKind !== 'video') {
          return jsonResponse({ success: false, error: 'Invalid mediaKind. Must be audio or video.' }, 400);
        }

        const effectiveMediaKind: 'audio' | 'video' =
          mediaKind === 'audio' || mediaKind === 'video'
            ? mediaKind
            : authResult.isGuestCaller
            ? 'audio'
            : 'video';

        if (authResult.isGuestCaller && effectiveMediaKind !== 'audio') {
          return jsonResponse(
            {
              success: false,
              code: 'GUEST_VIDEO_CALL_FORBIDDEN',
              error: 'Forbidden: Guest users can only place audio calls. Register a free account to unlock video calls.',
            },
            403
          );
        }

        if (!conversationId || typeof conversationId !== 'string') {
          return jsonResponse({ success: false, error: 'Conversation identifier required to initiate a call.' }, 400);
        }

        const membershipCheck = await verifyCallConversationMembership(
          conversationId,
          initiatorId,
          cleanCalleeId,
          {
            supabaseUrl: baseSupabaseUrl,
            supabaseServiceKey,
          }
        );
        if (!membershipCheck.authorized) {
          return membershipCheck.errorResponse || jsonResponse({ success: false, error: 'Forbidden: Caller or callee is not a valid participant in this conversation.' }, 403);
        }

        if (authResult.isGuestCaller !== Boolean(membershipCheck.initiatorIsGuest)) {
          return jsonResponse(
            {
              success: false,
              code: 'CALLER_IDENTITY_MISMATCH',
              error: 'Forbidden: Caller authentication type does not match conversation membership.',
            },
            403
          );
        }

        if ((membershipCheck.initiatorIsGuest || membershipCheck.calleeIsGuest) && effectiveMediaKind !== 'audio') {
          return jsonResponse(
            {
              success: false,
              code: authResult.isGuestCaller ? 'GUEST_VIDEO_CALL_FORBIDDEN' : 'GUEST_PARTNER_VIDEO_FORBIDDEN',
              error: authResult.isGuestCaller
                ? 'Forbidden: Guest users can only place audio calls. Register a free account to unlock video calls.'
                : 'Forbidden: Video calls are not available with guest participants. Please place an audio call instead.',
            },
            403
          );
        }

        const createRes = await createDurableCallSession(getCallDbEnv(), {
          initiatorId,
          initiatorNickname: authResult.isGuestCaller
            ? authResult.guestSession?.nickname || 'Guest'
            : 'User',
          initiatorAvatar: authResult.isGuestCaller
            ? authResult.guestSession?.avatar || '⚡'
            : '👤',
          calleeId: cleanCalleeId,
          calleeNickname: 'User',
          calleeAvatar: '👤',
          mediaKind: effectiveMediaKind,
          conversationId: conversationId.trim(),
          initiatorIsGuest: Boolean(membershipCheck.initiatorIsGuest),
          calleeIsGuest: Boolean(membershipCheck.calleeIsGuest),
        });

        await emitTimedOutCallEvents(createRes.timedOutCalls);

        if (!createRes.ok || !createRes.data) {
          const derivedOutcome =
            createRes.outcome ||
            (createRes.code === 'CALLEE_CONNECTED_ELSEWHERE'
              ? 'connected_elsewhere'
              : createRes.code === 'CALLEE_BUSY' || createRes.code === 'INITIATOR_BUSY'
              ? 'busy'
              : undefined);

          if (createRes.code === 'CALLEE_BUSY' || createRes.code === 'CALLEE_CONNECTED_ELSEWHERE') {
            const summaryMap = await fetchCallParticipantSummaries(getCallDbEnv(), [initiatorId, cleanCalleeId]);
            const initSum = summaryMap.get(initiatorId) || { nickname: 'User', avatar: '👤' };
            const calleeSum = summaryMap.get(cleanCalleeId) || { nickname: 'User', avatar: '👤' };
            const busyCall = {
              callId: crypto.randomUUID(),
              conversationId: conversationId.trim(),
              initiator: { id: initiatorId, nickname: initSum.nickname, avatar: initSum.avatar },
              callee: { id: cleanCalleeId, nickname: calleeSum.nickname, avatar: calleeSum.avatar },
              mediaKind: effectiveMediaKind,
              endedReason: createRes.error,
              endedAt: Date.now(),
              durationSeconds: 0,
            };
            const outcome = createRes.code === 'CALLEE_CONNECTED_ELSEWHERE' ? 'connected_elsewhere' : 'busy';
            await recordAndBroadcastCallHistory(getCallDbEnv(), supabaseClient, busyCall, outcome, 0);
          }

          return jsonResponse(
            {
              success: false,
              code: createRes.code,
              ...(derivedOutcome ? { outcome: derivedOutcome } : {}),
              error: createRes.error || 'Failed to initiate call session.',
            },
            createRes.status
          );
        }

        const callSession = createRes.data;
        await dispatchWebRTCEvent(cleanCalleeId, 'incoming_call', {
          callId: callSession.callId,
          initiator: callSession.initiator,
          callee: callSession.callee,
          mediaKind: callSession.mediaKind,
          conversationId: callSession.conversationId,
          status: callSession.status,
          startedAt: callSession.startedAt,
          timestamp: new Date().toISOString(),
        });

        return jsonResponse({ success: true, call: callSession });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed call initiation request.' }, 400);
      }
    }

    // POST /api/webrtc/call/accept
    if (url.pathname === '/api/webrtc/call/accept' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      try {
        const body: any = await request.json();
        const { callId } = body;
        if (!callId || typeof callId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid callId is required.' }, 400);
        }

        const acceptRes = await acceptDurableCall(getCallDbEnv(), callId.trim(), authResult.verifiedUserId);
        await emitTimedOutCallEvents(acceptRes.timedOutCalls);

        if (!acceptRes.ok || !acceptRes.data) {
          return jsonResponse(
            { success: false, code: acceptRes.code, error: acceptRes.error || 'Call session not found.' },
            acceptRes.status
          );
        }

        const call = acceptRes.data;
        await dispatchWebRTCEvent(call.initiator.id, 'call_accepted', {
          callId: call.callId,
          calleeId: authResult.verifiedUserId,
          timestamp: new Date().toISOString(),
        });

        return jsonResponse({ success: true, call });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed call acceptance request.' }, 400);
      }
    }

    // POST /api/webrtc/call/reject
    if (url.pathname === '/api/webrtc/call/reject' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      try {
        const body: any = await request.json();
        const { callId, reason } = body;
        if (!callId || typeof callId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid callId is required.' }, 400);
        }

        const rejectRes = await rejectDurableCall(
          getCallDbEnv(),
          callId.trim(),
          authResult.verifiedUserId,
          reason
        );
        await emitTimedOutCallEvents(rejectRes.timedOutCalls);

        if (!rejectRes.ok || !rejectRes.data) {
          return jsonResponse(
            { success: false, code: rejectRes.code, error: rejectRes.error || 'Call session not found.' },
            rejectRes.status
          );
        }

        const call = rejectRes.data;
        if (!rejectRes.alreadyTerminal) {
          const outcome = call.outcome || (call.callee.id === authResult.verifiedUserId ? 'declined' : 'cancelled');
          const historyOutcome = (outcome === 'accepted' ? 'completed' : outcome) as any;
          await recordAndBroadcastCallHistory(getCallDbEnv(), supabaseClient, call, historyOutcome, 0);

          const notifyTarget =
            call.callee.id === authResult.verifiedUserId ? call.initiator.id : call.callee.id;
          await dispatchWebRTCEvent(notifyTarget, 'call_rejected', {
            callId: call.callId,
            reason: call.endedReason || 'Call declined',
            outcome,
            calleeNickname: call.callee.nickname,
            timestamp: new Date().toISOString(),
          });
        }

        return jsonResponse({ success: true, call });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed call rejection request.' }, 400);
      }
    }

    // POST /api/webrtc/call/end
    if (url.pathname === '/api/webrtc/call/end' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      try {
        const body: any = await request.json();
        const { callId, reason, connectedAtMs, connectedDurationSeconds } = body;
        if (!callId || typeof callId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid callId is required.' }, 400);
        }

        const endRes = await endDurableCall(
          getCallDbEnv(),
          callId.trim(),
          authResult.verifiedUserId,
          reason,
          Date.now(),
          {
            ...(typeof connectedAtMs === 'number' ? { connectedAtMs } : {}),
            ...(typeof connectedDurationSeconds === 'number' ? { connectedDurationSeconds } : {}),
          }
        );
        await emitTimedOutCallEvents(endRes.timedOutCalls);

        if (!endRes.ok || !endRes.data) {
          return jsonResponse(
            { success: false, code: endRes.code, error: endRes.error || 'Call session not found.' },
            endRes.status
          );
        }

        const call = endRes.data;
        if (!endRes.alreadyTerminal) {
          const outcome = call.outcome === 'declined' ? 'declined' : call.outcome === 'cancelled' ? 'cancelled' : call.status === 'rejected' ? 'declined' : 'completed';
          await recordAndBroadcastCallHistory(getCallDbEnv(), supabaseClient, call, outcome, call.durationSeconds);

          const otherUserId =
            call.initiator.id === authResult.verifiedUserId ? call.callee.id : call.initiator.id;
          await dispatchWebRTCEvent(otherUserId, 'call_ended', {
            callId: call.callId,
            endedBy: authResult.verifiedUserId,
            reason: call.endedReason || 'Call ended',
            outcome,
            durationSeconds: call.durationSeconds,
            timestamp: new Date().toISOString(),
          });
        }

        return jsonResponse({ success: true, call });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed call end request.' }, 400);
      }
    }

    // POST /api/webrtc/signal
    if (url.pathname === '/api/webrtc/signal' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      try {
        const body: any = await request.json();
        const { callId, type, payload } = body;

        if (!callId || typeof callId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid callId is required.' }, 400);
        }

        if (!type || typeof type !== 'string' || !ALLOWED_SIGNAL_TYPES.includes(type as AllowedSignalType)) {
          return jsonResponse({ success: false, error: `Invalid signal type. Allowed types: ${ALLOWED_SIGNAL_TYPES.join(', ')}.` }, 400);
        }

        if (payload === undefined) {
          return jsonResponse({ success: false, error: 'Signal payload is required.' }, 400);
        }

        const payloadStr = JSON.stringify(payload);
        if (payloadStr.length > 65536) {
          return jsonResponse({ success: false, error: 'Payload exceeds maximum allowed size (64KB).' }, 413);
        }

        const sigRes = await postDurableCallSignal(getCallDbEnv(), {
          callId: callId.trim(),
          senderId: authResult.verifiedUserId,
          type: type as AllowedSignalType,
          payload,
        });
        await emitTimedOutCallEvents(sigRes.timedOutCalls);

        if (!sigRes.ok || !sigRes.data) {
          return jsonResponse(
            { success: false, code: sigRes.code, error: sigRes.error || 'Failed to relay WebRTC signal.' },
            sigRes.status
          );
        }

        const { signal } = sigRes.data;
        await dispatchWebRTCEvent(signal.receiverId, 'webrtc_signal', signal);

        return jsonResponse({ success: true, signal });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed signaling request.' }, 400);
      }
    }

    // GET /api/webrtc/call/active
    if (url.pathname === '/api/webrtc/call/active' && request.method === 'GET') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const activeRes = await getActiveCallForUserDurable(getCallDbEnv(), authResult.verifiedUserId);
      await emitTimedOutCallEvents(activeRes.timedOutCalls);

      if (!activeRes.ok) {
        return jsonResponse(
          { success: false, code: activeRes.code, error: activeRes.error || 'Failed to query active call.' },
          activeRes.status
        );
      }

      return jsonResponse({ success: true, call: activeRes.data || null });
    }

    // GET /api/webrtc/calls/missed (also /api/webrtc/call/missed before :callId match)
    if (
      (url.pathname === '/api/webrtc/calls/missed' || url.pathname === '/api/webrtc/call/missed') &&
      request.method === 'GET'
    ) {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const sinceParam = url.searchParams.get('since');
      let sinceMs: number | undefined = undefined;
      if (sinceParam) {
        const asNum = Number(sinceParam);
        if (Number.isFinite(asNum) && asNum > 0) {
          sinceMs = asNum;
        } else {
          const asDate = Date.parse(sinceParam);
          if (Number.isFinite(asDate) && asDate > 0) sinceMs = asDate;
        }
      }

      const reaped = await reapStaleCalls(getCallDbEnv(), [authResult.verifiedUserId]);
      await emitTimedOutCallEvents(reaped);

      const missedRes = await getMissedCallsForUserDurable(
        getCallDbEnv(),
        authResult.verifiedUserId,
        sinceMs
      );
      if (!missedRes.ok) {
        return jsonResponse(
          { success: false, code: missedRes.code, error: missedRes.error || 'Failed to load missed calls.' },
          missedRes.status
        );
      }

      return jsonResponse({ success: true, calls: missedRes.data || [] });
    }

    // GET /api/webrtc/call/:callId/signals
    const signalsMatch = url.pathname.match(/^\/api\/webrtc\/call\/([^/]+)\/signals\/?$/);
    if (signalsMatch && request.method === 'GET') {
      const callId = safeDecodeURIComponent(signalsMatch[1]);
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const afterParam = url.searchParams.get('after') || undefined;
      const sigListRes = await getCallSignalsDurable(
        getCallDbEnv(),
        callId,
        authResult.verifiedUserId,
        afterParam
      );
      await emitTimedOutCallEvents(sigListRes.timedOutCalls);

      if (!sigListRes.ok) {
        return jsonResponse(
          { success: false, code: sigListRes.code, error: sigListRes.error || 'Call session not found.' },
          sigListRes.status
        );
      }

      return jsonResponse({ success: true, signals: sigListRes.data || [] });
    }

    // GET /api/webrtc/call/:callId
    const callGetMatch = url.pathname.match(/^\/api\/webrtc\/call\/([^/]+)\/?$/);
    if (callGetMatch && request.method === 'GET') {
      const callId = safeDecodeURIComponent(callGetMatch[1]);
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const callRes = await getDurableCallById(getCallDbEnv(), callId);
      await emitTimedOutCallEvents(callRes.timedOutCalls);

      if (!callRes.ok || !callRes.data) {
        return jsonResponse(
          { success: false, code: callRes.code, error: callRes.error || 'Call session not found.' },
          callRes.status
        );
      }

      const call = callRes.data;
      if (call.initiator.id !== authResult.verifiedUserId && call.callee.id !== authResult.verifiedUserId) {
        return jsonResponse({ success: false, error: 'Unauthorized: You are not a participant in this call.' }, 403);
      }
      return jsonResponse({ success: true, call });
    }

    // -------------------------------------------------------------------------
    // ROOM LIVE BROADCAST (CLOUDFLARE CALLS / REALTIME SFU) API ROUTES
    // -------------------------------------------------------------------------
    const getBroadcastCallsConfig = () => {
      const callsAppId =
        normalizeCredentialValue(env?.CALLS_APP_ID) ||
        normalizeCredentialValue(env?.CLOUDFLARE_CALLS_APP_ID);
      const callsAppSecret =
        normalizeCredentialValue(env?.CALLS_APP_SECRET) ||
        normalizeCredentialValue(env?.CLOUDFLARE_CALLS_APP_SECRET);
      const missingBindings: string[] = [];
      if (!callsAppId) missingBindings.push('CALLS_APP_ID');
      if (!callsAppSecret) missingBindings.push('CALLS_APP_SECRET');
      return {
        callsAppId,
        callsAppSecret,
        isConfigured: Boolean(callsAppId && callsAppSecret),
        missingBindings,
      };
    };

    const getBroadcastDbEnv = () => ({
      supabaseUrl: baseSupabaseUrl,
      supabaseServiceKey,
    });

    const isBroadcastRoomAdult = (roomIdOrSlug: string): boolean => {
      if (!roomIdOrSlug) return false;
      const normalized = normalizeBroadcastRoomId(roomIdOrSlug);
      return isAdultRoom(roomIdOrSlug) || isAdultRoom(normalized);
    };

    const getSensitiveSecretsForRedaction = (callsCfg: { callsAppId: string; callsAppSecret: string }): string[] => {
      return [
        callsCfg.callsAppSecret,
        callsCfg.callsAppId,
        supabaseServiceKey,
        supabaseAnonKey,
        normalizeCredentialValue(env?.GUEST_SESSION_SECRET),
        normalizeCredentialValue(env?.SFU_TOKEN_SECRET),
        guestSecretInfo?.secret || '',
      ].filter((s) => typeof s === 'string' && s.length >= 4);
    };

    const sanitizeUpstreamContentType = (rawHeader: string | null): string | undefined => {
      if (!rawHeader || typeof rawHeader !== 'string') return undefined;
      const mime = rawHeader.split(';')[0]?.trim().toLowerCase();
      if (!mime || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) return undefined;
      return mime.slice(0, 64);
    };

    const sanitizeUpstreamErrorCode = (
      rawCode: unknown,
      secretsToRedact: string[] = []
    ): string | undefined => {
      if (rawCode === null || rawCode === undefined) return undefined;
      const str = String(rawCode).trim();
      if (!str || str.length > 64) return undefined;
      if (!/^[a-zA-Z0-9._:-]+$/.test(str)) return undefined;
      for (const sec of secretsToRedact) {
        if (sec && str.includes(sec)) return undefined;
      }
      return str;
    };

    const sanitizeUpstreamErrorDescription = (
      rawDesc: unknown,
      secretsToRedact: string[] = []
    ): string | undefined => {
      if (typeof rawDesc !== 'string') return undefined;
      let clean = rawDesc.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
      if (!clean) return undefined;
      // Do not echo HTML error pages from gateways/CDNs
      if (/<\/?[a-z][^>]*>/i.test(clean)) return undefined;

      for (const sec of secretsToRedact) {
        if (sec && clean.includes(sec)) {
          clean = clean.split(sec).join('[REDACTED]');
        }
      }
      clean = clean
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
        .replace(/(?:authorization|api[_-]?key|secret|token)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED_CREDENTIAL]')
        .replace(/https?:\/\/rtc\.live\.cloudflare\.com\/[^\s"']+/gi, '[REDACTED_SFU_URL]')
        .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?/g, '[REDACTED_JWT]')
        .replace(/vx_[a-z0-9_]+_[A-Za-z0-9._-]+/gi, '[REDACTED_TOKEN]')
        .replace(/\b[0-9a-f]{32,}\b/gi, '[REDACTED_ID]');

      clean = clean.trim();
      if (!clean) return undefined;
      if (clean.length > 160) {
        clean = `${clean.slice(0, 157)}...`;
      }
      return clean;
    };

    const extractSafeCloudflareErrorFields = (
      parsedBody: any,
      secretsToRedact: string[]
    ): { upstreamErrorCode?: string; upstreamErrorDescription?: string } => {
      if (!parsedBody || typeof parsedBody !== 'object') return {};
      const firstCfErr = Array.isArray(parsedBody.errors) && parsedBody.errors[0] && typeof parsedBody.errors[0] === 'object'
        ? parsedBody.errors[0]
        : null;
      const upstreamErrorCode = sanitizeUpstreamErrorCode(
        parsedBody.errorCode ?? firstCfErr?.code ?? parsedBody.code,
        secretsToRedact
      );
      const upstreamErrorDescription = sanitizeUpstreamErrorDescription(
        parsedBody.errorDescription ?? firstCfErr?.message ?? parsedBody.message ?? parsedBody.error,
        secretsToRedact
      );
      return {
        ...(upstreamErrorCode ? { upstreamErrorCode } : {}),
        ...(upstreamErrorDescription ? { upstreamErrorDescription } : {}),
      };
    };

    const sfuTimeoutMs =
      typeof (env as any)?.SFU_TIMEOUT_MS === 'number' && (env as any).SFU_TIMEOUT_MS > 0
        ? (env as any).SFU_TIMEOUT_MS
        : (typeof (env as any)?.SFU_TIMEOUT_MS === 'string' && parseInt((env as any).SFU_TIMEOUT_MS, 10) > 0
            ? parseInt((env as any).SFU_TIMEOUT_MS, 10)
            : 8000);

    const createCloudflareSfuSession = async (
      callsCfg: { callsAppId: string; callsAppSecret: string },
      role: 'publisher' | 'subscriber'
    ): Promise<
      | { ok: true; sessionId: string; correlationId: string; upstreamStatus: number }
      | {
          ok: false;
          httpStatus: number;
          body: {
            success: false;
            code: string;
            correlationId: string;
            error: string;
            upstreamStatus?: number;
            upstreamContentType?: string;
            upstreamErrorCode?: string;
            upstreamErrorDescription?: string;
          };
        }
    > => {
      const correlationId = `sfu_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const secretsToRedact = getSensitiveSecretsForRedaction(callsCfg);
      const abortController = new AbortController();
      const timeoutId = setTimeout(() => abortController.abort(), sfuTimeoutMs);

      let sfuRes: Response;
      let rawText = '';
      try {
        // Matches official Cloudflare Realtime SFU POST /v1/apps/{appId}/sessions/new (no request body required)
        sfuRes = await fetch(
          `https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(callsCfg.callsAppId)}/sessions/new`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${callsCfg.callsAppSecret}`,
              Accept: 'application/json',
            },
            signal: abortController.signal,
          }
        );

        rawText = await sfuRes.text();
      } catch (err: any) {
        const isTimeout = abortController.signal.aborted || err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('abort');
        const code = isTimeout ? 'SFU_UPSTREAM_TIMEOUT' : 'SFU_UPSTREAM_NETWORK_ERROR';
        const error = isTimeout
          ? 'Cloudflare Realtime SFU session creation timed out before responding.'
          : 'Unable to reach Cloudflare Realtime SFU upstream service due to a network error.';
        const httpStatus = isTimeout ? 504 : 502;
        console.warn(
          '[SFU] Session creation transport error',
          JSON.stringify({ correlationId, role, code, isTimeout })
        );
        return {
          ok: false,
          httpStatus,
          body: { success: false, code, correlationId, error },
        };
      } finally {
        clearTimeout(timeoutId);
      }

      const upstreamStatus = sfuRes.status;
      const upstreamContentType = sanitizeUpstreamContentType(sfuRes.headers.get('content-type'));

      let parsedBody: any = null;
      let jsonValid = false;
      if (rawText && rawText.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawText);
          jsonValid = true;
        } catch {
          jsonValid = false;
        }
      }

      const safeCfErr = jsonValid ? extractSafeCloudflareErrorFields(parsedBody, secretsToRedact) : {};

      if (!sfuRes.ok) {
        let code = 'SFU_UPSTREAM_HTTP_ERROR';
        let httpStatus = 502;
        let error = `Cloudflare Realtime SFU returned an unexpected HTTP ${upstreamStatus} response.`;

        if (upstreamStatus === 401) {
          code = 'SFU_UPSTREAM_AUTH_FAILED';
          error = 'Cloudflare Realtime SFU rejected upstream authentication credentials (HTTP 401).';
        } else if (upstreamStatus === 403) {
          code = 'SFU_UPSTREAM_FORBIDDEN';
          error = 'Cloudflare Realtime SFU denied access for this SFU application (HTTP 403).';
        } else if (upstreamStatus === 404) {
          code = 'SFU_UPSTREAM_NOT_FOUND';
          error = 'Cloudflare Realtime SFU application endpoint was not found (HTTP 404).';
        } else if (upstreamStatus === 400 || upstreamStatus === 422) {
          code = 'SFU_UPSTREAM_BAD_REQUEST';
          error = `Cloudflare Realtime SFU rejected the session creation request (HTTP ${upstreamStatus}).`;
        } else if (upstreamStatus === 429) {
          code = 'SFU_UPSTREAM_RATE_LIMITED';
          httpStatus = 503;
          error = 'Cloudflare Realtime SFU rate-limited session creation (HTTP 429). Please retry shortly.';
        } else if (upstreamStatus >= 500) {
          code = 'SFU_UPSTREAM_SERVER_ERROR';
          error = `Cloudflare Realtime SFU encountered an upstream server error (HTTP ${upstreamStatus}).`;
        }

        console.warn(
          '[SFU] Session creation HTTP failure',
          JSON.stringify({
            correlationId,
            role,
            code,
            upstreamStatus,
            ...(upstreamContentType ? { upstreamContentType } : {}),
            ...safeCfErr,
          })
        );

        return {
          ok: false,
          httpStatus,
          body: {
            success: false,
            code,
            correlationId,
            error,
            upstreamStatus,
            ...(upstreamContentType ? { upstreamContentType } : {}),
            ...safeCfErr,
          },
        };
      }

      if (!jsonValid || !parsedBody || typeof parsedBody !== 'object') {
        const code = 'SFU_UPSTREAM_INVALID_JSON';
        console.warn(
          '[SFU] Session creation invalid JSON response',
          JSON.stringify({
            correlationId,
            role,
            code,
            upstreamStatus,
            ...(upstreamContentType ? { upstreamContentType } : {}),
          })
        );
        return {
          ok: false,
          httpStatus: 502,
          body: {
            success: false,
            code,
            correlationId,
            error: 'Cloudflare Realtime SFU returned an unreadable non-JSON response.',
            upstreamStatus,
            ...(upstreamContentType ? { upstreamContentType } : {}),
          },
        };
      }

      const rawSessionId = typeof parsedBody.sessionId === 'string' ? parsedBody.sessionId.trim() : '';
      if (safeCfErr.upstreamErrorCode || !rawSessionId) {
        const code = safeCfErr.upstreamErrorCode ? 'SFU_UPSTREAM_REJECTED' : 'SFU_INVALID_SESSION_RESPONSE';
        const error = safeCfErr.upstreamErrorCode
          ? 'Cloudflare Realtime SFU rejected session creation.'
          : 'Cloudflare Realtime SFU response did not include a valid sessionId.';
        console.warn(
          '[SFU] Session creation missing or rejected sessionId',
          JSON.stringify({
            correlationId,
            role,
            code,
            upstreamStatus,
            ...(upstreamContentType ? { upstreamContentType } : {}),
            ...safeCfErr,
          })
        );
        return {
          ok: false,
          httpStatus: 502,
          body: {
            success: false,
            code,
            correlationId,
            error,
            upstreamStatus,
            ...(upstreamContentType ? { upstreamContentType } : {}),
            ...safeCfErr,
          },
        };
      }

      return {
        ok: true,
        sessionId: rawSessionId,
        correlationId,
        upstreamStatus,
      };
    };

    const inspectSfuResponseError = (
      sfuData: any,
      secretsToRedact: string[] = []
    ): { hasError: boolean; code?: string; message?: string } => {
      if (!sfuData || typeof sfuData !== 'object') {
        return { hasError: true, code: 'MALFORMED_SFU_RESPONSE', message: 'Malformed response from Cloudflare Realtime SFU.' };
      }
      if (sfuData.errorCode) {
        return {
          hasError: true,
          code: sanitizeUpstreamErrorCode(sfuData.errorCode, secretsToRedact) || 'SFU_ERROR',
          message:
            sanitizeUpstreamErrorDescription(sfuData.errorDescription, secretsToRedact) ||
            sanitizeUpstreamErrorCode(sfuData.errorCode, secretsToRedact) ||
            'Cloudflare Realtime SFU error.',
        };
      }
      if (Array.isArray(sfuData.tracks)) {
        const erroredTrack = sfuData.tracks.find((t: any) => t && t.errorCode);
        if (erroredTrack) {
          return {
            hasError: true,
            code: sanitizeUpstreamErrorCode(erroredTrack.errorCode, secretsToRedact) || 'SFU_TRACK_ERROR',
            message:
              sanitizeUpstreamErrorDescription(erroredTrack.errorDescription, secretsToRedact) ||
              sanitizeUpstreamErrorCode(erroredTrack.errorCode, secretsToRedact) ||
              'Cloudflare Realtime SFU track error.',
          };
        }
      }
      return { hasError: false };
    };

    // GET /api/broadcast/status
    if (url.pathname === '/api/broadcast/status' && request.method === 'GET') {
      const callsCfg = getBroadcastCallsConfig();
      const registryConfigured = Boolean(baseSupabaseUrl && supabaseServiceKey);
      return jsonResponse({
        success: true,
        sfuConfigured: callsCfg.isConfigured,
        registryConfigured,
        missingBindings: callsCfg.isConfigured ? [] : callsCfg.missingBindings,
      });
    }

    // GET /api/broadcast/room/:roomId
    const broadcastRoomMatch = url.pathname.match(/^\/api\/broadcast\/room\/([^/]+)\/?$/);
    if (broadcastRoomMatch && request.method === 'GET') {
      const rawRoomId = safeDecodeURIComponent(broadcastRoomMatch[1]);
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      if (isBroadcastRoomAdult(rawRoomId) && !isAuthorizedForAdultRoom(authResult)) {
        return jsonResponse({ success: false, error: 'Forbidden: 18+ age verification required for this room.' }, 403);
      }

      const callsCfg = getBroadcastCallsConfig();
      const registryRes = await listActiveRoomBroadcasts(getBroadcastDbEnv(), rawRoomId);
      if (!registryRes.ok) {
        return jsonResponse(
          {
            success: false,
            sfuConfigured: callsCfg.isConfigured,
            broadcasts: [],
            code: registryRes.code,
            error: registryRes.error || 'Failed to read active room broadcasts from durable registry.',
          },
          registryRes.status
        );
      }

      const sanitizedBroadcasts = (registryRes.data || []).map((b) => ({
        ...b,
        videoFileName: undefined,
        isLooping: undefined,
        ...(b.broadcasterId !== authResult.verifiedUserId ? { sourceType: undefined } : {}),
      }));

      return jsonResponse({
        success: true,
        sfuConfigured: callsCfg.isConfigured,
        broadcasts: sanitizedBroadcasts,
      });
    }

    // POST /api/broadcast/start
    if (url.pathname === '/api/broadcast/start' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      if (authResult.isGuestCaller) {
        return jsonResponse({ success: false, error: 'Guests cannot start a room live broadcast.' }, 403);
      }

      const bcastStandingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        false,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (bcastStandingBlock) return bcastStandingBlock;

      try {
        const body: any = await request.json();
        const { roomId, sourceType, videoFileName } = body;
        if (!roomId || typeof roomId !== 'string' || !roomId.trim()) {
          return jsonResponse({ success: false, error: 'Valid roomId is required.' }, 400);
        }

        if (isBroadcastRoomAdult(roomId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({ success: false, error: 'Forbidden: 18+ age verification required to broadcast in this room.' }, 403);
        }

        const callsCfg = getBroadcastCallsConfig();
        if (!callsCfg.isConfigured) {
          return jsonResponse({
            success: false,
            unavailable: true,
            missingBindings: callsCfg.missingBindings,
            error: 'Cloudflare Realtime SFU credentials (CALLS_APP_ID, CALLS_APP_SECRET) are not configured on this Worker environment.',
          }, 503);
        }

        if (!baseSupabaseUrl || !supabaseServiceKey) {
          return jsonResponse({
            success: false,
            code: 'BROADCAST_REGISTRY_UNAVAILABLE',
            error: 'Durable broadcast registry requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
          }, 503);
        }

        const sessionRes = await createCloudflareSfuSession(callsCfg, 'publisher');
        if (!sessionRes.ok) {
          return jsonResponse(sessionRes.body, sessionRes.httpStatus);
        }
        const sfuSessionId = sessionRes.sessionId;

        const broadcasterProfile = await fetchMemberProfile(
          authResult.verifiedUserId,
          {
            supabaseUrl: baseSupabaseUrl,
            supabaseServiceKey,
          },
          authResult.cachedMemberProfile
        );

        const isLocalVideo = sourceType === 'local_video';
        const cleanFileName =
          videoFileName && typeof videoFileName === 'string'
            ? sanitizeDisplayFileName(videoFileName.replace(/^.*[\\\/]/, '')).slice(0, 100)
            : undefined;

        const broadcastId = `bcast_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
        const createRes = await createBroadcastRecord(getBroadcastDbEnv(), {
          id: broadcastId,
          roomId: normalizeBroadcastRoomId(roomId),
          broadcasterId: authResult.verifiedUserId,
          broadcasterNickname: broadcasterProfile.nickname,
          broadcasterAvatar: broadcasterProfile.avatar,
          sessionId: sfuSessionId,
          sourceType: isLocalVideo ? 'local_video' : 'camera',
          videoFileName: cleanFileName,
          isLooping: isLocalVideo,
        });

        if (!createRes.ok || !createRes.data) {
          return jsonResponse(
            {
              success: false,
              code: createRes.code,
              error: createRes.error || 'Failed to register broadcast in durable registry.',
            },
            createRes.status
          );
        }

        return jsonResponse({ success: true, broadcast: createRes.data });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed start broadcast request.' }, 400);
      }
    }

    // POST /api/broadcast/tracks/new
    if (url.pathname === '/api/broadcast/tracks/new' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const callsCfg = getBroadcastCallsConfig();
      if (!callsCfg.isConfigured) {
        return jsonResponse({
          success: false,
          unavailable: true,
          error: 'Cloudflare Realtime SFU credentials are not configured.',
        }, 503);
      }

      try {
        const body: any = await request.json();
        const {
          broadcastId,
          sessionId,
          sessionDescription,
          tracks,
          trackMeta,
          waitForIceConnected,
        } = body;

        if (!sessionId || typeof sessionId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid SFU sessionId is required.' }, 400);
        }
        if (!Array.isArray(tracks) || tracks.length === 0) {
          return jsonResponse({ success: false, error: 'At least one track descriptor is required.' }, 400);
        }
        if (authResult.isGuestCaller) {
          return jsonResponse({ success: false, error: 'Guests cannot publish broadcast media tracks.' }, 403);
        }
        if (tracks.some((t: any) => !t || t.location !== 'local')) {
          return jsonResponse({ success: false, error: 'Forbidden: Only local track publication is permitted on this endpoint.' }, 403);
        }
        if (!broadcastId || typeof broadcastId !== 'string' || !broadcastId.trim()) {
          return jsonResponse({ success: false, error: 'Valid broadcastId is required when publishing tracks.' }, 400);
        }
        if (!sessionDescription || typeof sessionDescription.sdp !== 'string') {
          return jsonResponse({ success: false, error: 'Publisher SDP sessionDescription is required for local tracks.' }, 400);
        }

        const existing = await getBroadcastById(getBroadcastDbEnv(), broadcastId);
        if (!existing.ok || !existing.data) {
          return jsonResponse({ success: false, code: existing.code, error: existing.error || 'Broadcast not found.' }, existing.status);
        }
        if (existing.data.broadcasterId !== authResult.verifiedUserId) {
          return jsonResponse({ success: false, error: 'Unauthorized: Only the broadcaster can publish tracks to this broadcast.' }, 403);
        }
        if (existing.data.sessionId !== sessionId) {
          return jsonResponse({ success: false, error: 'SFU session mismatch for this broadcast.' }, 403);
        }
        if (existing.data.status === 'ended') {
          return jsonResponse({ success: false, error: 'Broadcast session has already ended or expired.' }, 409);
        }
        if (isBroadcastRoomAdult(existing.data.roomId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({ success: false, error: 'Forbidden: 18+ age verification required for this room.' }, 403);
        }

        const hasLocalPublish = true;

        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), sfuTimeoutMs);
        let sfuRes: Response;
        let sfuData: any = null;
        try {
          const payload: Record<string, any> = { tracks };
          if (sessionDescription) {
            payload.sessionDescription = sessionDescription;
          }
          sfuRes = await fetch(
            `https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(callsCfg.callsAppId)}/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${callsCfg.callsAppSecret}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(payload),
              signal: abortController.signal,
            }
          );
          sfuData = await sfuRes.json().catch(() => null);
        } catch (sfuErr: any) {
          const isTimeout =
            abortController.signal.aborted ||
            sfuErr?.name === 'AbortError' ||
            String(sfuErr?.message || '').toLowerCase().includes('abort');
          return jsonResponse(
            {
              success: false,
              code: isTimeout ? 'SFU_UPSTREAM_TIMEOUT' : 'SFU_UPSTREAM_NETWORK_ERROR',
              error: isTimeout
                ? 'SFU track negotiation timed out before responding.'
                : 'Unable to reach SFU upstream service during track publication.',
            },
            isTimeout ? 504 : 502
          );
        } finally {
          clearTimeout(timeoutId);
        }

        const secretsToRedact = getSensitiveSecretsForRedaction(callsCfg);
        if (!sfuRes.ok) {
          const safeCfErr = extractSafeCloudflareErrorFields(sfuData, secretsToRedact);
          return jsonResponse(
            {
              success: false,
              code: safeCfErr.upstreamErrorCode || 'SFU_TRACKS_FAILED',
              error: safeCfErr.upstreamErrorDescription || `SFU track negotiation failed (HTTP ${sfuRes.status}).`,
              upstreamStatus: sfuRes.status,
            },
            sfuRes.status >= 400 && sfuRes.status < 500 ? 400 : 502
          );
        }

        const sfuCheck = inspectSfuResponseError(sfuData, secretsToRedact);
        if (sfuCheck.hasError) {
          return jsonResponse(
            {
              success: false,
              code: sfuCheck.code || 'SFU_TRACK_ERROR',
              error: sfuCheck.message || 'Cloudflare Calls SFU rejected one or more tracks.',
              data: sfuData,
            },
            sfuCheck.code === 'not_found_track_error' ? 409 : 502
          );
        }

        let updatedBroadcast: any = undefined;
        if (hasLocalPublish && broadcastId) {
          const requestedDescriptors = Array.isArray(trackMeta) && trackMeta.length > 0
            ? trackMeta
            : tracks.map((t: any) => ({
                trackName: t.trackName,
                mid: t.mid,
                kind: t.kind || (String(t.trackName || '').includes('audio') ? 'audio' : 'video'),
              }));

          const sfuTracks = Array.isArray(sfuData?.tracks) ? sfuData.tracks : [];
          const confirmedTracks = sanitizePublishedTracks(
            requestedDescriptors.filter((d: any) => {
              if (!sfuTracks.length) return true;
              const match = sfuTracks.find(
                (st: any) => st?.trackName === d.trackName || (d.mid && st?.mid === d.mid)
              );
              return !match || !match.errorCode;
            })
          );

          const pubRes = await markBroadcastPublished(getBroadcastDbEnv(), {
            broadcastId,
            broadcasterId: authResult.verifiedUserId,
            sessionId,
            tracks: confirmedTracks,
            promoteToLive: !waitForIceConnected,
          });

          if (!pubRes.ok) {
            return jsonResponse(
              {
                success: false,
                code: pubRes.code,
                error: pubRes.error || 'Failed to persist published tracks in durable registry.',
              },
              pubRes.status
            );
          }
          updatedBroadcast = pubRes.data;
        }

        return jsonResponse({
          success: true,
          data: sfuData,
          ...(updatedBroadcast ? { broadcast: updatedBroadcast } : {}),
        });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed tracks request.' }, 400);
      }
    }

    // POST /api/broadcast/renegotiate
    if (url.pathname === '/api/broadcast/renegotiate' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const callsCfg = getBroadcastCallsConfig();
      if (!callsCfg.isConfigured) {
        return jsonResponse({
          success: false,
          unavailable: true,
          error: 'Cloudflare Realtime SFU credentials are not configured.',
        }, 503);
      }

      try {
        const body: any = await request.json();
        const { sessionId, sessionDescription, broadcastId, subscriberToken } = body;

        if (!broadcastId || typeof broadcastId !== 'string' || !broadcastId.trim()) {
          return jsonResponse({ success: false, error: 'Valid broadcastId is required to authorize SFU renegotiation.' }, 400);
        }
        if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
          return jsonResponse({ success: false, error: 'Valid sessionId is required.' }, 400);
        }
        const cleanSessionId = sessionId.trim();
        if (
          !sessionDescription ||
          typeof sessionDescription !== 'object' ||
          (sessionDescription.type !== 'answer' && sessionDescription.type !== 'offer') ||
          typeof sessionDescription.sdp !== 'string' ||
          !sessionDescription.sdp.trim()
        ) {
          return jsonResponse({ success: false, error: 'Valid SDP sessionDescription is required.' }, 400);
        }

        // Authoritative broadcast lookup & lifecycle validation from durable registry
        const existing = await getBroadcastById(getBroadcastDbEnv(), broadcastId.trim());
        if (!existing.ok || !existing.data) {
          return jsonResponse({ success: false, code: existing.code, error: existing.error || 'Broadcast not found.' }, existing.status);
        }

        const broadcast = existing.data;
        if (broadcast.status === 'ended') {
          return jsonResponse({ success: false, code: 'BROADCAST_ENDED', error: 'Broadcast session has ended or expired.' }, 409);
        }

        if (isBroadcastRoomAdult(broadcast.roomId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({ success: false, error: 'Forbidden: 18+ age verification required for this room.' }, 403);
        }

        // Server-verified ownership: never trust client-supplied role claims
        const isBroadcasterOwner = !authResult.isGuestCaller && broadcast.broadcasterId === authResult.verifiedUserId;
        if (isBroadcasterOwner) {
          if (!broadcast.sessionId || broadcast.sessionId !== cleanSessionId) {
            return jsonResponse(
              {
                success: false,
                code: 'FORBIDDEN_SFU_SESSION_MISMATCH',
                error: 'Forbidden: SFU session does not belong to your broadcaster session.',
              },
              403
            );
          }
        } else {
          if (broadcast.status !== 'live') {
            return jsonResponse(
              {
                success: false,
                code: 'BROADCAST_NOT_LIVE',
                error: 'Broadcast is not currently live for viewer renegotiation.',
              },
              409
            );
          }
          if (broadcast.sessionId && broadcast.sessionId === cleanSessionId) {
            return jsonResponse(
              {
                success: false,
                code: 'FORBIDDEN_PUBLISHER_SESSION_ACCESS',
                error: 'Forbidden: Viewers cannot renegotiate the broadcaster SFU session.',
              },
              403
            );
          }

          const rawSubToken =
            typeof subscriberToken === 'string' && subscriberToken.trim()
              ? subscriberToken.trim()
              : request.headers.get('x-subscriber-token')?.trim();

          const signingSecret = getSfuSubscriberSigningSecret(env, guestSecretInfo);
          if (!signingSecret) {
            return jsonResponse(
              {
                success: false,
                code: 'SUBSCRIBER_PROOF_UNAVAILABLE',
                error: 'Server configuration error: Subscriber proof signing secret is missing.',
              },
              503
            );
          }

          const proofCheck = await verifySubscriberSessionProof(rawSubToken, signingSecret);
          if (!proofCheck.valid || !proofCheck.payload) {
            return jsonResponse(
              {
                success: false,
                code: 'FORBIDDEN_SUBSCRIBER_PROOF_INVALID',
                error: `Forbidden: ${proofCheck.reason || 'Valid subscriber session proof required.'}`,
              },
              403
            );
          }

          const proof = proofCheck.payload;
          if (
            proof.uid !== authResult.verifiedUserId ||
            proof.sid !== cleanSessionId ||
            proof.bid !== broadcast.id ||
            proof.pubSid !== broadcast.sessionId ||
            proof.room !== broadcast.roomId
          ) {
            return jsonResponse(
              {
                success: false,
                code: 'FORBIDDEN_SUBSCRIBER_PROOF_MISMATCH',
                error: 'Forbidden: Subscriber SFU session ownership verification failed.',
              },
              403
            );
          }
        }

        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), sfuTimeoutMs);
        let sfuRes: Response;
        let sfuData: any = null;
        try {
          sfuRes = await fetch(
            `https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(callsCfg.callsAppId)}/sessions/${encodeURIComponent(cleanSessionId)}/renegotiate`,
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${callsCfg.callsAppSecret}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ sessionDescription }),
              signal: abortController.signal,
            }
          );
          sfuData = await sfuRes.json().catch(() => null);
        } catch (sfuErr: any) {
          const isTimeout =
            abortController.signal.aborted ||
            sfuErr?.name === 'AbortError' ||
            String(sfuErr?.message || '').toLowerCase().includes('abort');
          return jsonResponse(
            {
              success: false,
              code: isTimeout ? 'SFU_UPSTREAM_TIMEOUT' : 'SFU_UPSTREAM_NETWORK_ERROR',
              error: isTimeout
                ? 'SFU session renegotiation timed out before responding.'
                : 'Unable to reach SFU upstream service during renegotiation.',
            },
            isTimeout ? 504 : 502
          );
        } finally {
          clearTimeout(timeoutId);
        }

        const secretsToRedact = getSensitiveSecretsForRedaction(callsCfg);
        if (!sfuRes.ok || sfuData?.errorCode) {
          const safeCfErr = extractSafeCloudflareErrorFields(sfuData, secretsToRedact);
          return jsonResponse(
            {
              success: false,
              code: safeCfErr.upstreamErrorCode || 'SFU_RENEGOTIATE_FAILED',
              error: safeCfErr.upstreamErrorDescription || `SFU renegotiation failed (HTTP ${sfuRes.status}).`,
              upstreamStatus: sfuRes.status,
            },
            sfuRes.status >= 400 && sfuRes.status < 500 ? 400 : 502
          );
        }

        return jsonResponse({ success: true, data: sfuData });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed renegotiation request.' }, 400);
      }
    }

    // POST /api/broadcast/heartbeat
    if (url.pathname === '/api/broadcast/heartbeat' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      if (authResult.isGuestCaller) {
        return jsonResponse({ success: false, error: 'Guests cannot send broadcast heartbeats.' }, 403);
      }

      try {
        const body: any = await request.json();
        const { broadcastId, status } = body;
        if (!broadcastId || typeof broadcastId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid broadcastId is required.' }, 400);
        }

        const allowedStatuses = new Set(['connecting', 'live', 'reconnecting']);
        const requestedStatus =
          typeof status === 'string' && allowedStatuses.has(status)
            ? (status as 'connecting' | 'live' | 'reconnecting')
            : undefined;

        const renewRes = await renewBroadcastHeartbeat(getBroadcastDbEnv(), {
          broadcastId,
          broadcasterId: authResult.verifiedUserId,
          requestedStatus,
        });

        if (!renewRes.ok || !renewRes.data) {
          return jsonResponse(
            {
              success: false,
              code: renewRes.code,
              error: renewRes.error || 'Failed to renew broadcast heartbeat.',
            },
            renewRes.status
          );
        }

        return jsonResponse({ success: true, broadcast: renewRes.data });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed heartbeat request.' }, 400);
      }
    }

    // POST /api/broadcast/end
    if (url.pathname === '/api/broadcast/end' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      if (authResult.isGuestCaller) {
        return jsonResponse({ success: false, error: 'Guests cannot end broadcasts.' }, 403);
      }

      try {
        const body: any = await request.json();
        const { broadcastId, reason } = body;
        if (!broadcastId || typeof broadcastId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid broadcastId is required.' }, 400);
        }

        const endRes = await endBroadcastRecord(getBroadcastDbEnv(), {
          broadcastId,
          broadcasterId: authResult.verifiedUserId,
          reason,
        });

        if (!endRes.ok) {
          return jsonResponse(
            {
              success: false,
              code: endRes.code,
              error: endRes.error || 'Failed to end broadcast.',
            },
            endRes.status
          );
        }

        return jsonResponse({ success: true, message: 'Broadcast ended successfully.', broadcast: endRes.data });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed end broadcast request.' }, 400);
      }
    }

    // POST /api/broadcast/subscribe
    if (url.pathname === '/api/broadcast/subscribe' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      try {
        const body: any = await request.json();
        const { broadcastId } = body;
        if (!broadcastId || typeof broadcastId !== 'string') {
          return jsonResponse({ success: false, error: 'Valid broadcastId is required.' }, 400);
        }

        const existing = await getBroadcastById(getBroadcastDbEnv(), broadcastId);
        if (!existing.ok || !existing.data) {
          return jsonResponse(
            {
              success: false,
              code: existing.code,
              error: existing.status === 404 ? 'Broadcast is not currently live.' : (existing.error || 'Broadcast lookup failed.'),
            },
            existing.status
          );
        }

        const broadcast = existing.data;
        if (broadcast.status !== 'live' || !broadcast.sessionId) {
          return jsonResponse({ success: false, error: 'Broadcast is not currently live.' }, 404);
        }
        if (!Array.isArray(broadcast.tracks) || broadcast.tracks.length === 0) {
          return jsonResponse({ success: false, error: 'Broadcaster has not published any active media tracks yet.' }, 409);
        }

        // Adult room gate for viewers (both registered and guests)
        if (isBroadcastRoomAdult(broadcast.roomId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse({ success: false, error: 'Forbidden: 18+ age verification required to view this broadcast.' }, 403);
        }

        // Broadcaster cannot subscribe to their own stream as viewer
        if (broadcast.broadcasterId === authResult.verifiedUserId) {
          return jsonResponse({ success: false, error: 'Broadcasters cannot subscribe to their own broadcast as viewer.' }, 400);
        }

        const callsCfg = getBroadcastCallsConfig();
        if (!callsCfg.isConfigured) {
          return jsonResponse({
            success: false,
            unavailable: true,
            error: 'Cloudflare Realtime SFU credentials are not configured on this Worker environment.',
          }, 503);
        }

        const signingSecret = getSfuSubscriberSigningSecret(env, guestSecretInfo);
        if (!signingSecret) {
          return jsonResponse({
            success: false,
            code: 'SUBSCRIBER_PROOF_UNAVAILABLE',
            error: 'Server configuration error: Subscriber signing secret is missing.',
          }, 503);
        }

        // Step 1: Create subscriber session on Cloudflare Calls SFU with safe diagnostics
        const subSessionRes = await createCloudflareSfuSession(callsCfg, 'subscriber');
        if (!subSessionRes.ok) {
          return jsonResponse(subSessionRes.body, subSessionRes.httpStatus);
        }
        const subscriberSessionId = subSessionRes.sessionId;
        const secretsToRedact = getSensitiveSecretsForRedaction(callsCfg);

        const abortController = new AbortController();
        const timeoutId = setTimeout(() => abortController.abort(), sfuTimeoutMs);
        try {
          // Step 2: Pull broadcaster's published tracks into subscriber session (location: 'remote')
          const remoteTracksPayload = broadcast.tracks.map((t) => ({
            location: 'remote',
            sessionId: broadcast.sessionId,
            trackName: t.trackName,
          }));

          const tracksRes = await fetch(
            `https://rtc.live.cloudflare.com/v1/apps/${encodeURIComponent(callsCfg.callsAppId)}/sessions/${encodeURIComponent(subscriberSessionId)}/tracks/new`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${callsCfg.callsAppSecret}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ tracks: remoteTracksPayload }),
              signal: abortController.signal,
            }
          );

          const tracksData: any = await tracksRes.json().catch(() => null);
          if (!tracksRes.ok) {
            const safeCfErr = extractSafeCloudflareErrorFields(tracksData, secretsToRedact);
            return jsonResponse(
              {
                success: false,
                code: safeCfErr.upstreamErrorCode || 'SFU_SUBSCRIBE_TRACKS_FAILED',
                correlationId: subSessionRes.correlationId,
                upstreamStatus: tracksRes.status,
                error:
                  safeCfErr.upstreamErrorDescription ||
                  `Failed to subscribe to remote tracks (HTTP ${tracksRes.status}).`,
              },
              502
            );
          }

          const sfuCheck = inspectSfuResponseError(tracksData, secretsToRedact);
          if (sfuCheck.hasError) {
            return jsonResponse(
              {
                success: false,
                code: sfuCheck.code || 'SFU_SUBSCRIBE_TRACK_ERROR',
                correlationId: subSessionRes.correlationId,
                error: sfuCheck.message || 'Broadcaster stream tracks are not available on the SFU yet.',
              },
              sfuCheck.code === 'not_found_track_error' ? 409 : 502
            );
          }

          const nowMs = Date.now();
          const maxExp = broadcast.expiresAt ? Math.min(nowMs + 5 * 60 * 1000, broadcast.expiresAt) : nowMs + 5 * 60 * 1000;
          const subscriberToken = await signSubscriberSessionProof(
            {
              kind: 'sfu_subscriber',
              bid: broadcast.id,
              sid: subscriberSessionId,
              uid: authResult.verifiedUserId,
              pubSid: broadcast.sessionId,
              room: broadcast.roomId,
              iat: nowMs,
              exp: Math.max(nowMs + 10_000, maxExp),
            },
            signingSecret
          );

          return jsonResponse({
            success: true,
            sessionId: subscriberSessionId,
            subscriberToken,
            broadcasterSessionId: broadcast.sessionId,
            tracks: broadcast.tracks,
            sfuOffer: tracksData?.sessionDescription || null,
            requiresImmediateRenegotiation: Boolean(tracksData?.requiresImmediateRenegotiation),
            sfuTracks: tracksData?.tracks || [],
          });
        } catch (sfuErr: any) {
          const isTimeout =
            abortController.signal.aborted ||
            sfuErr?.name === 'AbortError' ||
            String(sfuErr?.message || '').toLowerCase().includes('abort');
          return jsonResponse(
            {
              success: false,
              code: isTimeout ? 'SFU_UPSTREAM_TIMEOUT' : 'SFU_UPSTREAM_NETWORK_ERROR',
              correlationId: subSessionRes.correlationId,
              error: isTimeout
                ? 'SFU viewer subscription timed out before responding.'
                : 'Unable to reach SFU upstream service while subscribing.',
            },
            isTimeout ? 504 : 502
          );
        } finally {
          clearTimeout(timeoutId);
        }
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed subscribe request.' }, 400);
      }
    }

    // POST /api/broadcast/viewer/heartbeat
    if (url.pathname === '/api/broadcast/viewer/heartbeat' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const viewer = deriveViewerIdentity(authResult);
      if (!viewer) {
        return jsonResponse({ success: false, error: 'Unauthorized: Unable to resolve viewer identity.' }, 401);
      }

      try {
        const body: any = await request.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return jsonResponse({ success: false, error: 'Malformed viewer heartbeat request body.' }, 400);
        }
        const broadcastId = typeof body.broadcastId === 'string' ? body.broadcastId.trim() : '';
        if (!broadcastId) {
          return jsonResponse({ success: false, error: 'Valid broadcastId is required.' }, 400);
        }
        if (!isValidViewerInstanceId(body.viewerInstanceId)) {
          return jsonResponse(
            {
              success: false,
              code: 'INVALID_VIEWER_INSTANCE_ID',
              error: 'Valid viewerInstanceId UUID is required.',
            },
            400
          );
        }
        const viewerInstanceId = body.viewerInstanceId.trim().toLowerCase();

        const existing = await getBroadcastById(getBroadcastDbEnv(), broadcastId);
        if (!existing.ok || !existing.data) {
          return jsonResponse(
            {
              success: false,
              code: existing.code,
              error: existing.error || 'Broadcast session not found.',
            },
            existing.status
          );
        }

        const broadcast = existing.data;
        if (isBroadcastRoomAdult(broadcast.roomId) && !isAuthorizedForAdultRoom(authResult)) {
          return jsonResponse(
            { success: false, error: 'Forbidden: 18+ age verification required for this room.' },
            403
          );
        }

        if (broadcast.broadcasterId === authResult.verifiedUserId) {
          return jsonResponse(
            {
              success: false,
              code: 'BROADCASTER_CANNOT_BE_VIEWER',
              error: 'Broadcasters cannot be counted as viewers of their own broadcast.',
            },
            400
          );
        }

        if (broadcast.status !== 'live' || !Array.isArray(broadcast.tracks) || broadcast.tracks.length === 0) {
          return jsonResponse(
            {
              success: false,
              code: 'BROADCAST_NOT_LIVE',
              error: 'Broadcast is not currently live.',
            },
            409
          );
        }

        const leaseRes = await upsertBroadcastViewerLease(getBroadcastDbEnv(), {
          broadcastId: broadcast.id,
          viewer,
          viewerInstanceId,
        });
        if (!leaseRes.ok || !leaseRes.data) {
          return jsonResponse(
            {
              success: false,
              code: leaseRes.code,
              error: leaseRes.error || 'Failed to update viewer lease.',
            },
            leaseRes.status
          );
        }

        return jsonResponse({
          success: true,
          broadcastId: leaseRes.data.broadcastId,
          viewerCount: leaseRes.data.viewerCount,
          viewerCountAvailable: leaseRes.data.viewerCountAvailable,
        });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed viewer heartbeat request.' }, 400);
      }
    }

    // POST /api/broadcast/viewer/leave
    if (url.pathname === '/api/broadcast/viewer/leave' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) return authResult.errorResponse;

      const viewer = deriveViewerIdentity(authResult);
      if (!viewer) {
        return jsonResponse({ success: false, error: 'Unauthorized: Unable to resolve viewer identity.' }, 401);
      }

      try {
        const rawText = await request.text().catch(() => '');
        let body: any = {};
        if (rawText && rawText.trim()) {
          body = JSON.parse(rawText);
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return jsonResponse({ success: false, error: 'Malformed viewer leave request body.' }, 400);
          }
        }
        if (!isValidViewerInstanceId(body.viewerInstanceId)) {
          return jsonResponse(
            {
              success: false,
              code: 'INVALID_VIEWER_INSTANCE_ID',
              error: 'Valid viewerInstanceId UUID is required.',
            },
            400
          );
        }
        const viewerInstanceId = body.viewerInstanceId.trim().toLowerCase();
        const broadcastId = typeof body.broadcastId === 'string' ? body.broadcastId.trim() : undefined;
        const roomId = typeof body.roomId === 'string' ? body.roomId.trim() : undefined;

        const leaveRes = await leaveBroadcastViewerLease(getBroadcastDbEnv(), {
          broadcastId,
          roomId,
          viewer,
          viewerInstanceId,
        });
        if (!leaveRes.ok || !leaveRes.data) {
          return jsonResponse(
            {
              success: false,
              code: leaveRes.code,
              error: leaveRes.error || 'Failed to close viewer lease.',
            },
            leaveRes.status
          );
        }

        return jsonResponse({
          success: true,
          ...leaveRes.data,
        });
      } catch (err: any) {
        return jsonResponse({ success: false, error: err?.message || 'Malformed viewer leave request.' }, 400);
      }
    }

    // -------------------------------------------------------------------------
    // 6D. DURABLE FRIEND CONNECTIONS & PRIVACY-SAFE PROFILE PREVIEW ROUTES
    // -------------------------------------------------------------------------
    const normalizedConnPath = url.pathname.replace(/\/+$/, '');

    if (normalizedConnPath === '/api/connections' && request.method === 'GET') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }
      if (authResult.isGuestCaller) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Friend connections are restricted to registered members. Please login or register.',
        }, 403);
      }

      const standingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        false,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (standingBlock) return standingBlock;

      const requestedUserId = url.searchParams.get('userId');
      if (requestedUserId && requestedUserId !== authResult.verifiedUserId) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Cannot inspect connections belonging to another user.',
        }, 403);
      }

      const result = await listDurableConnections(authResult.verifiedUserId, {
        supabaseUrl: baseSupabaseUrl,
        supabaseServiceKey,
      });
      return jsonResponse(result.body, result.status);
    }

    const dispatchUserConnectionEvent = async (
      targetUserId: string | undefined,
      eventName: 'friend_request_received' | 'friend_request_updated',
      payload: any
    ) => {
      if (!targetUserId) return;
      try {
        broadcastToUser(targetUserId, eventName, payload);
      } catch {
        // Non-fatal same-isolate SSE error
      }
      if (!supabaseClient) return;
      const p = databaseService.broadcastToUser(targetUserId, eventName, payload, supabaseClient).catch(() => 'error');
      if (ctx?.waitUntil) {
        ctx.waitUntil(p);
      } else {
        await p;
      }
    };

    if (normalizedConnPath === '/api/connections/request' && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }
      if (authResult.isGuestCaller) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Guests cannot send friend requests. Please login or register to add friends.',
        }, 403);
      }

      const standingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        false,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (standingBlock) return standingBlock;

      try {
        const body: any = await request.json().catch(() => ({}));
        if (body?.requesterId && body.requesterId !== authResult.verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Requester identity mismatch.',
          }, 403);
        }

        const result = await createDurableConnectionRequest(
          authResult.verifiedUserId,
          body?.recipientId,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey }
        );
        if (result.status === 200 && result.body?.success && result.body?.connection) {
          await dispatchUserConnectionEvent(
            result.body.connection.recipientId,
            'friend_request_received',
            { connection: result.body.connection }
          );
        }
        return jsonResponse(result.body, result.status);
      } catch {
        return jsonResponse({ success: false, error: 'Malformed friend request payload.' }, 400);
      }
    }

    const connRespondMatch = normalizedConnPath.match(/^\/api\/connections\/([^/]+)\/respond$/);
    if (connRespondMatch && request.method === 'POST') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }
      if (authResult.isGuestCaller) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Guests cannot respond to friend requests.',
        }, 403);
      }

      const standingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        false,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (standingBlock) return standingBlock;

      try {
        const connectionId = safeDecodeURIComponent(connRespondMatch[1]);
        const body: any = await request.json().catch(() => ({}));
        if (body?.recipientId && body.recipientId !== authResult.verifiedUserId) {
          return jsonResponse({
            success: false,
            error: 'Forbidden: Recipient identity mismatch.',
          }, 403);
        }

        const accept =
          typeof body?.accept === 'boolean'
            ? body.accept
            : body?.action === 'accept'
            ? true
            : body?.action === 'reject' || body?.action === 'decline'
            ? false
            : null;

        if (accept === null) {
          return jsonResponse({ success: false, error: 'Bad Request: accept boolean is required.' }, 400);
        }

        const result = await respondDurableConnectionRequest(
          authResult.verifiedUserId,
          connectionId,
          accept,
          { supabaseUrl: baseSupabaseUrl, supabaseServiceKey }
        );
        if (result.status === 200 && result.body?.success && result.body?.connection) {
          const conn = result.body.connection;
          const payload = { connection: conn, status: conn.status };
          await Promise.all([
            dispatchUserConnectionEvent(conn.requesterId, 'friend_request_updated', payload),
            dispatchUserConnectionEvent(conn.recipientId, 'friend_request_updated', payload),
          ]);
        }
        return jsonResponse(result.body, result.status);
      } catch {
        return jsonResponse({ success: false, error: 'Malformed connection response payload.' }, 400);
      }
    }

    const connDeleteMatch = normalizedConnPath.match(/^\/api\/connections\/([^/]+)(?:\/cancel)?$/);
    if (
      connDeleteMatch &&
      (request.method === 'DELETE' || (request.method === 'POST' && normalizedConnPath.endsWith('/cancel')))
    ) {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }
      if (authResult.isGuestCaller) {
        return jsonResponse({
          success: false,
          error: 'Forbidden: Guests cannot manage friend connections.',
        }, 403);
      }

      const standingBlock = await enforceActiveAccountStanding(
        authResult.verifiedUserId,
        false,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey },
        'all',
        authResult.cachedMemberProfile
      );
      if (standingBlock) return standingBlock;

      const connectionId = safeDecodeURIComponent(connDeleteMatch[1]);
      const result = await deleteDurableConnection(authResult.verifiedUserId, connectionId, {
        supabaseUrl: baseSupabaseUrl,
        supabaseServiceKey,
      });
      if (result.status === 200 && result.body?.success) {
        const nextStatus = result.body.previousStatus === 'pending' ? 'cancelled' : 'removed';
        const payload = { removedId: connectionId, status: nextStatus };
        await Promise.all([
          dispatchUserConnectionEvent(result.body.requesterId, 'friend_request_updated', payload),
          dispatchUserConnectionEvent(result.body.recipientId, 'friend_request_updated', payload),
        ]);
      }
      return jsonResponse(result.body, result.status);
    }

    const profilePreviewMatch = normalizedConnPath.match(/^\/api\/profiles\/([^/]+)\/preview$/);
    if (profilePreviewMatch && request.method === 'GET') {
      const authResult = await authenticateRequest(
        request,
        url,
        guestSecretInfo,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey, supabaseAnonKey },
        supabaseClient,
        env
      );
      if ('errorResponse' in authResult) {
        return authResult.errorResponse;
      }

      const targetUserId = safeDecodeURIComponent(profilePreviewMatch[1]);
      const result = await getSanitizedProfilePreview(
        authResult.verifiedUserId,
        authResult.isGuestCaller,
        targetUserId,
        { supabaseUrl: baseSupabaseUrl, supabaseServiceKey }
      );
      return jsonResponse(result.body, result.status);
    }

    // -------------------------------------------------------------------------
    // 7. DEFAULT API FALLBACK FOR UNHANDLED /api/* ROUTES
    // -------------------------------------------------------------------------
    return jsonResponse({
      success: false,
      error: 'Not Found: The requested API endpoint is not implemented on this worker instance.',
      path: url.pathname,
    }, 404);
}
