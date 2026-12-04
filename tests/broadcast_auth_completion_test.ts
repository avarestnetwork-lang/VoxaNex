/**
 * ChatLustora — Broadcast Authentication & Guest Viewer Completion Test Suite
 *
 * Verifies:
 * 1. Deterministic real getAuthToken() behavior:
 *    - { isGuest: false } requests registered member identity only (never falls back to guest).
 *    - { allowPublicFallback: true } retains intended guest/public token fallback.
 * 2. Missing registered-member token:
 *    - All broadcaster-only operations (start, publish tracks, heartbeat, end, publisher renegotiate)
 *      fail closed with REGISTERED_MEMBER_AUTH_REQUIRED before making protected network requests.
 * 3. Guest publisher denial (Worker security):
 *    - Raw requests to /api/broadcast/start, tracks/new, heartbeat, end with guest token return HTTP 403.
 * 4. Genuine guest viewer workflow (end-to-end with real guest session):
 *    - Guest discovers active public room broadcasts.
 *    - Guest subscribes to live broadcast and receives subscriberToken & sfuOffer.
 *    - Guest completes viewer renegotiation using issued subscriberToken -> HTTP 200.
 *    - Guest viewer cannot send heartbeats or end the broadcast.
 * 5. Registered member viewer workflow:
 *    - Non-broadcaster registered member subscribes and renegotiates as viewer.
 *    - Non-broadcaster registered member is rejected with 403 when trying to heartbeat or end stream.
 * 6. Worker ownership & full publisher lifecycle:
 *    - Broadcaster starts broadcast -> publishes tracks -> publisher renegotiates -> heartbeat live -> ends stream.
 *    - Attacker/non-owner is blocked from heartbeating or ending another broadcaster's stream.
 *    - Ended broadcast is removed from room listing and rejects new subscriptions.
 */

import worker from '../src/worker';
import { broadcastService } from '../src/services/broadcastService';
import { getAuthToken, setTestAuthTokenResolver } from '../src/services/messagingService';
import { createGuestSession } from '../src/server/guestSessionManager';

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

function matchEqParam(searchParams: URLSearchParams, key: string): string | null {
  const val = searchParams.get(key);
  if (!val || !val.startsWith('eq.')) return null;
  return val.slice(3);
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

function createExpiredMockJwt(userId: string): string {
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: userId,
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) - 3600,
    })
  );
  return `${header}.${payload}.sig_expired_${userId}`;
}

// Global mocks setup
const storageMap = new Map<string, string>();
const originalLocalStorage = (globalThis as any).localStorage;
const originalWindow = (globalThis as any).window;
const originalFetch = globalThis.fetch;

(globalThis as any).localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};

(globalThis as any).window = {
  location: { origin: 'https://chatlustora.test', pathname: '/' },
  history: { pushState: () => {}, replaceState: () => {} },
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

// Test Identities
const BROADCASTER_ID = '11111111-1111-4111-8111-111111111111';
const VIEWER_MEMBER_ID = '22222222-2222-4222-8222-222222222222';
const ATTACKER_ID = '99999999-9999-4999-8999-999999999999';

const jwtBroadcaster = createMockJwt(BROADCASTER_ID);
const jwtViewerMember = createMockJwt(VIEWER_MEMBER_ID);
const jwtAttacker = createMockJwt(ATTACKER_ID);
const jwtExpired = createExpiredMockJwt(BROADCASTER_ID);

const GUEST_SECRET = 'test_guest_secret_32bytes_hex_1234';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;
const MOCK_SUPABASE_URL = 'https://mock.supabase.co';
const MOCK_CALLS_APP_ID = 'cf_calls_app_secret_id_999';
const MOCK_CALLS_APP_SECRET = 'cf_calls_app_secret_val_999';

interface MockRegistryRow {
  id: string;
  room_id: string;
  broadcaster_id: string;
  broadcaster_nickname: string;
  broadcaster_avatar: string;
  sfu_session_id: string;
  status: 'connecting' | 'live' | 'reconnecting' | 'ended';
  published_tracks: any[];
  source_type: 'camera' | 'local_video';
  video_file_name: string | null;
  is_looping: boolean;
  viewer_count: number;
  started_at: string;
  last_heartbeat_at: string;
  expires_at: string;
  ended_at: string | null;
  ended_reason: string | null;
  created_at: string;
  updated_at: string;
}

const REGISTRY_ROWS: MockRegistryRow[] = [];
const GUEST_ROWS = new Map<string, any>();
const PROFILE_ROWS = new Map<string, { id: string; nickname: string; avatar: string; gender: string }>();

PROFILE_ROWS.set(BROADCASTER_ID, { id: BROADCASTER_ID, nickname: 'Alice', avatar: '🦊', gender: 'female' });
PROFILE_ROWS.set(VIEWER_MEMBER_ID, { id: VIEWER_MEMBER_ID, nickname: 'Bob', avatar: '🦁', gender: 'male' });
PROFILE_ROWS.set(ATTACKER_ID, { id: ATTACKER_ID, nickname: 'Eve', avatar: '🦹', gender: 'unknown' });

let sfuSessionCounter = 1;

function createWorkerEnv() {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: GUEST_SECRET,
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: 'mock_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: 'mock_service_key',
    CALLS_APP_ID: MOCK_CALLS_APP_ID,
    CALLS_APP_SECRET: MOCK_CALLS_APP_SECRET,
  };
}

// Global fetch interceptor
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  // 1. Browser-relative /api/* requests forward directly to Worker
  if (urlStr.startsWith('/api/')) {
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(req, createWorkerEnv(), {} as any);
  }

  // 2. Supabase Auth (/auth/v1/user)
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
    const authHeader = (init?.headers as any)?.Authorization || (init?.headers as any)?.authorization || '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (token === jwtBroadcaster) {
      return new Response(JSON.stringify({ id: BROADCASTER_ID, email: 'alice@test.local', user_metadata: { ageDeclarationAccepted: true } }), { status: 200 });
    }
    if (token === jwtViewerMember) {
      return new Response(JSON.stringify({ id: VIEWER_MEMBER_ID, email: 'bob@test.local', user_metadata: { ageDeclarationAccepted: true } }), { status: 200 });
    }
    if (token === jwtAttacker) {
      return new Response(JSON.stringify({ id: ATTACKER_ID, email: 'attacker@test.local', user_metadata: { ageDeclarationAccepted: true } }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
  }

  // 3. Supabase Profiles (/rest/v1/profiles)
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/profiles`)) {
    const parsed = new URL(urlStr);
    const id = matchEqParam(parsed.searchParams, 'id');
    const prof = id ? PROFILE_ROWS.get(id) : null;
    return new Response(JSON.stringify(prof ? [prof] : []), { status: 200 });
  }

  // 4. Supabase Guest Sessions (/rest/v1/guest_sessions)
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/guest_sessions`)) {
    const parsed = new URL(urlStr);
    const tokenHash = matchEqParam(parsed.searchParams, 'session_token_hash');
    const row = tokenHash ? GUEST_ROWS.get(tokenHash) : null;
    return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
  }

  // 5. Supabase Durable Room Broadcasts (/rest/v1/room_broadcasts)
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcasts`)) {
    const parsed = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    const filterRows = (rows: MockRegistryRow[]) => {
      return rows.filter((row) => {
        const eqRoom = matchEqParam(parsed.searchParams, 'room_id');
        if (eqRoom !== null && row.room_id !== eqRoom) return false;

        const eqId = matchEqParam(parsed.searchParams, 'id');
        if (eqId !== null && row.id !== eqId) return false;

        const eqBroadcaster = matchEqParam(parsed.searchParams, 'broadcaster_id');
        if (eqBroadcaster !== null && row.broadcaster_id !== eqBroadcaster) return false;

        const eqStatus = matchEqParam(parsed.searchParams, 'status');
        if (eqStatus !== null && row.status !== eqStatus) return false;

        const inStatus = parsed.searchParams.get('status');
        if (inStatus && inStatus.startsWith('in.(') && inStatus.endsWith(')')) {
          const allowed = inStatus.slice(4, -1).split(',');
          if (!allowed.includes(row.status)) return false;
        }

        const gtExp = parsed.searchParams.get('expires_at');
        if (gtExp) {
          const rowExpMs = new Date(row.expires_at).getTime();
          if (gtExp.startsWith('gt.')) {
            const cmpMs = new Date(gtExp.slice(3)).getTime();
            if (!(rowExpMs > cmpMs)) return false;
          } else if (gtExp.startsWith('lte.')) {
            const cmpMs = new Date(gtExp.slice(4)).getTime();
            if (!(rowExpMs <= cmpMs)) return false;
          }
        }

        return true;
      });
    };

    if (method === 'GET') {
      const matched = filterRows(REGISTRY_ROWS).sort(
        (a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
      );
      return new Response(JSON.stringify(matched), { status: 200 });
    }

    if (method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      const newRow: MockRegistryRow = {
        ...body,
        ended_at: body.ended_at ?? null,
        ended_reason: body.ended_reason ?? null,
      };
      REGISTRY_ROWS.push(newRow);
      return new Response(JSON.stringify([newRow]), { status: 201 });
    }

    if (method === 'PATCH') {
      const patch = JSON.parse(String(init?.body || '{}'));
      const matched = filterRows(REGISTRY_ROWS);
      for (const row of matched) {
        Object.assign(row, patch);
      }
      return new Response(JSON.stringify(matched), { status: 200 });
    }
  }

  // 6. Cloudflare Calls SFU API (rtc.live.cloudflare.com)
  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const method = (init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (urlStr.endsWith('/sessions/new') && method === 'POST') {
      return new Response(JSON.stringify({ sessionId: `cf_sfu_sess_${sfuSessionCounter++}` }), { status: 201 });
    }

    if (urlStr.endsWith('/tracks/new') && method === 'POST') {
      const isPull = Array.isArray(parsedBody?.tracks) && parsedBody.tracks.some((t: any) => t.location === 'remote');
      if (isPull) {
        return new Response(
          JSON.stringify({
            requiresImmediateRenegotiation: true,
            sessionDescription: {
              type: 'offer',
              sdp: 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=sendonly\r\n',
            },
            tracks: (parsedBody?.tracks || []).map((t: any, i: number) => ({
              mid: String(i),
              trackName: t.trackName,
              sessionId: t.sessionId,
            })),
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          requiresImmediateRenegotiation: false,
          sessionDescription: {
            type: 'answer',
            sdp: 'v=0\r\no=- 54321 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=recvonly\r\n',
          },
          tracks: (parsedBody?.tracks || []).map((t: any) => ({
            mid: t.mid,
            trackName: t.trackName,
          })),
        }),
        { status: 200 }
      );
    }

    if (urlStr.endsWith('/renegotiate') && (method === 'PUT' || method === 'POST')) {
      return new Response(
        JSON.stringify({
          sessionDescription: parsedBody?.sessionDescription || {
            type: 'answer',
            sdp: 'v=0\r\no=- 99999 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n',
          },
        }),
        { status: 200 }
      );
    }
  }

  return originalFetch(input, init);
};

async function runTests() {
  console.log('=== Starting Broadcast Auth & Guest Viewer Completion Tests ===\n');

  // Initialize a genuine guest session in durable store
  const guestRes = createGuestSession({
    nickname: 'GuestViewer1',
    avatar: '🐱',
    languagePref: 'en',
    gender: 'prefer_not_to_say',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.10',
  });
  const guest = guestRes.session!;
  GUEST_ROWS.set(guest.tokenHash, {
    id: guest.id,
    session_token_hash: guest.tokenHash,
    nickname: guest.nickname,
    is_revoked: false,
    age_verified: false,
    is_18_verified: false,
    status: 'active',
    expires_at: new Date(guest.expiresAt).toISOString(),
  });

  try {
    // ---------------------------------------------------------------------------
    // SECTION 1: Deterministic Real getAuthToken() Resolver Behavior
    // ---------------------------------------------------------------------------
    console.log('--- Section 1: Real getAuthToken() Behavior ---');
    setTestAuthTokenResolver(null); // Ensure real getAuthToken implementation is used
    storageMap.clear();

    // 1a. With no credentials in storage or Supabase session:
    const emptyMember = await getAuthToken({ isGuest: false });
    const emptyFallback = await getAuthToken({ allowPublicFallback: true });
    const emptyGuest = await getAuthToken({ isGuest: true });
    assert(emptyMember === null, '1a. Real getAuthToken({ isGuest: false }) returns null when no member session exists');
    assert(emptyFallback === null, '1b. Real getAuthToken({ allowPublicFallback: true }) returns null when no token exists');
    assert(emptyGuest === null, '1c. Real getAuthToken({ isGuest: true }) returns null when no guest token exists');

    // 1b. With genuine guest session token in localStorage:
    storageMap.set('vx_guest_token', guest.token);
    const guestOnlyMember = await getAuthToken({ isGuest: false });
    const guestOnlyFallback = await getAuthToken({ allowPublicFallback: true });
    const guestOnlyGuest = await getAuthToken({ isGuest: true });
    const guestOnlyUnspecified = await getAuthToken();

    assert(
      guestOnlyMember === null,
      '1d. Guest token is NEVER returned when registered member identity is required ({ isGuest: false })'
    );
    assert(
      guestOnlyFallback === guest.token,
      '1e. Guest token IS returned when public fallback is permitted ({ allowPublicFallback: true })'
    );
    assert(
      guestOnlyGuest === guest.token,
      '1f. Guest token IS returned when guest identity is explicitly requested ({ isGuest: true })'
    );
    assert(
      guestOnlyUnspecified === guest.token,
      '1g. Guest token IS returned for unspecified caller identity when no member session exists'
    );

    // ---------------------------------------------------------------------------
    // SECTION 2: Missing Registered-Member Authentication Fails Closed
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 2: Broadcaster Operations Fail Closed Without Member Token ---');
    // Active guest in localStorage, but no registered member token:
    storageMap.set('vx_guest_token', guest.token);
    setTestAuthTokenResolver(null);

    const guestStart = await broadcastService.startBroadcast('room-bangla');
    assert(
      guestStart.success === false && guestStart.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '2a. startBroadcast() without registered member token fails closed with REGISTERED_MEMBER_AUTH_REQUIRED'
    );

    const guestPublish = await broadcastService.publishTracks({
      broadcastId: 'b_dummy',
      sessionId: 's_dummy',
      sessionDescription: { type: 'offer', sdp: 'v=0...' },
      tracks: [{ location: 'local', mid: '0', trackName: 'track_1' }],
    });
    assert(
      guestPublish.success === false && guestPublish.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '2b. publishTracks() without registered member token fails closed with REGISTERED_MEMBER_AUTH_REQUIRED'
    );

    const guestHeartbeat = await broadcastService.heartbeatBroadcast('b_dummy', 'live');
    assert(
      guestHeartbeat.success === false && guestHeartbeat.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '2c. heartbeatBroadcast() without registered member token fails closed with REGISTERED_MEMBER_AUTH_REQUIRED'
    );

    const guestEnd = await broadcastService.endBroadcast('b_dummy');
    assert(
      guestEnd.success === false && guestEnd.error?.includes('Registered member authentication is required'),
      '2d. endBroadcast() without registered member token fails closed'
    );

    const guestPublisherReneg = await broadcastService.renegotiateSession({
      sessionId: 's_dummy',
      broadcastId: 'b_dummy',
      sessionDescription: { type: 'answer', sdp: 'v=0...' },
      // No subscriberToken -> publisher renegotiation
    });
    assert(
      guestPublisherReneg.success === false && guestPublisherReneg.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '2e. Publisher renegotiateSession() without registered member token fails closed'
    );

    // ---------------------------------------------------------------------------
    // SECTION 3: Worker-Side Guest Rejection (Server Security)
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 3: Worker Rejects Guest Calling Publisher Endpoints Directly ---');
    // If a guest attempts to hit the Worker APIs directly with Bearer guest.token:
    const rawStart = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
        body: JSON.stringify({ roomId: 'room-bangla' }),
      }),
      createWorkerEnv(),
      {} as any
    );
    assert(rawStart.status === 403, '3a. Worker rejects guest calling /api/broadcast/start with HTTP 403');

    const rawPublish = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/tracks/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
        body: JSON.stringify({
          broadcastId: 'b_dummy',
          sessionId: 's_dummy',
          sessionDescription: { type: 'offer', sdp: 'v=0...' },
          tracks: [{ location: 'local', mid: '0', trackName: 'track_1' }],
        }),
      }),
      createWorkerEnv(),
      {} as any
    );
    assert(rawPublish.status === 403, '3b. Worker rejects guest calling /api/broadcast/tracks/new with HTTP 403');

    const rawHeartbeat = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
        body: JSON.stringify({ broadcastId: 'b_dummy', status: 'live' }),
      }),
      createWorkerEnv(),
      {} as any
    );
    assert(rawHeartbeat.status === 403, '3c. Worker rejects guest calling /api/broadcast/heartbeat with HTTP 403');

    const rawEnd = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guest.token}` },
        body: JSON.stringify({ broadcastId: 'b_dummy' }),
      }),
      createWorkerEnv(),
      {} as any
    );
    assert(rawEnd.status === 403, '3d. Worker rejects guest calling /api/broadcast/end with HTTP 403');

    // ---------------------------------------------------------------------------
    // SECTION 4: Registered Member Publisher Lifecycle
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 4: Registered Broadcaster Lifecycle (Alice) ---');
    REGISTRY_ROWS.length = 0;
    // Set Alice as the active authenticated registered member
    setTestAuthTokenResolver(async () => jwtBroadcaster);

    // 4a. Start broadcast
    const startRes = await broadcastService.startBroadcast('room-bangla', {
      sourceType: 'camera',
    });
    assert(
      startRes.success === true &&
        Boolean(startRes.broadcast?.id) &&
        startRes.broadcast?.status === 'connecting' &&
        startRes.broadcast?.roomId === 'room-bangla',
      '4a. Registered broadcaster starts broadcast in room-bangla (status: connecting)'
    );
    const broadcastId = startRes.broadcast!.id;
    const publisherSessionId = startRes.broadcast!.sessionId!;

    // 4b. Publish local tracks to SFU
    const pubTracksRes = await broadcastService.publishTracks({
      broadcastId,
      sessionId: publisherSessionId,
      sessionDescription: { type: 'offer', sdp: 'v=0\r\no=- 111 2 IN IP4 127.0.0.1\r\n' },
      tracks: [
        { location: 'local', mid: '0', trackName: `${broadcastId}_video_0` },
        { location: 'local', mid: '1', trackName: `${broadcastId}_audio_0` },
      ],
      trackMeta: [
        { kind: 'video', mid: '0', trackName: `${broadcastId}_video_0` },
        { kind: 'audio', mid: '1', trackName: `${broadcastId}_audio_0` },
      ],
    });
    assert(
      pubTracksRes.success === true && pubTracksRes.statusCode === 200,
      '4b. Broadcaster publishes video and audio tracks to SFU'
    );

    // 4c. Publisher session renegotiation
    const pubRenegRes = await broadcastService.renegotiateSession({
      sessionId: publisherSessionId,
      broadcastId,
      sessionDescription: { type: 'answer', sdp: 'v=0\r\no=- 222 2 IN IP4 127.0.0.1\r\n' },
    });
    assert(
      pubRenegRes.success === true && pubRenegRes.statusCode === 200,
      '4c. Broadcaster completes publisher-side SFU session renegotiation (HTTP 200)'
    );

    // 4d. Promote broadcast to LIVE via heartbeat
    const liveHeartbeatRes = await broadcastService.heartbeatBroadcast(broadcastId, 'live');
    assert(
      liveHeartbeatRes.success === true && liveHeartbeatRes.broadcast?.status === 'live',
      '4d. Broadcaster activates LIVE status in durable registry via heartbeat'
    );

    // ---------------------------------------------------------------------------
    // SECTION 5: Genuine Guest Viewer Discovery, Subscription & Renegotiation
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 5: Genuine Guest Viewer Workflow ---');
    // Switch completely to guest identity using real getAuthToken() from localStorage
    storageMap.set('vx_guest_token', guest.token);
    setTestAuthTokenResolver(null);

    // 5a. Guest discovers active public room broadcasts
    const guestRoomBroadcasts = await broadcastService.fetchRoomBroadcasts('room-bangla');
    assert(
      guestRoomBroadcasts.success === true &&
        guestRoomBroadcasts.broadcasts.length === 1 &&
        guestRoomBroadcasts.broadcasts[0].id === broadcastId &&
        guestRoomBroadcasts.broadcasts[0].status === 'live',
      '5a. Guest discovers active LIVE room broadcast without registering or logging in'
    );

    // 5b. Guest discovers ICE servers
    const guestIceServers = await broadcastService.fetchBroadcastIceServers();
    assert(
      Array.isArray(guestIceServers) && guestIceServers.length > 0,
      '5b. Guest fetches ICE server configuration successfully'
    );

    // 5c. Guest subscribes to the live broadcast
    const guestSubRes = await broadcastService.subscribeToBroadcast(broadcastId);
    assert(
      guestSubRes.success === true &&
        Boolean(guestSubRes.sessionId) &&
        Boolean(guestSubRes.subscriberToken) &&
        Boolean(guestSubRes.sfuOffer),
      '5c. Guest subscribes as viewer and receives signed subscriberToken and SFU offer'
    );
    const guestSubscriberSessionId = guestSubRes.sessionId!;
    const guestSubscriberToken = guestSubRes.subscriberToken!;

    // 5d. Guest completes viewer renegotiation using issued subscriberToken
    const guestRenegRes = await broadcastService.renegotiateSession({
      broadcastId,
      sessionId: guestSubscriberSessionId,
      subscriberToken: guestSubscriberToken,
      sessionDescription: { type: 'answer', sdp: 'v=0\r\no=- 333 2 IN IP4 127.0.0.1\r\n' },
    });
    assert(
      guestRenegRes.success === true && guestRenegRes.statusCode === 200,
      '5d. Guest completes viewer renegotiation using subscriberToken (HTTP 200 response)'
    );

    // 5e. Guest viewer cannot perform publisher actions on this broadcast
    const guestTamperHeartbeat = await broadcastService.heartbeatBroadcast(broadcastId, 'live');
    assert(
      guestTamperHeartbeat.success === false,
      '5e. Guest viewer cannot send heartbeat for active broadcast (client-side fail-closed)'
    );
    const guestTamperEnd = await broadcastService.endBroadcast(broadcastId);
    assert(
      guestTamperEnd.success === false,
      '5f. Guest viewer cannot end active broadcast (client-side fail-closed)'
    );

    // ---------------------------------------------------------------------------
    // SECTION 6: Registered Member Viewer (Bob) & Non-Broadcaster Isolation
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 6: Registered Viewer (Bob) Workflow & Privilege Isolation ---');
    // Switch to registered member Bob (not the broadcaster)
    setTestAuthTokenResolver(async () => jwtViewerMember);

    // 6a. Bob discovers broadcast
    const bobRoomBroadcasts = await broadcastService.fetchRoomBroadcasts('room-bangla');
    assert(
      bobRoomBroadcasts.success === true && bobRoomBroadcasts.broadcasts.length === 1,
      '6a. Registered member Bob discovers active broadcast'
    );

    // 6b. Bob subscribes as viewer
    const bobSubRes = await broadcastService.subscribeToBroadcast(broadcastId);
    assert(
      bobSubRes.success === true &&
        Boolean(bobSubRes.sessionId) &&
        Boolean(bobSubRes.subscriberToken),
      '6b. Registered member Bob subscribes as viewer and receives subscriberToken'
    );

    // 6c. Bob completes viewer renegotiation
    const bobRenegRes = await broadcastService.renegotiateSession({
      broadcastId,
      sessionId: bobSubRes.sessionId!,
      subscriberToken: bobSubRes.subscriberToken,
      sessionDescription: { type: 'answer', sdp: 'v=0\r\no=- 444 2 IN IP4 127.0.0.1\r\n' },
    });
    assert(
      bobRenegRes.success === true && bobRenegRes.statusCode === 200,
      '6c. Registered member Bob completes viewer renegotiation (HTTP 200)'
    );

    // 6d. Bob is rejected by Worker ownership checks when attempting publisher actions
    const bobTamperHb = await broadcastService.heartbeatBroadcast(broadcastId, 'live');
    assert(
      bobTamperHb.success === false && bobTamperHb.statusCode === 403,
      '6d. Registered non-owner Bob cannot renew heartbeat for Alice broadcast (Worker ownership 403)'
    );
    const bobTamperEnd = await broadcastService.endBroadcast(broadcastId);
    assert(
      bobTamperEnd.success === false && bobTamperEnd.statusCode === 403,
      '6e. Registered non-owner Bob cannot end Alice broadcast (Worker ownership 403)'
    );
    const bobTamperPublish = await broadcastService.publishTracks({
      broadcastId,
      sessionId: publisherSessionId,
      sessionDescription: { type: 'offer', sdp: 'v=0\r\no=- 445 2 IN IP4 127.0.0.1\r\n' },
      tracks: [{ location: 'local', mid: '0', trackName: 'tamper_track' }],
    });
    assert(
      bobTamperPublish.success === false && bobTamperPublish.statusCode === 403,
      '6f. Registered non-owner Bob cannot publish tracks into Alice broadcast (Worker ownership 403)'
    );

    // ---------------------------------------------------------------------------
    // SECTION 7: Worker Ownership Enforcement (Attacker Eve)
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 7: Attacker Ownership Validation (Eve) ---');
    setTestAuthTokenResolver(async () => jwtAttacker);

    const eveHb = await broadcastService.heartbeatBroadcast(broadcastId, 'live');
    assert(
      eveHb.success === false && eveHb.statusCode === 403,
      '7a. Registered attacker Eve heartbeat is rejected with HTTP 403 by Worker ownership check'
    );

    const eveEnd = await broadcastService.endBroadcast(broadcastId);
    assert(
      eveEnd.success === false && eveEnd.statusCode === 403,
      '7b. Registered attacker Eve end request is rejected with HTTP 403 by Worker ownership check'
    );

    const eveReneg = await broadcastService.renegotiateSession({
      broadcastId,
      sessionId: publisherSessionId,
      sessionDescription: { type: 'answer', sdp: 'v=0\r\no=- 446 2 IN IP4 127.0.0.1\r\n' },
    });
    assert(
      eveReneg.success === false && eveReneg.statusCode === 403,
      '7c. Registered attacker Eve publisher renegotiation is rejected with HTTP 403'
    );

    // ---------------------------------------------------------------------------
    // SECTION 8: Legitimate Broadcaster (Alice) End-of-Life & Post-End Cleanup
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 8: Legitimate Owner (Alice) Termination & Cleanup ---');
    setTestAuthTokenResolver(async () => jwtBroadcaster);

    // 8a. Alice successfully sends periodic heartbeat
    const alicePeriodicHb = await broadcastService.heartbeatBroadcast(broadcastId, 'live');
    assert(
      alicePeriodicHb.success === true && alicePeriodicHb.broadcast?.status === 'live',
      '8a. Legitimate broadcaster Alice successfully renews periodic heartbeat'
    );

    // 8b. Alice ends broadcast cleanly
    const aliceEndRes = await broadcastService.endBroadcast(broadcastId, { reason: 'Broadcast concluded' });
    assert(
      aliceEndRes.success === true,
      '8b. Legitimate broadcaster Alice cleanly terminates broadcast'
    );

    // 8c. After termination, broadcast no longer appears in active room list
    const postEndList = await broadcastService.fetchRoomBroadcasts('room-bangla');
    assert(
      postEndList.success === true && postEndList.broadcasts.length === 0,
      '8c. Ended broadcast is immediately omitted from active room broadcast discovery'
    );

    // 8d. New subscriptions to ended broadcast are rejected
    setTestAuthTokenResolver(async () => jwtViewerMember);
    const postEndSub = await broadcastService.subscribeToBroadcast(broadcastId);
    assert(
      postEndSub.success === false,
      '8d. Subscribing to an ended broadcast returns 404/409 error'
    );

    // ---------------------------------------------------------------------------
    // SECTION 9: Missing/Malformed/Expired JWT (401) & 18+ Adult Room Gates (403)
    // ---------------------------------------------------------------------------
    console.log('\n--- Section 9: Invalid Auth (401) & 18+ Adult Room Enforcement (403) ---');
    const unauthRoomRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', { method: 'GET' }),
      createWorkerEnv(),
      {} as any
    );
    assert(unauthRoomRes.status === 401, '9a. Unauthenticated room broadcast listing returns HTTP 401');

    const malformedJwtRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer not.a.jwt' },
        body: JSON.stringify({ roomId: 'room-bangla' }),
      }),
      createWorkerEnv(),
      {} as any
    );
    assert(malformedJwtRes.status === 401, '9b. Malformed JWT on /api/broadcast/start returns HTTP 401');

    const expiredJwtRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwtExpired}` },
        body: JSON.stringify({ roomId: 'room-bangla' }),
      }),
      createWorkerEnv(),
      {} as any
    );
    assert(expiredJwtRes.status === 401, '9c. Expired JWT on /api/broadcast/start returns HTTP 401');

    // Registered member Alice starts an 18+ adult room broadcast in room-sex
    setTestAuthTokenResolver(async () => jwtBroadcaster);
    const adultStart = await broadcastService.startBroadcast('room-sex', { sourceType: 'camera' });
    assert(adultStart.success === true && Boolean(adultStart.broadcast?.id), '9d. Registered member starts broadcast in 18+ room-sex');
    const adultBroadcastId = adultStart.broadcast!.id;
    await broadcastService.publishTracks({
      broadcastId: adultBroadcastId,
      sessionId: adultStart.broadcast!.sessionId!,
      sessionDescription: { type: 'offer', sdp: 'v=0\r\no=- 777 2 IN IP4 127.0.0.1\r\n' },
      tracks: [{ location: 'local', mid: '0', trackName: `${adultBroadcastId}_v0` }],
    });
    await broadcastService.heartbeatBroadcast(adultBroadcastId, 'live');

    // Unverified guest is blocked from listing or subscribing to 18+ room-sex
    storageMap.set('vx_guest_token', guest.token);
    setTestAuthTokenResolver(null);
    const unverifiedListAdult = await broadcastService.fetchRoomBroadcasts('room-sex');
    assert(
      unverifiedListAdult.success === false && unverifiedListAdult.statusCode === 403,
      '9e. Unverified guest is blocked with HTTP 403 from listing 18+ adult room broadcasts'
    );
    const unverifiedSubAdult = await broadcastService.subscribeToBroadcast(adultBroadcastId);
    assert(
      unverifiedSubAdult.success === false && unverifiedSubAdult.statusCode === 403,
      '9f. Unverified guest is blocked with HTTP 403 from subscribing to 18+ adult room broadcasts'
    );

    // 18+-verified guest IS permitted to list & subscribe in room-sex
    const adultGuestRes = createGuestSession({
      nickname: 'AdultGuestViewer',
      avatar: '🦊',
      languagePref: 'en',
      gender: 'prefer_not_to_say',
      is18Verified: true,
      ageDeclarationAccepted: true,
      ipAddress: '127.0.0.11',
    });
    const adultGuest = adultGuestRes.session!;
    GUEST_ROWS.set(adultGuest.tokenHash, {
      id: adultGuest.id,
      session_token_hash: adultGuest.tokenHash,
      nickname: adultGuest.nickname,
      is_revoked: false,
      age_verified: true,
      is_18_verified: true,
      status: 'active',
      expires_at: new Date(adultGuest.expiresAt).toISOString(),
    });
    storageMap.set('vx_guest_token', adultGuest.token);

    const verifiedListAdult = await broadcastService.fetchRoomBroadcasts('room-sex');
    assert(
      verifiedListAdult.success === true && verifiedListAdult.broadcasts.length === 1,
      '9g. 18+-verified guest can discover active live broadcast in room-sex (HTTP 200)'
    );
    const verifiedSubAdult = await broadcastService.subscribeToBroadcast(adultBroadcastId);
    assert(
      verifiedSubAdult.success === true && Boolean(verifiedSubAdult.subscriberToken),
      '9h. 18+-verified guest can subscribe to active live broadcast in room-sex'
    );

    // Clean up adult broadcast
    setTestAuthTokenResolver(async () => jwtBroadcaster);
    await broadcastService.endBroadcast(adultBroadcastId);
  } finally {
    // Restore all global state and mocks
    setTestAuthTokenResolver(null);
    storageMap.clear();
    (globalThis as any).localStorage = originalLocalStorage;
    (globalThis as any).window = originalWindow;
    globalThis.fetch = originalFetch;
  }

  console.log(`\n=== Test Summary ===`);
  console.log(`Total: ${total}`);
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Test execution error:', err);
  process.exit(1);
});
