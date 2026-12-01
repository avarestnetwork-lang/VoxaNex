/**
 * ChatLustora — Real-Time Broadcast Viewer Count Regression Test Suite
 *
 * Covers all Phase 6 requirements:
 * - First viewer joins -> count becomes 1
 * - Second unique viewer joins -> count becomes 2
 * - Repeated heartbeat does not increase count
 * - Duplicate viewer identity (multi-tab / reconnect) is counted once
 * - Viewer leaves -> count decreases
 * - Expired lease (>45s) is excluded automatically
 * - Old broadcast leases do not affect a new broadcast session
 * - Different rooms have independent counts & room switching clears previous lease
 * - Broadcaster is not counted as a viewer
 * - Guest viewing remains supported (and 18+ adult room gate enforced)
 * - Unauthorized / spoofed lease modifications are rejected or ignored
 * - Network / schema failure does not produce a fabricated count (viewerCountAvailable=false)
 * - Cleanup works after broadcast termination
 * - Privacy: no individual viewer identities exposed in API responses
 */

const storageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};

(globalThis as any).window = {
  location: {
    origin: 'https://chatlustora.test',
    pathname: '/',
    href: 'https://chatlustora.test/',
  },
  history: { pushState: () => {}, replaceState: () => {} },
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

import worker from '../src/worker';
import { createGuestSession } from '../src/server/guestSessionManager';
import { broadcastService } from '../src/services/broadcastService';
import { setTestAuthTokenResolver } from '../src/services/messagingService';
import {
  countActiveBroadcastViewers,
  reapExpiredBroadcastViewers,
  VIEWER_LEASE_TTL_MS,
} from '../src/lib/broadcastRegistry';
import { formatLiveViewerBadge } from '../src/utils/viewerCount';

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

interface MockBroadcastRow {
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

interface MockViewerRow {
  id: string;
  broadcast_id: string;
  room_id: string;
  viewer_key: string;
  viewer_type: 'member' | 'guest';
  user_id: string | null;
  guest_session_id: string | null;
  joined_at: string;
  last_heartbeat_at: string;
  expires_at: string;
  left_at: string | null;
  updated_at: string;
}

const BROADCAST_ROWS: MockBroadcastRow[] = [];
const VIEWER_ROWS: MockViewerRow[] = [];
const GUEST_ROWS = new Map<string, any>();
const PROFILE_ROWS = new Map<string, { id: string; nickname: string; avatar: string; gender: string }>();

const BROADCASTER_1 = '11111111-1111-4111-8111-111111111111';
const BROADCASTER_2 = '22222222-2222-4222-8222-222222222222';
const VIEWER_A = '33333333-3333-4333-8333-333333333333';
const VIEWER_B = '44444444-4444-4444-8444-444444444444';

const GUEST_SECRET = 'test_guest_secret_viewer_count_32chars';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;
const MOCK_SUPABASE_URL = 'https://mock-viewers.supabase.co';
const MOCK_SERVICE_KEY = 'mock_service_role_key_viewers';

PROFILE_ROWS.set(BROADCASTER_1, { id: BROADCASTER_1, nickname: 'BroadcasterOne', avatar: '🦊', gender: 'female' });
PROFILE_ROWS.set(BROADCASTER_2, { id: BROADCASTER_2, nickname: 'BroadcasterTwo', avatar: '🦁', gender: 'male' });
PROFILE_ROWS.set(VIEWER_A, { id: VIEWER_A, nickname: 'ViewerAlpha', avatar: '🐼', gender: 'male' });
PROFILE_ROWS.set(VIEWER_B, { id: VIEWER_B, nickname: 'ViewerBeta', avatar: '🐯', gender: 'female' });

let viewerTableMode: 'ok' | 'missing_table' | 'network_error' = 'ok';
let sfuCounter = 1;

function createWorkerEnv() {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: GUEST_SECRET,
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: 'mock_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
    CALLS_APP_ID: 'cf_calls_app_id',
    CALLS_APP_SECRET: 'cf_calls_app_secret',
  };
}

function matchEqParam(searchParams: URLSearchParams, key: string): string | null {
  const val = searchParams.get(key);
  if (!val || !val.startsWith('eq.')) return null;
  return decodeURIComponent(val.slice(3));
}

function applyPostgrestFilters<T extends Record<string, any>>(rows: T[], searchParams: URLSearchParams): T[] {
  return rows.filter((row) => {
    for (const [key, rawVal] of searchParams.entries()) {
      if (key === 'select' || key === 'order' || key === 'on_conflict') continue;
      if (rawVal.startsWith('eq.')) {
        if (String(row[key]) !== decodeURIComponent(rawVal.slice(3))) return false;
      } else if (rawVal.startsWith('neq.')) {
        if (String(row[key]) === decodeURIComponent(rawVal.slice(4))) return false;
      } else if (rawVal === 'is.null') {
        if (row[key] !== null && row[key] !== undefined) return false;
      } else if (rawVal.startsWith('in.(') && rawVal.endsWith(')')) {
        const items = rawVal
          .slice(4, -1)
          .split(',')
          .map((s) => decodeURIComponent(s));
        if (!items.includes(String(row[key]))) return false;
      } else if (rawVal.startsWith('gt.')) {
        const tRow = new Date(row[key]).getTime();
        const tCmp = new Date(decodeURIComponent(rawVal.slice(3))).getTime();
        if (!(tRow > tCmp)) return false;
      } else if (rawVal.startsWith('lte.')) {
        const tRow = new Date(row[key]).getTime();
        const tCmp = new Date(decodeURIComponent(rawVal.slice(4))).getTime();
        if (!(tRow <= tCmp)) return false;
      }
    }
    return true;
  });
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (urlStr.startsWith('/api/')) {
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(req, createWorkerEnv(), {} as any);
  }

  // Supabase Auth
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
    const authHeader =
      (init?.headers as Record<string, string>)?.Authorization ||
      (init?.headers as Record<string, string>)?.authorization ||
      '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (token.startsWith('ey')) {
      try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (payload?.sub) {
          return new Response(JSON.stringify({ id: payload.sub, email: `${payload.sub}@test.local` }), { status: 200 });
        }
      } catch {}
    }
    return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
  }

  // Supabase Guest Sessions
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/guest_sessions`)) {
    const parsed = new URL(urlStr);
    const tokenHash = matchEqParam(parsed.searchParams, 'session_token_hash');
    const row = tokenHash ? GUEST_ROWS.get(tokenHash) : null;
    return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
  }

  // Supabase Profiles
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/profiles`)) {
    const parsed = new URL(urlStr);
    const id = matchEqParam(parsed.searchParams, 'id');
    const prof = id ? PROFILE_ROWS.get(id) : null;
    return new Response(JSON.stringify(prof ? [prof] : []), { status: 200 });
  }

  // Supabase room_broadcasts
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcasts`)) {
    const parsed = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'GET') {
      const matched = applyPostgrestFilters(BROADCAST_ROWS, parsed.searchParams);
      return new Response(JSON.stringify(matched), { status: 200 });
    }
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      const row: MockBroadcastRow = {
        ...body,
        ended_at: body.ended_at ?? null,
        ended_reason: body.ended_reason ?? null,
      };
      BROADCAST_ROWS.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(String(init?.body || '{}'));
      const matched = applyPostgrestFilters(BROADCAST_ROWS, parsed.searchParams);
      for (const row of matched) Object.assign(row, patch);
      return new Response(JSON.stringify(matched), { status: 200 });
    }
  }

  // Supabase room_broadcast_viewers
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcast_viewers`)) {
    if (viewerTableMode === 'network_error') {
      throw new Error('ECONNREFUSED room_broadcast_viewers');
    }
    if (viewerTableMode === 'missing_table') {
      return new Response(
        JSON.stringify({
          code: 'PGRST205',
          message: "Could not find the table 'public.room_broadcast_viewers' in the schema cache",
        }),
        { status: 404 }
      );
    }

    const parsed = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'GET') {
      const matched = applyPostgrestFilters(VIEWER_ROWS, parsed.searchParams);
      return new Response(JSON.stringify(matched), { status: 200 });
    }
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      const existing = VIEWER_ROWS.find(
        (r) => r.broadcast_id === body.broadcast_id && r.viewer_key === body.viewer_key
      );
      if (existing) {
        Object.assign(existing, body);
        return new Response(JSON.stringify([existing]), { status: 200 });
      }
      const newRow: MockViewerRow = {
        id: `vrow_${Math.random().toString(36).slice(2, 10)}`,
        ...body,
      };
      VIEWER_ROWS.push(newRow);
      return new Response(JSON.stringify([newRow]), { status: 201 });
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(String(init?.body || '{}'));
      const matched = applyPostgrestFilters(VIEWER_ROWS, parsed.searchParams);
      for (const row of matched) Object.assign(row, patch);
      return new Response(JSON.stringify(matched), { status: 200 });
    }
  }

  // Cloudflare Calls SFU mock
  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const method = (init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (urlStr.endsWith('/sessions/new') && method === 'POST') {
      return new Response(JSON.stringify({ sessionId: `cf_sess_${sfuCounter++}` }), { status: 201 });
    }
    if (urlStr.endsWith('/tracks/new') && method === 'POST') {
      return new Response(
        JSON.stringify({
          requiresImmediateRenegotiation: false,
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: (parsedBody?.tracks || []).map((t: any) => ({ mid: t.mid || '0', trackName: t.trackName })),
        }),
        { status: 200 }
      );
    }
  }

  throw new Error(`Unexpected fetch URL in viewer count test: ${urlStr}`);
};

async function startLiveBroadcast(jwt: string, roomId: string): Promise<{ id: string; sessionId: string }> {
  setTestAuthTokenResolver(async () => jwt);
  const startRes = await broadcastService.startBroadcast(roomId, { sourceType: 'camera' });
  const b = startRes.broadcast!;
  await broadcastService.publishTracks({
    broadcastId: b.id,
    sessionId: b.sessionId!,
    sessionDescription: { type: 'offer', sdp: 'v=0\r\na=candidate:1 1 udp 1 198.51.100.1 9 typ srflx\r\n' },
    tracks: [{ location: 'local', mid: '0', trackName: `${b.id}_video_0` }],
    waitForIceConnected: false,
  });
  return { id: b.id, sessionId: b.sessionId! };
}

async function runTests() {
  console.log('\n--- Starting Real-Time Broadcast Viewer Count Test Suite ---\n');

  const broadcaster1Jwt = createMockJwt(BROADCASTER_1);
  const broadcaster2Jwt = createMockJwt(BROADCASTER_2);
  const viewerAJwt = createMockJwt(VIEWER_A);
  const viewerBJwt = createMockJwt(VIEWER_B);

  const guestValidRes = createGuestSession({
    nickname: 'GuestViewerOK',
    avatar: '🐶',
    languagePref: 'en',
    gender: 'male',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.10',
  });
  const guestValid = guestValidRes.session!;
  GUEST_ROWS.set(guestValid.tokenHash, {
    id: guestValid.id,
    session_token_hash: guestValid.tokenHash,
    nickname: guestValid.nickname,
    is_revoked: false,
    status: 'active',
    is_18_verified: false,
    expires_at: new Date(guestValid.expiresAt).toISOString(),
  });

  // Start Broadcast 1 in room-bangla
  const b1 = await startLiveBroadcast(broadcaster1Jwt, 'room-bangla');

  // 1. Broadcaster is not counted as a viewer
  setTestAuthTokenResolver(async () => broadcaster1Jwt);
  const pubAsViewerRes = await broadcastService.sendViewerHeartbeat(b1.id);
  assert(
    pubAsViewerRes.success === false && pubAsViewerRes.code === 'BROADCASTER_CANNOT_BE_VIEWER',
    '1. Broadcaster attempting to join as viewer is rejected with 400'
  );

  // Even before any viewer joins, available count is 0
  setTestAuthTokenResolver(async () => viewerAJwt);
  const initialRoomRes = await broadcastService.fetchRoomBroadcasts('room-bangla');
  assert(
    initialRoomRes.broadcasts[0]?.viewerCountAvailable === true &&
      initialRoomRes.broadcasts[0]?.viewerCount === 0,
    '2. Live broadcast starts with authoritative viewerCountAvailable=true and viewerCount=0'
  );

  // 2. First viewer joins -> count becomes 1
  const hbA1 = await broadcastService.sendViewerHeartbeat(b1.id);
  assert(
    hbA1.success === true && hbA1.viewerCountAvailable === true && hbA1.viewerCount === 1,
    '3. First unique authenticated viewer joins and count becomes 1'
  );

  // 3. Repeated heartbeat & duplicate identity (multi-tab same account) stays 1
  const hbA2 = await broadcastService.sendViewerHeartbeat(b1.id);
  const hbA3 = await broadcastService.sendViewerHeartbeat(b1.id);
  assert(
    hbA2.viewerCount === 1 && hbA3.viewerCount === 1,
    '4. Repeated heartbeats & duplicate account tabs do not inflate count beyond 1'
  );

  // 4. Second unique viewer (Guest viewer!) joins -> count becomes 2
  setTestAuthTokenResolver(async () => guestValid.token);
  const hbGuest1 = await broadcastService.sendViewerHeartbeat(b1.id);
  const hbGuest2 = await broadcastService.sendViewerHeartbeat(b1.id);
  assert(
    hbGuest1.success === true && hbGuest1.viewerCount === 2 && hbGuest2.viewerCount === 2,
    '5. Permitted guest viewer joins -> count becomes 2 and guest reconnect/heartbeat stays 2'
  );

  // Check privacy: GET /api/broadcast/room/:roomId never exposes viewer identities
  const roomListWith2 = await broadcastService.fetchRoomBroadcasts('room-bangla');
  const serializedRoomPayload = JSON.stringify(roomListWith2);
  assert(
    roomListWith2.broadcasts[0]?.viewerCount === 2 &&
      roomListWith2.broadcasts[0]?.viewerCountAvailable === true &&
      !serializedRoomPayload.includes(VIEWER_A) &&
      !serializedRoomPayload.includes(guestValid.id) &&
      !serializedRoomPayload.includes('viewer_key'),
    '6. Room broadcast API reports count=2 without exposing any viewer identities'
  );

  // Publisher heartbeat also sees authoritative updated viewerCount=2
  setTestAuthTokenResolver(async () => broadcaster1Jwt);
  const pubHbRes = await broadcastService.heartbeatBroadcast(b1.id, 'live');
  assert(
    pubHbRes.success === true &&
      pubHbRes.broadcast?.viewerCountAvailable === true &&
      pubHbRes.broadcast?.viewerCount === 2,
    '7. Broadcaster heartbeat response receives authoritative live viewerCount=2'
  );

  // 5. Third viewer (Viewer B) joins -> 3, then leaves -> decreases back to 2
  setTestAuthTokenResolver(async () => viewerBJwt);
  const hbB1 = await broadcastService.sendViewerHeartbeat(b1.id);
  assert(hbB1.viewerCount === 3, '8a. Third unique viewer joins -> count becomes 3');

  // Security check: Viewer A cannot close Viewer B's lease via spoofed body
  setTestAuthTokenResolver(async () => viewerAJwt);
  await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/leave', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewerAJwt}`,
      },
      body: JSON.stringify({
        broadcastId: b1.id,
        viewerKey: `member:${VIEWER_B}`,
        userId: VIEWER_B,
        viewerCount: 999,
      }),
    }),
    createWorkerEnv(),
    {} as any
  );
  // Viewer A closed ONLY their own lease -> count must be 2 (Guest + Viewer B), NOT 999 and NOT dropping Viewer B!
  const afterSpoofLeave = await broadcastService.fetchRoomBroadcasts('room-bangla');
  const viewerBStillActive = VIEWER_ROWS.some(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_B}` && r.left_at === null
  );
  assert(
    afterSpoofLeave.broadcasts[0]?.viewerCount === 2 && viewerBStillActive,
    '8b. Spoofed leave body cannot drop another user lease or inject viewerCount'
  );

  // 6. Unauthorized (unauthenticated) lease modification rejected (401)
  const unauthHbRes = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ broadcastId: b1.id }),
    }),
    createWorkerEnv(),
    {} as any
  );
  assert(unauthHbRes.status === 401, '9. Unauthenticated viewer heartbeat rejected with HTTP 401');

  // 7. Expired lease (>45s) automatically excluded without leave call
  // Simulate time advancing beyond VIEWER_LEASE_TTL_MS without Viewer B or Guest renewing
  const futureNowMs = Date.now() + VIEWER_LEASE_TTL_MS + 5_000;
  // Reap expired viewer leases at futureNowMs (note: broadcast itself expires at +60s so broadcast still active at +50s)
  await reapExpiredBroadcastViewers(
    { supabaseUrl: MOCK_SUPABASE_URL, supabaseServiceKey: MOCK_SERVICE_KEY },
    { broadcastId: b1.id, roomId: 'room-bangla' },
    futureNowMs
  );
  const afterExpiryCounts = await countActiveBroadcastViewers(
    { supabaseUrl: MOCK_SUPABASE_URL, supabaseServiceKey: MOCK_SERVICE_KEY },
    { broadcastIds: [b1.id], roomId: 'room-bangla' },
    futureNowMs
  );
  assert(
    afterExpiryCounts.available === true && afterExpiryCounts.counts.get(b1.id) === 0,
    '10. Expired viewer leases (>45s) are reaped and excluded automatically even without leave event'
  );

  // 8. Different rooms have independent counts & room switch clears previous room lease
  const b2 = await startLiveBroadcast(broadcaster2Jwt, 'room-english');
  // Re-join Viewer A into b1 (room-bangla) -> b1=1
  setTestAuthTokenResolver(async () => viewerAJwt);
  await broadcastService.sendViewerHeartbeat(b1.id);
  // Join Guest into b2 (room-english) -> b2=1, b1 stays 1
  setTestAuthTokenResolver(async () => guestValid.token);
  await broadcastService.sendViewerHeartbeat(b2.id);

  const banglaList = await broadcastService.fetchRoomBroadcasts('room-bangla');
  const englishList = await broadcastService.fetchRoomBroadcasts('room-english');
  assert(
    banglaList.broadcasts[0]?.viewerCount === 1 && englishList.broadcasts[0]?.viewerCount === 1,
    '11a. Different rooms maintain completely independent active viewer counts'
  );

  // Now Viewer A switches to room-english and watches b2 -> Viewer A must drop from room-bangla (0) and count in room-english (2)
  setTestAuthTokenResolver(async () => viewerAJwt);
  const switchHb = await broadcastService.sendViewerHeartbeat(b2.id);
  const banglaAfterSwitch = await broadcastService.fetchRoomBroadcasts('room-bangla');
  assert(
    switchHb.viewerCount === 2 && banglaAfterSwitch.broadcasts[0]?.viewerCount === 0,
    '11b. Viewer switching rooms/broadcasts is immediately removed from previous room count'
  );

  // 9. Adult 18+ room enforces age verification for viewer heartbeat
  const bAdult = await startLiveBroadcast(broadcaster1Jwt, 'room-sex');
  const unverifiedAdultHb = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guestValid.token}`,
      },
      body: JSON.stringify({ broadcastId: bAdult.id }),
    }),
    createWorkerEnv(),
    {} as any
  );
  assert(unverifiedAdultHb.status === 403, '12. Unverified guest rejected with 403 on 18+ adult room viewer heartbeat');

  // 10. Old broadcast leases do not affect a new broadcast session
  setTestAuthTokenResolver(async () => viewerAJwt);
  const b1Restarted = await startLiveBroadcast(broadcaster1Jwt, 'room-bangla');
  // Even though b1 existed earlier in room-bangla, b1Restarted has a fresh broadcast ID with 0 viewers
  const restartedList = await broadcastService.fetchRoomBroadcasts('room-bangla');
  assert(
    restartedList.broadcasts[0]?.id === b1Restarted.id && restartedList.broadcasts[0]?.viewerCount === 0,
    '13. New broadcast session in same room starts at 0 unaffected by old broadcast leases'
  );

  // 11. Cleanup works after broadcast termination
  setTestAuthTokenResolver(async () => broadcaster2Jwt);
  await broadcastService.endBroadcast(b2.id);
  const openLeasesAfterEnd = VIEWER_ROWS.filter((r) => r.broadcast_id === b2.id && r.left_at === null);
  assert(
    openLeasesAfterEnd.length === 0,
    '14. Ending broadcast closes all open viewer leases immediately'
  );

  // 12. Network / schema failure never produces a fabricated numeric count
  viewerTableMode = 'network_error';
  setTestAuthTokenResolver(async () => viewerAJwt);
  const netFailList = await broadcastService.fetchRoomBroadcasts('room-bangla');
  const netFailBadge = formatLiveViewerBadge(netFailList.broadcasts[0]);
  assert(
    netFailList.success === true &&
      netFailList.broadcasts[0]?.viewerCountAvailable === false &&
      netFailBadge.isAvailable === false &&
      netFailBadge.badgeText === 'LIVE' &&
      netFailBadge.watchingText === 'Viewers —',
    '15a. Network failure querying viewer leases degrades safely to neutral LIVE / Viewers — (no fabricated 0)'
  );

  viewerTableMode = 'missing_table';
  const missingTableHb = await broadcastService.sendViewerHeartbeat(b1Restarted.id);
  assert(
    missingTableHb.success === true && missingTableHb.viewerCountAvailable === false,
    '15b. Missing viewer table degrades safely without crashing or fabricating count'
  );

  viewerTableMode = 'ok';

  console.log(`\nSummary: ${passed}/${total} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Unhandled viewer count test error:', err);
  process.exit(1);
});
