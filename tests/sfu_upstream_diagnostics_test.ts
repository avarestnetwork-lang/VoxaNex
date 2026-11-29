/**
 * ChatLustora — Cloudflare SFU Upstream Failure Diagnostics & Secret Hygiene Test Suite
 *
 * Verifies:
 *  1. Successful SFU session creation (matches official POST /sessions/new contract)
 *  2. Upstream HTTP 401 -> SFU_UPSTREAM_AUTH_FAILED
 *  3. Upstream HTTP 403 -> SFU_UPSTREAM_FORBIDDEN
 *  4. Upstream HTTP 400 -> SFU_UPSTREAM_BAD_REQUEST
 *  5. Upstream HTTP 429 -> SFU_UPSTREAM_RATE_LIMITED
 *  6. Upstream HTTP 5xx -> SFU_UPSTREAM_SERVER_ERROR
 *  7. Network connection failure -> SFU_UPSTREAM_NETWORK_ERROR
 *  8. Request timeout (AbortError) -> SFU_UPSTREAM_TIMEOUT
 *  9. Invalid JSON / HTML gateway response (non-JSON rejected safely, HTML never echoed)
 * 10. Successful HTTP response missing valid sessionId -> SFU_INVALID_SESSION_RESPONSE
 * 11. Safe Cloudflare error extraction (both errorCode/errorDescription & errors[0].code/message)
 * 12. Secret/token/authorization/raw-body leakage prevention across HTTP response & console.warn logs
 * 13. Frontend preservation of structured error codes & correlation IDs in BroadcastService
 * 14. Existing broadcast ownership, 18+ adult-room enforcement, and guest 403 restrictions remain intact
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
    pathname: '/chat/bangla',
    href: 'https://chatlustora.test/chat/bangla',
  },
  history: { pushState: () => {}, replaceState: () => {} },
  scrollTo: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

import worker from '../src/worker';
import { createGuestSession } from '../src/server/guestSessionManager';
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

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const GUEST_SECRET = 'sfu_diag_guest_secret_32bytes_hex_7766';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;

const MOCK_SUPABASE_URL = 'https://sfu-diag-mock.supabase.co';
const MOCK_SERVICE_KEY = 'diag_service_role_secret_do_not_leak_abc123';
const MOCK_ANON_KEY = 'diag_anon_key_public';
const MOCK_CALLS_APP_ID = 'cf_calls_app_id_secret_1234567890abcdef';
const MOCK_CALLS_APP_SECRET = 'cf_calls_app_secret_super_secret_token_9876543210fedcba';

const GUEST_ROWS = new Map<string, any>();
const ROOM_BROADCASTS: any[] = [];
const PROFILE_ROWS = new Map<string, any>([
  [USER_A, { id: USER_A, nickname: 'BroadcasterAlice', avatar_url: '🦊', gender: 'female' }],
  [USER_B, { id: USER_B, nickname: 'OtherBob', avatar_url: '🦁', gender: 'male' }],
]);

type MockSfuMode =
  | { kind: 'ok'; sessionId?: string }
  | { kind: 'http'; status: number; contentType?: string; body: string }
  | { kind: 'network_error' }
  | { kind: 'timeout' };

let sfuMode: MockSfuMode = { kind: 'ok', sessionId: 'cf_sfu_session_valid_001' };
let lastSfuRequest: { url: string; method: string; headers: Record<string, string>; hasBody: boolean } | null = null;

function createEnv() {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: GUEST_SECRET,
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: MOCK_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
    CALLS_APP_ID: MOCK_CALLS_APP_ID,
    CALLS_APP_SECRET: MOCK_CALLS_APP_SECRET,
  };
}

const workerEnv = createEnv();

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (urlStr.startsWith('/api/')) {
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(req, workerEnv, {} as any);
  }

  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
    const headers = new Headers(init?.headers || {});
    const token = (headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (token.startsWith('ey')) {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      if (payload?.sub) {
        return new Response(JSON.stringify({ id: payload.sub, email: `${payload.sub}@test.local` }), { status: 200 });
      }
    }
    return new Response(JSON.stringify({ error: 'Invalid JWT' }), { status: 401 });
  }

  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/`)) {
    const u = new URL(urlStr);
    const table = u.pathname.replace('/rest/v1/', '').split('/')[0];
    const method = (init?.method || 'GET').toUpperCase();
    const bodyData = init?.body ? JSON.parse(String(init.body)) : null;

    if (table === 'profiles') {
      const eqId = u.searchParams.get('id')?.replace(/^eq\./, '');
      const prof = eqId ? PROFILE_ROWS.get(eqId) : null;
      return new Response(JSON.stringify(prof ? [prof] : []), { status: 200 });
    }

    if (table === 'guest_sessions') {
      const tokenHash = u.searchParams.get('session_token_hash')?.replace(/^eq\./, '');
      const row = tokenHash ? GUEST_ROWS.get(tokenHash) : null;
      return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
    }

    if (table === 'room_broadcasts') {
      const eqId = u.searchParams.get('id')?.replace(/^eq\./, '');
      const eqBroadcaster = u.searchParams.get('broadcaster_id')?.replace(/^eq\./, '');
      if (method === 'POST') {
        const row = { created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...bodyData };
        ROOM_BROADCASTS.push(row);
        return new Response(JSON.stringify([row]), { status: 201 });
      }
      if (method === 'GET') {
        const matched = ROOM_BROADCASTS.filter((r) => (!eqId || r.id === eqId) && (!eqBroadcaster || r.broadcaster_id === eqBroadcaster));
        return new Response(JSON.stringify(matched), { status: 200 });
      }
      if (method === 'PATCH') {
        const updated: any[] = [];
        for (let i = 0; i < ROOM_BROADCASTS.length; i++) {
          if ((!eqId || ROOM_BROADCASTS[i].id === eqId) && (!eqBroadcaster || ROOM_BROADCASTS[i].broadcaster_id === eqBroadcaster)) {
            ROOM_BROADCASTS[i] = { ...ROOM_BROADCASTS[i], ...bodyData };
            updated.push(ROOM_BROADCASTS[i]);
          }
        }
        return new Response(JSON.stringify(updated), { status: 200 });
      }
    }
  }

  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const hdrObj: Record<string, string> = {};
    new Headers(init?.headers || {}).forEach((v, k) => {
      hdrObj[k.toLowerCase()] = v;
    });
    lastSfuRequest = {
      url: urlStr,
      method: (init?.method || 'GET').toUpperCase(),
      headers: hdrObj,
      hasBody: init?.body !== undefined && init?.body !== null,
    };

    if (urlStr.endsWith('/sessions/new')) {
      if (sfuMode.kind === 'network_error') {
        throw new TypeError('connect ECONNREFUSED rtc.live.cloudflare.com:443');
      }
      if (sfuMode.kind === 'timeout') {
        const abortErr = new Error('The operation was aborted due to timeout');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (sfuMode.kind === 'http') {
        return new Response(sfuMode.body, {
          status: sfuMode.status,
          headers: sfuMode.contentType ? { 'Content-Type': sfuMode.contentType } : {},
        });
      }
      return new Response(JSON.stringify({ sessionId: sfuMode.sessionId }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  return new Response('Unhandled mock fetch: ' + urlStr, { status: 500 });
};

async function callStart(token: string, roomId = 'room-bangla') {
  const req = new Request('https://chatlustora.test/api/broadcast/start', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ roomId, sourceType: 'camera' }),
  });
  const res = await worker.fetch(req, workerEnv, {} as any);
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

async function runTests() {
  console.log('=== Starting Cloudflare SFU Upstream Diagnostics Test Suite ===');

  const jwtA = createMockJwt(USER_A);
  const jwtB = createMockJwt(USER_B);

  const gAdult = createGuestSession({
    nickname: 'GuestAdult',
    avatar: '🧑',
    languagePref: 'en',
    gender: 'male',
    is18Verified: true,
    ageDeclarationAccepted: true,
    ipAddress: '127.0.0.51',
  }).session!;
  GUEST_ROWS.set(gAdult.tokenHash, {
    id: gAdult.id,
    session_token_hash: gAdult.tokenHash,
    is_revoked: false,
    is_18_verified: true,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });

  const gYoung = createGuestSession({
    nickname: 'GuestUnverified',
    avatar: '🧑',
    languagePref: 'en',
    gender: 'prefer_not_to_say',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.52',
  }).session!;
  GUEST_ROWS.set(gYoung.tokenHash, {
    id: gYoung.id,
    session_token_hash: gYoung.tokenHash,
    is_revoked: false,
    is_18_verified: false,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });

  // Capture console warnings safely to verify log sanitization
  const capturedWarnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => {
    capturedWarnings.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };

  try {
    // 1. Successful SFU session creation (matches official POST /sessions/new contract)
    sfuMode = { kind: 'ok', sessionId: 'cf_sfu_session_valid_001' };
    const okRes = await callStart(jwtA);
    assert(
      okRes.status === 200 &&
        okRes.data?.success === true &&
        okRes.data?.broadcast?.sessionId === 'cf_sfu_session_valid_001' &&
        lastSfuRequest?.method === 'POST' &&
        lastSfuRequest?.hasBody === false &&
        lastSfuRequest?.headers['authorization'] === `Bearer ${MOCK_CALLS_APP_SECRET}`,
      '1. Successful SFU session creation aligns with official POST /sessions/new (Bearer auth, no spurious body)'
    );

    // 2. Upstream HTTP 401
    sfuMode = {
      kind: 'http',
      status: 401,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({ errorCode: 'unauthorized', errorDescription: 'Invalid Bearer token' }),
    };
    const r401 = await callStart(jwtA);
    assert(
      r401.status === 502 &&
        r401.data?.success === false &&
        r401.data?.code === 'SFU_UPSTREAM_AUTH_FAILED' &&
        r401.data?.upstreamStatus === 401 &&
        r401.data?.upstreamContentType === 'application/json' &&
        r401.data?.upstreamErrorCode === 'unauthorized' &&
        typeof r401.data?.correlationId === 'string' &&
        r401.data.correlationId.startsWith('sfu_'),
      '2. Upstream HTTP 401 classified as SFU_UPSTREAM_AUTH_FAILED with upstreamStatus 401 & correlationId',
      JSON.stringify(r401)
    );

    // 3. Upstream HTTP 403
    sfuMode = {
      kind: 'http',
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ errors: [{ code: 10000, message: 'Forbidden for this app' }] }),
    };
    const r403 = await callStart(jwtA);
    assert(
      r403.status === 502 &&
        r403.data?.code === 'SFU_UPSTREAM_FORBIDDEN' &&
        r403.data?.upstreamStatus === 403 &&
        r403.data?.upstreamErrorCode === '10000' &&
        Boolean(r403.data?.correlationId),
      '3. Upstream HTTP 403 classified as SFU_UPSTREAM_FORBIDDEN with safe Cloudflare error extraction'
    );

    // 4. Upstream HTTP 400
    sfuMode = {
      kind: 'http',
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ errorCode: 'bad_request', errorDescription: 'Malformed request parameter' }),
    };
    const r400 = await callStart(jwtA);
    assert(
      r400.status === 502 &&
        r400.data?.code === 'SFU_UPSTREAM_BAD_REQUEST' &&
        r400.data?.upstreamStatus === 400 &&
        r400.data?.upstreamErrorCode === 'bad_request',
      '4. Upstream HTTP 400 classified as SFU_UPSTREAM_BAD_REQUEST with upstreamStatus 400'
    );

    // 5. Upstream HTTP 429
    sfuMode = {
      kind: 'http',
      status: 429,
      contentType: 'application/json',
      body: JSON.stringify({ errorCode: 'rate_limit_exceeded', errorDescription: 'Too many requests' }),
    };
    const r429 = await callStart(jwtA);
    assert(
      r429.status === 503 &&
        r429.data?.code === 'SFU_UPSTREAM_RATE_LIMITED' &&
        r429.data?.upstreamStatus === 429 &&
        r429.data?.upstreamErrorCode === 'rate_limit_exceeded',
      '5. Upstream HTTP 429 classified as SFU_UPSTREAM_RATE_LIMITED (Worker 503, upstreamStatus 429)'
    );

    // 6. Upstream HTTP 5xx
    sfuMode = {
      kind: 'http',
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ errorCode: 'upstream_unavailable', errorDescription: 'SFU node restarting' }),
    };
    const r5xx = await callStart(jwtA);
    assert(
      r5xx.status === 502 &&
        r5xx.data?.code === 'SFU_UPSTREAM_SERVER_ERROR' &&
        r5xx.data?.upstreamStatus === 503 &&
        r5xx.data?.upstreamErrorCode === 'upstream_unavailable',
      '6. Upstream HTTP 5xx classified as SFU_UPSTREAM_SERVER_ERROR with upstreamStatus 503'
    );

    // 7. Network connection failure
    sfuMode = { kind: 'network_error' };
    const rNet = await callStart(jwtA);
    assert(
      rNet.status === 502 &&
        rNet.data?.code === 'SFU_UPSTREAM_NETWORK_ERROR' &&
        typeof rNet.data?.correlationId === 'string',
      '7. Network connection failure classified as SFU_UPSTREAM_NETWORK_ERROR'
    );

    // 8. Request timeout
    sfuMode = { kind: 'timeout' };
    const rTimeout = await callStart(jwtA);
    assert(
      rTimeout.status === 504 &&
        rTimeout.data?.code === 'SFU_UPSTREAM_TIMEOUT' &&
        typeof rTimeout.data?.correlationId === 'string',
      '8. Upstream timeout classified as SFU_UPSTREAM_TIMEOUT (HTTP 504)'
    );

    // 8b. Response headers arrive successfully but response-body reading stalls (AbortController active during .text())
    let stallFetchCalled = false;
    const origFetchForStall = globalThis.fetch;
    (globalThis as any).fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input.toString();
      if (u.includes('/sessions/new')) {
        stallFetchCalled = true;
        const signal = init?.signal;
        return new Response(
          new ReadableStream({
            start(controller) {
              // Never enqueue or close immediately; let abort signal trigger when signal aborts
              if (signal) {
                signal.addEventListener('abort', () => {
                  controller.error(new DOMException('The operation was aborted', 'AbortError'));
                });
              }
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetchForStall(input, init);
    };
    const rBodyStall = await callStart(jwtA);
    (globalThis as any).fetch = origFetchForStall;
    assert(
      stallFetchCalled &&
        rBodyStall.status === 504 &&
        rBodyStall.data?.code === 'SFU_UPSTREAM_TIMEOUT' &&
        typeof rBodyStall.data?.correlationId === 'string',
      '8b. Response headers arriving successfully with body-read stalling correctly classified as SFU_UPSTREAM_TIMEOUT (HTTP 504)'
    );

    // 9. Invalid JSON / HTML gateway response (non-JSON handled safely & HTML not echoed)
    sfuMode = {
      kind: 'http',
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<html><body><h1>502 Bad Gateway</h1>Secret token leaked here?</body></html>',
    };
    const rBadJson = await callStart(jwtA);
    assert(
      rBadJson.status === 502 &&
        rBadJson.data?.code === 'SFU_UPSTREAM_INVALID_JSON' &&
        rBadJson.data?.upstreamStatus === 200 &&
        rBadJson.data?.upstreamContentType === 'text/html' &&
        !JSON.stringify(rBadJson).includes('<html>') &&
        !JSON.stringify(rBadJson).includes('Bad Gateway'),
      '9. Invalid JSON / HTML response returns SFU_UPSTREAM_INVALID_JSON and never exposes raw upstream body/HTML'
    );

    // 10. Successful HTTP response without valid sessionId
    sfuMode = {
      kind: 'http',
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, sessionId: '   ' }),
    };
    const rNoSid = await callStart(jwtA);
    assert(
      rNoSid.status === 502 &&
        rNoSid.data?.code === 'SFU_INVALID_SESSION_RESPONSE' &&
        rNoSid.data?.upstreamStatus === 200 &&
        Boolean(rNoSid.data?.correlationId),
      '10. HTTP 200 without valid sessionId classified as SFU_INVALID_SESSION_RESPONSE'
    );

    // 11 & 12. Safe Cloudflare error extraction + secret/token/authorization redaction across responses & logs
    sfuMode = {
      kind: 'http',
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        errorCode: 'auth_denied',
        errorDescription: `Denied for app ${MOCK_CALLS_APP_ID} with Bearer ${MOCK_CALLS_APP_SECRET} and jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sigxyz raw_payload_secret=${MOCK_SERVICE_KEY}`,
        rawDiagnosticSecretBlob: 'SHOULD_NEVER_BE_ECHOED_RAW_BODY_9911',
      }),
    };
    capturedWarnings.length = 0;
    const rLeaky = await callStart(jwtA);
    const serializedAll = JSON.stringify({ rLeaky, capturedWarnings });
    assert(
      rLeaky.data?.upstreamErrorCode === 'auth_denied' &&
        typeof rLeaky.data?.upstreamErrorDescription === 'string' &&
        !serializedAll.includes(MOCK_CALLS_APP_SECRET) &&
        !serializedAll.includes(MOCK_CALLS_APP_ID) &&
        !serializedAll.includes(MOCK_SERVICE_KEY) &&
        !serializedAll.includes(GUEST_SECRET) &&
        !serializedAll.includes('eyJhbGciOiJIUzI1NiJ9') &&
        !serializedAll.includes('SHOULD_NEVER_BE_ECHOED_RAW_BODY_9911') &&
        capturedWarnings.some((w) => w.includes(rLeaky.data.correlationId)),
      '11 & 12. Safe Cloudflare errors extracted while redacting all secrets, auth headers, JWTs, and raw response bodies in responses & logs'
    );

    // 13. Frontend BroadcastService preserves structured error codes, upstreamStatus & correlationId
    sfuMode = {
      kind: 'http',
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ errorCode: 'app_disabled', errorDescription: 'App disabled in dashboard' }),
    };
    setTestAuthTokenResolver(async () => jwtA);
    const feRes = await broadcastService.startBroadcast('room-bangla', { sourceType: 'camera' });
    const formattedUi = broadcastService.formatBroadcastError(feRes);
    assert(
      feRes.success === false &&
        feRes.statusCode === 502 &&
        feRes.code === 'SFU_UPSTREAM_FORBIDDEN' &&
        feRes.upstreamStatus === 403 &&
        feRes.upstreamErrorCode === 'app_disabled' &&
        Boolean(feRes.correlationId) &&
        formattedUi.includes('SFU_UPSTREAM_FORBIDDEN') &&
        formattedUi.includes(feRes.correlationId!),
      '13. Frontend BroadcastService & formatBroadcastError preserve code, upstreamStatus, and correlationId cleanly',
      JSON.stringify({ feRes, formattedUi })
    );

    // 14. Existing broadcast ownership, 18+ adult-room enforcement, and guest 403 restrictions remain intact
    sfuMode = { kind: 'ok', sessionId: 'cf_sfu_session_valid_002' };
    const guestStart = await callStart(gAdult.token, 'room-bangla');
    const youngAdultRoomView = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-sex', {
        headers: { Authorization: `Bearer ${gYoung.token}` },
      }),
      workerEnv,
      {} as any
    );
    const createdBroadcastId = okRes.data?.broadcast?.id;
    const nonOwnerEnd = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/end', {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwtB}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ broadcastId: createdBroadcastId }),
      }),
      workerEnv,
      {} as any
    );
    assert(
      guestStart.status === 403 && youngAdultRoomView.status === 403 && nonOwnerEnd.status === 403,
      '14. Existing guest 403 block, 18+ adult-room verification, and broadcast ownership enforcement remain intact'
    );
  } finally {
    console.warn = origWarn;
  }

  console.log(`\n=== SFU Upstream Diagnostics Tests: ${passed}/${total} Passed, ${failed} Failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Fatal error in diagnostics test suite:', err);
  process.exit(1);
});
