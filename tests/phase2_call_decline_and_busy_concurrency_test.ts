/**
 * ChatLustora — Phase 2: WhatsApp-Style Call Decline, Busy Feedback & Active Call Detection Test Suite
 *
 * Covers:
 * Part F.11 Call Outcome Tests:
 *  1. User B declines; User A sees "User B is busy now" (outcome: declined).
 *  2. User B is already connected elsewhere; User A sees "User B is connected to another call" (outcome: connected_elsewhere).
 *  3. User B accepts; normal calling flow proceeds (status: connecting -> active, outcome: accepted).
 *  4. No-answer timeout displays "No answer" (outcome: no_answer).
 *  5. Caller cancellation displays "Call cancelled" (outcome: cancelled).
 *  6. Genuine network failure displays "Connection failed" and does NOT report a false busy message.
 *  7. Unauthorized user cannot decline another user's call (fails with 403 UNAUTHORIZED_PARTICIPANT).
 *  8. Unauthorized user cannot cancel another user's call (fails with 403 UNAUTHORIZED_PARTICIPANT).
 *  9. Duplicate decline events are safely ignored and idempotent.
 * 10. Both participants receive consistent terminal status across isolates.
 *
 * Part F.12 Concurrency & Active Call Detection Tests:
 *  1. User B connected to User C by audio; User A calls B -> rejected with CALLEE_CONNECTED_ELSEWHERE.
 *  2. User B connected to User C by video; User A calls B -> rejected with CALLEE_CONNECTED_ELSEWHERE.
 *  3. Two callers attempt to call User B simultaneously; second caller is rejected with 409.
 *  4. Two callers attempt to reserve User B at nearly the same time; atomic constraint prevents dual reservation.
 *  5. User B's existing active call with User C remains unaffected and uninterrupted.
 *  6. Reservation is released after call termination.
 *  7. Expired calls do not produce false busy responses (reaped by reapStaleCalls).
 *  8. Disconnected participants do not remain permanently reserved.
 *  9. Concurrent accept and decline events resolve safely (accepted call cannot be overwritten by late decline).
 * 10. Guest and registered members follow the same active-call protection.
 */

import * as fs from 'fs';
import * as path from 'path';
import worker from '../src/worker';
import { createGuestSession } from '../src/server/guestSessionManager';
import { webrtcService, WebRTCService, CALL_RING_TIMEOUT_MS } from '../src/services/webrtcService';
import {
  CALL_CONNECTING_STALE_TTL_MS,
  createDurableCallSession,
  acceptDurableCall,
  rejectDurableCall,
  endDurableCall,
  postDurableCallSignal,
  reapStaleCalls,
  getDurableCallById,
  getMissedCallsForUserDurable,
} from '../src/lib/callRegistry';
import {
  formatCallOutcomeMessage,
  formatMissedCallForCalleeMessage,
  mapCallServerErrorMessage,
} from '../src/lib/callingPreferences';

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

// User IDs
const USER_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const USER_C = 'cccccccc-3333-4333-8333-cccccccccccc';
const USER_D = 'dddddddd-4444-4444-8444-dddddddddddd';
const USER_EVE = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';

const CONV_AB = '11111111-aaaa-4aaa-8aaa-111111111111';
const CONV_BC = '22222222-bbbb-4bbb-8bbb-222222222222';
const CONV_DB = '33333333-cccc-4ccc-8ccc-333333333333';

const GUEST_SECRET = 'test_secret_32bytes_hex_1234567890ab';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;

const MOCK_URL = 'https://mock-concurrency.supabase.co';
const MOCK_KEY = 'mock_key_concurrency_secret';

// In-memory tables for simulation
let CALL_SESSIONS_TABLE: any[] = [];
let RESERVATIONS_TABLE: any[] = [];
let WEBRTC_SIGNALS_TABLE: any[] = [];
let CUSTOM_CONV_PARTS: any[] = [];
let CUSTOM_GUEST_SESSIONS: any[] = [];
let MANUAL_RESERVATION_POST_COUNT = 0;
let MANUAL_RESERVATION_DELETE_COUNT = 0;
const REALTIME_EVENTS: Array<{ topic: string; event: string; payload: any }> = [];

function setupFetchMock() {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const bodyData = init?.body ? JSON.parse(String(init.body)) : null;

    // Realtime Broadcast endpoint (supports v2.97 httpSend /:topic/events/:event and legacy /broadcast)
    if (urlStr.includes('/api/v1/broadcast') || urlStr.includes('/realtime/v1/api/broadcast')) {
      const u = new URL(urlStr);
      const httpSendMatch = u.pathname.match(/^\/realtime\/v1\/api\/broadcast\/([^/]+)\/events\/([^/]+)$/);
      if (httpSendMatch) {
        REALTIME_EVENTS.push({
          topic: decodeURIComponent(httpSendMatch[1]),
          event: decodeURIComponent(httpSendMatch[2]),
          payload: bodyData,
        });
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const messages = Array.isArray(bodyData?.messages) ? bodyData.messages : [bodyData];
      for (const m of messages) {
        REALTIME_EVENTS.push({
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

    // Profiles table
    if (urlStr.includes('/rest/v1/profiles')) {
      const u = new URL(urlStr);
      const idFilter = u.searchParams.get('id');
      const profiles = [
        { id: USER_A, nickname: 'Alice', avatar_url: '👩', audio_call_enabled: true, video_call_enabled: true },
        { id: USER_B, nickname: 'Bob', avatar_url: '👨', audio_call_enabled: true, video_call_enabled: true },
        { id: USER_C, nickname: 'Charlie', avatar_url: '🧔', audio_call_enabled: true, video_call_enabled: true },
        { id: USER_D, nickname: 'Dana', avatar_url: '👧', audio_call_enabled: true, video_call_enabled: true },
        { id: USER_EVE, nickname: 'Eve', avatar_url: '🦹', audio_call_enabled: true, video_call_enabled: true },
      ];
      let res = profiles;
      if (idFilter && idFilter.startsWith('eq.')) {
        res = profiles.filter((p) => p.id === idFilter.slice(3));
      } else if (idFilter && idFilter.startsWith('in.(')) {
        const inIds = idFilter.slice(4, -1).split(',');
        res = profiles.filter((p) => inIds.includes(p.id));
      }
      return new Response(JSON.stringify(res), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Guest sessions table
    if (urlStr.includes('/rest/v1/guest_sessions')) {
      const u = new URL(urlStr);
      const idFilter = u.searchParams.get('id');
      const hashFilter = u.searchParams.get('session_token_hash');
      if (hashFilter && hashFilter.startsWith('eq.')) {
        const hashVal = hashFilter.slice(3);
        const matched = CUSTOM_GUEST_SESSIONS.filter((g) => g.session_token_hash === hashVal);
        return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (idFilter && idFilter.startsWith('eq.')) {
        const gid = idFilter.slice(3);
        const matched = CUSTOM_GUEST_SESSIONS.filter((g) => g.id === gid);
        if (matched.length > 0) {
          return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      const guestId = idFilter?.startsWith('eq.')
        ? idFilter.slice(3)
        : idFilter?.startsWith('in.(')
        ? idFilter.slice(4, -1).split(',')[0]
        : 'guest-session';
      return new Response(
        JSON.stringify([
          {
            id: guestId,
            nickname: 'GuestCaller',
            avatar: '⚡',
            is_revoked: false,
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Conversation participants
    if (urlStr.includes('/rest/v1/conversation_participants')) {
      const u = new URL(urlStr);
      const convId = u.searchParams.get('conversation_id')?.replace('eq.', '');
      const parts = [
        { conversation_id: CONV_AB, user_id: USER_A, guest_id: null },
        { conversation_id: CONV_AB, user_id: USER_B, guest_id: null },
        { conversation_id: CONV_BC, user_id: USER_B, guest_id: null },
        { conversation_id: CONV_BC, user_id: USER_C, guest_id: null },
        { conversation_id: CONV_DB, user_id: USER_D, guest_id: null },
        { conversation_id: CONV_DB, user_id: USER_B, guest_id: null },
        ...CUSTOM_CONV_PARTS,
      ];
      const matched = convId ? parts.filter((p) => p.conversation_id === convId) : parts;
      return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Call active reservations table
    if (urlStr.includes('/rest/v1/call_active_reservations')) {
      const u = new URL(urlStr);
      if (method === 'GET') {
        const partFilter = u.searchParams.get('participant_id');
        let matched = RESERVATIONS_TABLE;
        if (partFilter && partFilter.startsWith('in.(')) {
          const ids = partFilter.slice(4, -1).split(',');
          matched = matched.filter((r) => ids.includes(r.participant_id));
        }
        return new Response(JSON.stringify(matched), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST') {
        MANUAL_RESERVATION_POST_COUNT++;
        // Enforce primary key constraint on participant_id
        if (RESERVATIONS_TABLE.some((r) => r.participant_id === bodyData.participant_id)) {
          return new Response(
            JSON.stringify({
              code: '23505',
              message: 'duplicate key value violates unique constraint "call_active_reservations_pkey"',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        RESERVATIONS_TABLE.push(bodyData);
        return new Response(JSON.stringify([bodyData]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'DELETE') {
        MANUAL_RESERVATION_DELETE_COUNT++;
        const callIdFilter = u.searchParams.get('call_id');
        if (callIdFilter && callIdFilter.startsWith('eq.')) {
          const cid = callIdFilter.slice(3);
          RESERVATIONS_TABLE = RESERVATIONS_TABLE.filter((r) => r.call_id !== cid);
        } else if (callIdFilter && callIdFilter.startsWith('in.(')) {
          const cids = callIdFilter.slice(4, -1).split(',');
          RESERVATIONS_TABLE = RESERVATIONS_TABLE.filter((r) => !cids.includes(r.call_id));
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }

    // WebRTC signals table
    if (urlStr.includes('/rest/v1/webrtc_signals')) {
      const u = new URL(urlStr);
      if (method === 'POST') {
        const targetCall = CALL_SESSIONS_TABLE.find((c) => c.id === bodyData.call_id);
        if (
          targetCall &&
          (targetCall.status !== 'active' ||
            ['ended', 'rejected', 'missed', 'timed_out', 'failed', 'cancelled', 'declined'].includes(
              String(targetCall.signaling_state || '').toLowerCase()
            ))
        ) {
          return new Response(
            JSON.stringify({
              code: '23514',
              message: 'Cannot add signaling data to a terminal call',
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        WEBRTC_SIGNALS_TABLE.push(bodyData);
        return new Response(JSON.stringify([bodyData]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'GET') {
        const callEq = u.searchParams.get('call_id');
        const recvEq = u.searchParams.get('receiver_id');
        const createdGt = u.searchParams.get('created_at');
        const createdGtMs = createdGt && createdGt.startsWith('gt.') ? new Date(createdGt.slice(3)).getTime() : null;
        let rows = [...WEBRTC_SIGNALS_TABLE];
        if (callEq && callEq.startsWith('eq.')) {
          rows = rows.filter((s) => s.call_id === callEq.slice(3));
        } else if (callEq && callEq.startsWith('in.(')) {
          const cids = callEq.slice(4, -1).split(',');
          rows = rows.filter((s) => cids.includes(s.call_id));
        }
        if (recvEq && recvEq.startsWith('eq.')) rows = rows.filter((s) => s.receiver_id === recvEq.slice(3));
        if (createdGtMs !== null) rows = rows.filter((s) => new Date(s.created_at).getTime() > createdGtMs);
        return new Response(JSON.stringify(rows), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    // Call sessions table
    if (urlStr.includes('/rest/v1/call_sessions')) {
      const u = new URL(urlStr);
      const idFilter = u.searchParams.get('id');
      const statusFilter = u.searchParams.get('status');
      const calleeFilter = u.searchParams.get('callee_id');
      const sigStateFilter = u.searchParams.get('signaling_state');
      const startedAtParam = u.searchParams.get('started_at');
      const endedAtParam = u.searchParams.get('ended_at');
      const orFilter = u.searchParams.get('or');

      const matchCallRow = (row: any): boolean => {
        if (idFilter) {
          if (idFilter.startsWith('eq.') && row.id !== idFilter.slice(3)) return false;
          if (idFilter.startsWith('in.(')) {
            const ids = idFilter.slice(4, -1).split(',');
            if (!ids.includes(row.id)) return false;
          }
        }
        if (statusFilter && statusFilter.startsWith('eq.') && row.status !== statusFilter.slice(3)) return false;
        if (calleeFilter && calleeFilter.startsWith('eq.') && row.callee_id !== calleeFilter.slice(3)) return false;
        if (sigStateFilter && sigStateFilter.startsWith('in.(')) {
          const allowedStates = sigStateFilter.slice(4, -1).split(',');
          if (!allowedStates.includes(row.signaling_state)) return false;
        } else if (sigStateFilter && sigStateFilter.startsWith('eq.') && row.signaling_state !== sigStateFilter.slice(3)) {
          return false;
        }
        if (startedAtParam) {
          const rowStartMs = new Date(row.started_at).getTime();
          if (startedAtParam.startsWith('lte.') && rowStartMs > new Date(startedAtParam.slice(4)).getTime()) return false;
          if (startedAtParam.startsWith('gt.') && rowStartMs <= new Date(startedAtParam.slice(3)).getTime()) return false;
        }
        if (endedAtParam && endedAtParam.startsWith('gt.')) {
          const rowEndMs = row.ended_at ? new Date(row.ended_at).getTime() : 0;
          if (rowEndMs <= new Date(endedAtParam.slice(3)).getTime()) return false;
        }
        if (orFilter) {
          const cleanOr = decodeURIComponent(orFilter);
          if (cleanOr.includes('signaling_state.eq.missed') && cleanOr.includes('outcome.eq.no_answer')) {
            if (row.signaling_state !== 'missed' && row.outcome !== 'no_answer') return false;
          } else if (!cleanOr.includes(row.initiator_id) && !cleanOr.includes(row.callee_id)) {
            return false;
          }
        }
        return true;
      };

      if (method === 'GET') {
        let rows = CALL_SESSIONS_TABLE.filter(matchCallRow);
        const orderParam = u.searchParams.get('order');
        if (orderParam === 'ended_at.desc') {
          rows = rows.sort((a, b) => new Date(b.ended_at || 0).getTime() - new Date(a.ended_at || 0).getTime());
        } else if (orderParam === 'started_at.desc') {
          rows = rows.sort((a, b) => new Date(b.started_at || 0).getTime() - new Date(a.started_at || 0).getTime());
        }
        const limitParam = u.searchParams.get('limit');
        if (limitParam) rows = rows.slice(0, Number(limitParam));
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'POST') {
        // Enforce partial unique indexes + atomic trigger reservation PK
        if (
          bodyData.status === 'active' &&
          CALL_SESSIONS_TABLE.some((c) => c.status === 'active' && c.callee_id === bodyData.callee_id)
        ) {
          return new Response(
            JSON.stringify({
              code: '23505',
              message: 'duplicate key value violates unique constraint "uq_call_sessions_active_callee"',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (
          bodyData.status === 'active' &&
          CALL_SESSIONS_TABLE.some((c) => c.status === 'active' && c.initiator_id === bodyData.initiator_id)
        ) {
          return new Response(
            JSON.stringify({
              code: '23505',
              message: 'duplicate key value violates unique constraint "uq_call_sessions_active_initiator"',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (
          bodyData.status === 'active' &&
          RESERVATIONS_TABLE.some(
            (r) => r.participant_id === bodyData.initiator_id || r.participant_id === bodyData.callee_id
          )
        ) {
          const conflictingPart = RESERVATIONS_TABLE.find(
            (r) => r.participant_id === bodyData.initiator_id || r.participant_id === bodyData.callee_id
          )?.participant_id;
          return new Response(
            JSON.stringify({
              code: '23505',
              message: `duplicate key value violates unique constraint "call_active_reservations_pkey" Key (participant_id)=(${conflictingPart}) already exists.`,
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          );
        }
        const newRow = { ...bodyData, started_at: bodyData.started_at || new Date().toISOString() };
        CALL_SESSIONS_TABLE.push(newRow);
        // Simulate atomic trigger fn_sync_call_active_reservation_insert
        if (newRow.status === 'active') {
          RESERVATIONS_TABLE.push(
            { participant_id: newRow.initiator_id, call_id: newRow.id, role: 'initiator' },
            { participant_id: newRow.callee_id, call_id: newRow.id, role: 'callee' }
          );
        }
        return new Response(JSON.stringify([newRow]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'PATCH') {
        const updated: any[] = [];
        for (let i = 0; i < CALL_SESSIONS_TABLE.length; i++) {
          const row = CALL_SESSIONS_TABLE[i];
          if (!matchCallRow(row)) continue;

          CALL_SESSIONS_TABLE[i] = { ...row, ...bodyData };
          updated.push(CALL_SESSIONS_TABLE[i]);

          // Simulate trigger cleanup if transitioned to ended/rejected/missed
          if (bodyData.status && bodyData.status !== 'active') {
            RESERVATIONS_TABLE = RESERVATIONS_TABLE.filter((r) => r.call_id !== row.id);
          }
        }
        return new Response(JSON.stringify(updated), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }

    // Auth user lookup
    if (urlStr.includes('/auth/v1/user')) {
      const authH = init?.headers ? (init.headers as any)['Authorization'] || (init.headers as any)['authorization'] : null;
      let matchedUserId = USER_A;
      if (authH?.includes(USER_B)) matchedUserId = USER_B;
      else if (authH?.includes(USER_C)) matchedUserId = USER_C;
      else if (authH?.includes(USER_D)) matchedUserId = USER_D;
      else if (authH?.includes(USER_EVE)) matchedUserId = USER_EVE;
      return new Response(JSON.stringify({ id: matchedUserId }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response('Not found', { status: 404 });
  };
}

async function runTests() {
  console.log('=== Starting Phase 2: Call Decline, Busy Feedback & Concurrency Test Suite ===\n');

  setupFetchMock();
  const dbEnv = { supabaseUrl: MOCK_URL, supabaseServiceKey: MOCK_KEY };

  // ===========================================================================
  // Part F.11 — Call Outcome Tests
  // ===========================================================================
  console.log('--- PART F.11: CALL OUTCOME TESTS ---');

  // Test 1: User B declines; User A sees busy now (outcome: declined)
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const call1Res = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  assert(call1Res.ok && call1Res.data?.status === 'ringing', '1a. Call 1 initiated with status ringing');

  const declineRes = await rejectDurableCall(dbEnv, call1Res.data!.callId, USER_B, 'Call declined');
  assert(
    declineRes.ok && declineRes.data?.status === 'rejected' && declineRes.data?.outcome === 'declined',
    '1b. Recipient User B declines call -> status is rejected and outcome is declined'
  );
  const callerDeclineMsg = formatCallOutcomeMessage(declineRes.data!.outcome!, 'Bob', 'en');
  assert(
    callerDeclineMsg === 'Bob is busy now.',
    '1c. Caller-facing message for declined call is "Bob is busy now."'
  );
  const callerDeclineMsgBn = formatCallOutcomeMessage(declineRes.data!.outcome!, 'Bob', 'bn');
  assert(
    callerDeclineMsgBn === 'Bob এখন ব্যস্ত আছেন।',
    '1d. Caller-facing Bengali message shows "Bob এখন ব্যস্ত আছেন।"'
  );

  // Test 2: User B is already connected elsewhere; User A sees connected to another call
  CALL_SESSIONS_TABLE = [
    {
      id: 'active_call_bc_001',
      conversation_id: CONV_BC,
      initiator_id: USER_B,
      callee_id: USER_C,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'active',
      started_at: new Date().toISOString(),
    },
  ];
  RESERVATIONS_TABLE = [
    { participant_id: USER_B, call_id: 'active_call_bc_001', role: 'initiator' },
    { participant_id: USER_C, call_id: 'active_call_bc_001', role: 'callee' },
  ];

  const callToConnectedB = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  assert(
    !callToConnectedB.ok &&
      callToConnectedB.status === 409 &&
      callToConnectedB.code === 'CALLEE_CONNECTED_ELSEWHERE',
    '2a. Calling user connected to another call returns 409 with code CALLEE_CONNECTED_ELSEWHERE'
  );
  assert(
    callToConnectedB.error === 'Bob is connected to another call.',
    '2b. Caller sees "Bob is connected to another call."'
  );
  const connectedMsgBn = mapCallServerErrorMessage('CALLEE_CONNECTED_ELSEWHERE', undefined, 'bn', 'Bob');
  assert(
    connectedMsgBn === 'Bob অন্য একটি কলে যুক্ত আছেন।',
    '2c. Bengali translation shows "Bob অন্য একটি কলে যুক্ত আছেন।"'
  );

  // Test 3: User B accepts; normal calling flow proceeds (connecting -> accepted)
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const call3Res = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  const acceptRes = await acceptDurableCall(dbEnv, call3Res.data!.callId, USER_B);
  assert(
    acceptRes.ok && acceptRes.data?.status === 'connecting' && acceptRes.data?.outcome === 'accepted',
    '3. User B accepts call -> transitions to connecting with outcome accepted'
  );

  // Test 4: No-answer timeout displays "No answer"
  CALL_SESSIONS_TABLE = [
    {
      id: 'expired_ring_call_001',
      conversation_id: CONV_AB,
      initiator_id: USER_A,
      callee_id: USER_B,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'ringing',
      started_at: new Date(Date.now() - 50_000).toISOString(), // 50s ago (>45s)
    },
  ];
  const timedOutList = await reapStaleCalls(dbEnv, [USER_A, USER_B], Date.now());
  assert(
    timedOutList.length === 1 && timedOutList[0].status === 'missed' && timedOutList[0].outcome === 'no_answer',
    '4a. Expired ringing call reaped to status missed with outcome no_answer'
  );
  assert(
    formatCallOutcomeMessage('no_answer', 'Bob', 'en') === 'No answer',
    '4b. Formatted outcome for no_answer is "No answer"'
  );

  // Test 5: Caller cancellation displays "Call cancelled"
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const call5Res = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  const cancelRes = await endDurableCall(dbEnv, call5Res.data!.callId, USER_A, 'Call cancelled');
  assert(
    cancelRes.ok && cancelRes.data?.outcome === 'cancelled' && cancelRes.data?.status === 'ended',
    '5a. Initiator cancelling ringing call sets outcome cancelled and status ended'
  );
  assert(
    formatCallOutcomeMessage(cancelRes.data!.outcome!, 'Bob', 'en') === 'Call cancelled',
    '5b. Caller cancellation formatted message is "Call cancelled"'
  );

  // Test 6: Genuine network failure does NOT display a false busy message
  const netErrMsg = mapCallServerErrorMessage('NETWORK_ERROR', 'Network connection failed', 'en', 'Bob');
  assert(
    !netErrMsg.includes('busy now') && !netErrMsg.includes('connected to another call'),
    '6. Genuine network failure does NOT report a false busy or connected-elsewhere message'
  );

  // Test 7: Unauthorized user cannot decline another user's call
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const call7Res = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  const unauthDecline = await rejectDurableCall(dbEnv, call7Res.data!.callId, USER_EVE, 'Malicious decline');
  assert(
    !unauthDecline.ok && unauthDecline.status === 403 && unauthDecline.code === 'UNAUTHORIZED_PARTICIPANT',
    '7. Third-party Eve attempting to decline call is blocked with HTTP 403 UNAUTHORIZED_PARTICIPANT'
  );

  // Test 8: Unauthorized user cannot cancel another user's call
  const unauthCancel = await endDurableCall(dbEnv, call7Res.data!.callId, USER_EVE, 'Malicious cancel');
  assert(
    !unauthCancel.ok && unauthCancel.status === 403 && unauthCancel.code === 'UNAUTHORIZED_PARTICIPANT',
    '8. Third-party Eve attempting to cancel call is blocked with HTTP 403 UNAUTHORIZED_PARTICIPANT'
  );

  // Test 9: Duplicate decline events are safely ignored and idempotent
  const firstDecline = await rejectDurableCall(dbEnv, call7Res.data!.callId, USER_B, 'Call declined');
  const secondDecline = await rejectDurableCall(dbEnv, call7Res.data!.callId, USER_B, 'Call declined again');
  assert(
    firstDecline.ok && secondDecline.ok && secondDecline.alreadyTerminal === true,
    '9. Duplicate decline call is idempotent, returns 200 with alreadyTerminal: true'
  );

  // Test 10: Both participants receive consistent terminal status
  const finalCallRecord = await getDurableCallById(dbEnv, call7Res.data!.callId);
  assert(
    finalCallRecord.ok &&
      finalCallRecord.data?.status === 'rejected' &&
      finalCallRecord.data?.outcome === 'declined',
    '10. Both participants query identical durable terminal state (rejected / declined)'
  );

  // ===========================================================================
  // Part F.12 — Concurrency & Active Call Detection Tests
  // ===========================================================================
  console.log('\n--- PART F.12: CONCURRENCY & ACTIVE CALL DETECTION TESTS ---');

  // Test 1: User B connected to User C by audio; User A calls B
  CALL_SESSIONS_TABLE = [
    {
      id: 'active_audio_bc',
      conversation_id: CONV_BC,
      initiator_id: USER_B,
      callee_id: USER_C,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'active',
      started_at: new Date().toISOString(),
    },
  ];
  RESERVATIONS_TABLE = [
    { participant_id: USER_B, call_id: 'active_audio_bc', role: 'initiator' },
    { participant_id: USER_C, call_id: 'active_audio_bc', role: 'callee' },
  ];

  const callToAudioB = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  assert(
    !callToAudioB.ok && callToAudioB.code === 'CALLEE_CONNECTED_ELSEWHERE',
    '1. User B connected to C by audio -> User A calling B is rejected with CALLEE_CONNECTED_ELSEWHERE'
  );

  // Test 2: User B connected to User C by video; User A calls B
  CALL_SESSIONS_TABLE = [
    {
      id: 'active_video_bc',
      conversation_id: CONV_BC,
      initiator_id: USER_C,
      callee_id: USER_B,
      mode: 'video',
      media_kind: 'video',
      status: 'active',
      signaling_state: 'active',
      started_at: new Date().toISOString(),
    },
  ];
  RESERVATIONS_TABLE = [
    { participant_id: USER_C, call_id: 'active_video_bc', role: 'initiator' },
    { participant_id: USER_B, call_id: 'active_video_bc', role: 'callee' },
  ];

  const callToVideoB = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'video',
    conversationId: CONV_AB,
  });
  assert(
    !callToVideoB.ok && callToVideoB.code === 'CALLEE_CONNECTED_ELSEWHERE',
    '2. User B connected to C by video -> User A calling B is rejected with CALLEE_CONNECTED_ELSEWHERE'
  );

  // Test 3: Two callers attempt to call User B simultaneously
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const callerA = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  const callerD = await createDurableCallSession(dbEnv, {
    initiatorId: USER_D,
    initiatorNickname: 'Dana',
    initiatorAvatar: '👧',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_DB,
  });
  assert(
    callerA.ok && !callerD.ok && callerD.status === 409 && callerD.code === 'CALLEE_BUSY',
    '3. Two callers calling User B -> first succeeds (200), second is rejected with 409 CALLEE_BUSY'
  );

  // Test 4: Two callers attempt to reserve User B at nearly the same time (DB primary key collision simulation)
  // Simulate Caller 2 hitting constraint violation on POST call_sessions
  const originalFetch = globalThis.fetch;
  let simulatedRace = true;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (simulatedRace && urlStr.includes('/rest/v1/call_sessions') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          code: '23505',
          message: 'duplicate key value violates unique constraint "uq_call_sessions_active_callee"',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(input, init);
  };

  const racedCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_C,
    initiatorNickname: 'Charlie',
    initiatorAvatar: '🧔',
    calleeId: USER_D,
    calleeNickname: 'Dana',
    calleeAvatar: '👧',
    mediaKind: 'audio',
    conversationId: CONV_DB,
  });
  simulatedRace = false;
  setupFetchMock(); // restore clean mock

  assert(
    !racedCall.ok && racedCall.status === 409 && racedCall.code === 'CALLEE_BUSY',
    '4. Microsecond race condition constraint collision (23505) safely catches and returns 409 CALLEE_BUSY'
  );

  // Test 5: User B's existing active call with User C remains unaffected and uninterrupted
  const callCRecord = await getDurableCallById(dbEnv, callerA.data!.callId);
  assert(
    callCRecord.ok && callCRecord.data?.status === 'ringing',
    '5. User B existing call was not modified or terminated by conflicting caller attempts'
  );

  // Test 6: Reservation is released after call termination
  await endDurableCall(dbEnv, callerA.data!.callId, USER_A, 'Call ended');
  assert(
    RESERVATIONS_TABLE.length === 0,
    '6a. Active reservations released from table after call termination'
  );
  // Now User D can call User B successfully!
  const callerDSuccess = await createDurableCallSession(dbEnv, {
    initiatorId: USER_D,
    initiatorNickname: 'Dana',
    initiatorAvatar: '👧',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_DB,
  });
  assert(
    callerDSuccess.ok && callerDSuccess.data?.status === 'ringing',
    '6b. User B is now free and successfully receives new call from Dana'
  );
  await endDurableCall(dbEnv, callerDSuccess.data!.callId, USER_D, 'Test cleanup');

  // Test 7: Expired calls do not produce false busy responses
  CALL_SESSIONS_TABLE = [
    {
      id: 'expired_call_002',
      conversation_id: CONV_AB,
      initiator_id: USER_B,
      callee_id: USER_A,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'ringing',
      started_at: new Date(Date.now() - 60_000).toISOString(), // 60s ago
    },
  ];
  // Calling B will trigger reapStaleCalls internally, clearing the expired call and allowing the new call
  const callClearingStale = await createDurableCallSession(dbEnv, {
    initiatorId: USER_C,
    initiatorNickname: 'Charlie',
    initiatorAvatar: '🧔',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_BC,
  });
  assert(
    callClearingStale.ok && callClearingStale.timedOutCalls?.length === 1,
    '7. Expired ringing call is automatically reaped during initiation and does not produce a false busy response'
  );
  await endDurableCall(dbEnv, callClearingStale.data!.callId, USER_C, 'Test cleanup');

  // Test 8: Disconnected participants do not remain permanently reserved
  CALL_SESSIONS_TABLE = [
    {
      id: 'stale_zombie_call',
      conversation_id: CONV_AB,
      initiator_id: USER_A,
      callee_id: USER_B,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'active',
      started_at: new Date(Date.now() - 3 * 3600 * 1000).toISOString(), // 3 hours ago (>2h TTL)
    },
  ];
  await reapStaleCalls(dbEnv, [USER_B], Date.now());
  const freshCallForB = await createDurableCallSession(dbEnv, {
    initiatorId: USER_C,
    initiatorNickname: 'Charlie',
    initiatorAvatar: '🧔',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_BC,
  });
  assert(
    freshCallForB.ok && freshCallForB.data?.status === 'ringing',
    '8. Stale zombie call older than active TTL is reaped, releasing participant from permanent reservation'
  );
  await endDurableCall(dbEnv, freshCallForB.data!.callId, USER_C, 'Test cleanup');

  // Test 9: Concurrent accept and decline events resolve safely
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const raceCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  // Accept succeeds:
  const acceptResult = await acceptDurableCall(dbEnv, raceCall.data!.callId, USER_B);
  assert(acceptResult.ok && acceptResult.data?.status === 'connecting', '9a. Call accepted successfully');

  // Late decline arrives after call is already connecting:
  const lateDecline = await rejectDurableCall(dbEnv, raceCall.data!.callId, USER_B, 'Late decline');
  assert(
    !lateDecline.ok && lateDecline.status === 409 && lateDecline.code === 'INVALID_CALL_STATE',
    '9b. Late decline attempting to overwrite accepted/connecting call is rejected with 409 INVALID_CALL_STATE'
  );

  // Test 10: Guest and registered members follow the same active-call protection
  const guestResData = createGuestSession({
    nickname: 'GuestCaller',
    avatar: '⚡',
    languagePref: 'en',
    gender: 'prefer_not_to_say',
    is18Verified: true,
    ageDeclarationAccepted: true,
    ipAddress: '127.0.0.1',
  });
  const guestUser = guestResData.session!;

  // Guest attempts to call User B while User B is in the accepted call with User A
  const guestCallToBusyB = await createDurableCallSession(dbEnv, {
    initiatorId: guestUser.id,
    initiatorNickname: guestUser.nickname,
    initiatorAvatar: guestUser.avatar,
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
    initiatorIsGuest: true,
  });
  assert(
    !guestCallToBusyB.ok && guestCallToBusyB.code === 'CALLEE_CONNECTED_ELSEWHERE',
    '10. Guest caller calling connected User B receives identical CALLEE_CONNECTED_ELSEWHERE protection'
  );

  // Clean up
  await endDurableCall(dbEnv, raceCall.data!.callId, USER_A, 'Test completed');

  // ===========================================================================
  // Part F.13 — Reservation Race Correction, Opposite-Direction & Migration Audit
  // ===========================================================================
  console.log('\n--- PART F.13: RESERVATION RACE & LIFECYCLE INTEGRITY TESTS ---');

  // Test 11: Stale reject race after accept CANNOT delete accepted call's reservation
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  MANUAL_RESERVATION_POST_COUNT = 0;
  MANUAL_RESERVATION_DELETE_COUNT = 0;

  const raceAcceptRejectCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  assert(
    raceAcceptRejectCall.ok &&
      RESERVATIONS_TABLE.length === 2 &&
      MANUAL_RESERVATION_POST_COUNT === 0,
    '11a. Single authoritative DB trigger reserves both participants with 0 duplicate app-level INSERTs'
  );

  // Interleave acceptDurableCall right before rejectDurableCall's PATCH executes
  const baseFetch11 = globalThis.fetch;
  let injectedAccept = false;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (
      !injectedAccept &&
      method === 'PATCH' &&
      urlStr.includes('/rest/v1/call_sessions') &&
      urlStr.includes('signaling_state=in.(initiated,ringing)')
    ) {
      injectedAccept = true;
      // Simulate concurrent accept winning right before reject's PATCH hits Postgres
      const idx = CALL_SESSIONS_TABLE.findIndex((c) => c.id === raceAcceptRejectCall.data!.callId);
      if (idx >= 0) {
        CALL_SESSIONS_TABLE[idx] = {
          ...CALL_SESSIONS_TABLE[idx],
          signaling_state: 'connecting',
          outcome: 'accepted',
        };
      }
    }
    return baseFetch11(input, init);
  };

  const staleRejectAfterAccept = await rejectDurableCall(
    dbEnv,
    raceAcceptRejectCall.data!.callId,
    USER_B,
    'Call declined'
  );
  setupFetchMock();

  assert(
    !staleRejectAfterAccept.ok &&
      staleRejectAfterAccept.status === 409 &&
      staleRejectAfterAccept.code === 'INVALID_CALL_STATE',
    '11b. Stale reject after concurrent accept fails with 409 INVALID_CALL_STATE (not 200 alreadyTerminal)'
  );
  assert(
    RESERVATIONS_TABLE.length === 2 &&
      RESERVATIONS_TABLE.every((r) => r.call_id === raceAcceptRejectCall.data!.callId) &&
      MANUAL_RESERVATION_DELETE_COUNT === 0,
    '11c. Active reservations for accepted call remain 100% intact with 0 manual DELETEs'
  );

  const callerCBlockedAfterRace = await createDurableCallSession(dbEnv, {
    initiatorId: USER_C,
    initiatorNickname: 'Charlie',
    initiatorAvatar: '🧔',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_BC,
  });
  assert(
    !callerCBlockedAfterRace.ok &&
      callerCBlockedAfterRace.status === 409 &&
      callerCBlockedAfterRace.code === 'CALLEE_CONNECTED_ELSEWHERE',
    '11d. Third caller calling Bob after accept/reject race is blocked with 409 CALLEE_CONNECTED_ELSEWHERE'
  );

  // Test 12: Failed reject PATCH preserves active reservation
  const baseFetch12 = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'PATCH' && urlStr.includes('/rest/v1/call_sessions')) {
      return new Response(JSON.stringify({ message: 'Transient DB failure' }), { status: 500 });
    }
    return baseFetch12(input, init);
  };
  // Put a fresh ringing call to test failed reject PATCH
  CALL_SESSIONS_TABLE = [
    {
      id: 'aaaaaaaa-9999-4999-8999-aaaaaaaaaaaa',
      conversation_id: CONV_AB,
      initiator_id: USER_A,
      callee_id: USER_B,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'ringing',
      started_at: new Date().toISOString(),
    },
  ];
  RESERVATIONS_TABLE = [
    { participant_id: USER_A, call_id: 'aaaaaaaa-9999-4999-8999-aaaaaaaaaaaa', role: 'initiator' },
    { participant_id: USER_B, call_id: 'aaaaaaaa-9999-4999-8999-aaaaaaaaaaaa', role: 'callee' },
  ];
  const failedRejectPatch = await rejectDurableCall(
    dbEnv,
    'aaaaaaaa-9999-4999-8999-aaaaaaaaaaaa',
    USER_B,
    'Call declined'
  );
  setupFetchMock();
  assert(
    !failedRejectPatch.ok &&
      RESERVATIONS_TABLE.length === 2 &&
      MANUAL_RESERVATION_DELETE_COUNT === 0,
    '12. Failed reject PATCH returns error and preserves both participant reservations'
  );

  // Test 13: Two participants simultaneously attempt calls in opposite directions (A->B and B->A)
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const baseFetch13 = globalThis.fetch;
  let precheckBarrierCount = 0;
  let releasePrechecks: (() => void) | null = null;
  const bothPrechecksDone = new Promise<void>((resolve) => {
    releasePrechecks = resolve;
  });

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'GET' && urlStr.includes('/rest/v1/call_sessions?status=eq.active')) {
      const res = await baseFetch13(input, init);
      const cloneJson = await res.json();
      if (Array.isArray(cloneJson) && cloneJson.length === 0) {
        precheckBarrierCount++;
        if (precheckBarrierCount >= 2 && releasePrechecks) {
          releasePrechecks();
        }
        await Promise.race([bothPrechecksDone, new Promise((r) => setTimeout(r, 500))]);
      }
      return new Response(JSON.stringify(cloneJson), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return baseFetch13(input, init);
  };

  const [callAB, callBA] = await Promise.all([
    createDurableCallSession(dbEnv, {
      initiatorId: USER_A,
      initiatorNickname: 'Alice',
      initiatorAvatar: '👩',
      calleeId: USER_B,
      calleeNickname: 'Bob',
      calleeAvatar: '👨',
      mediaKind: 'audio',
      conversationId: CONV_AB,
    }),
    createDurableCallSession(dbEnv, {
      initiatorId: USER_B,
      initiatorNickname: 'Bob',
      initiatorAvatar: '👨',
      calleeId: USER_A,
      calleeNickname: 'Alice',
      calleeAvatar: '👩',
      mediaKind: 'audio',
      conversationId: CONV_AB,
    }),
  ]);
  setupFetchMock();

  const oppositeWinners = [callAB, callBA].filter((r) => r.ok);
  const oppositeLosers = [callAB, callBA].filter((r) => !r.ok);
  assert(
    oppositeWinners.length === 1 &&
      oppositeLosers.length === 1 &&
      oppositeLosers[0].status === 409 &&
      CALL_SESSIONS_TABLE.filter((c) => c.status === 'active').length === 1 &&
      RESERVATIONS_TABLE.length === 2,
    '13. Opposite-direction simultaneous calls (A->B and B->A) yield exactly 1 active call and 409 on loser'
  );

  // Clean up winning opposite-direction call
  await endDurableCall(
    dbEnv,
    oppositeWinners[0].data!.callId,
    oppositeWinners[0].data!.initiator.id,
    'Test cleanup'
  );

  // Test 14: Delayed event from Call 1 cannot release Call 2's reservation
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const prevCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  await rejectDurableCall(dbEnv, prevCall.data!.callId, USER_B, 'Call declined');

  const newerCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_D,
    initiatorNickname: 'Dana',
    initiatorAvatar: '👧',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_DB,
  });
  const delayedOldReject = await rejectDurableCall(dbEnv, prevCall.data!.callId, USER_B, 'Delayed reject');
  const delayedOldEnd = await endDurableCall(dbEnv, prevCall.data!.callId, USER_A, 'Delayed end');
  assert(
    delayedOldReject.ok &&
      delayedOldReject.alreadyTerminal &&
      delayedOldEnd.ok &&
      delayedOldEnd.alreadyTerminal &&
      RESERVATIONS_TABLE.length === 2 &&
      RESERVATIONS_TABLE.every((r) => r.call_id === newerCall.data!.callId),
    '14. Delayed reject/end events for Call 1 remain idempotent and cannot release Call 2 reservations'
  );

  // Test 15: Full accepted -> active -> end lifecycle releases both reservations
  await acceptDurableCall(dbEnv, newerCall.data!.callId, USER_B);
  await postDurableCallSignal(dbEnv, {
    callId: newerCall.data!.callId,
    senderId: USER_B,
    type: 'answer',
    payload: { sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' },
  });
  const endActiveRes = await endDurableCall(dbEnv, newerCall.data!.callId, USER_D, 'Call hung up');
  assert(
    endActiveRes.ok && endActiveRes.data?.status === 'ended' && RESERVATIONS_TABLE.length === 0,
    '15. Full ringing -> connecting -> active -> ended lifecycle releases both participant reservations'
  );

  // Test 16: Missing reservation schema fails closed with 503 (never masquerades as CALLEE_BUSY)
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const baseFetch16 = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'POST' && urlStr.includes('/rest/v1/call_sessions')) {
      return new Response(
        JSON.stringify({
          code: '42P01',
          message: 'relation "public.call_active_reservations" does not exist',
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return baseFetch16(input, init);
  };
  const missingSchemaRes = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  setupFetchMock();
  assert(
    !missingSchemaRes.ok &&
      missingSchemaRes.status === 503 &&
      missingSchemaRes.code === 'CALL_REGISTRY_SCHEMA_MISSING',
    '16. Missing call_active_reservations schema fails closed with 503 CALL_REGISTRY_SCHEMA_MISSING (never false CALLEE_BUSY)'
  );

  // Test 17: Worker HTTP /api/webrtc/call/reject dispatches declined outcome & non-busy errors do not emit busy outcome
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  REALTIME_EVENTS.length = 0;
  const workerEnv = {
    SUPABASE_URL: MOCK_URL,
    SUPABASE_ANON_KEY: 'mock_anon_key_phase2',
    SUPABASE_SERVICE_ROLE_KEY: MOCK_KEY,
    GUEST_SESSION_SECRET: GUEST_SECRET,
  } as any;

  const initReq = new Request('https://chatlustora.com/api/webrtc/call/initiate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${createMockJwt(USER_A)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      calleeId: USER_B,
      mediaKind: 'video',
      conversationId: CONV_AB,
    }),
  });
  const initResp = await worker.fetch(initReq, workerEnv);
  const initJson: any = await initResp.json();
  assert(
    initResp.status === 200 && initJson.success && initJson.call?.mediaKind === 'video',
    '17a. Registered member-to-member video call succeeds via Worker /api/webrtc/call/initiate'
  );

  const rejectReq = new Request('https://chatlustora.com/api/webrtc/call/reject', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${createMockJwt(USER_B)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ callId: initJson.call.callId, reason: 'Call declined' }),
  });
  const rejectResp = await worker.fetch(rejectReq, workerEnv);
  const rejectJson: any = await rejectResp.json();
  const rejectedEvent = REALTIME_EVENTS.find((e) => e.event === 'call_rejected');
  assert(
    rejectResp.status === 200 &&
      rejectJson.call?.outcome === 'declined' &&
      rejectedEvent?.payload?.outcome === 'declined' &&
      RESERVATIONS_TABLE.length === 0,
    '17b. Worker /api/webrtc/call/reject persists outcome=declined, dispatches call_rejected, and clears reservations'
  );

  // Test 18: Migration 20261202000003 safety, preflight audit, and deterministic backfill verification
  const migrationSql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261202000003_active_call_reservation_and_busy_detection.sql'),
    'utf8'
  );
  assert(
    migrationSql.includes('Preflight Failure') &&
      migrationSql.includes('HAVING COUNT(*) > 1') &&
      migrationSql.includes('ALTER TABLE public.call_sessions') &&
      migrationSql.includes('CREATE TABLE IF NOT EXISTS public.call_active_reservations') &&
      migrationSql.includes('uq_call_sessions_active_callee') &&
      migrationSql.includes('uq_call_sessions_active_initiator') &&
      migrationSql.includes('trg_sync_call_active_reservation_insert') &&
      migrationSql.includes('trg_sync_call_active_reservation_update') &&
      migrationSql.includes('INSERT INTO public.call_active_reservations (participant_id, call_id, role, reserved_at)') &&
      migrationSql.indexOf('Preflight Failure') < migrationSql.indexOf('CREATE TABLE IF NOT EXISTS public.call_active_reservations'),
    '18. Migration 20261202000003 runs preflight duplicate audit before DDL, enforces unique constraints/triggers, and deterministically backfills active calls'
  );

  // ===========================================================================
  // Part F.14 — Root-Cause Regression & Fix Verification Tests
  // ===========================================================================
  console.log('\n--- PART F.14: ROOT-CAUSE REGRESSION & FIX VERIFICATION TESTS ---');

  // Test 19a: Orphaned initiator reservation (pointing to missing/ended session) is safely reconciled so caller is never locked out
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [
    { participant_id: USER_A, call_id: 'dangling_session_a', role: 'initiator' },
  ];
  const orphanRecoveryCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  assert(
    orphanRecoveryCall.ok && orphanRecoveryCall.data?.status === 'ringing',
    '19a. Orphaned initiator reservation is safely reconciled and does not cause false CALLEE_BUSY or permanent lockout'
  );

  // Test 19b: When initiator reservation collides on call_active_reservations_pkey during a race, it yields INITIATOR_BUSY, NEVER CALLEE_BUSY
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [
    { participant_id: USER_A, call_id: 'race_active_session_a', role: 'initiator' },
  ];
  const baseFetch19 = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('/rest/v1/call_sessions') && init?.method === 'POST') {
      return new Response(
        JSON.stringify({
          code: '23505',
          message: `duplicate key value violates unique constraint "call_active_reservations_pkey" Key (participant_id)=(${USER_A}) already exists.`,
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/rest/v1/call_sessions?id=in.')) {
      // Pretend the colliding session is genuinely active so reconciliation leaves it intact
      return new Response(
        JSON.stringify([
          {
            id: 'race_active_session_a',
            status: 'active',
            signaling_state: 'ringing',
            started_at: new Date().toISOString(),
            initiator_id: USER_A,
            callee_id: USER_C,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return baseFetch19(input, init);
  };
  const callerAReservationConflict = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  setupFetchMock();
  assert(
    !callerAReservationConflict.ok &&
      callerAReservationConflict.status === 409 &&
      callerAReservationConflict.code === 'INITIATOR_BUSY' &&
      callerAReservationConflict.error === 'You are already in an active or pending call.',
    '19b. Initiator reservation collision on call_active_reservations_pkey yields INITIATOR_BUSY, NEVER misclassified as CALLEE_BUSY'
  );

  // Test 20: Abandoned connecting call older than 180s with NO recent signals is reaped and does not lock participant permanently
  WEBRTC_SIGNALS_TABLE = [];
  CALL_SESSIONS_TABLE = [
    {
      id: 'stale_connecting_call',
      conversation_id: CONV_AB,
      initiator_id: USER_A,
      callee_id: USER_B,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'connecting',
      started_at: new Date(Date.now() - (CALL_CONNECTING_STALE_TTL_MS + 15_000)).toISOString(),
    },
  ];
  RESERVATIONS_TABLE = [
    { participant_id: USER_A, call_id: 'stale_connecting_call', role: 'initiator' },
    { participant_id: USER_B, call_id: 'stale_connecting_call', role: 'callee' },
  ];
  await reapStaleCalls(dbEnv, [USER_A, USER_B], Date.now());
  assert(
    CALL_SESSIONS_TABLE[0].status === 'ended',
    '20. Abandoned connecting call older than 180s without recent signals is reaped to status ended'
  );

  // Test 21: Calls with terminal signaling state ('ended') but status 'active' are synchronized to ended
  CALL_SESSIONS_TABLE = [
    {
      id: 'desynced_terminal_call',
      conversation_id: CONV_AB,
      initiator_id: USER_A,
      callee_id: USER_B,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'ended',
      started_at: new Date().toISOString(),
    },
  ];
  RESERVATIONS_TABLE = [
    { participant_id: USER_A, call_id: 'desynced_terminal_call', role: 'initiator' },
    { participant_id: USER_B, call_id: 'desynced_terminal_call', role: 'callee' },
  ];
  await reapStaleCalls(dbEnv, [USER_A, USER_B], Date.now());
  assert(
    CALL_SESSIONS_TABLE[0].status === 'ended',
    '21. Session with terminal signaling_state and status active is safely synchronized to status ended'
  );

  // Test 22: Guest audio calling via Worker /api/webrtc/call/initiate is supported; guest video is rejected
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const CONV_GUEST_B = '44444444-dddd-4ddd-8ddd-444444444444';
  const guestSessRes = createGuestSession({
    nickname: 'GuestCaller',
    avatar: '⚡',
    languagePref: 'en',
    is18Verified: true,
    ageDeclarationAccepted: true,
    ipAddress: '127.0.0.1',
  });
  const guestSess = guestSessRes.session!;
  CUSTOM_GUEST_SESSIONS = [
    {
      id: guestSess.id,
      session_token_hash: guestSess.tokenHash,
      nickname: guestSess.nickname,
      avatar: guestSess.avatar,
      is_revoked: false,
      expires_at: new Date(guestSess.expiresAt).toISOString(),
    },
  ];
  CUSTOM_CONV_PARTS = [
    { conversation_id: CONV_GUEST_B, user_id: null, guest_id: guestSess.id },
    { conversation_id: CONV_GUEST_B, user_id: USER_B, guest_id: null },
  ];
  const guestAudioReq = new Request('https://chatlustora.com/api/webrtc/call/initiate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${guestSess.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      calleeId: USER_B,
      mediaKind: 'audio',
      conversationId: CONV_GUEST_B,
    }),
  });
  const guestAudioResp = await worker.fetch(guestAudioReq, workerEnv);
  const guestAudioJson: any = await guestAudioResp.json();
  assert(
    guestAudioResp.status === 200 && guestAudioJson.success && guestAudioJson.call?.mediaKind === 'audio',
    '22a. Guest user successfully initiates audio call via Worker'
  );

  // End the guest call before testing video rejection
  if (guestAudioJson.call?.callId) {
    await endDurableCall(dbEnv, guestAudioJson.call.callId, guestSess.id, 'Done');
  }

  const guestVideoReq = new Request('https://chatlustora.com/api/webrtc/call/initiate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${guestSess.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      calleeId: USER_B,
      mediaKind: 'video',
      conversationId: CONV_GUEST_B,
    }),
  });
  const guestVideoResp = await worker.fetch(guestVideoReq, workerEnv);
  const guestVideoJson: any = await guestVideoResp.json();
  assert(
    guestVideoResp.status === 403 && guestVideoJson.code === 'GUEST_VIDEO_CALL_FORBIDDEN',
    '22b. Guest video call is rejected with 403 GUEST_VIDEO_CALL_FORBIDDEN'
  );

  // ===========================================================================
  // Phase 1 Hardening Scenarios: 30s Timeout, Missed Call Record, Races, Signal Isolation & Healthy Connecting Protection
  // ===========================================================================

  // Test 23: 30-second ringing timeout & User B durable missed-call notification/record
  assert(CALL_RING_TIMEOUT_MS === 30_000, '23a. CALL_RING_TIMEOUT_MS equals exactly 30,000ms');
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  WEBRTC_SIGNALS_TABLE = [];
  const t23Now = Date.now();
  const ringCall23 = await createDurableCallSession(
    dbEnv,
    {
      initiatorId: USER_A,
      initiatorNickname: 'Alice',
      initiatorAvatar: '👩',
      calleeId: USER_B,
      calleeNickname: 'Bob',
      calleeAvatar: '👨',
      mediaKind: 'video',
      conversationId: CONV_AB,
    },
    t23Now
  );
  assert(Boolean(ringCall23.ok && ringCall23.data?.callId), '23b. Video call initiated cleanly at t=0');

  // At 29s: still ringing, NOT timed out
  const timedOutAt29 = await reapStaleCalls(dbEnv, [USER_A, USER_B], t23Now + 29_000);
  assert(
    timedOutAt29.length === 0 && CALL_SESSIONS_TABLE[0].status === 'active',
    '23c. Call at 29s remains active/ringing and is NOT prematurely timed out'
  );

  // At 30.5s: expires -> missed / no_answer, reservations cleared, User B receives missed call via /calls/missed
  const timedOutAt30 = await reapStaleCalls(dbEnv, [USER_A, USER_B], t23Now + 30_500);
  const callerNoAnswerBn = formatCallOutcomeMessage('no_answer', 'Bob', 'bn');
  const calleeMissedEn = formatMissedCallForCalleeMessage('Alice', 'video', 'en');
  const calleeMissedBn = formatMissedCallForCalleeMessage('Alice', 'video', 'bn');

  const userBJwt = createMockJwt(USER_B);
  const missedReq = new Request('https://chatlustora.com/api/webrtc/calls/missed', {
    method: 'GET',
    headers: { Authorization: `Bearer ${userBJwt}` },
  });
  const missedResp = await worker.fetch(missedReq, workerEnv);
  const missedJson: any = await missedResp.json();
  const missedDurableRes = await getMissedCallsForUserDurable(dbEnv, USER_B, t23Now - 1000, 10, t23Now + 31_000);

  assert(
    timedOutAt30.length === 1 &&
      timedOutAt30[0].status === 'missed' &&
      timedOutAt30[0].outcome === 'no_answer' &&
      RESERVATIONS_TABLE.length === 0 &&
      callerNoAnswerBn === 'কেউ কলটি রিসিভ করেননি।' &&
      calleeMissedEn === 'Missed video call from Alice.' &&
      calleeMissedBn.includes('মিস করেছেন') &&
      missedResp.status === 200 &&
      missedJson.success &&
      Array.isArray(missedJson.calls) &&
      missedJson.calls.length === 1 &&
      missedDurableRes.ok &&
      missedDurableRes.data?.length === 1 &&
      missedDurableRes.data[0].callId === ringCall23.data!.callId,
    '23d. At 30s timeout resolves to missed/no_answer, clears locks, formats caller/callee messages, and serves User B via GET /api/webrtc/calls/missed'
  );

  // Late call_timeout event received by callee WebRTCService even after incoming banner was closed fires onMissedCall
  const calleeSvc = new WebRTCService();
  let missedEventFired: any = null;
  calleeSvc.onMissedCall((mc) => {
    missedEventFired = mc;
  });
  calleeSvc.handleIncomingEvent(
    'call_timeout',
    {
      callId: ringCall23.data!.callId,
      initiator: { id: USER_A, nickname: 'Alice', avatar: '👩' },
      callee: { id: USER_B, nickname: 'Bob', avatar: '👨' },
      mediaKind: 'video',
      outcome: 'no_answer',
    },
    USER_B
  );
  assert(
    missedEventFired?.callId === ringCall23.data!.callId && missedEventFired?.initiator?.nickname === 'Alice',
    '23e. WebRTCService notifies callee via onMissedCall even when currentCall banner is closed'
  );

  // Test 24: Concurrent accept vs 30s timeout race fails cleanly in PostgreSQL filter
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const t24Start = Date.now() - 31_000;
  const expiredUnreapedCall = {
    id: 'ffffffff-1111-4111-8111-111111111111',
    conversation_id: CONV_AB,
    initiator_id: USER_A,
    callee_id: USER_B,
    mode: 'voice',
    media_kind: 'audio',
    status: 'active',
    signaling_state: 'ringing',
    started_at: new Date(t24Start).toISOString(),
  };
  CALL_SESSIONS_TABLE.push(expiredUnreapedCall);
  RESERVATIONS_TABLE.push(
    { participant_id: USER_A, call_id: expiredUnreapedCall.id, role: 'initiator' },
    { participant_id: USER_B, call_id: expiredUnreapedCall.id, role: 'callee' }
  );
  const lateAcceptRace = await acceptDurableCall(dbEnv, expiredUnreapedCall.id, USER_B, t24Start + 31_000);
  assert(
    !lateAcceptRace.ok &&
      lateAcceptRace.status === 409 &&
      CALL_SESSIONS_TABLE[0].status === 'ended' &&
      CALL_SESSIONS_TABLE[0].signaling_state === 'missed' &&
      RESERVATIONS_TABLE.length === 0,
    '24. Accept crossing 30s timeout boundary is atomically rejected (409) and session resolves cleanly to missed with cleared reservations'
  );

  // Test 25: Concurrent Caller Cancel vs Callee Accept race resolution
  CALL_SESSIONS_TABLE = [];
  RESERVATIONS_TABLE = [];
  const cancelAcceptRaceCall = await createDurableCallSession(dbEnv, {
    initiatorId: USER_A,
    initiatorNickname: 'Alice',
    initiatorAvatar: '👩',
    calleeId: USER_B,
    calleeNickname: 'Bob',
    calleeAvatar: '👨',
    mediaKind: 'audio',
    conversationId: CONV_AB,
  });
  const raceId = cancelAcceptRaceCall.data!.callId;
  const [cancelFirst, acceptSecond] = await Promise.all([
    endDurableCall(dbEnv, raceId, USER_A, 'Call cancelled'),
    acceptDurableCall(dbEnv, raceId, USER_B),
  ]);
  assert(
    cancelFirst.ok &&
      cancelFirst.data?.outcome === 'cancelled' &&
      !acceptSecond.ok &&
      acceptSecond.status === 409 &&
      RESERVATIONS_TABLE.length === 0,
    '25. Concurrent cancel before accept results in cancelled call and blocks stale accept with 409'
  );

  // Test 26: Delayed signals rejected on terminal calls & ignored across call transitions in WebRTCService
  const lateSigRes = await postDurableCallSignal(dbEnv, {
    callId: raceId,
    senderId: USER_A,
    type: 'offer',
    payload: { type: 'offer', sdp: 'v=0...' },
  });
  assert(
    !lateSigRes.ok && lateSigRes.status === 409 && lateSigRes.code === 'CALL_ALREADY_TERMINAL',
    '26a. Signaling on terminal call is rejected with 409 CALL_ALREADY_TERMINAL'
  );

  const isoClient = new WebRTCService();
  const capturedSignals: any[] = [];
  isoClient.onSignal((sig) => capturedSignals.push(sig));
  isoClient.handleIncomingEvent(
    'incoming_call',
    {
      callId: 'call_one_old',
      initiator: { id: USER_A, nickname: 'Alice', avatar: '👩' },
      callee: { id: USER_B, nickname: 'Bob', avatar: '👨' },
      mediaKind: 'audio',
      status: 'ringing',
      startedAt: Date.now(),
    },
    USER_B
  );
  isoClient.handleIncomingEvent('call_ended', { callId: 'call_one_old', reason: 'Done' }, USER_B);
  isoClient.handleIncomingEvent(
    'incoming_call',
    {
      callId: 'call_two_new',
      initiator: { id: USER_C, nickname: 'Charlie', avatar: '🧔' },
      callee: { id: USER_B, nickname: 'Bob', avatar: '👨' },
      mediaKind: 'audio',
      status: 'ringing',
      startedAt: Date.now(),
    },
    USER_B
  );
  // Replay delayed offer from Call 1 while Call 2 is active
  isoClient.handleIncomingEvent(
    'webrtc_signal',
    {
      id: 'sig_delayed_1',
      callId: 'call_one_old',
      senderId: USER_A,
      receiverId: USER_B,
      type: 'offer',
      payload: { type: 'offer', sdp: 'stale' },
      timestamp: new Date().toISOString(),
    },
    USER_B
  );
  assert(
    capturedSignals.length === 0,
    '26b. Delayed WebRTC signal from previous call is ignored and never leaks into active Call 2'
  );

  // Test 27, 28, 29: Healthy connecting calls (>60s and >180s with recent ICE signals) and active calls (>60s) are NOT terminated
  const tNow = Date.now();
  WEBRTC_SIGNALS_TABLE = [
    {
      id: 'sig_recent_ice',
      call_id: 'slow_ice_with_signal',
      sender_id: USER_A,
      receiver_id: USER_B,
      signal_type: 'ice_candidate',
      payload: { candidate: 'cand' },
      created_at: new Date(tNow - 20_000).toISOString(), // 20s ago (within 90s grace)
    },
  ];
  CALL_SESSIONS_TABLE = [
    {
      id: 'healthy_connecting_90s',
      conversation_id: CONV_AB,
      initiator_id: USER_A,
      callee_id: USER_B,
      mode: 'voice',
      media_kind: 'audio',
      status: 'active',
      signaling_state: 'connecting',
      started_at: new Date(tNow - 90_000).toISOString(), // 90s connecting (< 180s)
    },
    {
      id: 'slow_ice_with_signal',
      conversation_id: CONV_BC,
      initiator_id: USER_C,
      callee_id: USER_D,
      mode: 'video',
      media_kind: 'video',
      status: 'active',
      signaling_state: 'connecting',
      started_at: new Date(tNow - 210_000).toISOString(), // 210s connecting WITH recent ICE signal
    },
    {
      id: 'healthy_active_30m',
      conversation_id: CONV_DB,
      initiator_id: USER_EVE,
      callee_id: 'ffffffff-2222-4222-8222-222222222222',
      mode: 'video',
      media_kind: 'video',
      status: 'active',
      signaling_state: 'active',
      started_at: new Date(tNow - 30 * 60_000).toISOString(), // 30 minutes active (< 2h)
    },
  ];
  RESERVATIONS_TABLE = [];
  await reapStaleCalls(dbEnv, [USER_A, USER_B, USER_C, USER_D, USER_EVE], tNow);
  assert(
    CALL_SESSIONS_TABLE[0].status === 'active' &&
      CALL_SESSIONS_TABLE[1].status === 'active' &&
      CALL_SESSIONS_TABLE[2].status === 'active',
    '27-29. Connecting sessions at 90s (<180s), slow ICE connecting sessions >180s with recent signals, and active 30m calls are ALL protected'
  );

  // Test 30: Member -> Guest video rejection & UI zero-alert / undefined isGuest check
  const memberToGuestVideoReq = new Request('https://chatlustora.com/api/webrtc/call/initiate', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${createMockJwt(USER_B)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      calleeId: guestSess.id,
      mediaKind: 'video',
      conversationId: CONV_GUEST_B,
    }),
  });
  const memberToGuestVideoResp = await worker.fetch(memberToGuestVideoReq, workerEnv);
  const memberToGuestVideoJson: any = await memberToGuestVideoResp.json();
  const paneSrc = fs.readFileSync(path.resolve('src/components/chat/PrivateChatPane.tsx'), 'utf-8');
  assert(
    memberToGuestVideoResp.status === 403 &&
      memberToGuestVideoJson.code === 'GUEST_PARTNER_VIDEO_FORBIDDEN' &&
      !paneSrc.includes('alert(') &&
      paneSrc.includes('partner.isGuest === true') &&
      paneSrc.includes('partnerIsGuest: partner.isGuest'),
    '30. Member-to-guest video call blocked with GUEST_PARTNER_VIDEO_FORBIDDEN, PrivateChatPane removes window.alert & allows registered members when partner.isGuest is undefined'
  );

  console.log(`\n=== Phase 2 Calling & Concurrency Tests Complete: ${passed}/${total} Passed ===`);
}

runTests().catch((err) => {
  console.error('Test execution failure:', err);
  process.exit(1);
});
