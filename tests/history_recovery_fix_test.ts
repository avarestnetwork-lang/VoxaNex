/**
 * ChatLustora — Comprehensive History Recovery & Private Discovery Regression Test Suite
 *
 * Covers:
 * 1. Public Room History:
 *    - Slug -> UUID resolution (`bangla`, `room-bangla`, explicit UUIDs)
 *    - Returning member & guest reading persisted history in chronological order
 *    - Guest `vx_gst_` token NEVER forwarded to PostgREST Authorization header
 *    - Worker HTTP 502 on DB errors (never masked as HTTP 200 empty array)
 *    - `databaseService.getRoomMessagesDetailed` error vs genuine empty distinction
 *    - Adult room fail-closed HTTP 401/403 (never bypassed by fallback)
 *    - Cursor pagination (`before`) and `reconcileRoomMessages` cross-room / realtime dedup
 * 2. Private Conversation History & Discovery:
 *    - Shared deterministic UUID stability and symmetry (`convId(A,B) === convId(B,A)`)
 *    - Schema compatibility when `conversation_participants.guest_id` does NOT exist (400/PGRST204 fallback to `user_id`)
 *    - `GET /api/chat/conversations/list` returns canonical UUIDs + authoritative `conversationDetails` sorted newest-first
 *    - Registered member refresh/reload restores persisted DMs for BOTH participants; 3rd party receives 403
 *    - Legacy `conv_userA_userB` resolves to canonical UUID; re-initializing reuses existing conversation without duplicates
 *    - Guest DM behavior matches verified schema (returns `[]` on list, `501` explicit schema limitation on create)
 *    - `messagingService.fetchUserConversationsDetailed` preserves `partnerId`, `partnerNickname`, `partnerAvatar` without UUID slicing
 *    - Source-level verification that `PrivateMessagingPage.tsx`, `PrivateChatContext.tsx`, `PublicChatPage.tsx`, `VoiceWebcamPage.tsx` use `fetchUserConversationsDetailed` and do not parse UUIDs as `conv_userA_userB`
 */

import * as fs from 'fs';
import { createClient } from '@supabase/supabase-js';

// Minimal Node browser shims before importing app modules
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
    pushState: (_s: unknown, _t: string, u: string) => {
      currentPath = u;
    },
    replaceState: (_s: unknown, _t: string, u: string) => {
      currentPath = u;
    },
  },
  scrollTo: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

import worker from '../src/worker';
import { databaseService } from '../src/services/databaseService';
import { messagingService, setTestAuthTokenResolver } from '../src/services/messagingService';
import { createGuestSession } from '../src/server/guestSessionManager';
import { reconcileRoomMessages } from '../src/pages/PublicChatPage';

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
  const h = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = toBase64Url(
    JSON.stringify({
      sub: userId,
      id: userId,
      aud: 'authenticated',
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
  return `${h}.${p}.mock_sig`;
}

async function computeTokenHash(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function runTests() {
  console.log('\n=============================================================');
  console.log('  CHATLUSTORA — HISTORY RECOVERY & DISCOVERY REGRESSION TESTS');
  console.log('=============================================================\n');

  const originalFetch = globalThis.fetch;
  const mockServiceKey = 'sb_service_role_history_test_2026';
  const mockAnonKey = 'sb_anon_history_test_2026';
  process.env.GUEST_SESSION_SECRET = 'history_recovery_test_secret_2026';

  const roomBanglaUuid = '11111111-1111-4111-8111-111111111111';
  const roomAdultUuid = '22222222-2222-4222-8222-222222222222';
  const userAId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const userBId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const userCId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const jwtA = createMockJwt(userAId);
  const jwtB = createMockJwt(userBId);
  const jwtC = createMockJwt(userCId);

  const guestRes = createGuestSession({
    nickname: 'GuestReader',
    avatar: '⚡',
    languagePref: 'en',
    is18Verified: false,
    ipAddress: '127.0.0.1',
  });
  const guestId = guestRes.session!.id;
  const guestToken = guestRes.session!.token;
  const guestHash = await computeTokenHash(guestToken);

  const convABUuid = await databaseService.getDeterministicConvId(userAId, userBId);
  const convBAUuid = await databaseService.getDeterministicConvId(userBId, userAId);
  const convACUuid = await databaseService.getDeterministicConvId(userAId, userCId);

  // State controlled per test scenario
  let forceRoomMessagesDbError = false;
  let forceConvListDbError = false;
  let simulateMissingGuestIdColumn = true; // Matches real core schema!
  let workerUnexpectedEmptyRoomOnce = false;
  let forcePublicWorker500Once = false;
  let currentAuthToken: string | null = jwtA;

  const publicRoomMessages = [
    {
      id: 'pub-msg-1',
      room_id: roomBanglaUuid,
      sender_user_id: userAId,
      sender_guest_id: null,
      sender_nickname: 'Alice',
      sender_avatar: '🌸',
      content: 'First historical message',
      created_at: '2026-11-20T10:00:00.000Z',
      is_system: false,
    },
    {
      id: 'pub-msg-2',
      room_id: roomBanglaUuid,
      sender_user_id: null,
      sender_guest_id: guestId,
      sender_nickname: 'GuestReader',
      sender_avatar: '⚡',
      content: 'Second historical message',
      created_at: '2026-11-20T10:05:00.000Z',
      is_system: false,
    },
    {
      id: 'pub-msg-3',
      room_id: roomBanglaUuid,
      sender_user_id: userBId,
      sender_guest_id: null,
      sender_nickname: 'Bob',
      sender_avatar: '🛡️',
      content: 'Latest historical message',
      created_at: '2026-11-20T10:10:00.000Z',
      is_system: false,
    },
  ];

  const dmMessages = [
    {
      id: 'dm-msg-1',
      conversation_id: convABUuid,
      sender_user_id: userAId,
      sender_guest_id: null,
      sender_nickname: 'Alice',
      sender_avatar: '🌸',
      content: 'Hi Bob from last week',
      created_at: '2026-11-25T08:00:00.000Z',
    },
    {
      id: 'dm-msg-2',
      conversation_id: convABUuid,
      sender_user_id: userBId,
      sender_guest_id: null,
      sender_nickname: 'Bob',
      sender_avatar: '🛡️',
      content: 'Hey Alice, still here!',
      created_at: '2026-11-25T08:02:00.000Z',
    },
  ];

  const dmParticipants: Array<{ id: string; conversation_id: string; user_id: string }> = [
    { id: 'cp-1', conversation_id: convABUuid, user_id: userAId },
    { id: 'cp-2', conversation_id: convABUuid, user_id: userBId },
    { id: 'cp-3', conversation_id: convACUuid, user_id: userAId },
    { id: 'cp-4', conversation_id: convACUuid, user_id: userCId },
  ];

  const restCalls: Array<{ url: string; auth: string }> = [];

  const env = {
    SUPABASE_URL: 'https://supabase.history.test',
    SUPABASE_ANON_KEY: mockAnonKey,
    SUPABASE_SERVICE_ROLE_KEY: mockServiceKey,
    GUEST_SESSION_SECRET: process.env.GUEST_SESSION_SECRET,
    ENVIRONMENT: 'development',
    DEV: true,
  };

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    const urlObj = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();
    const headersObj = new Headers(init?.headers || {});
    const authHeader = headersObj.get('authorization') || headersObj.get('Authorization') || '';

    // Route client API calls straight into worker.fetch
    if (urlObj.origin === 'https://chatlustora.test' || urlObj.pathname.startsWith('/api/')) {
      if (forcePublicWorker500Once && urlObj.pathname.includes('/api/chat/rooms/') && method === 'GET') {
        forcePublicWorker500Once = false;
        return new Response(JSON.stringify({ success: false, error: 'Simulated Worker 500' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (workerUnexpectedEmptyRoomOnce && urlObj.pathname.includes('/api/chat/rooms/') && method === 'GET') {
        workerUnexpectedEmptyRoomOnce = false;
        return new Response(JSON.stringify({ success: true, messages: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const req = new Request(urlStr, init);
      return await worker.fetch(req, env, {} as any);
    }

    restCalls.push({ url: urlStr, auth: authHeader });

    // Supabase Auth check
    if (urlObj.pathname.includes('/auth/v1/user')) {
      if (authHeader.includes(jwtA)) return new Response(JSON.stringify({ id: userAId }), { status: 200 });
      if (authHeader.includes(jwtB)) return new Response(JSON.stringify({ id: userBId }), { status: 200 });
      if (authHeader.includes(jwtC)) return new Response(JSON.stringify({ id: userCId }), { status: 200 });
      return new Response(JSON.stringify({ error: 'Invalid JWT' }), { status: 401 });
    }

    // Supabase guest_sessions lookup
    if (urlObj.pathname.includes('/rest/v1/guest_sessions')) {
      const hashParam = urlObj.searchParams.get('session_token_hash') || '';
      const hashVal = hashParam.replace(/^eq\./, '');
      if (hashVal === guestHash) {
        return new Response(
          JSON.stringify([
            {
              id: guestId,
              session_token_hash: guestHash,
              nickname: 'GuestReader',
              avatar: '⚡',
              is_revoked: false,
              is_18_verified: false,
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Supabase chat_rooms lookup
    if (urlObj.pathname.includes('/rest/v1/chat_rooms')) {
      const slugParam = (urlObj.searchParams.get('slug') || '').replace(/^eq\./, '');
      if (slugParam === 'bangla') {
        const accept = headersObj.get('accept') || '';
        const row = { id: roomBanglaUuid, slug: 'bangla' };
        return new Response(
          JSON.stringify(accept.includes('vnd.pgrst.object') ? row : [row]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (slugParam === 'sex') {
        const accept = headersObj.get('accept') || '';
        const row = { id: roomAdultUuid, slug: 'sex' };
        return new Response(
          JSON.stringify(accept.includes('vnd.pgrst.object') ? row : [row]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Supabase profiles lookup
    if (urlObj.pathname.includes('/rest/v1/profiles')) {
      const allProfiles = [
        { id: userAId, nickname: 'Alice', avatar_url: '🌸' },
        { id: userBId, nickname: 'Bob', avatar_url: '🛡️' },
        { id: userCId, nickname: 'Charlie', avatar_url: '💬' },
      ];
      const idFilter = urlObj.searchParams.get('id') || '';
      const matched = allProfiles.filter((p) => idFilter.includes(p.id));
      return new Response(JSON.stringify(matched.length ? matched : allProfiles), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Supabase conversations insert
    if (urlObj.pathname === '/rest/v1/conversations') {
      return new Response(JSON.stringify([]), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }

    // Supabase conversation_participants (explicitly mirrors core schema without guest_id!)
    if (urlObj.pathname.includes('/rest/v1/conversation_participants')) {
      if (forceConvListDbError) {
        return new Response(JSON.stringify({ message: 'Simulated DB outage' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const selectParam = urlObj.searchParams.get('select') || '';
      const guestFilter = urlObj.searchParams.get('guest_id') || '';
      if (simulateMissingGuestIdColumn && (selectParam.includes('guest_id') || guestFilter)) {
        return new Response(
          JSON.stringify({
            code: '42703',
            message: 'column conversation_participants.guest_id does not exist',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (method === 'POST') {
        const payload = JSON.parse((init?.body as string) || '{}');
        if (payload.conversation_id && payload.user_id) {
          const exists = dmParticipants.some(
            (p) => p.conversation_id === payload.conversation_id && p.user_id === payload.user_id
          );
          if (!exists) {
            dmParticipants.push({
              id: `cp-${dmParticipants.length + 1}`,
              conversation_id: payload.conversation_id,
              user_id: payload.user_id,
            });
          }
        }
        return new Response(JSON.stringify([]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      const convFilter = urlObj.searchParams.get('conversation_id') || '';
      const userFilter = (urlObj.searchParams.get('user_id') || '').replace(/^eq\./, '');

      let rows = [...dmParticipants];
      if (convFilter.startsWith('eq.')) {
        const targetConv = convFilter.slice(3);
        rows = rows.filter((r) => r.conversation_id === targetConv);
      } else if (convFilter.startsWith('in.(')) {
        const ids = convFilter.slice(4, -1).split(',');
        rows = rows.filter((r) => ids.includes(r.conversation_id));
      }
      if (userFilter) {
        rows = rows.filter((r) => r.user_id === userFilter);
      }

      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Supabase messages REST
    if (urlObj.pathname.includes('/rest/v1/messages')) {
      const roomFilter = urlObj.searchParams.get('room_id');
      const convFilter = urlObj.searchParams.get('conversation_id');

      if (roomFilter) {
        if (forceRoomMessagesDbError) {
          return new Response(JSON.stringify({ message: 'Simulated room DB failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const targetRoomId = roomFilter.replace(/^eq\./, '');
        let rows = publicRoomMessages.filter((m) => m.room_id === targetRoomId);
        const ltTs = urlObj.searchParams.get('created_at')?.replace(/^lt\./, '');
        if (ltTs) {
          rows = rows.filter((m) => new Date(m.created_at).getTime() < new Date(ltTs).getTime());
        }
        const orderParam = urlObj.searchParams.get('order') || '';
        if (orderParam.includes('created_at.desc')) {
          rows = [...rows].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        }
        const limitVal = parseInt(urlObj.searchParams.get('limit') || '50', 10);
        rows = rows.slice(0, limitVal);
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (convFilter) {
        let rows: any[] = [];
        if (convFilter.startsWith('eq.')) {
          const targetConv = convFilter.slice(3);
          rows = dmMessages.filter((m) => m.conversation_id === targetConv);
        } else if (convFilter.startsWith('in.(')) {
          const ids = convFilter.slice(4, -1).split(',');
          rows = dmMessages.filter((m) => ids.includes(m.conversation_id));
        }
        const orderParam = urlObj.searchParams.get('order') || '';
        if (orderParam.includes('created_at.desc')) {
          rows = [...rows].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
        } else {
          rows = [...rows].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        }
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  setTestAuthTokenResolver(async () => currentAuthToken);

  try {
    // =========================================================================
    // PART 1: PUBLIC ROOM HISTORY RECOVERY
    // =========================================================================
    console.log('--- Part 1: Public Room History & Error Distinction ---');

    // 1.1 Guest reading public room history via Worker does NOT forward vx_gst_ to PostgREST
    restCalls.length = 0;
    currentAuthToken = guestToken;
    const guestRoomRes = await messagingService.fetchRoomHistory('room-bangla', 50);
    assert(guestRoomRes.success && guestRoomRes.messages.length === 3, '1.1 Guest loads persisted public room history via slug resolution');
    assert(
      guestRoomRes.messages[0].id === 'pub-msg-1' && guestRoomRes.messages[2].id === 'pub-msg-3',
      '1.2 Public messages returned in strict chronological order (oldest -> newest)'
    );
    const leakedGuestAuth = restCalls.some((c) => c.auth.includes('vx_gst_'));
    assert(!leakedGuestAuth, '1.3 Guest vx_gst_ token is NEVER sent as PostgREST Bearer header');

    // 1.2 Pagination (`before` timestamp) retrieves older messages cleanly
    const olderRes = await messagingService.fetchRoomHistory('bangla', 2, '2026-11-20T10:10:00.000Z');
    assert(olderRes.success && olderRes.messages.length === 2, '1.4 Pagination (`before`) retrieves older messages only');
    assert(olderRes.messages.every((m) => m.id !== 'pub-msg-3'), '1.5 Paginated result excludes newer boundary message');

    // 1.3 Worker returns HTTP 502 on PostgREST error rather than silent 200 empty array
    forceRoomMessagesDbError = true;
    const workerErrRes = await worker.fetch(new Request('https://worker.test/api/chat/rooms/room-bangla/messages'), env, {} as any);
    assert(workerErrRes.status === 502, '1.6 Worker returns HTTP 502 on room DB failure instead of masking as HTTP 200 []');
    const failedFetchRes = await messagingService.fetchRoomHistory('room-bangla', 50);
    assert(failedFetchRes.success === false && !!failedFetchRes.error, '1.7 messagingService surfaces error when room history fails');

    // 1.4 databaseService.getRoomMessagesDetailed distinguishes DB error vs genuine empty room vs unresolvable slug
    const supabaseMockClient = createClient('https://supabase.history.test', mockAnonKey);
    const dbErrDetailed = await databaseService.getRoomMessagesDetailed('room-bangla', 50, undefined, supabaseMockClient);
    assert(dbErrDetailed.success === false && !!dbErrDetailed.error, '1.8 getRoomMessagesDetailed returns success:false on DB error');

    forceRoomMessagesDbError = false;
    const dbOkDetailed = await databaseService.getRoomMessagesDetailed('room-bangla', 50, undefined, supabaseMockClient);
    assert(dbOkDetailed.success === true && dbOkDetailed.messages.length === 3, '1.9 getRoomMessagesDetailed resolves room-bangla slug -> UUID and fetches 3 rows');

    const emptyRoomDetailed = await databaseService.getRoomMessagesDetailed(
      '33333333-3333-4333-8333-333333333333',
      50,
      undefined,
      supabaseMockClient
    );
    assert(emptyRoomDetailed.success === true && emptyRoomDetailed.messages.length === 0, '1.10 Empty room UUID returns success:true with 0 messages');

    const invalidSlugDetailed = await databaseService.getRoomMessagesDetailed('nonexistent-room', 50, undefined, supabaseMockClient);
    assert(invalidSlugDetailed.success === false, '1.11 Unresolvable non-UUID slug fails safely without querying messages with invalid UUID');

    // 1.5 Adult room 401/403 is never bypassed by DB fallback
    currentAuthToken = null;
    const adultUnauthRes = await messagingService.fetchRoomHistory('room-sex', 50);
    assert(adultUnauthRes.success === false, '1.12 Adult room denies unauthenticated history access (no fallback bypass)');

    // 1.6 `reconcileRoomMessages` preserves realtime arrival during loading, blocks cross-room leak, deduplicates by ID & clientNonce
    const mergedLiveAndHistory = reconcileRoomMessages({
      prevMessages: [
        {
          id: 'pub-msg-2',
          roomId: 'room-bangla',
          senderId: guestId,
          senderNickname: 'GuestReader',
          senderAvatar: '⚡',
          content: 'Second historical message',
          timestamp: '2026-11-20T10:05:00.000Z',
          status: 'delivered',
        },
        {
          id: 'live-msg-4',
          roomId: 'room-bangla',
          senderId: userAId,
          senderNickname: 'Alice',
          senderAvatar: '🌸',
          content: 'Realtime arrival while loading history',
          timestamp: '2026-11-20T10:15:00.000Z',
          status: 'delivered',
        },
      ],
      incomingMessages: dbOkDetailed.messages,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-bangla',
      mode: 'history_initial',
    });
    assert(
      Array.isArray(mergedLiveAndHistory) &&
        mergedLiveAndHistory.length === 4 &&
        mergedLiveAndHistory.some((m) => m.id === 'live-msg-4') &&
        mergedLiveAndHistory.filter((m) => m.id === 'pub-msg-2').length === 1,
      '1.13 reconcileRoomMessages preserves concurrent realtime message and deduplicates history overlap'
    );
    const crossRoomAttempt = reconcileRoomMessages({
      prevMessages: [],
      incomingMessages: dbOkDetailed.messages,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-international',
      mode: 'history_initial',
    });
    assert(crossRoomAttempt === null, '1.14 reconcileRoomMessages drops stale response after room switch');

    // =========================================================================
    // PART 2: PRIVATE CONVERSATION DISCOVERY, SHARED IDENTITY & SCHEMA COMPAT
    // =========================================================================
    console.log('\n--- Part 2: Private Discovery, Canonical UUIDs & Core Schema Compatibility ---');

    assert(convABUuid === convBAUuid, '2.1 Deterministic conversation UUID is symmetric for both participants');

    // 2.2 `GET /api/chat/conversations/list` works WITHOUT `guest_id` column in `conversation_participants`
    currentAuthToken = jwtA;
    const convListRes = await messagingService.fetchUserConversationsDetailed(userAId, { isGuest: false, userId: userAId });
    assert(convListRes.success === true && convListRes.conversations.length === 2, '2.2 Registered member discovers existing conversations even without guest_id column');
    assert(
      convListRes.conversations[0].id === convABUuid &&
        convListRes.conversations[0].partnerId === userBId &&
        convListRes.conversations[0].partnerNickname === 'Bob' &&
        convListRes.conversations[0].partnerAvatar === '🛡️' &&
        convListRes.conversations[0].lastMessage === 'Hey Alice, still here!',
      '2.3 Conversations sorted newest-first with authoritative partnerId, nickname, avatar, and lastMessage'
    );

    // 2.3 Worker returns HTTP 500 on conversation list DB error (not masked as HTTP 200 [])
    forceConvListDbError = true;
    const workerListErr = await worker.fetch(
      new Request(`https://worker.test/api/chat/conversations/list?userId=${userAId}`, {
        headers: { Authorization: `Bearer ${jwtA}` },
      }),
      env,
      {} as any
    );
    assert(workerListErr.status === 500, '2.4 Worker propagates HTTP 500 when conversation discovery query fails');
    forceConvListDbError = false;

    // 2.4 Both Alice and Bob fetch the exact same persisted private history by canonical UUID
    const aliceDmRes = await messagingService.fetchConversationMessages(convABUuid, userAId, { isGuest: false, userId: userAId });
    assert(aliceDmRes.success && aliceDmRes.messages.length === 2, '2.5 Alice loads persisted DM history using canonical UUID');

    currentAuthToken = jwtB;
    const bobConvListRes = await messagingService.fetchUserConversationsDetailed(userBId, { isGuest: false, userId: userBId });
    assert(
      bobConvListRes.success &&
        bobConvListRes.conversations.length === 1 &&
        bobConvListRes.conversations[0].partnerId === userAId &&
        bobConvListRes.conversations[0].partnerNickname === 'Alice',
      '2.6 Bob sees Alice as partner in his conversation list'
    );
    const bobDmRes = await messagingService.fetchConversationMessages(convABUuid, userBId, { isGuest: false, userId: userBId });
    assert(bobDmRes.success && bobDmRes.messages.length === 2, '2.7 Bob loads the exact same persisted DM history');

    // 2.5 Legacy `conv_userA_userB` resolves to the exact same persisted messages
    const legacyConvRes = await messagingService.fetchConversationMessages(
      `conv_${[userAId, userBId].sort().join('_')}`,
      userBId,
      { isGuest: false, userId: userBId }
    );
    assert(legacyConvRes.success && legacyConvRes.messages.length === 2, '2.8 Legacy conv_A_B ID resolves to the same canonical DM history');

    // 2.6 Unauthorized third user Charlie is denied reading Alice <-> Bob conversation (HTTP 403)
    currentAuthToken = jwtC;
    const charlieSnooping = await messagingService.fetchConversationMessages(convABUuid, userCId, { isGuest: false, userId: userCId });
    assert(charlieSnooping.success === false && charlieSnooping.status === 403, '2.9 Unauthorized 3rd party receives HTTP 403 on private history');

    // 2.7 Re-initializing existing member conversation reuses canonical UUID without duplicates
    currentAuthToken = jwtA;
    const partCountBefore = dmParticipants.length;
    const reinitRes = await messagingService.getOrCreateConversation(userAId, userBId, { isGuest: false, userId: userAId });
    assert(
      reinitRes.success === true && reinitRes.conversationId === convABUuid && dmParticipants.length === partCountBefore,
      '2.10 getOrCreateConversation reuses existing canonical UUID without creating duplicate rows'
    );

    // 2.8 Guest DM schema limitation is handled cleanly & explicitly without schema invention
    currentAuthToken = guestToken;
    const guestListRes = await messagingService.fetchUserConversationsDetailed(guestId, { isGuest: true, userId: guestId });
    assert(guestListRes.success === true && guestListRes.conversations.length === 0, '2.11 Guest conversation list returns empty cleanly when guest_id column is absent');

    const guestInitRes = await messagingService.getOrCreateConversation(guestId, userBId, { isGuest: true, userId: guestId });
    assert(guestInitRes.success === false && guestInitRes.status === 501, '2.12 Guest conversation creation fails explicitly with HTTP 501 schema notice when guest_id column is absent');

    // 2.9 Direct Supabase RLS-authenticated conversation fallback helper works with core schema
    const directDbConvs = await databaseService.getUserConversationsDetailed(userAId, supabaseMockClient);
    assert(
      directDbConvs.success === true &&
        directDbConvs.conversations.length === 2 &&
        directDbConvs.conversations[0].partnerId === userBId,
      '2.13 databaseService.getUserConversationsDetailed resolves partner profiles and latest message cleanly'
    );

    const directDbMsgs = await databaseService.getConversationMessagesDetailed(convABUuid, userAId, supabaseMockClient);
    assert(
      directDbMsgs.success === true && directDbMsgs.messages.length === 2,
      '2.14 databaseService.getConversationMessagesDetailed retrieves persisted DM rows by canonical UUID'
    );

    const directDbLegacyMsgs = await databaseService.getConversationMessagesDetailed(
      `conv_${[userAId, userBId].sort().join('_')}`,
      userAId,
      supabaseMockClient
    );
    assert(
      directDbLegacyMsgs.success === true && directDbLegacyMsgs.messages.length === 2,
      '2.15 databaseService.getConversationMessagesDetailed resolves legacy conv_A_B slug to canonical UUID'
    );

    const directDbBadId = await databaseService.getConversationMessagesDetailed('not-a-valid-uuid', userAId, supabaseMockClient);
    assert(
      directDbBadId.success === false && !!directDbBadId.error,
      '2.16 databaseService.getConversationMessagesDetailed rejects invalid conversation identifier'
    );

    // =========================================================================
    // PART 3: SOURCE-LEVEL UI REGRESSION VERIFICATION
    // =========================================================================
    console.log('\n--- Part 3: UI Integration & UUID Preservation Checks ---');

    const privatePageSrc = fs.readFileSync(new URL('../src/pages/PrivateMessagingPage.tsx', import.meta.url), 'utf-8');
    const privateCtxSrc = fs.readFileSync(new URL('../src/context/PrivateChatContext.tsx', import.meta.url), 'utf-8');
    const voicePageSrc = fs.readFileSync(new URL('../src/pages/VoiceWebcamPage.tsx', import.meta.url), 'utf-8');
    const publicPageSrc = fs.readFileSync(new URL('../src/pages/PublicChatPage.tsx', import.meta.url), 'utf-8');

    assert(
      privatePageSrc.includes('fetchUserConversationsDetailed') &&
        !privatePageSrc.includes("replace('conv_', '')") &&
        !privatePageSrc.includes("'partner'"),
      '3.1 PrivateMessagingPage uses fetchUserConversationsDetailed and removes synthetic UUID-slicing / "partner" fallback'
    );
    assert(
      privateCtxSrc.includes('fetchUserConversationsDetailed') &&
        !privateCtxSrc.includes("convId.replace('conv_', '').split('_')"),
      '3.2 PrivateChatContext hydrates authoritative partner metadata without slicing UUIDs'
    );
    assert(
      voicePageSrc.includes('fetchUserConversationsDetailed') &&
        !voicePageSrc.includes("replace('conv_', '')"),
      '3.3 VoiceWebcamPage uses fetchUserConversationsDetailed for call contacts'
    );
    assert(
      publicPageSrc.includes('fetchUserConversationsDetailed') &&
        publicPageSrc.includes('getDeterministicConvId') &&
        publicPageSrc.includes('historyError'),
      '3.4 PublicChatPage hydrates Participants -> Private tab, resolves canonical UUIDs, and displays room history errors cleanly'
    );

    console.log(`\n=============================================================`);
    console.log(`  HISTORY RECOVERY TESTS COMPLETE: ${passed}/${total} PASSED, ${failed} FAILED`);
    console.log(`=============================================================\n`);
  } finally {
    setTestAuthTokenResolver(null);
    globalThis.fetch = originalFetch;
  }
}

runTests().catch((err) => {
  console.error('History recovery test suite crashed:', err);
  process.exit(1);
});
