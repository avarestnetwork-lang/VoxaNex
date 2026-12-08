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
import { createGuestSession, revokeGuestSession, validateGuestToken, MAX_GUEST_SESSION_ID_LENGTH } from '../src/server/guestSessionManager';
import { initiateCall, checkCallRateLimit } from '../src/server/webrtcCallHub';
import { WebRTCService } from '../src/services/webrtcService';
import { createCallNoticeHandler } from '../src/context/CallContext';
import {
  CALL_CONNECTING_STALE_TTL_MS,
  CALL_RING_TIMEOUT_MS,
  checkRecentSignalActivity,
  createDurableCallSession,
  reapStaleCalls,
} from '../src/lib/callRegistry';
import {
  advanceNextMissedCallNotice,
  CallNoticePayload,
  createMissedCallNotificationState,
  hasSeenMissedCall,
  ingestMissedCallsForUser,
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

      // =========================================================================
      // SECTION 4: FINAL CALLCONTEXT QUEUE & GUEST SID HARDENING (CASES 21–30)
      // =========================================================================
      console.log('\n--- Section 4: CallContext Runtime Queue & Guest SID Length Hardening ---');

      const createCallContextHarness = (
        userId: string,
        initialLang: 'en' | 'bn' = 'en',
        storage: MinimalStorageLike = createMemoryStorage()
      ) => {
        let activeCall: CallSessionData | null = null;
        let isCallModalOpen = false;
        let currentNotice: CallNoticePayload | null = null;
        let pendingCount = 0;
        let deviceError: string | null = null;
        let currentLang: 'en' | 'bn' = initialLang;
        const noticeHistory: Array<CallNoticePayload | null> = [];

        const svc = new WebRTCService();
        const handler = createCallNoticeHandler({
          getUserId: () => userId,
          getLanguage: () => currentLang,
          onNoticeChange: (n) => {
            currentNotice = n;
            noticeHistory.push(n);
          },
          onPendingCountChange: (c) => {
            pendingCount = c;
          },
          onDeviceError: (err) => {
            deviceError = err;
          },
          storage,
        });

        svc.onMissedCall((missed) => {
          handler.processMissedCalls([missed]);
        });
        svc.onCallStatus((call) => {
          const isTerminal =
            call.status === 'ended' ||
            call.status === 'rejected' ||
            call.status === 'missed' ||
            call.status === 'failed';
          activeCall = call;
          if (isTerminal) {
            handler.handleTerminalCallStatus(call);
          } else if (call.status === 'connecting' || call.status === 'active') {
            isCallModalOpen = true;
          }
        });

        return {
          svc,
          handler,
          storage,
          setModalOpen: (open: boolean) => {
            isCallModalOpen = open;
          },
          setActiveCall: (c: CallSessionData | null) => {
            activeCall = c;
          },
          setLanguage: (lng: 'en' | 'bn') => {
            currentLang = lng;
          },
          getState: () => ({
            activeCall,
            isCallModalOpen,
            currentNotice,
            pendingCount,
            deviceError,
            noticeHistory,
            handlerState: handler.getState(),
          }),
        };
      };

      // Case 21: Dismissing a missed-call notice while a terminal activeCall object still exists advances the queue
      const h21 = createCallContextHarness(MEMBER_B, 'en');
      h21.handler.processMissedCalls([
        mkMissed('cc_term_1', 'Alice', 'audio'),
        mkMissed('cc_term_2', 'Charlie', 'video'),
      ]);
      h21.setActiveCall(mkMissed('cc_term_1', 'Alice', 'audio'));
      const beforeDismiss21 = h21.getState();
      const cc2SeenBeforeDismiss = hasSeenMissedCall(MEMBER_B, 'cc_term_2', h21.storage);
      h21.handler.clearNotice();
      const afterDismiss21 = h21.getState();
      assert(
        beforeDismiss21.currentNotice?.missedCallId === 'cc_term_1' &&
          Boolean(beforeDismiss21.activeCall) &&
          !cc2SeenBeforeDismiss &&
          afterDismiss21.currentNotice?.missedCallId === 'cc_term_2' &&
          afterDismiss21.currentNotice?.message === 'Missed video call from Charlie.' &&
          hasSeenMissedCall(MEMBER_B, 'cc_term_2', h21.storage) &&
          afterDismiss21.pendingCount === 0,
        '21. Dismissing a missed-call notice while terminal activeCall exists advances queue cleanly'
      );

      // Case 22: Dismissing a missed-call notice while the call modal remains open advances the queue (EN & BN)
      const h22 = createCallContextHarness(MEMBER_B, 'bn');
      h22.setModalOpen(true);
      h22.handler.processMissedCalls([
        mkMissed('cc_modal_1', 'Alice', 'audio'),
        mkMissed('cc_modal_2', 'Charlie', 'video'),
      ]);
      const beforeDismiss22 = h22.getState();
      h22.handler.clearNotice();
      const afterDismiss22 = h22.getState();
      assert(
        beforeDismiss22.isCallModalOpen === true &&
          beforeDismiss22.currentNotice?.missedCallId === 'cc_modal_1' &&
          afterDismiss22.isCallModalOpen === true &&
          afterDismiss22.currentNotice?.missedCallId === 'cc_modal_2' &&
          afterDismiss22.currentNotice?.message.includes('Charlie') &&
          afterDismiss22.currentNotice?.message.includes('মিস করেছেন') &&
          hasSeenMissedCall(MEMBER_B, 'cc_modal_2', h22.storage),
        '22. Dismissing a missed-call notice while WebRTC call modal remains open advances queue (BN preserved)'
      );

      // Case 23: Dismissing an unrelated notice does NOT advance or discard a queued missed call
      const h23 = createCallContextHarness(MEMBER_B, 'en');
      h23.handler.setNotice({ message: 'Guest accounts cannot make video calls.', requiresRegistration: true });
      h23.handler.processMissedCalls([mkMissed('cc_unrel_queued_1', 'Alice', 'audio')]);
      const duringUnrelated23 = h23.getState();
      h23.handler.clearNotice();
      const afterDismissUnrelated23 = h23.getState();
      assert(
        duringUnrelated23.currentNotice?.message === 'Guest accounts cannot make video calls.' &&
          duringUnrelated23.pendingCount === 1 &&
          afterDismissUnrelated23.currentNotice === null &&
          afterDismissUnrelated23.pendingCount === 1 &&
          afterDismissUnrelated23.handlerState.missedState.pendingQueue[0]?.callId === 'cc_unrel_queued_1' &&
          !hasSeenMissedCall(MEMBER_B, 'cc_unrel_queued_1', h23.storage),
        '23. Dismissing an unrelated notice clears toast without advancing or discarding queued unseen missed call'
      );

      // Case 24: no_answer received through WebRTCService -> onCallStatus enters the sequential queue
      const h24 = createCallContextHarness(MEMBER_B, 'en');
      h24.svc.handleIncomingEvent(
        'incoming_call',
        {
          callId: 'cc_status_queue_1',
          conversationId: CONV_AB,
          initiator: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
          callee: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
          mediaKind: 'video',
          status: 'ringing',
          startedAt: Date.now() - 5000,
        },
        MEMBER_B
      );
      h24.svc.handleIncomingEvent(
        'call_timeout',
        {
          callId: 'cc_status_queue_1',
          reason: 'No answer (timed out)',
          outcome: 'no_answer',
        },
        MEMBER_B
      );
      // Immediately enqueue a 2nd missed call via onCallStatus before dismissing 1st
      h24.svc.handleIncomingEvent(
        'incoming_call',
        {
          callId: 'cc_status_queue_2',
          conversationId: CONV_AB,
          initiator: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
          callee: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
          mediaKind: 'audio',
          status: 'ringing',
          startedAt: Date.now() - 5000,
        },
        MEMBER_B
      );
      h24.svc.handleIncomingEvent(
        'call_timeout',
        {
          callId: 'cc_status_queue_2',
          reason: 'No answer (timed out)',
          outcome: 'no_answer',
        },
        MEMBER_B
      );
      const mid24 = h24.getState();
      assert(
        mid24.currentNotice?.missedCallId === 'cc_status_queue_1' &&
          hasSeenMissedCall(MEMBER_B, 'cc_status_queue_1', h24.storage) &&
          !hasSeenMissedCall(MEMBER_B, 'cc_status_queue_2', h24.storage) &&
          mid24.pendingCount === 1 &&
          mid24.handlerState.missedState.pendingQueue[0]?.callId === 'cc_status_queue_2',
        '24. no_answer received through onCallStatus enters unified sequential queue without marking queued calls seen'
      );

      // Case 25: Same missed call received via onCallStatus, onMissedCall, and API hydration appears ONLY once
      const h25 = createCallContextHarness(MEMBER_B, 'en');
      const dupCall = mkMissed('cc_dedup_all_1', 'Alice', 'video');
      // Delivery 1: onCallStatus via terminal status
      h25.handler.handleTerminalCallStatus({ ...dupCall, status: 'missed', outcome: 'no_answer' });
      // Delivery 2: onMissedCall SSE path
      h25.svc.handleIncomingEvent(
        'call_timeout',
        {
          callId: 'cc_dedup_all_1',
          conversationId: CONV_AB,
          initiator: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
          callee: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
          mediaKind: 'video',
          outcome: 'no_answer',
        },
        MEMBER_B
      );
      // Delivery 3: API hydration path
      h25.handler.processMissedCalls([dupCall]);
      const st25BeforeClear = h25.getState();
      h25.handler.clearNotice();
      const st25AfterClear = h25.getState();
      const surfacedEventsCount25 = st25BeforeClear.noticeHistory.filter(
        (n) => n?.missedCallId === 'cc_dedup_all_1'
      ).length;
      assert(
        surfacedEventsCount25 === 1 &&
          st25BeforeClear.pendingCount === 0 &&
          st25AfterClear.currentNotice === null,
        '25. Same missed call delivered via onCallStatus, onMissedCall, and hydration surfaces exactly once'
      );

      // Case 26: Rapid no_answer events queue deterministically in order without overwriting active notice + preserve other outcomes
      const h26 = createCallContextHarness(MEMBER_B, 'en');
      h26.handler.handleTerminalCallStatus({
        ...mkMissed('cc_rapid_1', 'Alice', 'audio'),
        status: 'missed',
        outcome: 'no_answer',
      });
      h26.handler.handleTerminalCallStatus({
        ...mkMissed('cc_rapid_2', 'Charlie', 'video'),
        status: 'missed',
        outcome: 'no_answer',
      });
      h26.handler.handleTerminalCallStatus({
        ...mkMissed('cc_rapid_3', 'Dana', 'audio'),
        status: 'missed',
        outcome: 'no_answer',
      });
      const rapidFirst = h26.getState().currentNotice?.missedCallId;
      const rapidQueueBeforeDismiss = h26.getState().handlerState.missedState.pendingQueue.map((x) => x.callId);
      h26.handler.clearNotice();
      const rapidSecond = h26.getState().currentNotice?.missedCallId;
      h26.handler.clearNotice();
      const rapidThird = h26.getState().currentNotice?.missedCallId;
      h26.handler.clearNotice();
      const rapidAfterAll = h26.getState().currentNotice;
      // Also verify declined/cancelled/busy/connected_elsewhere/failed outcomes remain preserved
      h26.handler.handleTerminalCallStatus({
        ...mkMissed('cc_other_declined', 'Alice', 'audio'),
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
        status: 'rejected',
        outcome: 'declined',
      });
      const preservedDeclinedMsg = h26.getState().currentNotice?.message;
      assert(
        rapidFirst === 'cc_rapid_1' &&
          rapidQueueBeforeDismiss.join(',') === 'cc_rapid_2,cc_rapid_3' &&
          rapidSecond === 'cc_rapid_2' &&
          rapidThird === 'cc_rapid_3' &&
          rapidAfterAll === null &&
          preservedDeclinedMsg === 'Alice is busy now.',
        '26. Rapid no_answer events queue deterministically without overwrite and preserve declined/busy outcomes'
      );

      // Case 27: Caller-side no_answer displays caller-facing "No answer" and does NOT enter callee missed queue
      const h27Caller = createCallContextHarness(MEMBER_A, 'en');
      const callerNoAnswerCall: CallSessionData = {
        callId: 'cc_caller_no_answer_1',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
        callee: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        mediaKind: 'audio',
        status: 'missed',
        startedAt: now - 35_000,
        endedAt: now - 5_000,
        outcome: 'no_answer',
      };
      h27Caller.handler.handleTerminalCallStatus(callerNoAnswerCall);
      const callerSt27 = h27Caller.getState();
      h27Caller.setLanguage('bn');
      h27Caller.handler.handleTerminalCallStatus({
        ...callerNoAnswerCall,
        callId: 'cc_caller_no_answer_2',
      });
      const callerSt27Bn = h27Caller.getState();
      assert(
        callerSt27.deviceError === 'No answer' &&
          callerSt27.handlerState.missedState.activeNotice === null &&
          callerSt27.handlerState.missedState.pendingQueue.length === 0 &&
          !hasSeenMissedCall(MEMBER_A, 'cc_caller_no_answer_1', h27Caller.storage) &&
          callerSt27Bn.currentNotice?.message === 'কেউ কলটি রিসিভ করেননি।' &&
          !callerSt27Bn.currentNotice?.missedCallId,
        '27. Caller-side no_answer displays "No answer" (EN/BN) without entering callee missed-call queue'
      );

      // Case 28: Valid existing guest session token remains accepted by validateGuestToken() and Express auth
      const validExistingCheck = validateGuestToken(guest1.token);
      assert(
        MAX_GUEST_SESSION_ID_LENGTH === 36 &&
          validExistingCheck.valid === true &&
          validExistingCheck.session?.id === guest1.id &&
          guest1.id.length === MAX_GUEST_SESSION_ID_LENGTH,
        '28. Valid existing vx_gst_* guest session token remains accepted with 36-char UUID sid'
      );

      // Case 29: Empty, oversized, and malformed guest session IDs are rejected (validateGuestToken + Express 401)
      const emptySidToken = createSignedGuestToken(GUEST_SECRET, {
        sid: '',
        nick: 'EmptySid',
        av: '⚡',
        lng: 'en',
        v18: false,
        dec18: true,
        iat: now,
        exp: now + 3600_000,
      });
      const oversizedSidToken = createSignedGuestToken(GUEST_SECRET, {
        sid: `${guest1.id}-${'x'.repeat(32)}`, // 69 chars (> MAX_GUEST_SESSION_ID_LENGTH)
        nick: 'OversizedSid',
        av: '⚡',
        lng: 'en',
        v18: false,
        dec18: true,
        iat: now,
        exp: now + 3600_000,
      });
      const malformedSidToken = createSignedGuestToken(GUEST_SECRET, {
        sid: 'guest_non_uuid_12345',
        nick: 'MalformedSid',
        av: '⚡',
        lng: 'en',
        v18: false,
        dec18: true,
        iat: now,
        exp: now + 3600_000,
      });
      const paddedSidToken = createSignedGuestToken(GUEST_SECRET, {
        sid: ` ${guest1.id}`,
        nick: 'PaddedSid',
        av: '⚡',
        lng: 'en',
        v18: false,
        dec18: true,
        iat: now,
        exp: now + 3600_000,
      });
      const emptySidRes = validateGuestToken(emptySidToken);
      const oversizedSidRes = validateGuestToken(oversizedSidToken);
      const malformedSidRes = validateGuestToken(malformedSidToken);
      const paddedSidRes = validateGuestToken(paddedSidToken);
      const oversizedHttpRes = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${oversizedSidToken}` },
      });
      const malformedHttpRes = await fetch(`${baseUrl}/api/webrtc/calls/missed`, {
        headers: { Authorization: `Bearer ${malformedSidToken}` },
      });
      assert(
        !emptySidRes.valid &&
          !oversizedSidRes.valid &&
          !malformedSidRes.valid &&
          !paddedSidRes.valid &&
          oversizedHttpRes.status === 401 &&
          malformedHttpRes.status === 401,
        '29. Empty, oversized (>36 chars), padded, and malformed guest session IDs rejected cleanly'
      );

      // Case 30: Expired and revoked guest tokens remain rejected (validateGuestToken + Express 401)
      const boundaryExpiredToken = createSignedGuestToken(GUEST_SECRET, {
        sid: '55555555-5555-4555-8555-555555555555',
        nick: 'BoundaryExpired',
        av: '⏳',
        lng: 'en',
        v18: false,
        dec18: true,
        iat: now - 86_400_000,
        exp: now - 1,
      });
      const expiredCheck30 = validateGuestToken(boundaryExpiredToken);
      const revokedCheck30 = validateGuestToken(guestToRevoke.token);
      assert(
        !expiredCheck30.valid &&
          !revokedCheck30.valid &&
          expiredReq.status === 401 &&
          revokedReq.status === 401,
        '30. Expired and revoked guest tokens remain rejected in both validateGuestToken and Express'
      );

      // =========================================================================
      // SECTION 5: MISSED-CALL QUEUE INTEGRITY ACROSS TERMINAL CALL OUTCOMES (CASES 31–36)
      // =========================================================================
      console.log('\n--- Section 5: Missed-Call Queue Integrity Across Terminal Call Outcomes ---');

      // Case 31: Missed-call notice stays active (and is not re-marked seen) when a second call produces `busy`
      let storage31Writes = 0;
      const rawMap31 = new Map<string, string>();
      const trackedStorage31: MinimalStorageLike = {
        getItem: (k: string) => rawMap31.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage31Writes++;
          rawMap31.set(k, v);
        },
      };
      const h31 = createCallContextHarness(MEMBER_B, 'en', trackedStorage31);
      h31.handler.processMissedCalls([
        mkMissed('mc_busy_keep_1', 'Alice', 'audio'),
        mkMissed('mc_busy_keep_2', 'Charlie', 'video'),
      ]);
      const writesAfterMissed31 = storage31Writes;
      h31.handler.handleTerminalCallStatus({
        callId: 'other_busy_call_1',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
        mediaKind: 'audio',
        status: 'rejected',
        startedAt: now - 5_000,
        endedAt: now,
        outcome: 'busy',
      });
      const st31AfterBusy = h31.getState();
      assert(
        st31AfterBusy.currentNotice?.missedCallId === 'mc_busy_keep_1' &&
          st31AfterBusy.currentNotice?.message === 'Missed audio call from Alice.' &&
          st31AfterBusy.handlerState.missedState.activeNotice?.callId === 'mc_busy_keep_1' &&
          st31AfterBusy.pendingCount === 1 &&
          !hasSeenMissedCall(MEMBER_B, 'mc_busy_keep_2', trackedStorage31) &&
          storage31Writes === writesAfterMissed31 &&
          st31AfterBusy.handlerState.missedState.genericNoticeQueue?.length === 1 &&
          st31AfterBusy.handlerState.missedState.genericNoticeQueue?.[0]?.message === 'Charlie is busy now.',
        '31. Missed-call notice stays active without extra seen writes when another call ends as busy'
      );

      // Case 32: Missed-call notice stays active across declined, connected_elsewhere, cancelled, failed, and caller no_answer
      const h32 = createCallContextHarness(MEMBER_B, 'en');
      h32.handler.processMissedCalls([mkMissed('mc_outcomes_1', 'Alice', 'video')]);
      const terminalCases32: Array<{ callId: string; status: CallSessionData['status']; outcome: CallSessionData['outcome'] }> = [
        { callId: 't_declined', status: 'rejected', outcome: 'declined' },
        { callId: 't_elsewhere', status: 'rejected', outcome: 'connected_elsewhere' },
        { callId: 't_cancelled', status: 'ended', outcome: 'cancelled' },
        { callId: 't_failed', status: 'failed', outcome: 'failed' },
        { callId: 't_caller_no_ans', status: 'missed', outcome: 'no_answer' },
      ];
      for (const tc of terminalCases32) {
        h32.handler.handleTerminalCallStatus({
          callId: tc.callId,
          conversationId: CONV_AB,
          initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
          callee: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
          mediaKind: 'audio',
          status: tc.status,
          startedAt: now - 4_000,
          endedAt: now,
          outcome: tc.outcome,
        });
      }
      const st32 = h32.getState();
      assert(
        st32.currentNotice?.missedCallId === 'mc_outcomes_1' &&
          st32.currentNotice?.message === 'Missed video call from Alice.' &&
          st32.handlerState.missedState.activeNotice?.callId === 'mc_outcomes_1' &&
          st32.handlerState.missedState.genericNoticeQueue?.map((g) => g.callId).join(',') ===
            't_declined,t_elsewhere,t_cancelled,t_failed,t_caller_no_ans',
        '32. Active missed-call notice stays intact across declined, connected_elsewhere, cancelled, failed, and caller no_answer'
      );

      // Case 33: Dismissing active missed call advances remaining pending missed calls FIRST, then drains queued generic notices in order
      const h33 = createCallContextHarness(MEMBER_B, 'en');
      h33.handler.processMissedCalls([
        mkMissed('mc_pri_1', 'Alice', 'audio'),
        mkMissed('mc_pri_2', 'Charlie', 'video'),
      ]);
      h33.handler.handleTerminalCallStatus({
        callId: 'gen_pri_1',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
        mediaKind: 'audio',
        status: 'rejected',
        startedAt: now - 5_000,
        endedAt: now,
        outcome: 'connected_elsewhere',
      });
      h33.handler.handleTerminalCallStatus({
        callId: 'gen_pri_2',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
        mediaKind: 'audio',
        status: 'failed',
        startedAt: now - 3_000,
        endedAt: now,
        outcome: 'failed',
      });
      const step0 = h33.getState().currentNotice;
      h33.handler.clearNotice();
      const step1 = h33.getState().currentNotice;
      h33.handler.clearNotice();
      const step2 = h33.getState().currentNotice;
      h33.handler.clearNotice();
      const step3 = h33.getState().currentNotice;
      h33.handler.clearNotice();
      const step4 = h33.getState().currentNotice;
      assert(
        step0?.missedCallId === 'mc_pri_1' &&
          step1?.missedCallId === 'mc_pri_2' &&
          step2?.genericCallId === 'gen_pri_1' &&
          step2?.message === 'Charlie is connected to another call.' &&
          step3?.genericCallId === 'gen_pri_2' &&
          step3?.message === 'Connection failed' &&
          step4 === null &&
          hasSeenMissedCall(MEMBER_B, 'mc_pri_1', h33.storage) &&
          hasSeenMissedCall(MEMBER_B, 'mc_pri_2', h33.storage),
        '33. Dismissing missed calls advances remaining missed calls before draining queued generic notices in FIFO order'
      );

      // Case 34: Repeated terminal events for the same callId do not create duplicate generic notices (both queued & idle)
      const h34 = createCallContextHarness(MEMBER_B, 'en');
      h34.handler.processMissedCalls([mkMissed('mc_dup_guard_1', 'Alice', 'audio')]);
      const repeatedGenericCall: CallSessionData = {
        callId: 'dup_term_call_1',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
        mediaKind: 'audio',
        status: 'rejected',
        startedAt: now - 5_000,
        endedAt: now,
        outcome: 'declined',
      };
      // Repeated while missed call is active
      h34.handler.handleTerminalCallStatus(repeatedGenericCall);
      h34.handler.handleTerminalCallStatus({ ...repeatedGenericCall, outcome: 'busy' });
      const queuedGenericCount34 = h34.getState().handlerState.missedState.genericNoticeQueue?.length;
      // Dismiss missed call -> shows dup_term_call_1 once
      h34.handler.clearNotice();
      const shownOnce34 = h34.getState().currentNotice;
      // Dismiss generic notice -> clears to null
      h34.handler.clearNotice();
      // Replay same callId while idle -> must not re-create notice
      h34.handler.handleTerminalCallStatus(repeatedGenericCall);
      const afterReplayIdle34 = h34.getState().currentNotice;
      // Fresh idle callId repeated twice -> emits only once in noticeHistory
      const freshIdleCall: CallSessionData = { ...repeatedGenericCall, callId: 'dup_term_idle_2', outcome: 'cancelled', status: 'ended' };
      h34.handler.handleTerminalCallStatus(freshIdleCall);
      const historyCountBeforeDup = h34.getState().noticeHistory.filter((n) => n?.genericCallId === 'dup_term_idle_2').length;
      h34.handler.handleTerminalCallStatus(freshIdleCall);
      const historyCountAfterDup = h34.getState().noticeHistory.filter((n) => n?.genericCallId === 'dup_term_idle_2').length;
      assert(
        queuedGenericCount34 === 1 &&
          shownOnce34?.genericCallId === 'dup_term_call_1' &&
          afterReplayIdle34 === null &&
          historyCountBeforeDup === 1 &&
          historyCountAfterDup === 1,
        '34. Duplicate terminal events for the same callId never create duplicate generic notices (queued or idle)'
      );

      // Case 35: Dismissing an unrelated registration/restriction warning does not consume or mark seen queued missed calls
      const h35 = createCallContextHarness(MEMBER_B, 'en');
      h35.handler.setNotice({
        message: 'Video calling and camera features are available for registered members only.',
        requiresRegistration: true,
      });
      h35.handler.processMissedCalls([
        mkMissed('mc_reg_safe_1', 'Alice', 'audio'),
        mkMissed('mc_reg_safe_2', 'Charlie', 'video'),
      ]);
      const beforeRegDismiss35 = h35.getState();
      h35.handler.clearNotice();
      const afterRegDismiss35 = h35.getState();
      assert(
        beforeRegDismiss35.currentNotice?.requiresRegistration === true &&
          beforeRegDismiss35.pendingCount === 2 &&
          afterRegDismiss35.currentNotice === null &&
          afterRegDismiss35.pendingCount === 2 &&
          !hasSeenMissedCall(MEMBER_B, 'mc_reg_safe_1', h35.storage) &&
          !hasSeenMissedCall(MEMBER_B, 'mc_reg_safe_2', h35.storage),
        '35. Dismissing unrelated requiresRegistration warning leaves pending missed calls intact and unseen'
      );

      // Case 36: End-to-end WebRTCService event pipeline preserves missed-call queue across concurrent call outcomes (EN & BN)
      const h36 = createCallContextHarness(MEMBER_B, 'bn');
      // 1. Incoming missed call mc_e2e_1 via call_timeout
      h36.svc.handleIncomingEvent(
        'incoming_call',
        {
          callId: 'mc_e2e_1',
          conversationId: CONV_AB,
          initiator: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
          callee: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
          mediaKind: 'audio',
          status: 'ringing',
          startedAt: Date.now() - 5000,
        },
        MEMBER_B
      );
      h36.svc.handleIncomingEvent('call_timeout', { callId: 'mc_e2e_1', outcome: 'no_answer' }, MEMBER_B);
      // 2. Hydration brings mc_e2e_2
      h36.handler.processMissedCalls([mkMissed('mc_e2e_2', 'Charlie', 'video')]);
      // 3. Another active outgoing call (Bob -> Charlie) ends with call_rejected / busy through WebRTCService SSE
      (h36.svc as any).currentCall = {
        callId: 'e2e_out_busy_1',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
        mediaKind: 'audio',
        status: 'ringing',
        startedAt: Date.now() - 2000,
      };
      (h36.svc as any).handleIncomingEvent(
        'call_rejected',
        { callId: 'e2e_out_busy_1', outcome: 'busy', reason: 'Busy' },
        MEMBER_B
      );
      const e2eMid = h36.getState();
      h36.handler.clearNotice();
      const e2eSecondMissed = h36.getState().currentNotice;
      h36.handler.clearNotice();
      const e2eQueuedBusy = h36.getState().currentNotice;
      h36.handler.clearNotice();
      const e2eCleared = h36.getState().currentNotice;
      assert(
        e2eMid.currentNotice?.missedCallId === 'mc_e2e_1' &&
          e2eMid.currentNotice?.message.includes('Alice') &&
          e2eMid.pendingCount === 1 &&
          e2eSecondMissed?.missedCallId === 'mc_e2e_2' &&
          e2eSecondMissed?.message.includes('Charlie') &&
          e2eQueuedBusy?.genericCallId === 'e2e_out_busy_1' &&
          e2eQueuedBusy?.message === 'Charlie এখন ব্যস্ত আছেন।' &&
          e2eCleared === null,
        '36. End-to-end WebRTCService pipeline preserves missed-call queue across terminal outcomes in EN & BN'
      );

      // =========================================================================
      // SECTION 6: ACTIVE MISSED-CALL PRESERVATION ACROSS UNRELATED WARNINGS (CASES 37–42)
      // =========================================================================
      console.log('\n--- Section 6: Preserving Active Missed Calls During Unrelated Warnings ---');

      // Case 37: Active missed call -> requiresRegistration warning -> dismiss warning -> original missed call restored without duplicate seen write
      let storage37Writes = 0;
      const rawMap37 = new Map<string, string>();
      const trackedStorage37: MinimalStorageLike = {
        getItem: (k: string) => rawMap37.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage37Writes++;
          rawMap37.set(k, v);
        },
      };
      const h37 = createCallContextHarness(MEMBER_B, 'en', trackedStorage37);
      h37.handler.processMissedCalls([mkMissed('mc_warn_restore_1', 'Alice', 'audio')]);
      const writesBeforeWarning37 = storage37Writes;
      h37.handler.setNotice({
        message: 'Video calling and camera features are available for registered members only.',
        requiresRegistration: true,
      });
      const duringWarn37 = h37.getState();
      h37.handler.clearNotice();
      const afterDismissWarn37 = h37.getState();
      h37.handler.clearNotice();
      const afterDismissRestored37 = h37.getState();
      assert(
        duringWarn37.currentNotice?.requiresRegistration === true &&
          duringWarn37.currentNotice?.missedCallId === undefined &&
          afterDismissWarn37.currentNotice?.missedCallId === 'mc_warn_restore_1' &&
          afterDismissRestored37.currentNotice === null &&
          afterDismissWarn37.currentNotice?.message === 'Missed audio call from Alice.' &&
          storage37Writes === writesBeforeWarning37 &&
          hasSeenMissedCall(MEMBER_B, 'mc_warn_restore_1', trackedStorage37),
        '37. Active missed call is preserved during requiresRegistration warning and restored on dismissal without extra seen writes'
      );

      // Case 38: Active missed call + 2nd pending missed call -> unrelated warning -> dismiss restores 1st then advances 2nd in FIFO
      const h38 = createCallContextHarness(MEMBER_B, 'en');
      h38.handler.processMissedCalls([
        mkMissed('mc_fifo_w1', 'Alice', 'audio'),
        mkMissed('mc_fifo_w2', 'Charlie', 'video'),
      ]);
      h38.handler.setNotice({
        message: 'A call is already active or in progress.',
        requiresRegistration: false,
      });
      const duringWarn38 = h38.getState();
      const mc2UnseenDuringWarn38 = !hasSeenMissedCall(MEMBER_B, 'mc_fifo_w2', h38.storage);
      h38.handler.clearNotice();
      const restored38 = h38.getState();
      const mc2StillUnseenAfterWarnDismiss38 = !hasSeenMissedCall(MEMBER_B, 'mc_fifo_w2', h38.storage);
      h38.handler.clearNotice();
      const advanced38 = h38.getState();
      h38.handler.clearNotice();
      const cleared38 = h38.getState().currentNotice;
      assert(
        duringWarn38.pendingCount === 1 &&
          mc2UnseenDuringWarn38 &&
          mc2StillUnseenAfterWarnDismiss38 &&
          restored38.currentNotice?.missedCallId === 'mc_fifo_w1' &&
          restored38.pendingCount === 1 &&
          advanced38.currentNotice?.missedCallId === 'mc_fifo_w2' &&
          advanced38.currentNotice?.message === 'Missed video call from Charlie.' &&
          hasSeenMissedCall(MEMBER_B, 'mc_fifo_w2', h38.storage) &&
          cleared38 === null,
        '38. Active missed call + pending missed call restore and advance in strict FIFO order across warning dismissal'
      );

      // Case 39: New missed call arriving while warning is visible is appended safely without duplicating preserved active call
      const h39 = createCallContextHarness(MEMBER_B, 'en');
      h39.handler.processMissedCalls([mkMissed('mc_mid_w1', 'Alice', 'audio')]);
      h39.handler.setNotice({
        message: 'Video calling and camera features are available for registered members only.',
        requiresRegistration: true,
      });
      // Re-deliver mc_mid_w1 (must be ignored) alongside new mc_mid_w2 while warning is visible
      h39.handler.processMissedCalls([
        mkMissed('mc_mid_w1', 'Alice', 'audio'),
        mkMissed('mc_mid_w2', 'Charlie', 'video'),
      ]);
      // Deliver mc_mid_w3 via terminal status while warning is still visible
      h39.handler.handleTerminalCallStatus({
        ...mkMissed('mc_mid_w3', 'Dana', 'audio'),
        status: 'missed',
        outcome: 'no_answer',
      });
      const midWarn39 = h39.getState();
      const unseenMid2DuringWarn = !hasSeenMissedCall(MEMBER_B, 'mc_mid_w2', h39.storage);
      const unseenMid3DuringWarn = !hasSeenMissedCall(MEMBER_B, 'mc_mid_w3', h39.storage);
      h39.handler.clearNotice();
      const step39_1 = h39.getState().currentNotice;
      h39.handler.clearNotice();
      const step39_2 = h39.getState().currentNotice;
      h39.handler.clearNotice();
      const step39_3 = h39.getState().currentNotice;
      h39.handler.clearNotice();
      const step39_end = h39.getState().currentNotice;
      assert(
        midWarn39.currentNotice?.requiresRegistration === true &&
          midWarn39.pendingCount === 2 &&
          midWarn39.handlerState.missedState.pendingQueue.map((x) => x.callId).join(',') ===
            'mc_mid_w2,mc_mid_w3' &&
          unseenMid2DuringWarn &&
          unseenMid3DuringWarn &&
          step39_1?.missedCallId === 'mc_mid_w1' &&
          step39_2?.missedCallId === 'mc_mid_w2' &&
          step39_3?.missedCallId === 'mc_mid_w3' &&
          hasSeenMissedCall(MEMBER_B, 'mc_mid_w2', h39.storage) &&
          hasSeenMissedCall(MEMBER_B, 'mc_mid_w3', h39.storage) &&
          step39_end === null,
        '39. Missed calls arriving during warning append cleanly without replacing or duplicating preserved missed call'
      );

      // Case 40: Repeated unrelated warning updates do not lose or duplicate the preserved missed call
      const h40 = createCallContextHarness(MEMBER_B, 'en');
      h40.handler.processMissedCalls([mkMissed('mc_rep_w1', 'Alice', 'video')]);
      h40.handler.setNotice({ message: 'Warning 1', requiresRegistration: true });
      h40.handler.setNotice({ message: 'Warning 2', requiresRegistration: false });
      h40.handler.setNotice({ message: 'Warning 3', requiresRegistration: true });
      const duringRep40 = h40.getState();
      h40.handler.clearNotice();
      const restoredRep40 = h40.getState();
      h40.handler.clearNotice();
      const emptyRep40 = h40.getState().currentNotice;
      const mcRepSurfacedCount = h40.getState().noticeHistory.filter((n) => n?.missedCallId === 'mc_rep_w1').length;
      assert(
        duringRep40.currentNotice?.message === 'Warning 3' &&
          restoredRep40.currentNotice?.missedCallId === 'mc_rep_w1' &&
          restoredRep40.currentNotice?.message === 'Missed video call from Alice.' &&
          emptyRep40 === null &&
          mcRepSurfacedCount === 2,
        '40. Repeated warning updates preserve the interrupted missed call without losing or duplicating queued items'
      );

      // Case 41: Generic terminal outcomes arriving while warning + preserved missed call exist still wait behind ALL missed calls
      const h41 = createCallContextHarness(MEMBER_B, 'en');
      h41.handler.processMissedCalls([
        mkMissed('mc_gen_w1', 'Alice', 'audio'),
        mkMissed('mc_gen_w2', 'Charlie', 'video'),
      ]);
      h41.handler.setNotice({ message: 'Audio calling is disabled.', requiresRegistration: false });
      h41.handler.handleTerminalCallStatus({
        callId: 'gen_during_warn_1',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_C, nickname: 'Charlie', avatar: '🧔' },
        mediaKind: 'audio',
        status: 'rejected',
        startedAt: now - 4_000,
        endedAt: now,
        outcome: 'busy',
      });
      h41.handler.handleTerminalCallStatus({
        callId: 'gen_during_warn_2',
        conversationId: CONV_AB,
        initiator: { id: MEMBER_B, nickname: 'Bob', avatar: '👨' },
        callee: { id: MEMBER_A, nickname: 'Alice', avatar: '👩' },
        mediaKind: 'audio',
        status: 'rejected',
        startedAt: now - 2_000,
        endedAt: now,
        outcome: 'connected_elsewhere',
      });
      const warnStillTop41 = h41.getState().currentNotice?.message;
      h41.handler.clearNotice();
      const step41_m1 = h41.getState().currentNotice;
      h41.handler.clearNotice();
      const step41_m2 = h41.getState().currentNotice;
      h41.handler.clearNotice();
      const step41_g1 = h41.getState().currentNotice;
      h41.handler.clearNotice();
      const step41_g2 = h41.getState().currentNotice;
      h41.handler.clearNotice();
      const step41_end = h41.getState().currentNotice;
      assert(
        warnStillTop41 === 'Audio calling is disabled.' &&
          step41_m1?.missedCallId === 'mc_gen_w1' &&
          step41_m2?.missedCallId === 'mc_gen_w2' &&
          step41_g1?.genericCallId === 'gen_during_warn_1' &&
          step41_g1?.message === 'Charlie is busy now.' &&
          step41_g2?.genericCallId === 'gen_during_warn_2' &&
          step41_g2?.message === 'Alice is connected to another call.' &&
          step41_end === null,
        '41. Generic terminal outcomes wait behind restored and pending missed calls when interrupted by warnings'
      );

      // Case 42: Bangla (bn) & English (en) messages remain accurate on warning dismissal restoration & subsequent advancement
      const h42 = createCallContextHarness(MEMBER_B, 'bn');
      h42.handler.processMissedCalls([
        mkMissed('mc_bn_w1', 'Alice', 'audio'),
        mkMissed('mc_bn_w2', 'Charlie', 'video'),
      ]);
      h42.handler.setNotice({
        message: 'গেস্ট হিসেবে শুধুমাত্র অডিও কল করা যায়।',
        requiresRegistration: true,
      });
      h42.handler.clearNotice();
      const restoredBn42 = h42.getState().currentNotice;
      h42.handler.clearNotice();
      const advancedBn42 = h42.getState().currentNotice;
      assert(
        restoredBn42?.missedCallId === 'mc_bn_w1' &&
          restoredBn42?.message === 'Alice-এর অডিও কলটি মিস করেছেন।' &&
          advancedBn42?.missedCallId === 'mc_bn_w2' &&
          advancedBn42?.message === 'Charlie-এর ভিডিও কলটি মিস করেছেন।',
        '42. Bengali missed-call messages remain intact across warning restoration and FIFO advancement'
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
