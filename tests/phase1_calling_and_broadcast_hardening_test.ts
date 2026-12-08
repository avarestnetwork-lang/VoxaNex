/**
 * ChatLustora — Phase 1: Private Calling Reliability & Broadcast SFU Security Hardening Test Suite
 *
 * Verifies:
 * Objective A — Private Audio/Video Call Reliability:
 *  1. Cross-isolate call lifecycle (Isolate A initiates -> Isolate B accepts -> signals -> active -> end)
 *  2. Worker-side Supabase Realtime Broadcast dispatch (`webrtc_user:${userId}`) + client deduplication (SSE + Realtime)
 *  3. Disconnect/reload & missed-signal recovery (`/api/webrtc/call/active` & `/api/webrtc/call/:callId/signals`)
 *  4. Call rejection clears durable active state across isolates & notifies initiator
 *  5. Ringing timeout (30s) marks call `missed`, emits `call_timeout`, and unblocks both users
 *  6. Call end clears durable active state across isolates & rejects further signals (409)
 *  7. Duplicate concurrent call prevention (initiator busy 409, callee busy 409) across isolates
 *  8. Block & moderation restriction enforcement (`public.blocks`, `public.user_restrictions`) -> 403
 *  9. Guest callers blocked (`403`) on all calling/signaling endpoints
 * 10. Non-participant & non-conversation-member rejected (`403`); invalid signal type (`400`); >64KB (`413`)
 * 11. Single-isolate WebRTC Maps (`workerActiveCalls`, `workerUserActiveCall`, `workerCallSignals`) removed from `src/worker.ts`
 *
 * Objective B — Cloudflare SFU Renegotiation & Track Authorization:
 *  1. Unauthenticated caller to `/api/broadcast/renegotiate` & `/api/broadcast/tracks/new` -> 401
 *  2. Missing `broadcastId` -> 400; arbitrary/forged `sessionId` without token -> 403 (never reaches SFU)
 *  3. Non-owner user attempting to renegotiate broadcaster `sessionId` -> 403 (never reaches SFU)
 *  4. Valid broadcaster renegotiating own active broadcast (`connecting` / `live`) from another isolate -> 200
 *  5. Cross-user subscriber token hijack replay / tampered HMAC signature / mismatched `broadcastId` -> 403
 *  6. Valid registered & 18+-verified guest viewer calling `subscribeToBroadcast` -> `renegotiateSession` across isolates -> 200
 *  7. Viewer renegotiation against ended or expired broadcast -> 409 / 404 (never reaches SFU)
 *  8. 18+ adult room enforcement (`room-sex`), `/api/broadcast/tracks/new` remote-track & guest blocks (`403`), and secret hygiene
 */

import * as fs from 'fs';

// Minimal browser shims for Node test execution
const storageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};

let currentPath = '/';
(globalThis as any).window = {
  location: {
    origin: 'https://chatlustora.test',
    get pathname() {
      return currentPath;
    },
    set pathname(v: string) {
      currentPath = v;
    },
    get href() {
      return `https://chatlustora.test${currentPath}`;
    },
  },
  history: {
    pushState: () => {},
    replaceState: () => {},
  },
  scrollTo: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

import worker from '../src/worker';
import { createGuestSession } from '../src/server/guestSessionManager';
import { webrtcService } from '../src/services/webrtcService';
import { broadcastService } from '../src/services/broadcastService';
import { setTestAuthTokenResolver } from '../src/services/messagingService';
import {
  reapStaleCalls,
  createDurableCallSession,
  CALL_RING_TIMEOUT_MS,
} from '../src/lib/callRegistry';

let total = 0;
let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string) {
  total++;
  if (condition) {
    passed++;
    console.log(`✅ [PASSED] ${label}`);
  } else {
    failed++;
    console.error(`❌ [FAILED] ${label}${detail ? ` — ${detail}` : ''}`);
    process.exitCode = 1;
  }
}

function toBase64Url(str: string): string {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function createMockJwt(userId: string): string {
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: userId,
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
  return `${header}.${payload}.sig_${userId}`;
}

// Users & Conversations
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const USER_C = '33333333-3333-4333-8333-333333333333';
const USER_D = '44444444-4444-4444-8444-444444444444';

const CONV_AB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONV_CD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONV_AC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const GUEST_SECRET = 'test_phase1_guest_secret_32bytes_hex_9988';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;

const MOCK_SUPABASE_URL = 'https://phase1-mock.supabase.co';
const MOCK_SERVICE_KEY = 'phase1_mock_service_role_key_secret';
const MOCK_CALLS_APP_ID = 'phase1_calls_app_id_99';
const MOCK_CALLS_APP_SECRET = 'phase1_calls_app_secret_top_secret_99';

// Shared durable PostgreSQL simulation across independent Worker isolates
const PROFILE_ROWS = new Map<string, any>([
  [USER_A, { id: USER_A, nickname: 'AliceMember', avatar_url: '🦊', gender: 'female', audio_call_enabled: true, video_call_enabled: true }],
  [USER_B, { id: USER_B, nickname: 'BobMember', avatar_url: '🦁', gender: 'male', audio_call_enabled: true, video_call_enabled: true }],
  [USER_C, { id: USER_C, nickname: 'CharlieMember', avatar_url: '🐼', gender: 'male', audio_call_enabled: true, video_call_enabled: true }],
  [USER_D, { id: USER_D, nickname: 'DanaMember', avatar_url: '🦋', gender: 'female', audio_call_enabled: true, video_call_enabled: true }],
]);

const GUEST_ROWS = new Map<string, any>();
const CONVERSATION_PARTICIPANTS: Array<{ conversation_id: string; user_id: string; guest_id: string | null }> = [
  { conversation_id: CONV_AB, user_id: USER_A, guest_id: null },
  { conversation_id: CONV_AB, user_id: USER_B, guest_id: null },
  { conversation_id: CONV_CD, user_id: USER_C, guest_id: null },
  { conversation_id: CONV_CD, user_id: USER_D, guest_id: null },
  { conversation_id: CONV_AC, user_id: USER_A, guest_id: null },
  { conversation_id: CONV_AC, user_id: USER_C, guest_id: null },
];
const BLOCKS_ROWS: Array<{ id: string; blocker_id: string; blocked_id: string }> = [];
const RESTRICTIONS_ROWS: Array<{
  id: string;
  user_id: string;
  restriction_type: string;
  scope: string;
  active: boolean;
  expires_at: string | null;
}> = [];

const CALL_SESSIONS: any[] = [];
const WEBRTC_SIGNALS: any[] = [];
const ROOM_BROADCASTS: any[] = [];
const REALTIME_HTTP_EVENTS: Array<{ topic: string; event: string; payload: any }> = [];
const SFU_REQUEST_LOG: Array<{ method: string; url: string; body?: any }> = [];
let sfuSessionSeq = 1;

function createWorkerIsolateEnv(overrides: Record<string, any> = {}) {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: GUEST_SECRET,
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: 'phase1_mock_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
    CALLS_APP_ID: MOCK_CALLS_APP_ID,
    CALLS_APP_SECRET: MOCK_CALLS_APP_SECRET,
    ...overrides,
  };
}

function getEq(params: URLSearchParams, key: string): string | null {
  const v = params.get(key);
  return v && v.startsWith('eq.') ? v.slice(3) : null;
}

function getIn(params: URLSearchParams, key: string): string[] | null {
  const v = params.get(key);
  if (!v || !v.startsWith('in.(') || !v.endsWith(')')) return null;
  return v
    .slice(4, -1)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOrParticipants(orParam: string | null): Set<string> {
  const ids = new Set<string>();
  if (!orParam) return ids;
  const matches = orParam.matchAll(/(?:initiator_id|callee_id)\.eq\.([0-9a-f-]{36})/gi);
  for (const m of matches) {
    ids.add(m[1]);
  }
  return ids;
}

let activeClientFetchEnv = createWorkerIsolateEnv();

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  // Browser-relative requests from webrtcService / broadcastService
  if (urlStr.startsWith('/api/')) {
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(req, activeClientFetchEnv, {} as any);
  }

  // Supabase Auth
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
    const headers = new Headers(init?.headers || {});
    const token = (headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (token.startsWith('ey')) {
      try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (payload?.sub) {
          return new Response(JSON.stringify({ id: payload.sub, email: `${payload.sub}@test.local`, user_metadata: { ageDeclarationAccepted: true } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      } catch {}
    }
    return new Response(JSON.stringify({ error: 'Invalid JWT' }), { status: 401 });
  }

  // Supabase Realtime HTTP Broadcast endpoint (supports v2.97 httpSend /:topic/events/:event and legacy /broadcast)
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/realtime/v1/api/broadcast`)) {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const u = new URL(urlStr);
    const httpSendMatch = u.pathname.match(/^\/realtime\/v1\/api\/broadcast\/([^/]+)\/events\/([^/]+)$/);
    if (httpSendMatch) {
      REALTIME_HTTP_EVENTS.push({
        topic: decodeURIComponent(httpSendMatch[1]),
        event: decodeURIComponent(httpSendMatch[2]),
        payload: body,
      });
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [body];
    for (const m of messages) {
      REALTIME_HTTP_EVENTS.push({
        topic: String(m?.topic || ''),
        event: String(m?.event || ''),
        payload: m?.payload,
      });
    }
    return new Response(JSON.stringify({ status: 'ok' }), {
      status: 202,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Supabase PostgREST simulation
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/`)) {
    const u = new URL(urlStr);
    const table = u.pathname.replace('/rest/v1/', '').split('/')[0];
    const method = (init?.method || 'GET').toUpperCase();
    const bodyData = init?.body ? JSON.parse(String(init.body)) : null;

    if (table === 'profiles') {
      const eqId = getEq(u.searchParams, 'id');
      const inIds = getIn(u.searchParams, 'id');
      let rows = Array.from(PROFILE_ROWS.values());
      if (eqId) rows = rows.filter((r) => r.id === eqId);
      if (inIds) rows = rows.filter((r) => inIds.includes(r.id));
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (table === 'guest_sessions') {
      const eqHash = getEq(u.searchParams, 'session_token_hash');
      const eqId = getEq(u.searchParams, 'id');
      if (method === 'GET') {
        const match = eqHash
          ? GUEST_ROWS.get(eqHash)
          : eqId
          ? Array.from(GUEST_ROWS.values()).find((g) => g.id === eqId)
          : null;
        return new Response(JSON.stringify(match ? [match] : []), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'POST') {
        const arr = Array.isArray(bodyData) ? bodyData : [bodyData];
        for (const r of arr) {
          if (r.session_token_hash) GUEST_ROWS.set(r.session_token_hash, { ...r });
        }
        return new Response(JSON.stringify(arr), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PATCH') {
        const target = eqHash
          ? GUEST_ROWS.get(eqHash)
          : eqId
          ? Array.from(GUEST_ROWS.values()).find((g) => g.id === eqId)
          : null;
        if (target) {
          const updated = { ...target, ...bodyData };
          GUEST_ROWS.set(updated.session_token_hash, updated);
          return new Response(JSON.stringify([updated]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
    }

    if (table === 'conversation_participants') {
      const convId = getEq(u.searchParams, 'conversation_id');
      const rows = convId
        ? CONVERSATION_PARTICIPANTS.filter((p) => p.conversation_id === convId)
        : CONVERSATION_PARTICIPANTS;
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (table === 'blocks') {
      const orStr = u.searchParams.get('or') || '';
      const matched = BLOCKS_ROWS.filter((b) => {
        if (!orStr) return true;
        return (
          orStr.includes(`blocker_id.eq.${b.blocker_id},blocked_id.eq.${b.blocked_id}`) ||
          orStr.includes(`blocked_id.eq.${b.blocked_id}`)
        );
      });
      return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (table === 'user_restrictions') {
      const inUsers = getIn(u.searchParams, 'user_id');
      const activeEq = getEq(u.searchParams, 'active');
      let rows = RESTRICTIONS_ROWS;
      if (inUsers) rows = rows.filter((r) => inUsers.includes(r.user_id));
      if (activeEq === 'true') rows = rows.filter((r) => r.active === true);
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (table === 'call_sessions') {
      const eqId = getEq(u.searchParams, 'id');
      const eqStatus = getEq(u.searchParams, 'status');
      const eqCallee = getEq(u.searchParams, 'callee_id');
      const inSig = getIn(u.searchParams, 'signaling_state');
      const startedLte = u.searchParams.get('started_at')?.startsWith('lte.')
        ? new Date(u.searchParams.get('started_at')!.slice(4)).getTime()
        : null;
      const startedGt = u.searchParams.get('started_at')?.startsWith('gt.')
        ? new Date(u.searchParams.get('started_at')!.slice(3)).getTime()
        : null;
      const orIds = parseOrParticipants(u.searchParams.get('or'));

      const matchesFilter = (r: any) => {
        if (eqId && r.id !== eqId) return false;
        if (eqStatus && r.status !== eqStatus) return false;
        if (eqCallee && r.callee_id !== eqCallee) return false;
        if (inSig && !inSig.includes(r.signaling_state)) return false;
        if (startedLte !== null && new Date(r.started_at).getTime() > startedLte) return false;
        if (startedGt !== null && new Date(r.started_at).getTime() <= startedGt) return false;
        if (orIds.size > 0 && !orIds.has(r.initiator_id) && !orIds.has(r.callee_id)) return false;
        return true;
      };

      if (method === 'GET') {
        let rows = CALL_SESSIONS.filter(matchesFilter);
        if (u.searchParams.get('order') === 'started_at.desc') {
          rows = rows.sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());
        }
        const limit = u.searchParams.get('limit') ? Number(u.searchParams.get('limit')) : null;
        if (limit) rows = rows.slice(0, limit);
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'POST') {
        const row = { ...bodyData };
        CALL_SESSIONS.push(row);
        return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'PATCH') {
        const updated: any[] = [];
        for (let i = 0; i < CALL_SESSIONS.length; i++) {
          if (matchesFilter(CALL_SESSIONS[i])) {
            CALL_SESSIONS[i] = { ...CALL_SESSIONS[i], ...bodyData };
            updated.push(CALL_SESSIONS[i]);
          }
        }
        return new Response(JSON.stringify(updated), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }

    if (table === 'webrtc_signals') {
      const eqCall = getEq(u.searchParams, 'call_id');
      const eqRecv = getEq(u.searchParams, 'receiver_id');
      const gtCreated = u.searchParams.get('created_at')?.startsWith('gt.')
        ? new Date(u.searchParams.get('created_at')!.slice(3)).getTime()
        : null;

      if (method === 'GET') {
        const rows = WEBRTC_SIGNALS.filter((s) => {
          if (eqCall && s.call_id !== eqCall) return false;
          if (eqRecv && s.receiver_id !== eqRecv) return false;
          if (gtCreated !== null && new Date(s.created_at).getTime() <= gtCreated) return false;
          return true;
        }).sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'POST') {
        const row = { ...bodyData };
        WEBRTC_SIGNALS.push(row);
        return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
    }

    if (table === 'room_broadcasts') {
      const eqId = getEq(u.searchParams, 'id');
      const eqRoom = getEq(u.searchParams, 'room_id');
      const eqBroadcaster = getEq(u.searchParams, 'broadcaster_id');
      const eqStatus = getEq(u.searchParams, 'status');
      const inStatus = getIn(u.searchParams, 'status');
      const expiresLte = u.searchParams.get('expires_at')?.startsWith('lte.')
        ? new Date(u.searchParams.get('expires_at')!.slice(4)).getTime()
        : null;
      const expiresGt = u.searchParams.get('expires_at')?.startsWith('gt.')
        ? new Date(u.searchParams.get('expires_at')!.slice(3)).getTime()
        : null;

      const matches = (r: any) => {
        if (eqId && r.id !== eqId) return false;
        if (eqRoom && r.room_id !== eqRoom) return false;
        if (eqBroadcaster && r.broadcaster_id !== eqBroadcaster) return false;
        if (eqStatus && r.status !== eqStatus) return false;
        if (inStatus && !inStatus.includes(r.status)) return false;
        if (expiresLte !== null && new Date(r.expires_at).getTime() > expiresLte) return false;
        if (expiresGt !== null && new Date(r.expires_at).getTime() <= expiresGt) return false;
        return true;
      };

      if (method === 'GET') {
        const rows = ROOM_BROADCASTS.filter(matches);
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST') {
        const row = { created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...bodyData };
        ROOM_BROADCASTS.push(row);
        return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PATCH') {
        const updated: any[] = [];
        for (let i = 0; i < ROOM_BROADCASTS.length; i++) {
          if (matches(ROOM_BROADCASTS[i])) {
            ROOM_BROADCASTS[i] = { ...ROOM_BROADCASTS[i], ...bodyData };
            updated.push(ROOM_BROADCASTS[i]);
          }
        }
        return new Response(JSON.stringify(updated), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
  }

  // Cloudflare Realtime SFU API
  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const method = (init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    SFU_REQUEST_LOG.push({ method, url: urlStr, body: parsedBody });

    if (urlStr.endsWith('/sessions/new')) {
      const sid = `sfu_sess_${sfuSessionSeq++}`;
      return new Response(JSON.stringify({ sessionId: sid }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlStr.endsWith('/tracks/new')) {
      const tracks = Array.isArray(parsedBody?.tracks) ? parsedBody.tracks : [];
      const isRemotePull = tracks.some((t: any) => t.location === 'remote');
      return new Response(
        JSON.stringify({
          requiresImmediateRenegotiation: true,
          sessionDescription: {
            type: isRemotePull ? 'offer' : 'answer',
            sdp: isRemotePull ? 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' : 'v=0\r\na=answer\r\n',
          },
          tracks: tracks.map((t: any, idx: number) => ({
            trackName: t.trackName,
            mid: t.mid || String(idx),
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr.endsWith('/renegotiate')) {
      return new Response(
        JSON.stringify({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\na=renegotiated\r\n' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
  }

  return new Response('Unhandled mock fetch: ' + urlStr, { status: 500 });
};

async function invokeIsolate(
  isolateEnv: any,
  path: string,
  method: string,
  token?: string,
  body?: any
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const req = new Request(`https://chatlustora.test${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, isolateEnv, {} as any);
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function runTests() {
  console.log('=== Starting Phase 1 Private Calling & Broadcast Security Hardening Tests ===');

  const isolate1Env = createWorkerIsolateEnv();
  const isolate2Env = createWorkerIsolateEnv();
  const jwtA = createMockJwt(USER_A);
  const jwtB = createMockJwt(USER_B);
  const jwtC = createMockJwt(USER_C);
  const jwtD = createMockJwt(USER_D);

  // Create verified 18+ guest and unverified guest in durable store
  const gAdultRes = createGuestSession({
    nickname: 'GuestAdultViewer',
    avatar: '👨',
    languagePref: 'en',
    gender: 'male',
    is18Verified: true,
    ageDeclarationAccepted: true,
    ipAddress: '127.0.0.21',
  });
  const guestAdult = gAdultRes.session!;
  GUEST_ROWS.set(guestAdult.tokenHash, {
    id: guestAdult.id,
    session_token_hash: guestAdult.tokenHash,
    nickname: guestAdult.nickname,
    is_revoked: false,
    age_verified: true,
    is_18_verified: true,
    status: 'active',
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  CONVERSATION_PARTICIPANTS.push({ conversation_id: CONV_AB, user_id: '', guest_id: guestAdult.id });

  const gUnverifiedRes = createGuestSession({
    nickname: 'GuestUnverified',
    avatar: '🧑',
    languagePref: 'en',
    gender: 'prefer_not_to_say',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.22',
  });
  const guestUnverified = gUnverifiedRes.session!;
  GUEST_ROWS.set(guestUnverified.tokenHash, {
    id: guestUnverified.id,
    session_token_hash: guestUnverified.tokenHash,
    nickname: guestUnverified.nickname,
    is_revoked: false,
    age_verified: false,
    is_18_verified: false,
    status: 'active',
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });

  // =========================================================================
  // OBJECTIVE A — PRIVATE AUDIO/VIDEO CALL RELIABILITY
  // =========================================================================

  // Fail closed with 503 if Supabase bindings missing
  const noDbIsolate = createWorkerIsolateEnv({ SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
  const missingDbCall = await invokeIsolate(noDbIsolate, '/api/webrtc/call/initiate', 'POST', jwtA, {
    calleeId: USER_B,
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  const directMissingRegistry = await createDurableCallSession(
    { supabaseUrl: '', supabaseServiceKey: '' },
    {
      initiatorId: USER_A,
      initiatorNickname: 'AliceMember',
      initiatorAvatar: '🦊',
      calleeId: USER_B,
      calleeNickname: 'BobMember',
      calleeAvatar: '🦁',
      mediaKind: 'video',
      conversationId: CONV_AB,
    }
  );
  assert(
    missingDbCall.status === 503 &&
      !directMissingRegistry.ok &&
      directMissingRegistry.status === 503 &&
      directMissingRegistry.code === 'CALL_REGISTRY_UNAVAILABLE',
    'A0. WebRTC initiate and durable callRegistry fail closed with 503 when durable DB env is missing',
    JSON.stringify({ missingDbCall, directMissingRegistry })
  );

  // Guest audio-only access and video call rejection
  const guestAudioInit = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', guestAdult.token, {
    calleeId: USER_B,
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  const guestVideoInit = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', guestAdult.token, {
    calleeId: USER_B,
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  const guestActive = await invokeIsolate(isolate1Env, '/api/webrtc/call/active', 'GET', guestAdult.token);
  const guestSse = await worker.fetch(
    new Request(`https://chatlustora.test/api/webrtc/signaling/${guestAdult.id}/events`, {
      headers: { Authorization: `Bearer ${guestAdult.token}` },
    }),
    isolate1Env,
    {} as any
  );
  const guestCallId = guestAudioInit.data?.call?.callId;
  if (guestCallId) {
    await invokeIsolate(isolate1Env, '/api/webrtc/call/end', 'POST', guestAdult.token, {
      callId: guestCallId,
      reason: 'Test cleanup',
    });
  }
  assert(
    guestAudioInit.status === 200 &&
      guestVideoInit.status === 403 &&
      guestVideoInit.data?.code === 'GUEST_VIDEO_CALL_FORBIDDEN' &&
      guestActive.status === 200 &&
      guestSse.status === 200,
    'A9. Valid guests can initiate audio calls, access active call & signaling (200), but are strictly forbidden (403 GUEST_VIDEO_CALL_FORBIDDEN) on video calls',
    JSON.stringify({ guestAudioInit, guestVideoInit, guestActive })
  );

  // 1. Cross-isolate Initiate (Isolate 1) -> Active Lookup (Isolate 2) -> Accept (Isolate 2) -> Signals -> End (Isolate 1)
  REALTIME_HTTP_EVENTS.length = 0;
  const initRes = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', jwtA, {
    calleeId: USER_B,
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  const callId = initRes.data?.call?.callId;
  assert(
    initRes.status === 200 && Boolean(callId) && initRes.data?.call?.status === 'ringing',
    'A1a. User A initiates durable ringing call via Worker Isolate 1',
    JSON.stringify(initRes)
  );

  // Realtime event sent for callee User B
  const incomingRtEvent = REALTIME_HTTP_EVENTS.find(
    (e) => e.topic === `realtime:webrtc_user:${USER_B}` && e.event === 'incoming_call'
  ) || REALTIME_HTTP_EVENTS.find((e) => e.topic.endsWith(`webrtc_user:${USER_B}`) && e.event === 'incoming_call');
  assert(
    Boolean(incomingRtEvent) && incomingRtEvent?.payload?.callId === callId,
    'A2a. Isolate 1 dispatches incoming_call via Supabase Realtime HTTP Broadcast to webrtc_user:{calleeId}'
  );

  // User B on Isolate 2 sees ringing active call
  const activeB = await invokeIsolate(isolate2Env, '/api/webrtc/call/active', 'GET', jwtB);
  assert(
    activeB.status === 200 && activeB.data?.call?.callId === callId && activeB.data?.call?.status === 'ringing',
    'A1b. User B queries active call via independent Worker Isolate 2 and sees durable ringing session'
  );

  // Duplicate concurrent call prevention across isolates (busy initiator A & busy callee B)
  const dupInitiator = await invokeIsolate(isolate2Env, '/api/webrtc/call/initiate', 'POST', jwtA, {
    calleeId: USER_C,
    mediaKind: 'audio',
    conversationId: CONV_AC,
  });
  const dupCallee = await invokeIsolate(isolate2Env, '/api/webrtc/call/initiate', 'POST', jwtC, {
    calleeId: USER_A,
    mediaKind: 'audio',
    conversationId: CONV_AC,
  });
  assert(
    dupInitiator.status === 409 && dupCallee.status === 409,
    'A7. Duplicate concurrent calls (initiator busy / callee busy) blocked across isolates with HTTP 409',
    `init=${dupInitiator.status}, callee=${dupCallee.status}`
  );

  // Non-participant User C blocked from reading/accepting/rejecting/ending/signaling call
  const unauthGet = await invokeIsolate(isolate2Env, `/api/webrtc/call/${callId}`, 'GET', jwtC);
  const unauthAccept = await invokeIsolate(isolate2Env, '/api/webrtc/call/accept', 'POST', jwtC, { callId });
  const unauthSig = await invokeIsolate(isolate1Env, '/api/webrtc/signal', 'POST', jwtC, {
    callId,
    type: 'offer',
    payload: { type: 'offer', sdp: 'x' },
  });
  assert(
    unauthGet.status === 403 && unauthAccept.status === 403 && unauthSig.status === 403,
    'A10a. Non-participant User C rejected (403) across read/accept/signal endpoints'
  );

  // Accept on Isolate 2
  const acceptRes = await invokeIsolate(isolate2Env, '/api/webrtc/call/accept', 'POST', jwtB, { callId });
  assert(
    acceptRes.status === 200 && acceptRes.data?.call?.status === 'connecting',
    'A1c. User B accepts call on Worker Isolate 2 and transitions status to connecting'
  );
  const acceptRt = REALTIME_HTTP_EVENTS.find(
    (e) => e.topic.endsWith(`webrtc_user:${USER_A}`) && e.event === 'call_accepted'
  );
  assert(Boolean(acceptRt), 'A2b. Isolate 2 dispatches call_accepted via Realtime Broadcast to initiator');

  // Exchange signals across alternating isolates (offer from A on Iso2, ice from A on Iso1, answer from B on Iso1)
  const sigOffer = await invokeIsolate(isolate2Env, '/api/webrtc/signal', 'POST', jwtA, {
    callId,
    type: 'offer',
    payload: { type: 'offer', sdp: 'v=0\r\no=alice 1 1 IN IP4 0.0.0.0\r\n' },
  });
  const sigIce = await invokeIsolate(isolate1Env, '/api/webrtc/signal', 'POST', jwtA, {
    callId,
    type: 'ice_candidate',
    payload: { candidate: 'candidate:1 1 UDP 2122260223 127.0.0.1 50000 typ host', sdpMid: '0' },
  });
  const sigAnswer = await invokeIsolate(isolate1Env, '/api/webrtc/signal', 'POST', jwtB, {
    callId,
    type: 'answer',
    payload: { type: 'answer', sdp: 'v=0\r\no=bob 2 2 IN IP4 0.0.0.0\r\n' },
  });
  const callAfterAnswer = await invokeIsolate(isolate2Env, `/api/webrtc/call/${callId}`, 'GET', jwtA);
  assert(
    sigOffer.status === 200 &&
      sigIce.status === 200 &&
      sigAnswer.status === 200 &&
      callAfterAnswer.data?.call?.status === 'active',
    'A1d. Cross-isolate offer/ICE/answer persisted in webrtc_signals and call promoted to active'
  );

  // Signal validation (invalid type 400, >64KB payload 413)
  const badSigType = await invokeIsolate(isolate1Env, '/api/webrtc/signal', 'POST', jwtA, {
    callId,
    type: 'malicious_cmd',
    payload: { x: 1 },
  });
  const hugeSig = await invokeIsolate(isolate1Env, '/api/webrtc/signal', 'POST', jwtA, {
    callId,
    type: 'ice_candidate',
    payload: { blob: 'A'.repeat(70_000) },
  });
  assert(
    badSigType.status === 400 && hugeSig.status === 413,
    'A10b. Invalid signal type (400) and >64KB payload (413) rejected'
  );

  // Missed signal recovery via GET /api/webrtc/call/:callId/signals on Isolate 1
  const recvSignalsB = await invokeIsolate(isolate1Env, `/api/webrtc/call/${callId}/signals`, 'GET', jwtB);
  assert(
    recvSignalsB.status === 200 &&
      Array.isArray(recvSignalsB.data?.signals) &&
      recvSignalsB.data.signals.length === 2 &&
      recvSignalsB.data.signals[0].type === 'offer' &&
      recvSignalsB.data.signals[1].type === 'ice_candidate',
    'A3a. Missed-signal recovery returns queued signals targeted to receiver in chronological order'
  );

  // End call from Isolate 2 & ensure further signals rejected (409) and active call cleared on Isolate 1
  const endRes = await invokeIsolate(isolate2Env, '/api/webrtc/call/end', 'POST', jwtA, {
    callId,
    reason: 'Completed test call',
  });
  const sigAfterEnd = await invokeIsolate(isolate1Env, '/api/webrtc/signal', 'POST', jwtB, {
    callId,
    type: 'ice_candidate',
    payload: { candidate: 'late' },
  });
  const activeAAfterEnd = await invokeIsolate(isolate1Env, '/api/webrtc/call/active', 'GET', jwtA);
  const activeBAfterEnd = await invokeIsolate(isolate2Env, '/api/webrtc/call/active', 'GET', jwtB);
  assert(
    endRes.status === 200 &&
      endRes.data?.call?.status === 'ended' &&
      sigAfterEnd.status === 409 &&
      activeAAfterEnd.data?.call === null &&
      activeBAfterEnd.data?.call === null,
    'A6. End call clears active state across isolates and rejects post-end signals (409)'
  );

  // Client deduplication + reconnect recovery via WebRTCService
  let incomingFireCount = 0;
  let acceptedFireCount = 0;
  let signalFireCount = 0;
  const unsubInc = webrtcService.onIncomingCall(() => {
    incomingFireCount++;
  });
  const unsubStat = webrtcService.onCallStatus((c) => {
    if (c.status === 'connecting') acceptedFireCount++;
  });
  const unsubSig = webrtcService.onSignal(() => {
    signalFireCount++;
  });

  const dedupeCallId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const sseAndRtIncomingPayload = {
    callId: dedupeCallId,
    conversationId: CONV_AB,
    initiator: { id: USER_A, nickname: 'AliceMember', avatar: '🦊' },
    callee: { id: USER_B, nickname: 'BobMember', avatar: '🦁' },
    mediaKind: 'video',
    startedAt: Date.now(),
  };
  (webrtcService as any).handleIncomingEvent('incoming_call', sseAndRtIncomingPayload, USER_B);
  (webrtcService as any).handleIncomingEvent('incoming_call', sseAndRtIncomingPayload, USER_B);
  (webrtcService as any).handleIncomingEvent('call_accepted', { callId: dedupeCallId }, USER_B);
  (webrtcService as any).handleIncomingEvent('call_accepted', { callId: dedupeCallId }, USER_B);
  const dupSigObj = {
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    callId: dedupeCallId,
    senderId: USER_A,
    receiverId: USER_B,
    type: 'mute_state',
    payload: { muted: true },
    timestamp: new Date().toISOString(),
  };
  (webrtcService as any).handleIncomingEvent('webrtc_signal', dupSigObj, USER_B);
  (webrtcService as any).handleIncomingEvent('webrtc_signal', dupSigObj, USER_B);
  webrtcService.cleanupPeerConnection();
  (webrtcService as any).currentCall = null;
  unsubInc();
  unsubStat();
  unsubSig();
  assert(
    incomingFireCount === 1 && acceptedFireCount === 1 && signalFireCount === 1,
    'A2c. WebRTCService deduplicates duplicate incoming_call, call_accepted, and signal IDs delivered across SSE + Realtime'
  );

  // Recovery via syncActiveCall across isolate reload
  setTestAuthTokenResolver(async () => jwtB);
  activeClientFetchEnv = isolate2Env;
  const recoveryInit = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', jwtA, {
    calleeId: USER_B,
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  const recoveryCallId = recoveryInit.data?.call?.callId;
  let recoveredIncoming: any = null;
  const unsubRec = webrtcService.onIncomingCall((c) => {
    recoveredIncoming = c;
  });
  (webrtcService as any).activeUserId = USER_B;
  await webrtcService.syncActiveCall(USER_B);
  unsubRec();
  assert(
    recoveredIncoming?.callId === recoveryCallId && recoveredIncoming?.status === 'ringing',
    'A3b. syncActiveCall recovers ringing incoming call after reload/reconnect'
  );

  // 4. Reject call across Isolate 2 -> clears state across Isolate 1
  const rejectRes = await invokeIsolate(isolate2Env, '/api/webrtc/call/reject', 'POST', jwtB, {
    callId: recoveryCallId,
    reason: 'Busy right now',
  });
  const activeAAfterReject = await invokeIsolate(isolate1Env, '/api/webrtc/call/active', 'GET', jwtA);
  webrtcService.cleanupPeerConnection();
  (webrtcService as any).currentCall = null;
  assert(
    rejectRes.status === 200 &&
      rejectRes.data?.call?.status === 'rejected' &&
      activeAAfterReject.data?.call === null,
    'A4. Reject call updates durable DB to rejected and clears active state across isolates'
  );

  // 5. Call timeout (30s ringing expiry) marks call missed and unblocks users
  const oldStartMs = Date.now() - (CALL_RING_TIMEOUT_MS + 5000);
  const staleCreate = await createDurableCallSession(
    { supabaseUrl: MOCK_SUPABASE_URL, supabaseServiceKey: MOCK_SERVICE_KEY },
    {
      initiatorId: USER_A,
      initiatorNickname: 'AliceMember',
      initiatorAvatar: '🦊',
      calleeId: USER_B,
      calleeNickname: 'BobMember',
      calleeAvatar: '🦁',
      mediaKind: 'video',
      conversationId: CONV_AB,
    },
    oldStartMs
  );
  const staleCallId = staleCreate.data!.callId;
  REALTIME_HTTP_EVENTS.length = 0;
  // Calling /active on Isolate 2 triggers reapStaleCalls -> emits call_timeout -> unblocks User A & B
  const activeAfterTimeout = await invokeIsolate(isolate2Env, '/api/webrtc/call/active', 'GET', jwtA);
  const reapedCallCheck = await invokeIsolate(isolate1Env, `/api/webrtc/call/${staleCallId}`, 'GET', jwtB);
  const timeoutEvents = REALTIME_HTTP_EVENTS.filter((e) => e.event === 'call_timeout');
  assert(
    activeAfterTimeout.data?.call === null &&
      reapedCallCheck.data?.call?.status === 'missed' &&
      timeoutEvents.length >= 2,
    'A5. 30s ringing timeout marks call missed, notifies both participants via call_timeout, and unblocks calling',
    `status=${reapedCallCheck.data?.call?.status}, events=${timeoutEvents.length}`
  );

  // 8. Block & restriction enforcement
  BLOCKS_ROWS.push({ id: 'blk-1', blocker_id: USER_B, blocked_id: USER_A });
  const blockedCall = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', jwtA, {
    calleeId: USER_B,
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  BLOCKS_ROWS.length = 0;

  RESTRICTIONS_ROWS.push({
    id: 'rst-1',
    user_id: USER_C,
    restriction_type: 'suspended_24h',
    scope: 'calls',
    active: true,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  const restrictedCall = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', jwtC, {
    calleeId: USER_D,
    mediaKind: 'audio',
    conversationId: CONV_CD,
  });
  RESTRICTIONS_ROWS.length = 0;
  assert(
    blockedCall.status === 403 && restrictedCall.status === 403,
    'A8. Blocks and active calling restrictions enforce HTTP 403 rejection'
  );

  // 10c. Non-conversation member blocked from initiating call
  const nonMemberCall = await invokeIsolate(isolate1Env, '/api/webrtc/call/initiate', 'POST', jwtD, {
    calleeId: USER_B,
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  assert(
    nonMemberCall.status === 403,
    'A10c. Initiator outside conversation_participants rejected with HTTP 403'
  );

  // 11. Source verification that single-isolate WebRTC Maps were removed from src/worker.ts
  const workerSource = fs.readFileSync('src/worker.ts', 'utf8');
  assert(
    !workerSource.includes('workerActiveCalls') &&
      !workerSource.includes('workerUserActiveCall') &&
      !workerSource.includes('workerCallSignals'),
    'A11. Single-isolate WebRTC Maps (workerActiveCalls, workerUserActiveCall, workerCallSignals) removed from src/worker.ts'
  );

  // =========================================================================
  // OBJECTIVE B — CLOUDFLARE SFU RENEGOTIATION & TRACK SECURITY HARDENING
  // =========================================================================

  // Start a general room broadcast & an adult room broadcast via Isolate 1
  const startGenRes = await invokeIsolate(isolate1Env, '/api/broadcast/start', 'POST', jwtA, {
    roomId: 'room-bangla',
    sourceType: 'camera',
  });
  const bcastGen = startGenRes.data?.broadcast;
  assert(
    startGenRes.status === 200 && Boolean(bcastGen?.id) && Boolean(bcastGen?.sessionId),
    'B0a. Broadcaster A starts SFU session in room-bangla'
  );

  // 1. Unauthenticated caller to /renegotiate and /tracks/new -> 401
  const unauthReneg = await invokeIsolate(isolate1Env, '/api/broadcast/renegotiate', 'POST', undefined, {
    broadcastId: bcastGen.id,
    sessionId: bcastGen.sessionId,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  const unauthTracks = await invokeIsolate(isolate1Env, '/api/broadcast/tracks/new', 'POST', undefined, {
    broadcastId: bcastGen.id,
    sessionId: bcastGen.sessionId,
    sessionDescription: { type: 'offer', sdp: 'v=0\r\n' },
    tracks: [{ location: 'local', mid: '0', trackName: 'v0' }],
  });
  assert(
    unauthReneg.status === 401 && unauthTracks.status === 401,
    'B1. Unauthenticated callers to /renegotiate and /tracks/new rejected with HTTP 401'
  );

  // 2. Missing broadcastId -> 400; arbitrary forged sessionId without token -> 403 (SFU NOT called)
  const sfuCountBeforeForged = SFU_REQUEST_LOG.length;
  const missingBid = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    sessionId: 'forged_session_123',
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  // Publish local tracks first so broadcast goes live cleanly
  const pubTracksRes = await invokeIsolate(isolate1Env, '/api/broadcast/tracks/new', 'POST', jwtA, {
    broadcastId: bcastGen.id,
    sessionId: bcastGen.sessionId,
    sessionDescription: { type: 'offer', sdp: 'v=0\r\n' },
    tracks: [{ location: 'local', mid: '0', trackName: 'bcast_vid' }],
    waitForIceConnected: false,
  });
  assert(
    pubTracksRes.status === 200 && pubTracksRes.data?.broadcast?.status === 'live',
    'B0b. Broadcaster publishes local tracks and broadcast becomes live'
  );

  const sfuCountBeforeArbitrary = SFU_REQUEST_LOG.length;
  const arbitrarySid = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    broadcastId: bcastGen.id,
    sessionId: 'arbitrary_client_session_999',
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  assert(
    missingBid.status === 400 &&
      arbitrarySid.status === 403 &&
      SFU_REQUEST_LOG.length === sfuCountBeforeArbitrary,
    'B2. Missing broadcastId (400) and forged/arbitrary sessionId (403) rejected without calling Cloudflare SFU',
    `sfuDeltaBeforeMissing=${sfuCountBeforeForged}, arbStatus=${arbitrarySid.status}`
  );

  // 3. Non-owner User B attempting to renegotiate broadcaster's own publisher sessionId -> 403 (never calls SFU)
  const sfuCountBeforeHijackPub = SFU_REQUEST_LOG.length;
  const pubHijack = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    broadcastId: bcastGen.id,
    sessionId: bcastGen.sessionId,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  const pubWrongSessionByOwner = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtA, {
    broadcastId: bcastGen.id,
    sessionId: 'wrong_session_id_even_for_owner',
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  assert(
    pubHijack.status === 403 &&
      pubWrongSessionByOwner.status === 403 &&
      SFU_REQUEST_LOG.length === sfuCountBeforeHijackPub,
    'B3. Non-owner targeting publisher sessionId AND owner targeting mismatched sessionId both rejected (403) without SFU call'
  );

  // 4. Valid broadcaster renegotiating own active broadcast from Isolate 2 -> 200
  const validOwnerReneg = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtA, {
    broadcastId: bcastGen.id,
    sessionId: bcastGen.sessionId,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\na=valid-owner\r\n' },
  });
  assert(
    validOwnerReneg.status === 200 && validOwnerReneg.data?.success === true,
    'B4. Valid broadcaster renegotiates own active broadcast across independent Isolate 2 -> 200'
  );

  // 6a. Valid registered viewer User B subscribes on Isolate 1 -> gets subscriberToken -> renegotiates on Isolate 2 -> 200
  const subBRes = await invokeIsolate(isolate1Env, '/api/broadcast/subscribe', 'POST', jwtB, {
    broadcastId: bcastGen.id,
  });
  const subBSid = subBRes.data?.sessionId;
  const subBToken = subBRes.data?.subscriberToken;
  assert(
    subBRes.status === 200 && Boolean(subBSid) && typeof subBToken === 'string' && subBToken.startsWith('vx_sub_v1_'),
    'B6a. Registered viewer subscribe mints server-signed domain-separated subscriberToken'
  );

  const validViewerReneg = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    broadcastId: bcastGen.id,
    sessionId: subBSid,
    subscriberToken: subBToken,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\na=valid-viewer\r\n' },
  });
  assert(
    validViewerReneg.status === 200 && validViewerReneg.data?.success === true,
    'B6b. Registered viewer completes renegotiate across isolates with valid subscriberToken -> 200'
  );

  // 5. Cross-user token replay (User C replaying User B's token+sid), tampered signature, wrong sessionId -> 403
  const sfuCountBeforeReplay = SFU_REQUEST_LOG.length;
  const crossUserReplay = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtC, {
    broadcastId: bcastGen.id,
    sessionId: subBSid,
    subscriberToken: subBToken,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  const tamperedToken = `${subBToken.slice(0, -4)}0000`;
  const tamperedRes = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    broadcastId: bcastGen.id,
    sessionId: subBSid,
    subscriberToken: tamperedToken,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  const mismatchedSidRes = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    broadcastId: bcastGen.id,
    sessionId: 'different_subscriber_sid',
    subscriberToken: subBToken,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  assert(
    crossUserReplay.status === 403 &&
      tamperedRes.status === 403 &&
      mismatchedSidRes.status === 403 &&
      SFU_REQUEST_LOG.length === sfuCountBeforeReplay,
    'B5. Cross-user subscriber replay, tampered HMAC token, and mismatched sessionId all blocked (403) before SFU'
  );

  // 6b. 18+ verified guest viewer via broadcastService.subscribeToBroadcast + renegotiateSession
  setTestAuthTokenResolver(async () => guestAdult.token);
  activeClientFetchEnv = isolate2Env;
  const guestSubRes = await broadcastService.subscribeToBroadcast(bcastGen.id);
  const guestRenegRes = await broadcastService.renegotiateSession({
    broadcastId: bcastGen.id,
    sessionId: guestSubRes.sessionId!,
    subscriberToken: guestSubRes.subscriberToken,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  assert(
    guestSubRes.success && Boolean(guestSubRes.subscriberToken) && guestRenegRes.success,
    'B6c. Verified guest viewer subscribes and renegotiates via broadcastService seamlessly'
  );

  // 7. Ended broadcast rejects further renegotiation (409) even with unexpired valid subscriberToken
  await invokeIsolate(isolate1Env, '/api/broadcast/end', 'POST', jwtA, {
    broadcastId: bcastGen.id,
    reason: 'Ended by broadcaster',
  });
  const sfuCountBeforeEnded = SFU_REQUEST_LOG.length;
  const endedViewerReneg = await invokeIsolate(isolate2Env, '/api/broadcast/renegotiate', 'POST', jwtB, {
    broadcastId: bcastGen.id,
    sessionId: subBSid,
    subscriberToken: subBToken,
    sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
  });
  assert(
    endedViewerReneg.status === 409 && SFU_REQUEST_LOG.length === sfuCountBeforeEnded,
    'B7a. Ended broadcast blocks viewer renegotiation with 409 even with unexpired subscriberToken'
  );

  // 8. 18+ adult room enforcement, /tracks/new remote/guest rejection, expired heartbeat broadcast, and secret hygiene
  const startAdult = await invokeIsolate(isolate1Env, '/api/broadcast/start', 'POST', jwtA, {
    roomId: 'room-sex',
    sourceType: 'camera',
  });
  const bcastAdult = startAdult.data?.broadcast;
  await invokeIsolate(isolate1Env, '/api/broadcast/tracks/new', 'POST', jwtA, {
    broadcastId: bcastAdult.id,
    sessionId: bcastAdult.sessionId,
    sessionDescription: { type: 'offer', sdp: 'v=0\r\n' },
    tracks: [{ location: 'local', mid: '0', trackName: 'adult_v' }],
    waitForIceConnected: false,
  });

  // Unverified guest blocked on 18+ room subscribe & renegotiate; verified guest allowed
  const unverifiedAdultReneg = await invokeIsolate(
    isolate2Env,
    '/api/broadcast/renegotiate',
    'POST',
    guestUnverified.token,
    {
      broadcastId: bcastAdult.id,
      sessionId: 'probe_sid',
      sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
    }
  );
  const verifiedAdultSub = await invokeIsolate(
    isolate1Env,
    '/api/broadcast/subscribe',
    'POST',
    guestAdult.token,
    { broadcastId: bcastAdult.id }
  );
  const verifiedAdultReneg = await invokeIsolate(
    isolate2Env,
    '/api/broadcast/renegotiate',
    'POST',
    guestAdult.token,
    {
      broadcastId: bcastAdult.id,
      sessionId: verifiedAdultSub.data?.sessionId,
      subscriberToken: verifiedAdultSub.data?.subscriberToken,
      sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
    }
  );
  assert(
    unverifiedAdultReneg.status === 403 && verifiedAdultSub.status === 200 && verifiedAdultReneg.status === 200,
    'B8a. 18+ adult room-sex blocks unverified guests (403) and allows 18+ verified guest subscribe + renegotiate (200)'
  );

  // Expire adult broadcast lease and verify viewer renegotiate fails (409)
  const adultRow = ROOM_BROADCASTS.find((r) => r.id === bcastAdult.id);
  adultRow.expires_at = new Date(Date.now() - 10_000).toISOString();
  const expiredAdultReneg = await invokeIsolate(
    isolate2Env,
    '/api/broadcast/renegotiate',
    'POST',
    guestAdult.token,
    {
      broadcastId: bcastAdult.id,
      sessionId: verifiedAdultSub.data?.sessionId,
      subscriberToken: verifiedAdultSub.data?.subscriberToken,
      sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
    }
  );
  assert(
    expiredAdultReneg.status === 409,
    'B7b. Expired broadcast heartbeat lease invalidates viewer renegotiation with 409'
  );

  // /api/broadcast/tracks/new rejects guests (403) and remote tracks (403)
  const guestTracksAttempt = await invokeIsolate(isolate1Env, '/api/broadcast/tracks/new', 'POST', guestAdult.token, {
    broadcastId: bcastAdult.id,
    sessionId: bcastAdult.sessionId,
    sessionDescription: { type: 'offer', sdp: 'v=0\r\n' },
    tracks: [{ location: 'local', mid: '0', trackName: 'x' }],
  });
  const remoteTrackTamper = await invokeIsolate(isolate1Env, '/api/broadcast/tracks/new', 'POST', jwtA, {
    broadcastId: bcastAdult.id,
    sessionId: bcastAdult.sessionId,
    sessionDescription: { type: 'offer', sdp: 'v=0\r\n' },
    tracks: [{ location: 'remote', sessionId: 'other_sess', trackName: 'x' }],
  });
  assert(
    guestTracksAttempt.status === 403 && remoteTrackTamper.status === 403,
    'B8b. /api/broadcast/tracks/new blocks guests and rejects remote track pulling tampering (403)'
  );

  // Secret hygiene across serialized responses and DB rows
  const allSerialized = JSON.stringify({
    ROOM_BROADCASTS,
    CALL_SESSIONS,
    WEBRTC_SIGNALS,
    subBRes,
    validViewerReneg,
    initRes,
  });
  assert(
    !allSerialized.includes(MOCK_CALLS_APP_SECRET) &&
      !allSerialized.includes(MOCK_CALLS_APP_ID) &&
      !allSerialized.includes(MOCK_SERVICE_KEY) &&
      !allSerialized.includes(GUEST_SECRET),
    'B8c. Server secrets (CALLS_APP_ID, CALLS_APP_SECRET, SUPABASE_SERVICE_ROLE_KEY, GUEST_SESSION_SECRET) never leak in payloads or DB rows'
  );

  console.log(`\n=== Phase 1 Hardening Tests: ${passed}/${total} Passed, ${failed} Failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Fatal test harness error:', err);
  process.exit(1);
});
