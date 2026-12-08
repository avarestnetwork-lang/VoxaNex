/**
 * ChatLustora — Combined Corrective Phase Regression Suite
 *
 * Covers:
 * Module A: Profile Picture Propagation in Public & Private Chat (member & guest, worker & express, live enrichment)
 * Module B: Stale Incoming Audio Call Notification & No-Answer Lifecycle Recovery (30s expiry, callee validation, no_answer outcome, terminal dedupe)
 * Module C: Friend Request Floating Notifications (realtime event emission, reload hydration deduplication, dismiss without DB delete, accept/decline state cleanup, guest gating, router tab query param)
 */

import * as fs from 'fs';
import * as path from 'path';
import worker from '../src/worker';
import {
  createGuestSession,
  updateGuestAvatar,
  validateGuestToken,
} from '../src/server/guestSessionManager';
import { WebRTCService, CALL_RING_TIMEOUT_MS } from '../src/services/webrtcService';
import {
  getActiveCallForUser,
  initiateCall,
} from '../src/server/webrtcCallHub';
import {
  filterIncomingFriendRequests,
  mergeIncomingFriendRequest,
  removeFriendRequestNotification,
} from '../src/components/chat/FriendRequestNotifications';
import { setTestAuthTokenResolver } from '../src/services/messagingService';
import { databaseService } from '../src/services/databaseService';
import { UserConnection } from '../src/types';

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
  return Buffer.from(str, 'utf-8').toString('base64url');
}

function createMockJwt(userId: string): string {
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: userId,
      id: userId,
      aud: 'authenticated',
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
  return `${header}.${payload}.mock_sig`;
}

async function runTests() {
  console.log('=== ChatLustora Combined Corrective Phase Regression Tests ===\n');
  process.env.GUEST_SESSION_SECRET ||= '0123456789abcdef0123456789abcdef_test_secret';

  // -------------------------------------------------------------------------
  // MODULE A: Profile Picture Propagation
  // -------------------------------------------------------------------------
  const guestCreated = createGuestSession({ nickname: 'GuestAvatarTester', gender: 'male' });
  const guestSession = guestCreated.session!;
  const updatedOk = Boolean(
    guestCreated.success && guestSession && updateGuestAvatar(guestSession.id, '/api/profile/avatar/guest_test?v=123')
  );
  const validatedGuest = guestSession ? validateGuestToken(guestSession.token) : { valid: false };
  assert(
    updatedOk && validatedGuest.valid && validatedGuest.session?.avatar === '/api/profile/avatar/guest_test?v=123',
    'A1. Guest avatar update synchronizes immediately across in-memory guestSessionManager'
  );

  // Worker room history & DM history live avatar enrichment
  const memberAId = '11111111-1111-4111-8111-111111111111';
  const memberBId = '22222222-2222-4222-8222-222222222222';
  const memberAJwt = createMockJwt(memberAId);
  const convUuid = await databaseService.getDeterministicConvId(memberAId, memberBId);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (urlStr.includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: memberAId, email: 'a@test.com' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (urlStr.includes('/rest/v1/profiles') && urlStr.includes('deleted_at')) {
        return new Response(JSON.stringify([{ id: memberAId, deleted_at: null, account_status: 'active' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (urlStr.includes('/rest/v1/profiles') && urlStr.includes('id=in.')) {
        return new Response(
          JSON.stringify([
            { id: memberAId, nickname: 'AliceUpdated', avatar_url: '/api/profile/avatar/' + memberAId + '?v=999' },
            { id: memberBId, nickname: 'BobUpdated', avatar_url: '/api/profile/avatar/' + memberBId + '?v=888' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (urlStr.includes('/rest/v1/room_messages')) {
        return new Response(
          JSON.stringify([
            {
              id: 'msg_1',
              room_id: 'bangla-global',
              sender_user_id: memberBId,
              sender_guest_id: null,
              sender_nickname: 'BobOld',
              sender_avatar: '👤',
              content: 'Hello room',
              media_url: null,
              media_type: null,
              link_preview: null,
              client_nonce: 'nonce_1',
              created_at: new Date().toISOString(),
              is_system: false,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (urlStr.includes('/rest/v1/conversation_participants')) {
        return new Response(
          JSON.stringify([
            { user_id: memberAId, conversation_id: convUuid },
            { user_id: memberBId, conversation_id: convUuid },
          ]),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }

      if (urlStr.includes('/rest/v1/conversations')) {
        return new Response(
          JSON.stringify([{ id: convUuid, participant_ids: [memberAId, memberBId] }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (urlStr.includes('/rest/v1/messages')) {
        return new Response(
          JSON.stringify([
            {
              id: 'dm_1',
              conversation_id: convUuid,
              sender_user_id: memberBId,
              sender_guest_id: null,
              sender_nickname: 'BobOld',
              sender_avatar: '👤',
              content: 'Hello DM',
              media_url: null,
              media_type: null,
              link_preview: null,
              client_nonce: 'nonce_dm_1',
              created_at: new Date().toISOString(),
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as any;

    const workerEnv = {
      SUPABASE_URL: 'https://mock.supabase.co',
      SUPABASE_ANON_KEY: 'mock-anon',
      SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
      GUEST_SESSION_SECRET: '0123456789abcdef0123456789abcdef',
    };

    const roomHistRes = await worker.fetch(
      new Request('https://chatlustora.com/api/chat/rooms/bangla-global/messages?limit=20', {
        headers: { Authorization: `Bearer ${memberAJwt}` },
      }),
      workerEnv
    );
    const roomHistBody: any = await roomHistRes.json();
    assert(
      roomHistRes.status === 200 &&
        roomHistBody?.messages?.[0]?.senderAvatar === `/api/profile/avatar/${memberBId}?v=888` &&
        roomHistBody?.messages?.[0]?.senderNickname === 'BobUpdated',
      'A2. Worker room history endpoint enriches historical messages with live profiles.avatar_url',
      JSON.stringify(roomHistBody)
    );

    const dmHistRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/chat/conversations/${convUuid}/messages`, {
        headers: { Authorization: `Bearer ${memberAJwt}` },
      }),
      workerEnv
    );
    const dmHistBody: any = await dmHistRes.json();
    assert(
      dmHistRes.status === 200 &&
        dmHistBody?.messages?.[0]?.senderAvatar === `/api/profile/avatar/${memberBId}?v=888` &&
        dmHistBody?.messages?.[0]?.senderNickname === 'BobUpdated',
      'A3. Worker DM history endpoint enriches historical DMs with live profiles.avatar_url',
      JSON.stringify(dmHistBody)
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // -------------------------------------------------------------------------
  // MODULE B: Stale Incoming Call Recovery & No-Answer Lifecycle
  // -------------------------------------------------------------------------
  assert(CALL_RING_TIMEOUT_MS === 30_000, 'B1. CALL_RING_TIMEOUT_MS is strictly 30,000ms');

  const callHubCallerId = 'caller_b1';
  const callHubCalleeId = 'callee_b1';
  const createdCallRes = initiateCall({
    initiatorId: callHubCallerId,
    initiatorNickname: 'CallerB1',
    initiatorAvatar: '👤',
    calleeId: callHubCalleeId,
    calleeNickname: 'CalleeB1',
    calleeAvatar: '👤',
    mediaKind: 'audio',
  });
  assert(
    Boolean(createdCallRes.success && createdCallRes.call),
    'B2. webrtcCallHub initiates fresh audio call session cleanly',
    createdCallRes.error
  );
  if (createdCallRes.call) {
    createdCallRes.call.startedAt = Date.now() - 31_000;
    const recoveredExpired = getActiveCallForUser(callHubCalleeId);
    assert(
      recoveredExpired === null && createdCallRes.call.status === 'missed',
      'B3. getActiveCallForUser reaps ringing calls older than 30s into missed and returns null on reload'
    );
  }

  const rtcService = new WebRTCService();
  setTestAuthTokenResolver(async () => 'test-token');
  try {
    let incomingCount = 0;
    const statusEvents: any[] = [];
    rtcService.onIncomingCall(() => {
      incomingCount++;
    });
    rtcService.onCallStatus((c) => {
      statusEvents.push(c);
    });

    // Wrong callee should never trigger incoming call UI
    rtcService.handleIncomingEvent(
      'incoming_call',
      {
        callId: 'call_wrong_callee',
        initiator: { id: 'someone_else', nickname: 'Someone', avatar: '👤' },
        callee: { id: 'other_user', nickname: 'Other', avatar: '👤' },
        mediaKind: 'audio',
        status: 'ringing',
        startedAt: Date.now(),
      },
      memberAId
    );
    assert(incomingCount === 0, 'B4. incoming_call not addressed to current user is ignored');

    // Expired ringing incoming_call (>30s) should never trigger incoming call UI
    rtcService.handleIncomingEvent(
      'incoming_call',
      {
        callId: 'call_expired_ringing',
        initiator: { id: memberBId, nickname: 'Bob', avatar: '👤' },
        callee: { id: memberAId, nickname: 'Alice', avatar: '👤' },
        mediaKind: 'audio',
        status: 'ringing',
        startedAt: Date.now() - 35_000,
      },
      memberAId
    );
    assert(incomingCount === 0, 'B5. Expired ringing incoming_call (>30s) never restores incoming banner');

    // Non-ringing incoming_call should never trigger incoming call UI
    rtcService.handleIncomingEvent(
      'incoming_call',
      {
        callId: 'call_already_ended',
        initiator: { id: memberBId, nickname: 'Bob', avatar: '👤' },
        callee: { id: memberAId, nickname: 'Alice', avatar: '👤' },
        mediaKind: 'audio',
        status: 'missed',
        startedAt: Date.now(),
      },
      memberAId
    );
    assert(incomingCount === 0, 'B6. Non-ringing incoming_call status (missed/ended) is rejected');

    // Valid ringing incoming_call triggers once, then call_timeout transitions to 'missed'/'No answer' and blocks duplicate call_ended
    rtcService.handleIncomingEvent(
      'incoming_call',
      {
        callId: 'call_valid_ringing',
        initiator: { id: memberBId, nickname: 'Bob', avatar: '👤' },
        callee: { id: memberAId, nickname: 'Alice', avatar: '👤' },
        mediaKind: 'audio',
        status: 'ringing',
        startedAt: Date.now(),
      },
      memberAId
    );
    rtcService.handleIncomingEvent(
      'call_timeout',
      {
        callId: 'call_valid_ringing',
        outcome: 'no_answer',
        reason: 'Missed call (no answer after 30s)',
      },
      memberAId
    );
    rtcService.handleIncomingEvent(
      'call_ended',
      {
        callId: 'call_valid_ringing',
        reason: 'Duplicate cleanup event',
      },
      memberAId
    );
    const terminalEvents = statusEvents.filter((e) => e.callId === 'call_valid_ringing' && e.status === 'missed');
    const duplicateEnded = statusEvents.filter((e) => e.callId === 'call_valid_ringing' && e.status === 'ended');
    assert(
      incomingCount === 1 &&
        terminalEvents.length === 1 &&
        terminalEvents[0].outcome === 'no_answer' &&
        duplicateEnded.length === 0,
      'B7. Valid ringing call times out to missed/no_answer and suppresses duplicate subsequent terminal events'
    );
  } finally {
    setTestAuthTokenResolver(null);
  }

  // -------------------------------------------------------------------------
  // MODULE C: Friend Request Floating Notifications
  // -------------------------------------------------------------------------
  const makeConn = (overrides: Partial<UserConnection> = {}): UserConnection => ({
    id: 'conn_1',
    requesterId: memberBId,
    requesterNickname: 'Bob',
    requesterAvatar: '/api/profile/avatar/' + memberBId,
    recipientId: memberAId,
    recipientNickname: 'Alice',
    recipientAvatar: '👤',
    status: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  });

  const dismissed = new Set<string>(['conn_dismissed']);
  const blocked = new Set<string>(['blocked_user_1']);
  const filtered = filterIncomingFriendRequests(
    [
      makeConn({ id: 'conn_1', requesterId: memberBId }),
      makeConn({ id: 'conn_dup_id', requesterId: memberBId }), // duplicate requester
      makeConn({ id: 'conn_self', requesterId: memberAId, recipientId: memberAId }), // self
      makeConn({ id: 'conn_outgoing', requesterId: memberAId, recipientId: memberBId }), // outgoing
      makeConn({ id: 'conn_accepted', status: 'accepted' }), // non-pending
      makeConn({ id: 'conn_dismissed', requesterId: 'requester_dismissed' }), // dismissed
      makeConn({ id: 'conn_blocked', requesterId: 'blocked_user_1' }), // blocked sender
    ],
    memberAId,
    dismissed,
    blocked
  );
  assert(
    filtered.length === 1 && filtered[0].id === 'conn_1',
    'C1. filterIncomingFriendRequests enforces pending/recipient/non-self/dedupe/dismissed/blocked invariants'
  );

  const mergedDup = mergeIncomingFriendRequest(filtered, makeConn({ id: 'conn_1' }), memberAId, dismissed, blocked);
  assert(
    mergedDup.length === 1,
    'C2. mergeIncomingFriendRequest deduplicates realtime event against already-loaded request'
  );

  // Re-sent friend request after old request dismissed gets new ID -> appears cleanly
  const mergedResent = mergeIncomingFriendRequest(
    filtered,
    makeConn({ id: 'conn_new_after_dismiss', requesterId: 'requester_dismissed', requesterNickname: 'Charlie' }),
    memberAId,
    dismissed,
    blocked
  );
  assert(
    mergedResent.length === 2 && mergedResent[0].id === 'conn_new_after_dismiss',
    'C3. Re-sent friend request with new connection ID appears even when prior ID was dismissed'
  );

  const afterRemove = removeFriendRequestNotification(mergedResent, { removedId: 'conn_1' });
  assert(
    afterRemove.length === 1 && afterRemove[0].id === 'conn_new_after_dismiss',
    'C4. removeFriendRequestNotification removes targeted notification immediately without affecting others'
  );

  // Source & Route Wiring Assertions
  const friendNotifSrc = fs.readFileSync(
    path.resolve('src/components/chat/FriendRequestNotifications.tsx'),
    'utf-8'
  );
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8');
  const routerSrc = fs.readFileSync(path.resolve('src/context/RouterContext.tsx'), 'utf-8');
  const dashboardSrc = fs.readFileSync(path.resolve('src/pages/MemberDashboardPage.tsx'), 'utf-8');
  const workerSrc = fs.readFileSync(path.resolve('src/worker.ts'), 'utf-8');
  const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');

  assert(
    friendNotifSrc.includes('!user.isGuest') &&
      friendNotifSrc.includes('if (!isEligibleMember || requests.length === 0)') &&
      friendNotifSrc.includes('You received a friend request from {senderName}.') &&
      friendNotifSrc.includes("navigate('/user/dashboard', { tab: 'connections' })"),
    'C5. FriendRequestNotifications restricts rendering strictly to registered members, shows exact copy, and routes to dashboard connections tab'
  );
  assert(
    appSrc.includes('<FriendRequestNotifications />'),
    'C6. App.tsx mounts FriendRequestNotifications inside PublicWidgets'
  );
  assert(
    routerSrc.includes("path === '/user/dashboard'") &&
      routerSrc.includes('params: queryParams') &&
      dashboardSrc.includes("raw === 'connections'"),
    'C7. RouterContext passes queryParams for /user/dashboard?tab=connections and MemberDashboardPage honors tab param'
  );
  assert(
    workerSrc.includes("'friend_request_received'") &&
      workerSrc.includes("'friend_request_updated'") &&
      serverSrc.includes("'friend_request_received'") &&
      serverSrc.includes("'friend_request_updated'"),
    'C8. Both worker.ts and server.ts emit realtime friend_request_received and friend_request_updated notifications'
  );

  console.log(`\nSummary: ${passed}/${total} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
