/**
 * ChatLustora — Real-Time Broadcast Viewer Count & Multi-Tab Lease Regression Test Suite
 *
 * Covers all required viewer count and tab-instance isolation guarantees:
 * 1.  First unique viewer joins -> count becomes 1
 * 2.  Second unique viewer joins -> count becomes 2
 * 3.  Same authenticated viewer opens Tab B -> count remains 1 (distinct instance rows, deduplicated count)
 * 4.  Tab A closes (`leave`) while Tab B stays active -> count remains 1
 * 5.  Tab B closes (`leave`) -> count becomes 0
 * 6.  Tab A leave request cannot release Tab B's lease
 * 7.  Heartbeat from Tab B cannot overwrite Tab A's lease row
 * 8.  Same guest session opens multiple tabs -> count remains 1 until all tabs close/expire
 * 9.  Different guest sessions count independently
 * 10. Different authenticated users count independently
 * 11. Different devices for the same authenticated user count once
 * 12. Expired leases (>45s) are excluded cleanly
 * 13. Old broadcast leases do not affect a new broadcast session
 * 14. Room switching by Tab A clears only Tab A's lease and keeps Tab B active on Room 1
 * 15. Broadcaster cannot count itself as a viewer
 * 16. Unauthorized or spoofed lease modification / count injection is rejected
 * 17. Invalid or missing viewerInstanceId UUID is rejected with HTTP 400
 * 18. Guest authentication, 18+ adult room enforcement (403), and revoked guest rejection (401)
 * 19. Failed database query / missing table degrades to viewerCountAvailable=false (neutral LIVE / Viewers —)
 * 20. Existing publishing, publisher heartbeat viewer count delivery, and end-broadcast cleanup work
 */

const localStorageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => localStorageMap.get(k) ?? null,
  setItem: (k: string, v: string) => localStorageMap.set(k, String(v)),
  removeItem: (k: string) => localStorageMap.delete(k),
  clear: () => localStorageMap.clear(),
};

const sessionStorageMap = new Map<string, string>();
(globalThis as any).sessionStorage = {
  getItem: (k: string) => sessionStorageMap.get(k) ?? null,
  setItem: (k: string, v: string) => sessionStorageMap.set(k, String(v)),
  removeItem: (k: string) => sessionStorageMap.delete(k),
  clear: () => sessionStorageMap.clear(),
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
import {
  broadcastService,
  getOrCreateViewerInstanceId,
} from '../src/services/broadcastService';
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
  viewer_instance_id: string;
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

const INSTANCE_TAB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const INSTANCE_TAB_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const INSTANCE_DEVICE_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const INSTANCE_USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const INSTANCE_GUEST1_TAB_A = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const INSTANCE_GUEST1_TAB_B = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const INSTANCE_GUEST2_TAB_A = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';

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

  // Supabase room_broadcast_viewers (UNIQUE on broadcast_id, viewer_key, viewer_instance_id)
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
        (r) =>
          r.broadcast_id === body.broadcast_id &&
          r.viewer_key === body.viewer_key &&
          r.viewer_instance_id === body.viewer_instance_id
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
  console.log('\n--- Starting Multi-Tab Viewer Lease & Count Test Suite ---\n');

  // Verify tab-scoped sessionStorage viewerInstanceId behavior
  sessionStorageMap.clear();
  localStorageMap.clear();
  const autoInstanceTab1 = getOrCreateViewerInstanceId();
  const autoInstanceTab1Repeat = getOrCreateViewerInstanceId();
  assert(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(autoInstanceTab1) &&
      autoInstanceTab1 === autoInstanceTab1Repeat &&
      sessionStorageMap.get('vx_broadcast_viewer_instance_id') === autoInstanceTab1 &&
      localStorageMap.size === 0,
    '0. getOrCreateViewerInstanceId generates stable per-tab UUID in sessionStorage only (never localStorage)'
  );

  const broadcaster1Jwt = createMockJwt(BROADCASTER_1);
  const broadcaster2Jwt = createMockJwt(BROADCASTER_2);
  const viewerAJwt = createMockJwt(VIEWER_A);
  const viewerBJwt = createMockJwt(VIEWER_B);

  const guest1Res = createGuestSession({
    nickname: 'GuestViewerOne',
    avatar: '🐶',
    languagePref: 'en',
    gender: 'male',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.10',
  });
  const guest1 = guest1Res.session!;
  GUEST_ROWS.set(guest1.tokenHash, {
    id: guest1.id,
    session_token_hash: guest1.tokenHash,
    nickname: guest1.nickname,
    is_revoked: false,
    status: 'active',
    is_18_verified: false,
    expires_at: new Date(guest1.expiresAt).toISOString(),
  });

  const guest2Res = createGuestSession({
    nickname: 'GuestViewerTwo',
    avatar: '🐱',
    languagePref: 'bn',
    gender: 'female',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.11',
  });
  const guest2 = guest2Res.session!;
  GUEST_ROWS.set(guest2.tokenHash, {
    id: guest2.id,
    session_token_hash: guest2.tokenHash,
    nickname: guest2.nickname,
    is_revoked: false,
    status: 'active',
    is_18_verified: false,
    expires_at: new Date(guest2.expiresAt).toISOString(),
  });

  const guestRevokedRes = createGuestSession({
    nickname: 'GuestRevoked',
    avatar: '🚫',
    languagePref: 'en',
    gender: 'male',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.12',
  });
  const guestRevoked = guestRevokedRes.session!;
  GUEST_ROWS.set(guestRevoked.tokenHash, {
    id: guestRevoked.id,
    session_token_hash: guestRevoked.tokenHash,
    nickname: guestRevoked.nickname,
    is_revoked: true,
    status: 'revoked',
    is_18_verified: false,
    expires_at: new Date(guestRevoked.expiresAt).toISOString(),
  });

  // Start Broadcast 1 in room-bangla
  const b1 = await startLiveBroadcast(broadcaster1Jwt, 'room-bangla');

  // 15. Broadcaster cannot count itself as a viewer
  setTestAuthTokenResolver(async () => broadcaster1Jwt);
  const pubAsViewerRes = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_TAB_A);
  assert(
    pubAsViewerRes.success === false && pubAsViewerRes.code === 'BROADCASTER_CANNOT_BE_VIEWER',
    '15. Broadcaster attempting to join as viewer is rejected with 400 BROADCASTER_CANNOT_BE_VIEWER'
  );

  // 1. First unique viewer joins -> count becomes 1
  setTestAuthTokenResolver(async () => viewerAJwt);
  const hbA_tabA_1 = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_TAB_A);
  const tabARowBeforeTabB = VIEWER_ROWS.find(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.viewer_instance_id === INSTANCE_TAB_A
  );
  const tabAInitialHbAt = tabARowBeforeTabB?.last_heartbeat_at;
  assert(
    hbA_tabA_1.success === true && hbA_tabA_1.viewerCountAvailable === true && hbA_tabA_1.viewerCount === 1,
    '1. First unique authenticated viewer joins on Tab A and count becomes 1'
  );

  // Wait 2ms so timestamps differ cleanly
  await new Promise((r) => setTimeout(r, 5));

  // 3. Same authenticated viewer opens Tab B -> count remains 1, separate tab row created
  // 7. Heartbeat from Tab B cannot overwrite Tab A's lease row
  const hbA_tabB_1 = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_TAB_B);
  const userALeasesOnB1 = VIEWER_ROWS.filter(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.left_at === null
  );
  const tabARowAfterTabB = VIEWER_ROWS.find(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.viewer_instance_id === INSTANCE_TAB_A
  );
  assert(
    hbA_tabB_1.success === true &&
      hbA_tabB_1.viewerCount === 1 &&
      userALeasesOnB1.length === 2 &&
      tabARowAfterTabB?.last_heartbeat_at === tabAInitialHbAt,
    '3 & 7. Same viewer Tab B creates distinct lease row without overwriting Tab A, and count remains 1'
  );

  // 11. Different device for the same authenticated user counts once
  const hbA_device2 = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_DEVICE_2);
  assert(
    hbA_device2.success === true && hbA_device2.viewerCount === 1,
    '11. Different device instance for same authenticated user is still counted once (count=1)'
  );

  // 4 & 6. Tab A closes (`leave`) while Tab B (and Device 2) stays active -> count remains 1; Tab A leave cannot release Tab B's lease
  const leaveTabARes = await broadcastService.leaveViewer(b1.id, { viewerInstanceId: INSTANCE_TAB_A });
  const tabARowAfterLeave = VIEWER_ROWS.find(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.viewer_instance_id === INSTANCE_TAB_A
  );
  const tabBRowAfterTabALeave = VIEWER_ROWS.find(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.viewer_instance_id === INSTANCE_TAB_B
  );
  assert(
    leaveTabARes.success === true &&
      leaveTabARes.viewerCount === 1 &&
      tabARowAfterLeave?.left_at !== null &&
      tabBRowAfterTabALeave?.left_at === null,
    '4 & 6. Closing Tab A releases ONLY Tab A lease while Tab B remains active and count stays 1'
  );

  // Close Device 2, then close Tab B -> count becomes 0 (Test 5)
  await broadcastService.leaveViewer(b1.id, { viewerInstanceId: INSTANCE_DEVICE_2 });
  const leaveTabBRes = await broadcastService.leaveViewer(b1.id, { viewerInstanceId: INSTANCE_TAB_B });
  assert(
    leaveTabBRes.success === true && leaveTabBRes.viewerCount === 0,
    '5. Closing the last active tab (Tab B) brings viewer count down to 0'
  );

  // Re-join Viewer A on Tab A (1), then add Second unique user Viewer B (Test 2 & 10)
  await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_TAB_A);
  setTestAuthTokenResolver(async () => viewerBJwt);
  const hbB = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_USER_B);
  assert(
    hbB.success === true && hbB.viewerCount === 2,
    '2 & 10. Different authenticated users (Viewer A + Viewer B) count independently (count=2)'
  );

  // 8. Same guest session opens multiple tabs (guestTabA + guestTabB) -> count becomes 3 (not 4); closing guestTabA keeps 3; closing guestTabB drops to 2
  setTestAuthTokenResolver(async () => guest1.token);
  const hbG1TabA = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_GUEST1_TAB_A);
  const hbG1TabB = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_GUEST1_TAB_B);
  assert(
    hbG1TabA.viewerCount === 3 && hbG1TabB.viewerCount === 3,
    '8a. Same guest session opening multiple tabs counts only once (count=3)'
  );

  // 9. Different guest session joins -> counts independently (count=4)
  setTestAuthTokenResolver(async () => guest2.token);
  const hbG2 = await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_GUEST2_TAB_A);
  assert(
    hbG2.success === true && hbG2.viewerCount === 4,
    '9. Different guest sessions (guest1 and guest2) count independently (count=4)'
  );

  // Close guest1 Tab A -> guest1 Tab B still active -> count remains 4
  setTestAuthTokenResolver(async () => guest1.token);
  const leaveG1TabA = await broadcastService.leaveViewer(b1.id, { viewerInstanceId: INSTANCE_GUEST1_TAB_A });
  assert(
    leaveG1TabA.viewerCount === 4,
    '8b. Closing Guest 1 Tab A keeps Guest 1 counted via Tab B (count=4)'
  );
  // Close guest1 Tab B -> guest1 fully gone -> count becomes 3 (Viewer A, Viewer B, Guest 2)
  const leaveG1TabB = await broadcastService.leaveViewer(b1.id, { viewerInstanceId: INSTANCE_GUEST1_TAB_B });
  assert(
    leaveG1TabB.viewerCount === 3,
    '8c. Closing Guest 1 final tab (Tab B) decrements count to 3'
  );

  // 20a. Publisher heartbeat sees live count=3 and room API hides viewer identities
  setTestAuthTokenResolver(async () => broadcaster1Jwt);
  const pubHbRes = await broadcastService.heartbeatBroadcast(b1.id, 'live');
  const roomListRes = await broadcastService.fetchRoomBroadcasts('room-bangla');
  const serializedRoom = JSON.stringify(roomListRes);
  assert(
    pubHbRes.success === true &&
      pubHbRes.broadcast?.viewerCount === 3 &&
      roomListRes.broadcasts[0]?.viewerCount === 3 &&
      !serializedRoom.includes(VIEWER_A) &&
      !serializedRoom.includes(guest2.id) &&
      !serializedRoom.includes('viewer_key') &&
      !serializedRoom.includes('viewer_instance_id'),
    '20a. Publisher heartbeat & room API receive live viewerCount=3 without exposing viewer/instance identities'
  );

  // 16 & 17. Security & input validation checks
  // 17a: Invalid UUID on heartbeat -> 400 INVALID_VIEWER_INSTANCE_ID
  const invalidUuidHb = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewerAJwt}`,
      },
      body: JSON.stringify({ broadcastId: b1.id, viewerInstanceId: 'not-a-valid-uuid' }),
    }),
    createWorkerEnv(),
    {} as any
  );
  // 17b: Missing viewerInstanceId on leave -> 400 INVALID_VIEWER_INSTANCE_ID
  const missingUuidLeave = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/leave', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewerAJwt}`,
      },
      body: JSON.stringify({ broadcastId: b1.id }),
    }),
    createWorkerEnv(),
    {} as any
  );
  assert(
    invalidUuidHb.status === 400 && missingUuidLeave.status === 400,
    '17. Missing or invalid viewerInstanceId UUID is rejected with HTTP 400 on heartbeat and leave'
  );

  // 16a: Unauthenticated heartbeat -> 401
  const unauthHb = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ broadcastId: b1.id, viewerInstanceId: INSTANCE_TAB_A }),
    }),
    createWorkerEnv(),
    {} as any
  );
  // 16b: Viewer A spoofing Viewer B's userId, viewerKey, and instanceId cannot drop Viewer B's lease
  await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/leave', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewerAJwt}`,
      },
      body: JSON.stringify({
        broadcastId: b1.id,
        viewerInstanceId: INSTANCE_USER_B,
        viewerKey: `member:${VIEWER_B}`,
        userId: VIEWER_B,
        viewerCount: 999,
      }),
    }),
    createWorkerEnv(),
    {} as any
  );
  const viewerBStillActive = VIEWER_ROWS.some(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_B}` && r.left_at === null
  );
  assert(
    unauthHb.status === 401 && viewerBStillActive,
    '16. Unauthenticated request rejected (401) and Viewer A cannot close Viewer B lease via spoofed body/instanceId'
  );

  // 18. Revoked guest session rejected with 401, and unverified guest rejected with 403 on 18+ room
  const revokedGuestHb = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guestRevoked.token}`,
      },
      body: JSON.stringify({ broadcastId: b1.id, viewerInstanceId: INSTANCE_GUEST1_TAB_A }),
    }),
    createWorkerEnv(),
    {} as any
  );
  const bAdult = await startLiveBroadcast(broadcaster1Jwt, 'room-sex');
  const unverifiedAdultHb = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/viewer/heartbeat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guest1.token}`,
      },
      body: JSON.stringify({ broadcastId: bAdult.id, viewerInstanceId: INSTANCE_GUEST1_TAB_A }),
    }),
    createWorkerEnv(),
    {} as any
  );
  assert(
    revokedGuestHb.status === 401 && unverifiedAdultHb.status === 403,
    '18. Revoked guest session rejected (401) and 18+ adult room gate enforced for unverified guests (403)'
  );

  // 14. Room switching by Tab A clears ONLY Tab A's lease on b1 while keeping Viewer A's Tab B active on b1!
  setTestAuthTokenResolver(async () => viewerAJwt);
  // Ensure Viewer A is active on BOTH Tab A and Tab B of b1 (room-bangla)
  await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_TAB_A);
  await broadcastService.sendViewerHeartbeat(b1.id, INSTANCE_TAB_B);
  const b2 = await startLiveBroadcast(broadcaster2Jwt, 'room-english');

  // Switch ONLY Tab A to Room 2 (b2); Tab B remains watching Room 1 (b1)!
  setTestAuthTokenResolver(async () => viewerAJwt);
  const switchTabAB2 = await broadcastService.sendViewerHeartbeat(b2.id, INSTANCE_TAB_A);
  const tabALeftB1 = VIEWER_ROWS.find(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.viewer_instance_id === INSTANCE_TAB_A
  )?.left_at;
  const tabBStillOnB1 = VIEWER_ROWS.find(
    (r) => r.broadcast_id === b1.id && r.viewer_key === `member:${VIEWER_A}` && r.viewer_instance_id === INSTANCE_TAB_B
  )?.left_at;
  const banglaListDuringMultiRoom = await broadcastService.fetchRoomBroadcasts('room-bangla');
  assert(
    switchTabAB2.viewerCount === 1 &&
      tabALeftB1 !== null &&
      tabBStillOnB1 === null &&
      banglaListDuringMultiRoom.broadcasts[0]?.viewerCount === 3,
    '14. Tab A switching to Room 2 releases only Tab A lease on Room 1 while Tab B keeps Viewer A counted on Room 1'
  );

  // 12. Expired leases (>45s) are excluded automatically without leave call
  const futureNowMs = Date.now() + VIEWER_LEASE_TTL_MS + 5_000;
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
    '12. Expired viewer leases (>45s) are reaped and excluded automatically'
  );

  // 13. Old broadcast leases do not affect a new broadcast session in the same room
  const b1Restarted = await startLiveBroadcast(broadcaster1Jwt, 'room-bangla');
  const restartedList = await broadcastService.fetchRoomBroadcasts('room-bangla');
  assert(
    restartedList.broadcasts[0]?.id === b1Restarted.id && restartedList.broadcasts[0]?.viewerCount === 0,
    '13. New broadcast session in same room starts at 0 unaffected by old broadcast leases'
  );

  // 20b. End broadcast closes all active viewer leases cleanly
  setTestAuthTokenResolver(async () => broadcaster2Jwt);
  await broadcastService.endBroadcast(b2.id);
  const openLeasesAfterEnd = VIEWER_ROWS.filter((r) => r.broadcast_id === b2.id && r.left_at === null);
  assert(
    openLeasesAfterEnd.length === 0,
    '20b. Ending broadcast closes all open viewer leases immediately'
  );

  // 19. Failed DB query / missing table degrades safely without fabricating numeric 0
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
    '19a. Database error degrades safely to viewerCountAvailable=false (neutral LIVE / Viewers —)'
  );

  viewerTableMode = 'missing_table';
  const missingTableHb = await broadcastService.sendViewerHeartbeat(b1Restarted.id, INSTANCE_TAB_A);
  assert(
    missingTableHb.success === true && missingTableHb.viewerCountAvailable === false,
    '19b. Missing viewer table degrades safely without crashing or fabricating numeric count'
  );

  viewerTableMode = 'ok';

  console.log(`\nSummary: ${passed}/${total} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Unhandled viewer count test error:', err);
  process.exit(1);
});
