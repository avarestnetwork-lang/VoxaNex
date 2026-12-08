/**
 * ChatLustora — Phase 1 Corrective Calling Audit Regression Suite
 *
 * Verifies all 20 required regression cases:
 * Signal Activity Verification (1–7):
 *  1. Recent signaling activity protects a connecting call.
 *  2. Successfully queried absence of signals permits stale cleanup after TTL.
 *  3. Supabase HTTP error does not terminate the call.
 *  4. Network exception does not terminate the call.
 *  5. Malformed JSON does not terminate the call.
 *  6. Unverified signal activity does not release participant reservations or free participant locks.
 *  7. Later successful verification safely cleans up a genuinely stale call.
 *
 * Missed-Call Hydration (8–13):
 *  8. One unseen missed call is surfaced.
 *  9. Multiple unseen missed calls are not silently marked all seen.
 * 10. Previously surfaced calls are not duplicated.
 * 11. SSE and API hydration delivering the same call do not duplicate notifications.
 * 12. Component unmount during hydration does not update stale component state or mark calls seen.
 * 13. Refresh does not lose unseen missed-call notifications.
 *
 * Authentication Parity (14–20):
 * 14. Registered member can retrieve their own missed calls.
 * 15. Authenticated guest can retrieve their own missed calls via Express & Worker.
 * 16. Guest cannot retrieve another user's missed calls.
 * 17. Invalid guest token is rejected (401).
 * 18. Expired guest token is rejected (401).
 * 19. Revoked guest token is rejected (401).
 * 20. Client-supplied identity cannot override verified identity.
 */

import * as fs from 'fs';
import * as path from 'path';
import crypto from 'crypto';
import worker from '../src/worker';
import { createExpressApp } from '../server';
import { createGuestSession, revokeGuestSession } from '../src/server/guestSessionManager';
import { initiateCall, checkCallRateLimit } from '../src/server/webrtcCallHub';
import {
  CALL_CONNECTING_STALE_TTL_MS,
  CALL_RING_TIMEOUT_MS,
  checkRecentSignalActivity,
  createDurableCallSession,
  reapStaleCalls,
} from '../src/lib/callRegistry';
import {
  advanceNextMissedCallNotice,
  createMissedCallNotificationState,
  hasSeenMissedCall,
  ingestMissedCallsForUser,
  markMissedCallSeen,
  MinimalStorageLike,
} from '../src/lib/callingPreferences';
import { CallSessionData } from '../src/types';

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

function createMemoryStorage(): MinimalStorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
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

function createSignedGuestToken(secret: string, payloadObj: Record<string, any>): string {
  const b64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(b64).digest('hex');
  return `vx_gst_${b64}.${sig}`;
}

const GUEST_SECRET = 'corrective_phase1_guest_secret_32bytes_hex_9911';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;

const MOCK_SUPABASE_URL = 'https://corrective-audit.supabase.co';
const MOCK_SERVICE_KEY = 'corrective_mock_service_key';
const MOCK_ANON_KEY = 'corrective_mock_anon_key';

const MEMBER_A = '11111111-aaaa-4111-8111-111111111111';
const MEMBER_B = '22222222-bbbb-4222-8222-222222222222';
const MEMBER_C = '33333333-cccc-4333-8333-333333333333';
const CONV_AB = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

async function runTests() {
  console.log('=== ChatLustora Phase 1 Corrective Calling Audit Tests (20 Cases) ===\n');

  const origFetch = globalThis.fetch;
  const dbEnv = { supabaseUrl: MOCK_SUPABASE_URL, supabaseServiceKey: MOCK_SERVICE_KEY };

  // =========================================================================
  // SECTION 1: SIGNAL ACTIVITY VERIFICATION (CASES 1–7)
  // =========================================================================
  console.log('--- Section 1: Fail-Safe WebRTC Signal Activity Verification ---');

  let CALL_SESSIONS: any[] = [];
  let RESERVATIONS: any[] = [];
  let SIGNALS: any[] = [];
  let signalMockMode: 'normal' | 'http_error' | 'network_throw' | 'malformed_json' | 'non_array_json' = 'normal';

  const setupSignalFetchMock = () => {
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const bodyData = init?.body ? JSON.parse(String(init.body)) : null;

      if (urlStr.startsWith('http://127.0.0.1') || urlStr.startsWith('http://localhost')) {
        return origFetch(input, init);
      }

      if (urlStr.includes('/rest/v1/profiles')) {
        return new Response(
          JSON.stringify([
            { id: MEMBER_A, nickname: 'Alice', avatar_url: '👩', audio_call_enabled: true, video_call_enabled: true },
            { id: MEMBER_B, nickname: 'Bob', avatar_url: '👨', audio_call_enabled: true, video_call_enabled: true },
            { id: MEMBER_C, nickname: 'Charlie', avatar_url: '🧔', audio_call_enabled: true, video_call_enabled: true },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (urlStr.includes('/rest/v1/blocks') || urlStr.includes('/rest/v1/user_restrictions')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (urlStr.includes('/rest/v1/webrtc_signals')) {
        if (signalMockMode === 'http_error') {
          return new Response(JSON.stringify({ message: 'Internal Server Error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (signalMockMode === 'network_throw') {
          throw new Error('ECONNRESET simulated network failure');
        }
        if (signalMockMode === 'malformed_json') {
          return new Response('{invalid-json-response', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (signalMockMode === 'non_array_json') {
          return new Response(JSON.stringify({ unexpected: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        const u = new URL(urlStr);
        const callParam = u.searchParams.get('call_id');
        const createdGt = u.searchParams.get('created_at');
        const cutoffMs = createdGt?.startsWith('gt.') ? Date.parse(createdGt.slice(3)) : null;

        let rows = [...SIGNALS];
        if (callParam?.startsWith('eq.')) {
          rows = rows.filter((s) => s.call_id === callParam.slice(3));
        } else if (callParam?.startsWith('in.(')) {
          const ids = callParam.slice(4, -1).split(',');
          rows = rows.filter((s) => ids.includes(s.call_id));
        }
        if (cutoffMs !== null && Number.isFinite(cutoffMs)) {
          rows = rows.filter((s) => Date.parse(s.created_at) > cutoffMs);
        }
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (urlStr.includes('/rest/v1/call_active_reservations')) {
        const u = new URL(urlStr);
        if (method === 'GET') {
          const partFilter = u.searchParams.get('participant_id');
          let matched = [...RESERVATIONS];
          if (partFilter?.startsWith('in.(')) {
            const ids = partFilter.slice(4, -1).split(',');
            matched = matched.filter((r) => ids.includes(r.participant_id));
          }
          return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'DELETE') {
          const cidFilter = u.searchParams.get('call_id');
          if (cidFilter?.startsWith('eq.')) {
            RESERVATIONS = RESERVATIONS.filter((r) => r.call_id !== cidFilter.slice(3));
          }
          return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (urlStr.includes('/rest/v1/call_sessions')) {
        const u = new URL(urlStr);
        const idFilter = u.searchParams.get('id');
        const statusFilter = u.searchParams.get('status');
        const sigFilter = u.searchParams.get('signaling_state');
        const startedParam = u.searchParams.get('started_at');
        const orFilter = u.searchParams.get('or');

        const matches = (row: any): boolean => {
          if (idFilter?.startsWith('eq.') && row.id !== idFilter.slice(3)) return false;
          if (idFilter?.startsWith('in.(')) {
            const ids = idFilter.slice(4, -1).split(',');
            if (!ids.includes(row.id)) return false;
          }
          if (statusFilter?.startsWith('eq.') && row.status !== statusFilter.slice(3)) return false;
          if (sigFilter?.startsWith('in.(')) {
            const states = sigFilter.slice(4, -1).split(',');
            if (!states.includes(row.signaling_state)) return false;
          } else if (sigFilter?.startsWith('eq.') && row.signaling_state !== sigFilter.slice(3)) {
            return false;
          }
          if (startedParam?.startsWith('lte.')) {
            if (Date.parse(row.started_at) > Date.parse(startedParam.slice(4))) return false;
          }
          if (orFilter) {
            const decoded = decodeURIComponent(orFilter);
            if (!decoded.includes(row.initiator_id) && !decoded.includes(row.callee_id)) return false;
          }
          return true;
        };

        if (method === 'GET') {
          return new Response(JSON.stringify(CALL_SESSIONS.filter(matches)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (method === 'POST') {
          if (RESERVATIONS.some((r) => r.participant_id === bodyData.initiator_id || r.participant_id === bodyData.callee_id)) {
            const conflictId = RESERVATIONS.find(
              (r) => r.participant_id === bodyData.initiator_id || r.participant_id === bodyData.callee_id
            )?.participant_id;
            return new Response(
              JSON.stringify({
                code: '23505',
                message: `duplicate key value violates unique constraint "call_active_reservations_pkey" Key (participant_id)=(${conflictId})`,
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            );
          }
          CALL_SESSIONS.push(bodyData);
          RESERVATIONS.push(
            { participant_id: bodyData.initiator_id, call_id: bodyData.id, role: 'initiator' },
            { participant_id: bodyData.callee_id, call_id: bodyData.id, role: 'callee' }
          );
          return new Response(JSON.stringify([bodyData]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }

        if (method === 'PATCH') {
          const updated: any[] = [];
          for (let i = 0; i < CALL_SESSIONS.length; i++) {
            if (!matches(CALL_SESSIONS[i])) continue;
            CALL_SESSIONS[i] = { ...CALL_SESSIONS[i], ...bodyData };
            updated.push(CALL_SESSIONS[i]);
            if (bodyData.status && bodyData.status !== 'active') {
              RESERVATIONS = RESERVATIONS.filter((r) => r.call_id !== CALL_SESSIONS[i].id);
            }
          }
          return new Response(JSON.stringify(updated), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }

      return new Response(JSON.stringify([]), { status: 404 });
    };
  };

  try {
    setupSignalFetchMock();
    const now = Date.now();
    const resetConnectingScenario = (withRecentSignal: boolean) => {
      CALL_SESSIONS = [
        {
          id: 'conn_audit_call_1',
          conversation_id: CONV_AB,
          initiator_id: MEMBER_A,
          callee_id: MEMBER_B,
          mode: 'audio',
          media_kind: 'audio',
          status: 'active',
          signaling_state: 'connecting',
          started_at: new Date(now - CALL_CONNECTING_STALE_TTL_MS - 30_000).toISOString(),
        },
      ];
      RESERVATIONS = [
        { participant_id: MEMBER_A, call_id: 'conn_audit_call_1', role: 'initiator' },
        { participant_id: MEMBER_B, call_id: 'conn_audit_call_1', role: 'callee' },
      ];
      SIGNALS = withRecentSignal
        ? [
            {
              id: 'sig_recent_1',
              call_id: 'conn_audit_call_1',
              sender_id: MEMBER_A,
              receiver_id: MEMBER_B,
              signal_type: 'ice_candidate',
              created_at: new Date(now - 15_000).toISOString(),
            },
          ]
        : [];
    };

    // Case 1: Recent signaling activity protects a connecting call
    signalMockMode = 'normal';
    resetConnectingScenario(true);
    const sigActiveStatus = await checkRecentSignalActivity(
      { url: MOCK_SUPABASE_URL, key: MOCK_SERVICE_KEY },
      'conn_audit_call_1',
      now
    );
    await reapStaleCalls(dbEnv, [MEMBER_A, MEMBER_B], now);
    assert(
      sigActiveStatus === 'active' &&
        CALL_SESSIONS[0].status === 'active' &&
        RESERVATIONS.length === 2,
      '1. Recent signaling activity protects a connecting call'
    );

    // Case 2: Successfully queried absence of signals permits stale cleanup after existing TTL
    resetConnectingScenario(false);
    const sigInactiveStatus = await checkRecentSignalActivity(
      { url: MOCK_SUPABASE_URL, key: MOCK_SERVICE_KEY },
      'conn_audit_call_1',
      now
    );
    await reapStaleCalls(dbEnv, [MEMBER_A, MEMBER_B], now);
    assert(
      sigInactiveStatus === 'inactive' &&
        CALL_SESSIONS[0].status === 'ended' &&
        RESERVATIONS.length === 0,
      '2. Confirmed absence of recent signals permits stale connecting cleanup after TTL'
    );

    // Case 3: Supabase HTTP error does not terminate the connecting call
    signalMockMode = 'http_error';
    resetConnectingScenario(false);
    const httpErrStatus = await checkRecentSignalActivity(
      { url: MOCK_SUPABASE_URL, key: MOCK_SERVICE_KEY },
      'conn_audit_call_1',
      now
    );
    await reapStaleCalls(dbEnv, [MEMBER_A, MEMBER_B], now);
    assert(
      httpErrStatus === 'unverified' && CALL_SESSIONS[0].status === 'active' && RESERVATIONS.length === 2,
      '3. Supabase HTTP error leaves signal activity unverified and does NOT terminate call'
    );

    // Case 4: Network exception does not terminate the call
    signalMockMode = 'network_throw';
    resetConnectingScenario(false);
    const netThrowStatus = await checkRecentSignalActivity(
      { url: MOCK_SUPABASE_URL, key: MOCK_SERVICE_KEY },
      'conn_audit_call_1',
      now
    );
    await reapStaleCalls(dbEnv, [MEMBER_A, MEMBER_B], now);
    assert(
      netThrowStatus === 'unverified' && CALL_SESSIONS[0].status === 'active' && RESERVATIONS.length === 2,
      '4. Network exception leaves signal activity unverified and does NOT terminate call'
    );

    // Case 5: Malformed JSON does not terminate the call (plus non-array response)
    signalMockMode = 'malformed_json';
    resetConnectingScenario(false);
    const badJsonStatus = await checkRecentSignalActivity(
      { url: MOCK_SUPABASE_URL, key: MOCK_SERVICE_KEY },
      'conn_audit_call_1',
      now
    );
    await reapStaleCalls(dbEnv, [MEMBER_A, MEMBER_B], now);
    signalMockMode = 'non_array_json';
    const nonArrStatus = await checkRecentSignalActivity(
      { url: MOCK_SUPABASE_URL, key: MOCK_SERVICE_KEY },
      'conn_audit_call_1',
      now
    );
    assert(
      badJsonStatus === 'unverified' &&
        nonArrStatus === 'unverified' &&
        CALL_SESSIONS[0].status === 'active' &&
        RESERVATIONS.length === 2,
      '5. Malformed or unexpected JSON leaves signal activity unverified and does NOT terminate call'
    );

    // Case 6: Unverified signal activity does not release participant reservations or free participant locks
    signalMockMode = 'http_error';
    resetConnectingScenario(false);
    const busyWhileUnverified = await createDurableCallSession(
      dbEnv,
      {
        initiatorId: MEMBER_C,
        initiatorNickname: 'Charlie',
        initiatorAvatar: '🧔',
        calleeId: MEMBER_B,
        calleeNickname: 'Bob',
        calleeAvatar: '👨',
        mediaKind: 'audio',
        conversationId: CONV_AB,
      },
      now
    );
    assert(
      !busyWhileUnverified.ok &&
        busyWhileUnverified.status === 409 &&
        busyWhileUnverified.code === 'CALLEE_CONNECTED_ELSEWHERE' &&
        RESERVATIONS.length === 2 &&
        CALL_SESSIONS.length === 1 &&
        CALL_SESSIONS[0].status === 'active',
      '6. Unverified signal activity keeps reservations intact and keeps participant busy (no false availability)'
    );

    // Case 7: Later successful verification safely cleans up genuinely stale call and allows new call
    signalMockMode = 'normal';
    await reapStaleCalls(dbEnv, [MEMBER_A, MEMBER_B], now);
    assert(
      CALL_SESSIONS[0].status === 'ended' && RESERVATIONS.length === 0,
      '7a. Later successful signal verification cleanly terminates genuinely stale connecting call & frees locks'
    );
    const retryCallAfterReap = await createDurableCallSession(
      dbEnv,
      {
        initiatorId: MEMBER_C,
        initiatorNickname: 'Charlie',
        initiatorAvatar: '🧔',
        calleeId: MEMBER_B,
        calleeNickname: 'Bob',
        calleeAvatar: '👨',
        mediaKind: 'audio',
        conversationId: CONV_AB,
      },
      now
    );
    assert(
      retryCallAfterReap.ok && retryCallAfterReap.data?.callee.id === MEMBER_B,
      '7b. Subsequent call succeeds after confirmed stale cleanup'
    );

    // =========================================================================
    // SECTION 2: MISSED-CALL NOTIFICATION HYDRATION (CASES 8–13)
    // =========================================================================
    console.log('\n--- Section 2: Missed-Call Hydration & Sequential Deduplication ---');

    const mkMissed = (callId: string, callerName: string, mediaKind: 'audio' | 'video' = 'audio'): CallSessionData => ({
      callId,
      conversationId: CONV_AB,
      initiator: { id: MEMBER_A, nickname: callerName, avatar: '👩' },
      callee: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
      mediaKind,
      status: 'missed',
      startedAt: now - 35_000,
      endedAt: now - 5_000,
      outcome: 'no_answer',
    });

    // Case 8: One unseen missed call is surfaced
    const storage8 = createMemoryStorage();
    let state8 = createMissedCallNotificationState();
    state8 = ingestMissedCallsForUser({
      state: state8,
      calls: [mkMissed('mc_single_1', 'Alice', 'video')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage8,
    });
    assert(
      state8.activeNotice?.callId === 'mc_single_1' &&
        state8.activeNotice?.message === 'Missed video call from Alice.' &&
        state8.pendingQueue.length === 0 &&
        hasSeenMissedCall(MEMBER_B, 'mc_single_1', storage8),
      '8. Single unseen missed call is surfaced and marked seen'
    );

    // Case 9: Multiple unseen missed calls are NOT silently marked all seen
    const storage9 = createMemoryStorage();
    let state9 = createMissedCallNotificationState();
    state9 = ingestMissedCallsForUser({
      state: state9,
      calls: [mkMissed('mc_1', 'Alice', 'audio'), mkMissed('mc_2', 'Charlie', 'video')],
      userId: MEMBER_B,
      language: 'bn',
      storage: storage9,
    });
    const firstOnlyMarked =
      state9.activeNotice?.callId === 'mc_1' &&
      hasSeenMissedCall(MEMBER_B, 'mc_1', storage9) &&
      !hasSeenMissedCall(MEMBER_B, 'mc_2', storage9) &&
      state9.pendingQueue.length === 1 &&
      state9.pendingQueue[0].callId === 'mc_2';
    // Dismissing 1st advances cleanly to 2nd in Bengali
    state9 = advanceNextMissedCallNotice({
      state: { ...state9, activeNotice: null },
      userId: MEMBER_B,
      language: 'bn',
      storage: storage9,
    });
    assert(
      firstOnlyMarked &&
        state9.activeNotice?.callId === 'mc_2' &&
        state9.activeNotice?.message.includes('Charlie') &&
        state9.activeNotice?.message.includes('মিস করেছেন') &&
        hasSeenMissedCall(MEMBER_B, 'mc_2', storage9),
      '9. Multiple unseen missed calls mark only the surfaced call seen and advance sequentially on dismiss (EN & BN)'
    );

    // Case 10: Previously surfaced calls are not duplicated
    const state10 = ingestMissedCallsForUser({
      state: state9,
      calls: [mkMissed('mc_1', 'Alice', 'audio'), mkMissed('mc_2', 'Charlie', 'video')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage9,
    });
    assert(
      state10.pendingQueue.length === 0 && state10.activeNotice?.callId === 'mc_2',
      '10. Previously surfaced missed calls are never re-queued or duplicated'
    );

    // Case 11: SSE and API hydration delivering the same call do not duplicate notifications (both orders)
    const storage11 = createMemoryStorage();
    let state11 = createMissedCallNotificationState();
    // SSE delivers mc_race_1 first
    state11 = ingestMissedCallsForUser({
      state: state11,
      calls: [mkMissed('mc_race_1', 'Alice', 'audio')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage11,
    });
    // Hydration delivers [mc_race_1, mc_race_2] right after
    state11 = ingestMissedCallsForUser({
      state: state11,
      calls: [mkMissed('mc_race_1', 'Alice', 'audio'), mkMissed('mc_race_2', 'Dana', 'video')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage11,
    });
    // SSE delivers mc_race_2 again while mc_race_2 is queued
    state11 = ingestMissedCallsForUser({
      state: state11,
      calls: [mkMissed('mc_race_2', 'Dana', 'video')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage11,
    });
    assert(
      state11.activeNotice?.callId === 'mc_race_1' &&
        state11.pendingQueue.length === 1 &&
        state11.pendingQueue[0].callId === 'mc_race_2' &&
        !hasSeenMissedCall(MEMBER_B, 'mc_race_2', storage11),
      '11. Simultaneous SSE and API hydration deduplicate identical callIds across active & queued items'
    );

    // Case 12: Component unmount during pending hydration does not update stale component state or mark calls seen
    const callContextSrc = fs.readFileSync(path.resolve('src/context/CallContext.tsx'), 'utf-8');
    let unmountedCancelled = false;
    let unmountStateUpdated = false;
    const storage12 = createMemoryStorage();
    const pendingHydrationPromise = Promise.resolve([mkMissed('mc_unmount_1', 'Alice', 'audio')]).then((rows) => {
      if (unmountedCancelled || !Array.isArray(rows) || rows.length === 0) return;
      unmountStateUpdated = true;
      ingestMissedCallsForUser({
        state: createMissedCallNotificationState(),
        calls: rows,
        userId: MEMBER_B,
        language: 'en',
        storage: storage12,
      });
    });
    // Simulate unmount before microtask resolves
    unmountedCancelled = true;
    await pendingHydrationPromise;
    assert(
      !unmountStateUpdated &&
        !hasSeenMissedCall(MEMBER_B, 'mc_unmount_1', storage12) &&
        callContextSrc.includes('if (cancelled || !Array.isArray(missedCalls) || missedCalls.length === 0) return;') &&
        callContextSrc.includes('if (cancelled) return;'),
      '12. Unmounting during pending hydration aborts cleanly without updating state or marking unseen calls seen'
    );

    // Case 13: Refresh before dismissing first notice does not lose second unseen missed-call notification
    const storage13 = createMemoryStorage();
    // Mount 1: [mc_first, mc_second] arrives; mc_first surfaces & marked seen; user refreshes before dismissing
    let preRefresh = ingestMissedCallsForUser({
      state: createMissedCallNotificationState(),
      calls: [mkMissed('mc_first', 'Alice', 'audio'), mkMissed('mc_second', 'Charlie', 'video')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage13,
    });
    // Mount 2 after page reload: fresh state, same localStorage & server records [mc_first, mc_second]
    const postRefresh = ingestMissedCallsForUser({
      state: createMissedCallNotificationState(),
      calls: [mkMissed('mc_first', 'Alice', 'audio'), mkMissed('mc_second', 'Charlie', 'video')],
      userId: MEMBER_B,
      language: 'en',
      storage: storage13,
    });
    assert(
      preRefresh.activeNotice?.callId === 'mc_first' &&
        postRefresh.activeNotice?.callId === 'mc_second' &&
        postRefresh.activeNotice?.message === 'Missed video call from Charlie.',
      '13. Refresh before dismissing preserves and surfaces previously unsurfaced missed call (mc_second)'
    );

    // =========================================================================
    // SECTION 3: AUTHENTICATION PARITY (CASES 14–20)
    // =========================================================================
    console.log('\n--- Section 3: Express & Worker Guest/Member Missed-Call Auth Parity ---');

    const guest1 = createGuestSession({
      nickname: 'GuestCallee1',
      avatar: '⚡',
      languagePref: 'en',
      is18Verified: true,
      ageDeclarationAccepted: true,
      ipAddress: '127.0.0.51',
    }).session!;

    const guest2 = createGuestSession({
      nickname: 'GuestOther2',
      avatar: '🎭',
      languagePref: 'en',
      is18Verified: true,
      ageDeclarationAccepted: true,
      ipAddress: '127.0.0.52',
    }).session!;

    const guestToRevoke = createGuestSession({
      nickname: 'GuestRevoked',
      avatar: '🚫',
      languagePref: 'en',
      is18Verified: true,
      ageDeclarationAccepted: true,
      ipAddress: '127.0.0.53',
    }).session!;

    const expiredGuestToken = createSignedGuestToken(GUEST_SECRET, {
      sid: '44444444-4444-4444-8444-444444444444',
      nick: 'ExpiredGuest',
      av: '⏳',
      lng: 'en',
      v18: false,
      dec18: true,
      gen: 'prefer_not_to_say',
      iat: now - 25 * 60 * 60 * 1000,
      exp: now - 60_000, // expired past 24h TTL
    });

    const invalidGuestToken = `vx_gst_${toBase64Url(JSON.stringify({ sid: guest1.id, exp: now + 3600_000 }))}.tampered_invalid_signature`;

    // Clear 4s cooldown rate limits cleanly before initiating hub calls
    checkCallRateLimit(MEMBER_A);
    checkCallRateLimit(MEMBER_B);
    // Initiate calls via webrtcCallHub and backdate startedAt > 30s so getMissedCallsForUser reaps them cleanly
    await new Promise((r) => setTimeout(r, 10));
    const hubCallerMember = 'caller_parity_member';
    const hubCallerOther = 'caller_parity_other';
    // Call 1: MEMBER_B is callee (missed)
    const cMemberCallee = initiateCall({
      initiatorId: hubCallerMember,
      initiatorNickname: 'CallerOne',
      initiatorAvatar: '👩',
      calleeId: MEMBER_B,
      calleeNickname: 'Bob',
      calleeAvatar: '👨',
      mediaKind: 'audio',
    });
    if (cMemberCallee.call) cMemberCallee.call.startedAt = Date.now() - CALL_RING_TIMEOUT_MS - 5000;

    // Call 2: MEMBER_B is initiator (should NOT appear in MEMBER_B's missed calls!)
    const cMemberInitiator = initiateCall({
      initiatorId: MEMBER_B,
      initiatorNickname: 'Bob',
      initiatorAvatar: '👨',
      calleeId: MEMBER_C,
      calleeNickname: 'Charlie',
      calleeAvatar: '🧔',
      mediaKind: 'audio',
    });
    if (cMemberInitiator.call) cMemberInitiator.call.startedAt = Date.now() - CALL_RING_TIMEOUT_MS - 5000;

    // Call 3: guest1 is callee (missed)
    const cGuest1Callee = initiateCall({
      initiatorId: hubCallerOther,
      initiatorNickname: 'CallerGuestMaker',
      initiatorAvatar: '📞',
      calleeId: guest1.id,
      calleeNickname: guest1.nickname,
      calleeAvatar: guest1.avatar,
      mediaKind: 'audio',
    });
    if (cGuest1Callee.call) cGuest1Callee.call.startedAt = Date.now() - CALL_RING_TIMEOUT_MS - 5000;

    // Call 4: guest2 is callee (guest1 must NEVER see guest2's calls)
    const cGuest2Callee = initiateCall({
      initiatorId: MEMBER_A,
      initiatorNickname: 'Alice',
      initiatorAvatar: '👩',
      calleeId: guest2.id,
      calleeNickname: guest2.nickname,
      calleeAvatar: guest2.avatar,
      mediaKind: 'audio',
    });
    if (cGuest2Callee.call) cGuest2Callee.call.startedAt = Date.now() - CALL_RING_TIMEOUT_MS - 5000;

    // Mock Supabase Auth & guest_sessions for Express authenticateRequest HTTP calls
    const revokedHash = crypto.createHash('sha256').update(guestToRevoke.token).digest('hex');
    const expiredHash = crypto.createHash('sha256').update(expiredGuestToken).digest('hex');
    const guest1Hash = crypto.createHash('sha256').update(guest1.token).digest('hex');
    const guest2Hash = crypto.createHash('sha256').update(guest2.token).digest('hex');

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (urlStr.startsWith('http://127.0.0.1') || urlStr.startsWith('http://localhost')) {
        return origFetch(input, init);
      }
      if (urlStr.includes('/auth/v1/user')) {
        const authH = (init?.headers as any)?.['Authorization'] || (init?.headers as any)?.['authorization'] || '';
        const token = authH.replace(/^Bearer\s+/i, '');
        const sub = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub;
        return new Response(JSON.stringify({ id: sub }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/rest/v1/guest_sessions')) {
        const u = new URL(urlStr);
        const hFilter = u.searchParams.get('session_token_hash')?.replace('eq.', '') || '';
        const dbGuests: Record<string, any> = {
          [guest1Hash]: {
            id: guest1.id,
            session_token_hash: guest1Hash,
            is_revoked: false,
            expires_at: new Date(guest1.expiresAt).toISOString(),
            nickname: guest1.nickname,
            avatar: guest1.avatar,
          },
          [guest2Hash]: {
            id: guest2.id,
            session_token_hash: guest2Hash,
            is_revoked: false,
            expires_at: new Date(guest2.expiresAt).toISOString(),
            nickname: guest2.nickname,
            avatar: guest2.avatar,
          },
          [revokedHash]: {
            id: guestToRevoke.id,
            session_token_hash: revokedHash,
            is_revoked: true,
            expires_at: new Date(guestToRevoke.expiresAt).toISOString(),
            nickname: guestToRevoke.nickname,
            avatar: guestToRevoke.avatar,
          },
          [expiredHash]: {
            id: '44444444-4444-4444-8444-444444444444',
            session_token_hash: expiredHash,
            is_revoked: false,
            expires_at: new Date(now - 60_000).toISOString(),
            nickname: 'ExpiredGuest',
            avatar: '⏳',
          },
        };
        const found = dbGuests[hFilter] ? [dbGuests[hFilter]] : [];
        return new Response(JSON.stringify(found), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/rest/v1/call_sessions')) {
        // Worker parity check rows
        return new Response(
          JSON.stringify([
            {
              id: 'worker_guest_missed_1',
              conversation_id: CONV_AB,
              initiator_id: MEMBER_A,
              callee_id: guest1.id,
              mode: 'voice',
              media_kind: 'audio',
              status: 'ended',
              signaling_state: 'missed',
              outcome: 'no_answer',
              started_at: new Date(now - 40_000).toISOString(),
              ended_at: new Date(now - 10_000).toISOString(),
              ended_reason: 'No answer (timed out)',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/profiles')) {
        return new Response(JSON.stringify([{ id: MEMBER_A, nickname: 'Alice', avatar_url: '👩' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const app = createExpressApp({
      supabaseUrl: MOCK_SUPABASE_URL,
      supabaseServiceKey: MOCK_SERVICE_KEY,
      supabaseAnonKey: MOCK_ANON_KEY,
    });
    const server = app.listen(0);
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Case 14: Registered member can retrieve their own missed calls (and only where callee)
      const memberRes = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${createMockJwt(MEMBER_B)}` },
      });
      const memberJson: any = await memberRes.json();
      assert(
        memberRes.status === 200 &&
          memberJson.success === true &&
          Array.isArray(memberJson.calls) &&
          memberJson.calls.length === 1 &&
          memberJson.calls[0].callId === cMemberCallee.call!.callId &&
          memberJson.calls[0].callee?.id === MEMBER_B &&
          memberJson.calls[0].outcome === 'no_answer',
        '14. Registered member retrieves own missed calls (callee only, excludes initiator calls & other users)'
      );

      // Case 15: Authenticated guest can retrieve their own missed calls (Express & Worker parity)
      const guestExpRes = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${guest1.token}` },
      });
      const guestExpJson: any = await guestExpRes.json();
      const workerMissedRes = await worker.fetch(
        new Request(`https://chatlustora.com/api/webrtc/calls/missed?userId=${guest2.id}`, {
          headers: { Authorization: `Bearer ${guest1.token}` },
        }),
        {
          ENVIRONMENT: 'production',
          SUPABASE_URL: MOCK_SUPABASE_URL,
          SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
          SUPABASE_ANON_KEY: MOCK_ANON_KEY,
          GUEST_SESSION_SECRET: GUEST_SECRET,
        } as any
      );
      const workerMissedJson: any = await workerMissedRes.json();
      assert(
        guestExpRes.status === 200 &&
          guestExpJson.success === true &&
          guestExpJson.calls.length === 1 &&
          guestExpJson.calls[0].callId === cGuest1Callee.call!.callId &&
          guestExpJson.calls[0].callee?.id === guest1.id &&
          !JSON.stringify(guestExpJson).includes(guest1.token) &&
          workerMissedRes.status === 200 &&
          workerMissedJson.calls?.[0]?.callee?.id === guest1.id,
        '15. Authenticated guest retrieves own missed calls via Express and Worker parity without leaking tokens'
      );

      // Case 16: Guest cannot retrieve another user's missed calls
      const crossUserReq = await fetch(`${baseUrl}/api/webrtc/calls/missed?userId=${guest2.id}`, {
        headers: { Authorization: `Bearer ${guest1.token}` },
      });
      const crossCalleeReq = await fetch(`${baseUrl}/api/webrtc/calls/missed?calleeId=${MEMBER_B}`, {
        headers: { Authorization: `Bearer ${guest1.token}` },
      });
      assert(
        crossUserReq.status === 403 && crossCalleeReq.status === 403,
        '16. Guest cannot query another user’s missed calls via userId or calleeId parameter (403)'
      );

      // Case 17: Invalid guest token is rejected
      const invalidReq = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${invalidGuestToken}` },
      });
      const missingAuthReq = await fetch(`${baseUrl}/api/webrtc/calls/missed`);
      assert(
        invalidReq.status === 401 && missingAuthReq.status === 401,
        '17. Invalid guest token and unauthenticated request rejected with 401'
      );

      // Case 18: Expired guest token is rejected
      const expiredReq = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${expiredGuestToken}` },
      });
      assert(
        expiredReq.status === 401,
        '18. Expired guest token (>24h TTL) rejected with 401'
      );

      // Case 19: Revoked guest token is rejected
      revokeGuestSession(guestToRevoke.token);
      const revokedReq = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${guestToRevoke.token}` },
      });
      assert(
        revokedReq.status === 401,
        '19. Revoked guest token rejected with 401'
      );

      // Case 20: Client-supplied identity headers/params cannot override verified session identity
      const spoofHeaderReq = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: {
          Authorization: `Bearer ${guest1.token}`,
          'x-user-id': MEMBER_B,
          'x-callee-id': guest2.id,
        },
      });
      const spoofHeaderJson: any = await spoofHeaderReq.json();
      assert(
        spoofHeaderReq.status === 200 &&
          Array.isArray(spoofHeaderJson.calls) &&
          spoofHeaderJson.calls.every((c: any) => c.callee?.id === guest1.id) &&
          !spoofHeaderJson.calls.some((c: any) => c.callee?.id === MEMBER_B || c.callee?.id === guest2.id),
        '20. Client-supplied identity headers cannot override verified guest identity on Express'
      );
    } finally {
      server.close();
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  console.log(`\n=== Phase 1 Corrective Calling Audit Complete: ${passed}/${total} Passed ===`);
}

runTests().catch((err) => {
  console.error('Unhandled test error:', err);
  process.exit(1);
});
