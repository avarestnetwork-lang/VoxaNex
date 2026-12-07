/**
 * ChatLustora / VoxaNex — Participant Profile & Friend Connections Test Suite
 *
 * Covers:
 * 1. Registered member sends friend request -> durable persistence in friendships table
 * 2. Recipient accepts request -> status becomes accepted
 * 3. Recipient rejects request -> status becomes rejected (and allows clean re-request later)
 * 4. Sender cancels pending request -> removed cleanly
 * 5. Either friend removes accepted connection -> removed cleanly
 * 6. Duplicate pending / accepted / reverse-pending request rejected (409); self-request rejected (400)
 * 7. Blocked user request rejected bidirectionally (403)
 * 8. Unauthorized user (requester trying to accept own request, third party, mismatched query/body ID) rejected
 * 9. Guest user token rejected (403) on connections API; UI prompts Login/Register
 * 10. Profile preview hides age/gender/country when restricted/undisclosed, never invents flags, removes Community Checked, respects stealth_invisible
 * 11. Existing chatroom actions (PM, Mention, Block, Report, Watch Broadcast) preserved
 * 12. safetyService client integration & MemberDashboard/PublicChat/ProfileSettings wiring invariants
 */

import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import worker from '../src/worker';
import { safetyService } from '../src/services/safetyService';
import { setTestAuthTokenResolver } from '../src/services/messagingService';
import {
  getCountryDisplay,
  sanitizeParticipantPreview,
  resolveConnectionState,
} from '../src/utils/profilePrivacy';
import { UserActionMenu } from '../src/components/chat/UserActionMenu';
import { UserProfileModal } from '../src/components/chat/UserProfileModal';

let totalAssertions = 0;
function assert(condition: boolean, testName: string, detail?: string) {
  totalAssertions++;
  if (!condition) {
    console.error(`❌ [FAILED] ${testName}${detail ? ` — ${detail}` : ''}`);
    process.exitCode = 1;
    throw new Error(`Assertion failed: ${testName}${detail ? ` (${detail})` : ''}`);
  } else {
    console.log(`✅ [PASSED] ${testName}`);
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

interface MockFriendshipRow {
  id: string;
  user_id: string;
  friend_id: string;
  status: 'pending' | 'accepted' | 'rejected';
  created_at: string;
  updated_at: string;
}

interface MockProfileRow {
  id: string;
  nickname: string;
  avatar_url: string;
  bio: string;
  role: string;
  is_18_verified: boolean;
  deleted_at: string | null;
}

interface MockBlockRow {
  blocker_id: string;
  blocked_id: string;
}

function createStatefulSupabaseFetchMock() {
  const aliceId = '11111111-1111-4111-8111-111111111111';
  const bobId = '22222222-2222-4222-8222-222222222222';
  const charlieId = '33333333-3333-4333-8333-333333333333';

  const tokens: Record<string, string> = {
    [aliceId]: createMockJwt(aliceId),
    [bobId]: createMockJwt(bobId),
    [charlieId]: createMockJwt(charlieId),
  };

  const profiles: MockProfileRow[] = [
    {
      id: aliceId,
      nickname: 'AliceBD',
      avatar_url: '🦊',
      bio: 'Dhaka member',
      role: 'user',
      is_18_verified: true,
      deleted_at: null,
    },
    {
      id: bobId,
      nickname: 'BobMember',
      avatar_url: '🦁',
      bio: 'Loves live rooms',
      role: 'user',
      is_18_verified: true,
      deleted_at: null,
    },
    {
      id: charlieId,
      nickname: 'CharlieHidden',
      avatar_url: '🎭',
      bio: 'Private bio',
      role: 'user',
      is_18_verified: false,
      deleted_at: null,
    },
  ];

  const authUsers: Record<string, any> = {
    [aliceId]: {
      id: aliceId,
      user_metadata: {
        nickname: 'AliceBD',
        gender: 'female',
        age: 24,
        country: 'BD',
        show_age: true,
        show_gender: true,
        show_country: true,
        online_visibility: 'online',
      },
    },
    [bobId]: {
      id: bobId,
      user_metadata: {
        nickname: 'BobMember',
        gender: 'male',
        age: 27,
        country: 'US',
        show_age: true,
        show_gender: true,
        show_country: true,
        online_visibility: 'online',
      },
    },
    [charlieId]: {
      id: charlieId,
      user_metadata: {
        nickname: 'CharlieHidden',
        gender: 'male',
        age: 31,
        country: 'GB',
        show_age: false,
        show_gender: false,
        show_country: false,
        online_visibility: 'stealth_invisible',
      },
    },
  };

  const friendships: MockFriendshipRow[] = [];
  const blocks: MockBlockRow[] = [];
  const guestRows: any[] = [];
  let seq = 1;

  const matchesEqFilters = (row: Record<string, any>, searchParams: URLSearchParams): boolean => {
    for (const [key, val] of searchParams.entries()) {
      if (key === 'select' || key === 'order' || key === 'limit') continue;
      if (key === 'or') {
        // Basic parser for `(a.eq.x,b.eq.y)` or `and(user_id.eq.X,friend_id.eq.Y),and(...)`
        const inner = val.replace(/^\(/, '').replace(/\)$/, '');
        if (inner.includes('and(')) {
          const branches = inner.match(/and\([^)]+\)/g) || [];
          const anyBranchMatch = branches.some((b) => {
            const parts = b.slice(4, -1).split(',');
            return parts.every((p) => {
              const [col, op, target] = p.split('.');
              if (op === 'eq') return String(row[col]) === target;
              return true;
            });
          });
          if (!anyBranchMatch) return false;
        } else {
          const parts = inner.split(',');
          const anyMatch = parts.some((p) => {
            const [col, op, target] = p.split('.');
            if (op === 'eq') return String(row[col]) === target;
            return true;
          });
          if (!anyMatch) return false;
        }
        continue;
      }
      if (val.startsWith('eq.')) {
        const expected = val.slice(3);
        if (String(row[key]) !== expected) return false;
      } else if (val.startsWith('in.(')) {
        const items = val.slice(4, -1).split(',');
        if (!items.includes(String(row[key]))) return false;
      }
    }
    return true;
  };

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString();
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : input instanceof Request && method !== 'GET'
        ? await input.clone().text().catch(() => '')
        : '';

    const getHeader = (name: string): string => {
      if (init?.headers instanceof Headers) return init.headers.get(name) || '';
      if (init?.headers && typeof init.headers === 'object') {
        const found = Object.entries(init.headers as Record<string, string>).find(
          ([k]) => k.toLowerCase() === name.toLowerCase()
        );
        if (found) return found[1];
      }
      if (input instanceof Request) return input.headers.get(name) || '';
      return '';
    };

    // Route frontend relative `/api/*` directly into real worker.fetch!
    if (rawUrl.startsWith('/api/')) {
      const req = new Request(`https://chatlustora.com${rawUrl}`, {
        method,
        headers: init?.headers,
        body: bodyText || undefined,
      });
      return worker.fetch(req, workerEnv as any, {} as any);
    }

    const parsed = new URL(rawUrl);

    if (parsed.pathname === '/auth/v1/user') {
      const auth = getHeader('Authorization');
      const token = auth.replace(/^Bearer\s+/i, '');
      const matchedEntry = Object.entries(tokens).find(([, t]) => t === token);
      if (!matchedEntry) {
        return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
      }
      return new Response(JSON.stringify(authUsers[matchedEntry[0]]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (parsed.pathname.startsWith('/auth/v1/admin/users/')) {
      const uid = parsed.pathname.split('/').pop() || '';
      if (!authUsers[uid]) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      return new Response(JSON.stringify(authUsers[uid]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (parsed.pathname === '/rest/v1/guest_sessions') {
      if (method === 'POST') {
        const row = bodyText ? JSON.parse(bodyText) : {};
        guestRows.push(row);
        return new Response(JSON.stringify([row]), { status: 201 });
      }
      return new Response(JSON.stringify(guestRows), { status: 200 });
    }

    if (parsed.pathname === '/rest/v1/profiles') {
      const matched = profiles.filter((p) => matchesEqFilters(p, parsed.searchParams));
      return new Response(JSON.stringify(matched), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (parsed.pathname === '/rest/v1/blocks') {
      const matched = blocks.filter((b) => matchesEqFilters(b, parsed.searchParams));
      return new Response(JSON.stringify(matched), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (parsed.pathname === '/rest/v1/friendships') {
      if (method === 'GET') {
        const matched = friendships.filter((f) => matchesEqFilters(f, parsed.searchParams));
        return new Response(JSON.stringify(matched), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'POST') {
        const payload = bodyText ? JSON.parse(bodyText) : {};
        const duplicate = friendships.find(
          (f) => f.user_id === payload.user_id && f.friend_id === payload.friend_id
        );
        if (duplicate) {
          return new Response(JSON.stringify({ message: 'duplicate key value violates unique constraint' }), {
            status: 409,
          });
        }
        const now = new Date().toISOString();
        const row: MockFriendshipRow = {
          id: `aaaaaaaa-0000-4000-8000-${String(seq++).padStart(12, '0')}`,
          user_id: payload.user_id,
          friend_id: payload.friend_id,
          status: payload.status || 'pending',
          created_at: now,
          updated_at: now,
        };
        friendships.push(row);
        return new Response(JSON.stringify([row]), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'PATCH') {
        const payload = bodyText ? JSON.parse(bodyText) : {};
        const updated: MockFriendshipRow[] = [];
        for (const row of friendships) {
          if (matchesEqFilters(row, parsed.searchParams)) {
            Object.assign(row, payload, { updated_at: new Date().toISOString() });
            updated.push(row);
          }
        }
        return new Response(JSON.stringify(updated), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        const removed: MockFriendshipRow[] = [];
        for (let i = friendships.length - 1; i >= 0; i--) {
          if (matchesEqFilters(friendships[i], parsed.searchParams)) {
            removed.push(friendships[i]);
            friendships.splice(i, 1);
          }
        }
        return new Response(JSON.stringify(removed), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    return new Response(JSON.stringify({ error: `Unhandled mock URL ${rawUrl}` }), { status: 404 });
  };

  const workerEnv = {
    ENVIRONMENT: 'development',
    DEV: true,
    GUEST_SESSION_SECRET: 'test_guest_session_secret_1234567890_super_secure',
    SUPABASE_URL: 'https://test-connections.supabase.co',
    SUPABASE_ANON_KEY: 'test_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: 'test_service_role_key',
  };

  return {
    aliceId,
    bobId,
    charlieId,
    tokens,
    friendships,
    blocks,
    profiles,
    authUsers,
    workerEnv,
    mockFetch,
  };
}

async function runTests() {
  console.log('\n====================================================================');
  console.log('  CHATLUSTORA: PARTICIPANT PROFILE & FRIEND CONNECTIONS TEST SUITE');
  console.log('====================================================================\n');

  const originalFetch = globalThis.fetch;
  const mock = createStatefulSupabaseFetchMock();
  globalThis.fetch = mock.mockFetch as any;

  try {
    // -------------------------------------------------------------------------
    // 1. Registered Member sends friend request -> persisted durably
    // -------------------------------------------------------------------------
    console.log('--- 1. Send, Accept, Reject, Cancel & Remove Friend Flows ---');
    setTestAuthTokenResolver(() => mock.tokens[mock.aliceId]);
    const sendRes = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    assert(
      sendRes.success === true &&
        sendRes.connection?.status === 'pending' &&
        sendRes.connection.requesterId === mock.aliceId &&
        sendRes.connection.recipientId === mock.bobId &&
        mock.friendships.length === 1,
      '1.1 Registered member sends friend request and persists pending row'
    );
    const connId1 = sendRes.connection!.id;

    // Duplicate same-direction request rejected with 409
    const dupRes = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    assert(dupRes.success === false && dupRes.status === 409, '1.2 Duplicate pending friend request rejected (409)');

    // Reverse-direction request rejected with 409
    setTestAuthTokenResolver(() => mock.tokens[mock.bobId]);
    const revRes = await safetyService.sendConnectionRequest({ recipientId: mock.aliceId });
    assert(revRes.success === false && revRes.status === 409, '1.3 Reverse-pending friend request rejected (409)');

    // Self-request rejected with 400
    const selfRes = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    assert(selfRes.success === false && selfRes.status === 400, '1.4 Self friend request rejected (400)');

    // Requester (Alice) CANNOT accept own outgoing request!
    setTestAuthTokenResolver(() => mock.tokens[mock.aliceId]);
    const selfAccept = await safetyService.respondConnectionDetailed(connId1, true);
    assert(
      selfAccept.success === false && selfAccept.status === 403,
      '1.5 Requester cannot accept their own sent friend request (403)'
    );

    // Third party (Charlie) CANNOT accept, reject, or cancel Alice->Bob request
    setTestAuthTokenResolver(() => mock.tokens[mock.charlieId]);
    const charlieRespond = await safetyService.respondConnectionDetailed(connId1, true);
    const charlieCancel = await safetyService.cancelOrRemoveConnection(connId1);
    assert(
      charlieRespond.success === false &&
        charlieRespond.status === 403 &&
        charlieCancel.success === false &&
        charlieCancel.status === 403,
      '1.6 Third party cannot respond to or cancel another user connection (403)'
    );

    // Bob (recipient) accepts -> status becomes accepted
    setTestAuthTokenResolver(() => mock.tokens[mock.bobId]);
    const acceptRes = await safetyService.respondConnectionDetailed(connId1, true);
    assert(
      acceptRes.success === true && acceptRes.connection?.status === 'accepted',
      '1.7 Recipient accepts incoming friend request -> accepted'
    );

    // Bob lists connections and sees Alice in accepted
    const bobList = await safetyService.getConnectionsDetailed();
    assert(
      bobList.success &&
        bobList.connections.length === 1 &&
        bobList.connections[0].status === 'accepted' &&
        bobList.connections[0].requesterNickname === 'AliceBD',
      '1.8 Both participants retrieve accepted friendship with enriched profile fields'
    );

    // Duplicate request after acceptance rejected with 409
    const alreadyFriendsRes = await safetyService.sendConnectionRequest({ recipientId: mock.aliceId });
    assert(
      alreadyFriendsRes.success === false && alreadyFriendsRes.status === 409,
      '1.9 Duplicate request to existing friend rejected (409)'
    );

    // Sender (Alice) removes accepted connection
    setTestAuthTokenResolver(() => mock.tokens[mock.aliceId]);
    const removeAccepted = await safetyService.cancelOrRemoveConnection(connId1);
    assert(
      removeAccepted.success === true && mock.friendships.length === 0,
      '1.10 Either friend can remove an accepted connection cleanly'
    );

    // Alice sends again, then cancels while pending
    const sendAgain = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    assert(sendAgain.success && Boolean(sendAgain.connection?.id), '1.11 Re-sending request after removal succeeds');
    const cancelPending = await safetyService.cancelOrRemoveConnection(sendAgain.connection!.id);
    assert(
      cancelPending.success === true && mock.friendships.length === 0,
      '1.12 Sender cancels pending friend request cleanly'
    );

    // Bob rejects incoming request -> status rejected; future re-request cleanly resets to pending
    const sendForReject = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    const rejectConnId = sendForReject.connection!.id;
    setTestAuthTokenResolver(() => mock.tokens[mock.bobId]);
    const rejectRes = await safetyService.respondConnectionDetailed(rejectConnId, false);
    assert(
      rejectRes.success === true && rejectRes.connection?.status === 'rejected',
      '1.13 Recipient rejects incoming friend request -> rejected'
    );
    setTestAuthTokenResolver(() => mock.tokens[mock.aliceId]);
    const reRequestAfterReject = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    assert(
      reRequestAfterReject.success === true && reRequestAfterReject.connection?.status === 'pending',
      '1.14 Re-request after prior rejection cleanly transitions back to pending'
    );
    await safetyService.cancelOrRemoveConnection(reRequestAfterReject.connection!.id);

    // -------------------------------------------------------------------------
    // 2. Blocked User Enforcement & Identity Tampering Rejection
    // -------------------------------------------------------------------------
    console.log('\n--- 2. Block Enforcement & Auth Boundary Tests ---');
    mock.blocks.push({ blocker_id: mock.bobId, blocked_id: mock.aliceId });
    const blockedReq = await safetyService.sendConnectionRequest({ recipientId: mock.bobId });
    assert(
      blockedReq.success === false && blockedReq.status === 403,
      '2.1 Blocked user cannot send friend request (bidirectional 403)'
    );
    mock.blocks.length = 0;

    // Client-supplied ?userId=other or mismatched requesterId rejected by Worker
    const spoofingGet = await worker.fetch(
      new Request(`https://chatlustora.com/api/connections?userId=${mock.bobId}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${mock.tokens[mock.aliceId]}` },
      }),
      mock.workerEnv as any,
      {} as any
    );
    assert(spoofingGet.status === 403, '2.2 Spoofed query ?userId=other rejected with 403');

    const spoofingPost = await worker.fetch(
      new Request('https://chatlustora.com/api/connections/request', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mock.tokens[mock.aliceId]}`,
        },
        body: JSON.stringify({ requesterId: mock.bobId, recipientId: mock.charlieId }),
      }),
      mock.workerEnv as any,
      {} as any
    );
    assert(spoofingPost.status === 403, '2.3 Spoofed body requesterId mismatch rejected with 403');

    const unauthGet = await worker.fetch(
      new Request('https://chatlustora.com/api/connections', { method: 'GET' }),
      mock.workerEnv as any,
      {} as any
    );
    assert(unauthGet.status === 401, '2.4 Unauthenticated GET /api/connections rejected with 401');

    // -------------------------------------------------------------------------
    // 3. Guest User Rejection on Connections API
    // -------------------------------------------------------------------------
    console.log('\n--- 3. Guest Isolation Tests ---');
    const guestSessionRes = await worker.fetch(
      new Request('https://chatlustora.com/api/guest/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'GuestVisitor',
          avatar: '⚡',
          languagePref: 'en',
          ageDeclarationAccepted: true,
        }),
      }),
      mock.workerEnv as any,
      {} as any
    );
    const guestJson = (await guestSessionRes.json()) as any;
    const guestToken = guestJson?.session?.token;
    assert(Boolean(guestToken), '3.1 Created real signed guest token for isolation check');

    const guestConnGet = await worker.fetch(
      new Request('https://chatlustora.com/api/connections', {
        method: 'GET',
        headers: { Authorization: `Bearer ${guestToken}` },
      }),
      mock.workerEnv as any,
      {} as any
    );
    const guestConnReq = await worker.fetch(
      new Request('https://chatlustora.com/api/connections/request', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${guestToken}`,
        },
        body: JSON.stringify({ recipientId: mock.bobId }),
      }),
      mock.workerEnv as any,
      {} as any
    );
    assert(
      guestConnGet.status === 403 && guestConnReq.status === 403,
      '3.2 Guest tokens rejected with HTTP 403 on GET and POST /api/connections*'
    );

    // -------------------------------------------------------------------------
    // 4. Profile Privacy & Country Flag Tests
    // -------------------------------------------------------------------------
    console.log('\n--- 4. Profile Preview Privacy & Sanitization Tests ---');
    // Alice preview: all fields visible
    setTestAuthTokenResolver(() => mock.tokens[mock.bobId]);
    const alicePreviewRes = await safetyService.getParticipantProfilePreview(mock.aliceId);
    assert(
      alicePreviewRes.success === true &&
        alicePreviewRes.profile?.age === 24 &&
        alicePreviewRes.profile?.gender === 'female' &&
        alicePreviewRes.profile?.country === 'BD',
      '4.1 Permitted member profile preview returns disclosed age, gender, and country'
    );

    // Charlie preview: show_age=false, show_gender=false, show_country=false, stealth_invisible
    const charliePreviewRes = await safetyService.getParticipantProfilePreview(mock.charlieId);
    assert(
      charliePreviewRes.success === true &&
        charliePreviewRes.profile?.age === undefined &&
        charliePreviewRes.profile?.gender === undefined &&
        charliePreviewRes.profile?.country === undefined &&
        charliePreviewRes.profile?.onlineVisibility === 'stealth_invisible' &&
        charliePreviewRes.profile?.isOnline === false,
      '4.2 Restricted profile preview strips hidden age, gender, country and enforces stealth offline'
    );

    // Country lookup never invents flags
    assert(
      getCountryDisplay('BD')?.flag === '🇧🇩' &&
        getCountryDisplay('United States')?.code === 'US' &&
        getCountryDisplay('') === null &&
        getCountryDisplay(undefined) === null &&
        getCountryDisplay('XX') === null &&
        getCountryDisplay('Atlantis') === null,
      '4.3 getCountryDisplay resolves valid countries and returns null without inventing default flags'
    );

    // sanitizeParticipantPreview strips prefer_not_to_say
    const sanitizedUndisclosed = sanitizeParticipantPreview({
      id: 'u1',
      nickname: 'TestUser',
      avatar: '🦊',
      isGuest: false,
      gender: 'prefer_not_to_say',
      age: 15, // below 18 -> invalid/stripped
      country: 'ZZ',
      isOnline: true,
    });
    assert(
      sanitizedUndisclosed.gender === undefined &&
        sanitizedUndisclosed.age === undefined &&
        sanitizedUndisclosed.country === undefined,
      '4.4 sanitizeParticipantPreview strips prefer_not_to_say, invalid age, and unknown country'
    );

    // resolveConnectionState helper
    const resolvedState = resolveConnectionState({
      connections: [
        {
          id: 'c1',
          requesterId: mock.aliceId,
          requesterNickname: 'AliceBD',
          requesterAvatar: '🦊',
          recipientId: mock.bobId,
          recipientNickname: 'BobMember',
          recipientAvatar: '🦁',
          status: 'pending',
          createdAt: new Date().toISOString(),
        },
      ],
      currentUserId: mock.aliceId,
      targetUserId: mock.bobId,
    });
    assert(
      resolvedState.state === 'outgoing_pending' && resolvedState.connection?.id === 'c1',
      '4.5 resolveConnectionState maps directional pending status accurately'
    );

    // -------------------------------------------------------------------------
    // 5. UI Component Render & Regression Safety
    // -------------------------------------------------------------------------
    console.log('\n--- 5. UI Components & Regression Invariants ---');
    const menuNoneHtml = renderToStaticMarkup(
      React.createElement(UserActionMenu, {
        member: { id: mock.bobId, nickname: 'BobMember', avatar: '🦁', gender: 'male', isGuest: false },
        position: { x: 100, y: 100 },
        onClose: () => {},
        onOpenPrivateChat: () => {},
        onMention: () => {},
        onViewProfile: () => {},
        onBlockUser: () => {},
        onReportUser: () => {},
        connectionState: 'none',
        onAddFriend: () => {},
      })
    );
    assert(
      menuNoneHtml.includes('Add Friend') &&
        menuNoneHtml.includes('Private Message') &&
        menuNoneHtml.includes('Mention in Group') &&
        menuNoneHtml.includes('View Profile') &&
        menuNoneHtml.includes('Copy Username') &&
        menuNoneHtml.includes('Block / Mute') &&
        menuNoneHtml.includes('Report User'),
      '5.1 UserActionMenu preserves all existing chatroom actions alongside Add Friend'
    );

    const menuIncomingHtml = renderToStaticMarkup(
      React.createElement(UserActionMenu, {
        member: { id: mock.bobId, nickname: 'BobMember', avatar: '🦁', isGuest: false },
        position: { x: 100, y: 100 },
        onClose: () => {},
        onOpenPrivateChat: () => {},
        onMention: () => {},
        onViewProfile: () => {},
        onBlockUser: () => {},
        onReportUser: () => {},
        connectionState: 'incoming_pending',
        connectionId: 'conn-1',
        onRespondFriendRequest: () => {},
      })
    );
    assert(
      menuIncomingHtml.includes('Accept') && menuIncomingHtml.includes('Reject'),
      '5.2 UserActionMenu renders Accept/Reject for incoming requests'
    );

    const menuGuestHtml = renderToStaticMarkup(
      React.createElement(UserActionMenu, {
        member: { id: mock.bobId, nickname: 'BobMember', avatar: '🦁', isGuest: false },
        position: { x: 100, y: 100 },
        onClose: () => {},
        onOpenPrivateChat: () => {},
        onMention: () => {},
        onViewProfile: () => {},
        onBlockUser: () => {},
        onReportUser: () => {},
        isViewerGuest: true,
        onPromptGuestAuth: () => {},
      })
    );
    assert(
      menuGuestHtml.includes('Login or register to connect'),
      '5.3 UserActionMenu prompts guests to Login/Register instead of sending invalid request'
    );

    const modalVisibleHtml = renderToStaticMarkup(
      React.createElement(UserProfileModal, {
        isOpen: true,
        onClose: () => {},
        member: {
          id: mock.aliceId,
          nickname: 'AliceBD',
          avatar: '🦊',
          isGuest: false,
          gender: 'female',
          age: 24,
          country: 'BD',
          showAge: true,
          showGender: true,
          showCountry: true,
          isOnline: true,
          is18Verified: true,
        },
        onOpenPrivateChat: () => {},
        onMention: () => {},
        onBlockUser: () => {},
        connectionState: 'accepted',
        connectionId: 'conn-2',
        onRemoveFriend: () => {},
      })
    );
    assert(
      modalVisibleHtml.includes('24 yrs') &&
        modalVisibleHtml.includes('Female') &&
        modalVisibleHtml.includes('🇧🇩') &&
        modalVisibleHtml.includes('Bangladesh') &&
        modalVisibleHtml.includes('Online') &&
        modalVisibleHtml.includes('Friends') &&
        modalVisibleHtml.includes('Remove Friend') &&
        !modalVisibleHtml.includes('Community Checked') &&
        !modalVisibleHtml.includes('Online in Room'),
      '5.4 UserProfileModal shows disclosed profile details, real Online status, Friends state, and no fabricated badges'
    );

    const modalHiddenHtml = renderToStaticMarkup(
      React.createElement(UserProfileModal, {
        isOpen: true,
        onClose: () => {},
        member: {
          id: mock.charlieId,
          nickname: 'CharlieHidden',
          avatar: '🎭',
          isGuest: false,
          gender: 'male',
          age: 31,
          country: 'GB',
          showAge: false,
          showGender: false,
          showCountry: false,
          onlineVisibility: 'stealth_invisible',
          isOnline: true,
        },
        onOpenPrivateChat: () => {},
        onMention: () => {},
        onBlockUser: () => {},
        connectionState: 'none',
        onAddFriend: () => {},
      })
    );
    assert(
      !modalHiddenHtml.includes('31 yrs') &&
        !modalHiddenHtml.includes('Male') &&
        !modalHiddenHtml.includes('♂') &&
        !modalHiddenHtml.includes('🇬🇧') &&
        !modalHiddenHtml.includes('United Kingdom') &&
        modalHiddenHtml.includes('Offline') &&
        !modalHiddenHtml.includes('Online<'),
      '5.5 UserProfileModal hides restricted age/gender/country and treats stealth_invisible as Offline'
    );

    // Source wiring checks
    const dashboardSrc = fs.readFileSync(path.resolve('src/pages/MemberDashboardPage.tsx'), 'utf-8');
    const chatPageSrc = fs.readFileSync(path.resolve('src/pages/PublicChatPage.tsx'), 'utf-8');
    const settingsSrc = fs.readFileSync(path.resolve('src/pages/ProfileSettingsPage.tsx'), 'utf-8');
    assert(
      dashboardSrc.includes('Incoming Requests') &&
        dashboardSrc.includes('Sent Requests') &&
        dashboardSrc.includes('handleCancelOrRemoveConnection') &&
        chatPageSrc.includes('guestFriendPromptOpen') &&
        chatPageSrc.includes('handleOpenProfilePreview') &&
        settingsSrc.includes("c.status === 'accepted'"),
      '5.6 PublicChatPage, MemberDashboardPage, and ProfileSettingsPage properly wired'
    );

    console.log('\n====================================================================');
    console.log(`  ALL CONNECTIONS & PROFILE TESTS PASSED (${totalAssertions} assertions)`);
    console.log('====================================================================\n');
  } finally {
    setTestAuthTokenResolver(null);
    globalThis.fetch = originalFetch;
  }
}

runTests().catch((err) => {
  console.error('Participant Profile & Friend Connections test suite failed:', err);
  process.exit(1);
});
