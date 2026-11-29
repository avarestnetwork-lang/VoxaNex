/**
 * ChatLustora — Broadcast Authentication Completion Test Suite
 *
 * Verifies:
 * 1. Broadcast creation uses registered-member authentication (getHeaders(true)).
 * 2. Publisher track publication uses registered-member authentication.
 * 3. Heartbeat uses registered-member authentication.
 * 4. Broadcast termination uses registered-member authentication.
 * 5. Publisher renegotiation uses registered-member authentication, while viewer renegotiation uses subscriber token.
 * 6. Guest fallback remains available for supported viewer/public operations (room list, ice servers, subscribe).
 * 7. Missing member authentication fails safely without falling back to guest tokens.
 */

import worker from '../src/worker';
import { broadcastService } from '../src/services/broadcastService';
import { setTestAuthTokenResolver } from '../src/services/messagingService';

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

// Global mocks
const storageMap = new Map<string, string>();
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

let currentAuthToken: string | null = null;
let requestedAuthOptions: any = null;

setTestAuthTokenResolver(async (options) => {
  requestedAuthOptions = options;
  return currentAuthToken;
});

const originalFetch = globalThis.fetch;
const MOCK_SUPABASE_URL = 'https://mock.supabase.co';
const MOCK_CALLS_APP_ID = 'cf_calls_app_secret_id_999';

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (urlStr.startsWith('/api/')) {
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(
      req,
      {
        ENVIRONMENT: 'production',
        GUEST_SESSION_SECRET: 'test_guest_secret_32bytes_hex_1234',
        SUPABASE_URL: MOCK_SUPABASE_URL,
        SUPABASE_ANON_KEY: 'mock_anon',
        SUPABASE_SERVICE_ROLE_KEY: 'mock_service',
        CALLS_APP_ID: MOCK_CALLS_APP_ID,
        CALLS_APP_SECRET: 'mock_calls_secret',
      },
      {} as any
    );
  }

  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const method = (init?.method || 'GET').toUpperCase();
    if (urlStr.endsWith('/sessions/new') && method === 'POST') {
      return new Response(JSON.stringify({ sessionId: 'cf_sfu_sess_1' }), { status: 201 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }

  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
    return new Response(JSON.stringify({ id: 'user_111', email: 'user@test.local' }), { status: 200 });
  }
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/profiles`)) {
    return new Response(JSON.stringify([{ id: 'user_111', nickname: 'Alice', avatar: '🦊' }]), { status: 200 });
  }
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcasts`)) {
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify([{ id: 'b_123', ...body, status: 'connecting' }]), { status: 201 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }

  return originalFetch(input, init);
};

async function runTests() {
  console.log('=== Starting Broadcast Auth Completion Tests ===');

  // 1. Missing member authentication fails safely for broadcaster operations
  {
    currentAuthToken = null; // No member session
    const startRes = await broadcastService.startBroadcast('room-bangla');
    assert(
      startRes.success === false && startRes.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '1. Broadcast creation without member token fails safely with REGISTERED_MEMBER_AUTH_REQUIRED'
    );
    assert(
      requestedAuthOptions?.isGuest === false,
      '1b. startBroadcast requested registered member token (isGuest: false)'
    );

    const trackRes = await broadcastService.publishTracks({
      broadcastId: 'b_123',
      sessionId: 's_123',
      sessionDescription: { type: 'offer', sdp: 'v=0...' },
      tracks: [],
    });
    assert(
      trackRes.success === false && trackRes.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '2. Publisher track publication without member token fails safely'
    );
    assert(
      requestedAuthOptions?.isGuest === false,
      '2b. publishTracks requested registered member token (isGuest: false)'
    );

    const heartbeatRes = await broadcastService.heartbeatBroadcast('b_123', 'live');
    assert(
      heartbeatRes.success === false && heartbeatRes.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '3. Heartbeat without member token fails safely'
    );

    const endRes = await broadcastService.endBroadcast('b_123');
    assert(
      endRes.success === false,
      '4. Broadcast termination without member token fails safely'
    );

    const publisherRenegRes = await broadcastService.renegotiateSession({
      sessionId: 's_123',
      broadcastId: 'b_123',
      sessionDescription: { type: 'answer', sdp: 'v=0...' },
      // No subscriberToken -> publisher renegotiation
    });
    assert(
      publisherRenegRes.success === false && publisherRenegRes.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
      '5. Publisher renegotiation without member token fails safely'
    );
  }

  // 2. Guest fallback remains available for supported viewer/public operations
  {
    currentAuthToken = 'mock_fallback_token_abc';
    const iceServers = await broadcastService.fetchBroadcastIceServers();
    assert(
      Array.isArray(iceServers) && iceServers.length > 0,
      '6. ICE server discovery succeeds with public fallback / unauthenticated access'
    );
    assert(
      requestedAuthOptions?.allowPublicFallback === true,
      '6b. fetchBroadcastIceServers requested allowPublicFallback'
    );

    const roomBroadcasts = await broadcastService.fetchRoomBroadcasts('room-bangla');
    assert(
      roomBroadcasts.success === true,
      '7. Public room broadcast listing succeeds with public fallback'
    );
  }

  // 3. Viewer renegotiation with subscriberToken continues to work
  {
    currentAuthToken = null;
    requestedAuthOptions = null;
    // When subscriberToken is provided, renegotiateSession acts as viewer
    const viewerRenegRes = await broadcastService.renegotiateSession({
      sessionId: 'sub_s_123',
      broadcastId: 'b_123',
      subscriberToken: 'sub_token_abc',
      sessionDescription: { type: 'answer', sdp: 'v=0...' },
    });
    // It should hit worker with subscriberToken and not demand registered member token
    assert(
      requestedAuthOptions?.isGuest !== false,
      '8. Viewer renegotiation with subscriberToken does not force registered member requirement'
    );
  }

  // 4. Successful broadcaster operations with member token
  {
    currentAuthToken = 'mock_member_jwt_token_xyz';
    // Test startBroadcast with valid member token
    const startRes = await broadcastService.startBroadcast('room-bangla');
    assert(
      startRes.success === true && requestedAuthOptions?.isGuest === false,
      '9. startBroadcast with member token requested isGuest: false and succeeded'
    );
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
