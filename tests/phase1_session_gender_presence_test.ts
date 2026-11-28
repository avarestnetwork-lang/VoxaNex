import * as fs from 'fs';
import * as path from 'path';
import { createClient } from '@supabase/supabase-js';

// Minimal Node browser shims before importing React contexts/services
const storageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => {
    storageMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    storageMap.delete(k);
  },
  clear: () => {
    storageMap.clear();
  },
  get length() {
    return storageMap.size;
  },
  key: (idx: number) => Array.from(storageMap.keys())[idx] ?? null,
};

let currentPathname = '/';
(globalThis as any).window = {
  location: {
    origin: 'https://chatlustora.test',
    get pathname() {
      return currentPathname;
    },
    set pathname(v: string) {
      currentPathname = v;
    },
    get href() {
      return `https://chatlustora.test${currentPathname}`;
    },
  },
  history: {
    pushState: (_s: unknown, _t: string, url: string) => {
      currentPathname = url;
    },
    replaceState: (_s: unknown, _t: string, url: string) => {
      currentPathname = url;
    },
    back: () => {},
  },
  scrollTo: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

if (typeof (globalThis as any).document === 'undefined') {
  (globalThis as any).document = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import worker from '../src/worker';
import { guestSessionService } from '../src/services/guestSessionService';
import {
  authService,
  persistMemberAgeDeclaration,
  getPersistedMemberAgeDeclaration,
  clearPersistedMemberAgeDeclaration,
} from '../src/services/authService';
import { resolveRoomJoinNavigation } from '../src/pages/RoomDirectoryPage';
import {
  getGenderInfo,
  GenderBadge,
  reconcileRoomMessages,
  resolvePresenceRosterUpdate,
  revalidateRoomSessionAndAccess,
} from '../src/pages/PublicChatPage';
import { UserProfileModal } from '../src/components/chat/UserProfileModal';
import { UserActionMenu } from '../src/components/chat/UserActionMenu';
import { MentionAutocomplete } from '../src/components/chat/MentionAutocomplete';
import { PrivateChatPane } from '../src/components/chat/PrivateChatPane';
import { CallProvider } from '../src/context/CallContext';
import { AuthContext } from '../src/context/AuthContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { databaseService, extractActivePresenceMembers } from '../src/services/databaseService';
import { messagingService, setTestAuthTokenResolver } from '../src/services/messagingService';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  totalTests++;
  if (!condition) {
    failedTests++;
    console.error(`❌ [FAILED] ${testName}${detail ? ` (${detail})` : ''}`);
    process.exitCode = 1;
  } else {
    passedTests++;
    console.log(`✅ [PASSED] ${testName}`);
  }
}

function createMockMemberJwt(
  userId: string,
  extra: Record<string, any> = {}
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: userId,
      id: userId,
      aud: 'authenticated',
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...extra,
    })
  ).toString('base64url');
  return `${header}.${payload}.mock_sig`;
}

// Stateful Mock Realtime Presence server shared across clients
class MockRealtimePresenceServer {
  private roomStates = new Map<string, Map<string, any[]>>();
  private activeChannelsByTopic = new Map<string, Set<MockRealtimeChannel>>();

  getState(channelName: string): Record<string, any[]> {
    const map = this.roomStates.get(channelName);
    if (!map) return {};
    const out: Record<string, any[]> = {};
    map.forEach((arr, k) => {
      if (arr.length > 0) out[k] = arr.map((x) => ({ ...x }));
    });
    return out;
  }

  registerChannel(channel: MockRealtimeChannel) {
    if (!this.activeChannelsByTopic.has(channel.topic)) {
      this.activeChannelsByTopic.set(channel.topic, new Set());
    }
    this.activeChannelsByTopic.get(channel.topic)!.add(channel);
  }

  unregisterChannel(channel: MockRealtimeChannel) {
    this.activeChannelsByTopic.get(channel.topic)?.delete(channel);
  }

  track(channelName: string, key: string, payload: any, refTag = 'ref-1') {
    if (!this.roomStates.has(channelName)) {
      this.roomStates.set(channelName, new Map());
    }
    const map = this.roomStates.get(channelName)!;
    const existing = map.get(key) || [];
    const filtered = existing.filter((x) => x.__ref !== refTag);
    filtered.push({ ...payload, __ref: refTag });
    map.set(key, filtered);
    this.broadcastSync(channelName);
  }

  untrack(channelName: string, key: string, refTag?: string) {
    const map = this.roomStates.get(channelName);
    if (!map) return;
    if (!refTag) {
      map.delete(key);
    } else {
      const remaining = (map.get(key) || []).filter((x) => x.__ref !== refTag);
      if (remaining.length === 0) map.delete(key);
      else map.set(key, remaining);
    }
    this.broadcastSync(channelName);
  }

  broadcastSync(channelName: string) {
    const listeners = this.activeChannelsByTopic.get(channelName);
    if (!listeners) return;
    listeners.forEach((ch) => {
      if (ch.subscribed) {
        ch.triggerPresence('sync');
      }
    });
  }
}

class MockRealtimeChannel {
  public topic: string;
  public params: any;
  public subscribed = false;
  public removed = false;
  public trackCount = 0;
  public untrackCount = 0;
  private presenceHandlers = new Map<string, Array<() => void>>();
  private server: MockRealtimePresenceServer;
  private refId: string;

  constructor(topic: string, params: any, server: MockRealtimePresenceServer, refId: string) {
    this.topic = topic;
    this.params = params || {};
    this.server = server;
    this.refId = refId;
  }

  on(type: string, filter: { event: string }, cb: (...args: any[]) => void) {
    if (type === 'presence') {
      if (!this.presenceHandlers.has(filter.event)) {
        this.presenceHandlers.set(filter.event, []);
      }
      this.presenceHandlers.get(filter.event)!.push(cb);
    }
    return this;
  }

  presenceState() {
    return this.server.getState(this.topic);
  }

  async track(payload: any) {
    this.trackCount++;
    const key = this.params?.config?.presence?.key || payload?.id || this.refId;
    this.server.track(this.topic, key, payload, this.refId);
    return 'ok';
  }

  async untrack() {
    this.untrackCount++;
    const key = this.params?.config?.presence?.key || this.refId;
    this.server.untrack(this.topic, key, this.refId);
    return 'ok';
  }

  subscribe(cb?: (status: string, err?: any) => void) {
    this.subscribed = true;
    this.server.registerChannel(this);
    cb?.('SUBSCRIBED');
    return this;
  }

  triggerPresence(event: string) {
    (this.presenceHandlers.get(event) || []).forEach((h) => h());
  }
}

class MockSupabaseRealtimeClient {
  public channelsCreated: MockRealtimeChannel[] = [];
  public removedChannels: MockRealtimeChannel[] = [];
  private activeByTopic = new Map<string, MockRealtimeChannel>();
  private server: MockRealtimePresenceServer;
  private clientTag: string;

  constructor(server: MockRealtimePresenceServer, clientTag: string) {
    this.server = server;
    this.clientTag = clientTag;
  }

  channel(topic: string, params?: any): MockRealtimeChannel {
    const existing = this.activeByTopic.get(topic);
    if (existing && !existing.removed) return existing;
    const ch = new MockRealtimeChannel(topic, params, this.server, `${this.clientTag}-${topic}`);
    this.activeByTopic.set(topic, ch);
    this.channelsCreated.push(ch);
    return ch;
  }

  getChannelByTopic(topic: string): MockRealtimeChannel | undefined {
    return this.activeByTopic.get(topic);
  }

  removeChannel(channel: MockRealtimeChannel) {
    channel.removed = true;
    channel.subscribed = false;
    this.server.unregisterChannel(channel);
    this.activeByTopic.delete(channel.topic);
    this.removedChannels.push(channel);
    return Promise.resolve('ok');
  }
}

async function runPhase1Tests() {
  console.log('\n=============================================================================');
  console.log('  CHATLUSTORA PHASE 1: SESSION CONTINUITY, GENDER IDENTITY & REAL-TIME PRESENCE');
  console.log('=============================================================================\n');

  const validSecret = 'super_secure_random_guest_secret_32_bytes_entropy!!';
  const env = {
    GUEST_SESSION_SECRET: validSecret,
    SUPABASE_URL: 'https://phase1test.supabase.co',
    SUPABASE_ANON_KEY: 'phase1-test-anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'phase1-test-service-key',
    ENVIRONMENT: 'development',
    DEV: true,
  };

  const origFetch = globalThis.fetch;

  const supabaseTestClient = createClient('https://phase1test.supabase.co', 'phase1-test-anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Shared mock backend stores
  const dbGuestSessions: any[] = [];
  const dbMessages: any[] = [
    {
      id: 'msg-bangla-1',
      room_id: 'room-bangla',
      sender_user_id: 'member-female-1',
      sender_nickname: 'Ria',
      sender_avatar: '🌸',
      content: 'First in Bangla',
      created_at: '2026-11-28T09:00:00.000Z',
    },
    {
      id: 'msg-bangla-2',
      room_id: 'room-bangla',
      sender_user_id: 'member-male-1',
      sender_nickname: 'Arif',
      sender_avatar: '⚡',
      content: 'Second in Bangla',
      created_at: '2026-11-28T09:05:00.000Z',
    },
    {
      id: 'msg-bangla-3',
      room_id: 'room-bangla',
      sender_guest_id: 'guest-g-1',
      sender_nickname: 'Tania',
      sender_avatar: '🌙',
      content: 'Third in Bangla',
      created_at: '2026-11-28T09:10:00.000Z',
    },
    {
      id: 'msg-indian-1',
      room_id: 'room-indian',
      sender_user_id: 'member-female-1',
      sender_nickname: 'Ria',
      sender_avatar: '🌸',
      content: 'Hello Indian room',
      created_at: '2026-11-28T09:02:00.000Z',
    },
  ];
  const mockAuthUsers = new Map<string, any>([
    [
      'member-female-1',
      {
        id: 'member-female-1',
        email: 'ria@chatlustora.test',
        user_metadata: { nickname: 'Ria', gender: 'female', avatar_url: '🌸' },
      },
    ],
    [
      'member-nogender-1',
      {
        id: 'member-nogender-1',
        email: 'mystery@chatlustora.test',
        user_metadata: { nickname: 'MysteryUser', avatar_url: '🎭' },
      },
    ],
    [
      'member-pns-1',
      {
        id: 'member-pns-1',
        email: 'private@chatlustora.test',
        user_metadata: { nickname: 'PrivateUser', gender: 'prefer_not_to_say', avatar_url: '🌙' },
      },
    ],
  ]);
  const mockProfiles = new Map<string, any>([
    [
      'member-female-1',
      {
        id: 'member-female-1',
        nickname: 'Ria',
        avatar_url: '🌸',
        is_18_verified: false,
        verification_method: 'pending',
        language_preference: 'bn',
        online_visibility: 'online',
      },
    ],
    [
      'member-nogender-1',
      {
        id: 'member-nogender-1',
        nickname: 'MysteryUser',
        avatar_url: '🎭',
        is_18_verified: false,
        verification_method: 'pending',
        language_preference: 'en',
        online_visibility: 'online',
      },
    ],
    [
      'member-pns-1',
      {
        id: 'member-pns-1',
        nickname: 'PrivateUser',
        avatar_url: '🌙',
        is_18_verified: false,
        verification_method: 'pending',
        language_preference: 'en',
        online_visibility: 'online',
      },
    ],
  ]);

  let currentMockJwtUserId = 'member-female-1';

  // Route worker /api/* calls AND Supabase REST/Auth calls cleanly
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const urlObj = new URL(rawUrl, 'https://chatlustora.test');
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const hdrs = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    const authHeader = hdrs.get('Authorization') || '';

    // Route Worker API calls during client service invocations
    if (urlObj.origin === 'https://chatlustora.test' || urlObj.pathname.startsWith('/api/')) {
      const reqHeaders = new Headers(hdrs);
      const req = new Request(urlObj.toString(), {
        method,
        headers: reqHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : (init?.body as any),
      });
      return worker.fetch(req, env as any, {} as any);
    }

    // Supabase Auth /auth/v1/user & /auth/v1/logout
    if (urlObj.pathname.endsWith('/auth/v1/user')) {
      const token = authHeader.replace(/^Bearer\s+/i, '').trim();
      let uid = currentMockJwtUserId;
      try {
        const payloadSeg = token.split('.')[1];
        if (payloadSeg) {
          const decoded = JSON.parse(Buffer.from(payloadSeg, 'base64url').toString('utf-8'));
          if (decoded?.sub) uid = decoded.sub;
        }
      } catch {
        // ignore
      }
      const userObj = mockAuthUsers.get(uid);
      if (!userObj) {
        return new Response(JSON.stringify({ message: 'Invalid JWT' }), { status: 401 });
      }
      return new Response(JSON.stringify(userObj), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlObj.pathname.endsWith('/auth/v1/logout')) {
      return new Response(JSON.stringify({}), { status: 204 });
    }

    // Supabase REST /rest/v1/guest_sessions
    if (urlObj.pathname.includes('/rest/v1/guest_sessions')) {
      if (method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        dbGuestSessions.push({ ...body });
        return new Response(JSON.stringify([body]), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'GET') {
        const hashParam = urlObj.searchParams.get('session_token_hash');
        const idParam = urlObj.searchParams.get('id');
        let rows = [...dbGuestSessions];
        if (hashParam) {
          const h = hashParam.startsWith('eq.') ? hashParam.slice(3) : hashParam;
          rows = rows.filter((s) => s.session_token_hash === h);
        }
        if (idParam) {
          const id = idParam.startsWith('eq.') ? idParam.slice(3) : idParam;
          rows = rows.filter((s) => s.id === id);
        }
        return new Response(JSON.stringify(rows), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (method === 'PATCH') {
        const hashParam = urlObj.searchParams.get('session_token_hash');
        const idParam = urlObj.searchParams.get('id');
        const revParam = urlObj.searchParams.get('is_revoked');
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const matched = dbGuestSessions.filter((s) => {
          if (idParam && s.id !== (idParam.startsWith('eq.') ? idParam.slice(3) : idParam)) return false;
          if (hashParam && s.session_token_hash !== (hashParam.startsWith('eq.') ? hashParam.slice(3) : hashParam)) return false;
          if (revParam && String(s.is_revoked) !== (revParam.startsWith('eq.') ? revParam.slice(3) : revParam)) return false;
          return true;
        });
        matched.forEach((s) => Object.assign(s, body));
        return new Response(JSON.stringify(matched), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    // Supabase REST /rest/v1/profiles
    if (urlObj.pathname.includes('/rest/v1/profiles')) {
      const idParam = urlObj.searchParams.get('id');
      const uid = idParam?.startsWith('eq.') ? idParam.slice(3) : idParam;
      const profile = uid ? mockProfiles.get(uid) : null;
      if (!profile) {
        return new Response(JSON.stringify({ code: 'PGRST116', message: 'Not found' }), {
          status: 406,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const accept = hdrs.get('Accept') || '';
      if (accept.includes('vnd.pgrst.object+json')) {
        return new Response(JSON.stringify(profile), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([profile]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Supabase REST /rest/v1/chat_rooms
    if (urlObj.pathname.includes('/rest/v1/chat_rooms')) {
      const slugParam = urlObj.searchParams.get('slug');
      const slug = slugParam?.startsWith('eq.') ? slugParam.slice(3) : slugParam;
      const roomObj = { id: slug ? `room-${slug}` : 'room-bangla', slug: slug || 'bangla' };
      return new Response(JSON.stringify(roomObj), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Supabase REST /rest/v1/messages
    if (urlObj.pathname.includes('/rest/v1/messages')) {
      const roomParam = urlObj.searchParams.get('room_id');
      const roomId = roomParam?.startsWith('eq.') ? roomParam.slice(3) : roomParam;
      const createdAtFilters = urlObj.searchParams.getAll('created_at');
      const orderParam = urlObj.searchParams.get('order') || '';
      const limitParam = Number(urlObj.searchParams.get('limit') || 50);

      let rows = dbMessages.filter((m) => (!roomId ? true : m.room_id === roomId));
      for (const f of createdAtFilters) {
        if (f.startsWith('lt.')) {
          const ltMs = new Date(f.slice(3)).getTime();
          rows = rows.filter((m) => new Date(m.created_at).getTime() < ltMs);
        }
      }
      const desc = orderParam.includes('.desc');
      rows.sort((a, b) =>
        desc
          ? new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
          : new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
      rows = rows.slice(0, limitParam);
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    // =========================================================================
    // A. AGE DECLARATION & SESSION CONTINUITY (A1–A7)
    // =========================================================================
    console.log('--- A. Age Declaration & Session Continuity (A1–A7) ---');

    // A1: Registered user confirms 18+ once, switches between multiple 18+ rooms
    localStorage.clear();
    persistMemberAgeDeclaration('member-female-1', true);
    const navA1RoomA = resolveRoomJoinNavigation({
      roomSlug: 'sex',
      roomIs18Plus: true,
      hasActiveSession: true,
      isLoading: false,
      hasAgeAccess: getPersistedMemberAgeDeclaration('member-female-1'),
    });
    const navA1RoomB = resolveRoomJoinNavigation({
      roomSlug: 'gay',
      roomIs18Plus: true,
      hasActiveSession: true,
      isLoading: false,
      hasAgeAccess: getPersistedMemberAgeDeclaration('member-female-1'),
    });
    assert(
      navA1RoomA?.route === '/chat' &&
        navA1RoomA?.params.roomId === 'sex' &&
        navA1RoomB?.route === '/chat' &&
        navA1RoomB?.params.roomId === 'gay',
      'A1: Registered user 18+ declaration stays valid when switching between multiple 18+ rooms'
    );

    // A2: Registered user reloads -> authService.getProfile restores ageDeclarationAccepted without inflating is18Verified
    const restoredMemberProfile = await authService.getProfile(
      'member-female-1',
      mockAuthUsers.get('member-female-1'),
      false,
      supabaseTestClient
    );
    const revalA2 = await revalidateRoomSessionAndAccess({
      roomId: 'room-sex',
      roomIs18Plus: true,
      expectedUserId: 'member-female-1',
      isGuest: false,
      hasLocalAgeAccess: Boolean(restoredMemberProfile?.ageDeclarationAccepted),
      isSupabaseConfiguredFn: () => true,
      getSupabaseClientFn: () => ({
        auth: {
          getSession: async () => ({ data: { session: { user: { id: 'member-female-1' } } }, error: null }),
          getUser: async () => ({ data: { user: mockAuthUsers.get('member-female-1') }, error: null }),
        },
      }),
    });
    assert(
      restoredMemberProfile?.ageDeclarationAccepted === true &&
        restoredMemberProfile?.verificationMethod === 'self_declaration' &&
        restoredMemberProfile?.is18Verified === false &&
        revalA2.status === 'valid',
      'A2: Registered user reload restores ageDeclarationAccepted (keeping is18Verified=false) and passes 18+ access'
    );

    // A3: Registered user logs out -> declaration cleared -> 18+ room prompts again
    await authService.logout();
    const afterLogoutDeclared = getPersistedMemberAgeDeclaration('member-female-1');
    const navA3 = resolveRoomJoinNavigation({
      roomSlug: 'sex',
      roomIs18Plus: true,
      hasActiveSession: true, // even if subsequently signed back in fresh without re-confirming
      isLoading: false,
      hasAgeAccess: afterLogoutDeclared,
    });
    assert(
      afterLogoutDeclared === false &&
        navA3?.route === '/age-gate' &&
        navA3?.params.targetRoom === 'sex',
      'A3: Registered logout clears persisted member age declaration and re-gates 18+ room'
    );

    // A4: Different registered user logs in on same browser -> must NOT inherit previous user declaration
    persistMemberAgeDeclaration('member-female-1', true);
    const differentUserProfile = await authService.getProfile(
      'member-nogender-1',
      {
        id: 'member-nogender-1',
        user_metadata: mockAuthUsers.get('member-nogender-1').user_metadata,
      },
      false,
      supabaseTestClient
    );
    assert(
      getPersistedMemberAgeDeclaration('member-female-1') === true &&
        getPersistedMemberAgeDeclaration('member-nogender-1') === false &&
        differentUserProfile?.ageDeclarationAccepted === false,
      'A4: Different registered user ID does not inherit previous user age declaration'
    );
    clearPersistedMemberAgeDeclaration();

    // A5: Guest enters with initial ageDeclarationAccepted: true -> switches 18+ rooms cleanly
    localStorage.clear();
    const initialAdultGuest = await guestSessionService.createSession({
      nickname: 'GuestAdult',
      avatar: '🌙',
      gender: 'female',
      languagePref: 'en',
      ageDeclarationAccepted: true,
    });
    const navA5RoomA = resolveRoomJoinNavigation({
      roomSlug: 'sex',
      roomIs18Plus: true,
      hasActiveSession: true,
      isLoading: false,
      hasAgeAccess: Boolean(initialAdultGuest.session?.ageDeclarationAccepted),
    });
    const navA5RoomB = resolveRoomJoinNavigation({
      roomSlug: 'desire',
      roomIs18Plus: true,
      hasActiveSession: true,
      isLoading: false,
      hasAgeAccess: Boolean(initialAdultGuest.session?.ageDeclarationAccepted),
    });
    assert(
      initialAdultGuest.success === true &&
        initialAdultGuest.session?.ageDeclarationAccepted === true &&
        initialAdultGuest.session?.is18Verified === false &&
        navA5RoomA?.route === '/chat' &&
        navA5RoomA?.params.roomId === 'sex' &&
        navA5RoomB?.route === '/chat' &&
        navA5RoomB?.params.roomId === 'desire',
      'A5: Guest initial ageDeclarationAccepted allows seamless switching across 18+ rooms'
    );

    // A6: Guest enters public room first with dec18:false -> hits /api/chat/rooms/room-sex/presence (403)
    //     -> confirms via guestSessionService.updateAgeDeclaration(true) -> rotates token -> 200 -> old token 401 -> revoke 401
    localStorage.clear();
    const nonAdultGuestRes = await guestSessionService.createSession({
      nickname: 'PublicFirstGuest',
      avatar: '✨',
      gender: 'female',
      languagePref: 'bn',
      ageDeclarationAccepted: false,
    });
    const oldToken = nonAdultGuestRes.session!.token;
    const guestUid = nonAdultGuestRes.session!.id;

    // Undeclared guest cannot join 18+ room-sex
    const deniedAdultPresence = await worker.fetch(
      new Request('https://chatlustora.test/api/chat/rooms/room-sex/presence', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${oldToken}`,
        },
        body: JSON.stringify({ id: guestUid }),
      }),
      env as any,
      {} as any
    );

    // Now confirm declaration via /age-gate endpoint
    const rotatedRes = await guestSessionService.updateAgeDeclaration(true, oldToken);
    const rotatedToken = rotatedRes.session?.token || '';

    // Old token must now be invalidated!
    const oldTokenValidate = await guestSessionService.validateSession(oldToken);
    // New token must validate with dec18=true, v18=false and grant 18+ room presence
    const rotatedValidate = await guestSessionService.validateSession(rotatedToken);
    const allowedAdultPresence = await worker.fetch(
      new Request('https://chatlustora.test/api/chat/rooms/room-sex/presence', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotatedToken}`,
        },
        body: JSON.stringify({ id: guestUid }),
      }),
      env as any,
      {} as any
    );

    // Revoke and check 401
    await guestSessionService.revokeSession(rotatedToken);
    const postRevokeValidate = await guestSessionService.validateSession(rotatedToken);

    assert(
      deniedAdultPresence.status === 403 &&
        rotatedRes.success === true &&
        Boolean(rotatedToken && rotatedToken !== oldToken) &&
        rotatedRes.session?.ageDeclarationAccepted === true &&
        rotatedRes.session?.is18Verified === false &&
        rotatedRes.session?.gender === 'female' &&
        oldTokenValidate.valid === false &&
        rotatedValidate.valid === true &&
        rotatedValidate.session?.ageDeclarationAccepted === true &&
        allowedAdultPresence.status === 200 &&
        postRevokeValidate.valid === false,
      'A6: Guest post-login /age-gate confirmation rotates signed token, grants 18+ access, invalidates old hash, and fails after revoke'
    );

    // A7: Tampered localStorage OR forged guest token fails closed
    localStorage.clear();
    const undeclaredGuest = await guestSessionService.createSession({
      nickname: 'No18Guest',
      avatar: '🌱',
      gender: 'male',
      languagePref: 'en',
      ageDeclarationAccepted: false,
    });
    const undeclaredToken = undeclaredGuest.session!.token;
    // Poison localStorage manually
    localStorage.setItem(
      'voxanex_user_profile',
      JSON.stringify({ id: undeclaredGuest.session!.id, isGuest: true, ageDeclarationAccepted: true })
    );
    const tamperedLocalReval = await revalidateRoomSessionAndAccess({
      roomId: 'room-sex',
      roomIs18Plus: true,
      expectedUserId: undeclaredGuest.session!.id,
      isGuest: true,
      hasLocalAgeAccess: true, // localStorage override attempt
    });

    // Forge token payload by flipping dec18=true with original signature
    const parts = undeclaredToken.slice('vx_gst_'.length).split('.');
    const forgedPayloadObj = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8'));
    forgedPayloadObj.dec18 = true;
    const forgedToken = `vx_gst_${Buffer.from(JSON.stringify(forgedPayloadObj)).toString('base64url')}.${parts[1]}`;
    const forgedValidation = await worker.fetch(
      new Request('https://chatlustora.test/api/guest/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: forgedToken }),
      }),
      env as any,
      {} as any
    );

    assert(
      tamperedLocalReval.status === 'denied' && forgedValidation.status === 401,
      'A7: Tampered localStorage and forged guest tokens fail closed for 18+ rooms and validation'
    );

    // =========================================================================
    // B. GENDER IDENTITY CONSISTENCY (B1–B6)
    // =========================================================================
    console.log('\n--- B. Gender Identity Consistency (B1–B6) ---');

    // B1: Guest selects Female -> persists across Worker session, validation, presence & all UI components
    localStorage.clear();
    const femGuestRes = await guestSessionService.createSession({
      nickname: 'FemGuest',
      avatar: '🌸',
      gender: 'female',
      languagePref: 'bn',
      ageDeclarationAccepted: false,
    });
    const femValRes = await guestSessionService.validateSession(femGuestRes.session!.token);
    const femPresRes = await worker.fetch(
      new Request('https://chatlustora.test/api/chat/rooms/room-bangla/presence', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${femGuestRes.session!.token}`,
        },
        body: JSON.stringify({ id: femGuestRes.session!.id }),
      }),
      env as any,
      {} as any
    );
    const femPresJson = (await femPresRes.json()) as any;
    const femPresMember = femPresJson.members?.find((m: any) => m.id === femGuestRes.session!.id);
    const femBadgeHtml = renderToStaticMarkup(React.createElement(GenderBadge, { gender: femPresMember?.gender }));
    assert(
      femGuestRes.session?.gender === 'female' &&
        femValRes.session?.gender === 'female' &&
        femPresMember?.gender === 'female' &&
        femBadgeHtml.includes('♀') &&
        femBadgeHtml.includes('Female') &&
        !femBadgeHtml.includes('♂'),
      'B1: Guest Female selection persists across session, validation, Worker presence, and UI badge (♀)'
    );

    // B2: Guest selects Male -> persists cleanly
    const maleGuestRes = await guestSessionService.createSession({
      nickname: 'MaleGuest',
      avatar: '⚡',
      gender: 'male',
      languagePref: 'en',
      ageDeclarationAccepted: false,
    });
    const maleBadgeHtml = renderToStaticMarkup(React.createElement(GenderBadge, { gender: maleGuestRes.session?.gender }));
    assert(
      maleGuestRes.session?.gender === 'male' &&
        maleBadgeHtml.includes('♂') &&
        maleBadgeHtml.includes('Male'),
      'B2: Guest Male selection persists and renders ♂ Male'
    );

    // B3: Registered user with female in user_metadata (both direct authUser & getUser() fallback)
    currentMockJwtUserId = 'member-female-1';
    const femJwt = createMockMemberJwt('member-female-1', {
      email: 'ria@chatlustora.test',
      user_metadata: { nickname: 'Ria', gender: 'female', avatar_url: '🌸' },
    });
    const mockAuthClientWithUser = {
      from: (table: string) => supabaseTestClient.from(table),
      auth: {
        getUser: async () => ({
          data: { user: mockAuthUsers.get('member-female-1') },
          error: null,
        }),
      },
    };
    const regFemDirect = await authService.getProfile(
      'member-female-1',
      {
        id: 'member-female-1',
        user_metadata: { nickname: 'Ria', gender: 'female', avatar_url: '🌸' },
      },
      false,
      mockAuthClientWithUser
    );
    // Fallback where caller passed authUser without gender -> queries supabase.auth.getUser()
    const regFemFallback = await authService.getProfile(
      'member-female-1',
      {
        id: 'member-female-1',
        user_metadata: { nickname: 'Ria' },
      },
      false,
      mockAuthClientWithUser
    );
    const regFemBadgeHtml = renderToStaticMarkup(React.createElement(GenderBadge, { gender: regFemFallback?.gender }));
    assert(
      regFemDirect?.gender === 'female' &&
        regFemFallback?.gender === 'female' &&
        regFemBadgeHtml.includes('♀') &&
        !regFemBadgeHtml.includes('♂'),
      'B3: Registered Female user restores gender: female reliably (including getUser() fallback) and renders Female'
    );

    // B4 & B5: Missing / null / empty / prefer_not_to_say never render Male / ♂ / #3498DB across all chat components
    const neutralInputs: Array<string | undefined | null> = [undefined, null as any, '', '   ', 'prefer_not_to_say'];
    let allNeutralSafe = true;
    for (const g of neutralInputs) {
      const info = getGenderInfo(g as any);
      const expectedEmptyLabel = g === 'prefer_not_to_say' ? 'Prefer not to say' : '';
      if (
        info.isDisclosed ||
        info.icon !== '' ||
        info.label !== expectedEmptyLabel ||
        info.colorHex === '#3498DB'
      ) {
        allNeutralSafe = false;
      }
      const badge = renderToStaticMarkup(React.createElement(GenderBadge, { gender: g as any }));
      const modal = renderToStaticMarkup(
        React.createElement(UserProfileModal, {
          isOpen: true,
          onClose: () => {},
          member: { id: 'u-x', nickname: 'NeutralUser', avatar: '🎭', gender: g as any, isGuest: false },
          onOpenPrivateChat: () => {},
          onMention: () => {},
          onBlockUser: () => {},
        })
      );
      const menu = renderToStaticMarkup(
        React.createElement(UserActionMenu, {
          member: { id: 'u-x', nickname: 'NeutralUser', avatar: '🎭', gender: g as any, isGuest: false },
          position: { x: 100, y: 100 },
          onClose: () => {},
          onOpenPrivateChat: () => {},
          onMention: () => {},
          onViewProfile: () => {},
          onBlockUser: () => {},
          onReportUser: () => {},
        })
      );
      const mention = renderToStaticMarkup(
        React.createElement(MentionAutocomplete, {
          query: '',
          members: [{ id: 'u-x', nickname: 'NeutralUser', avatar: '🎭', isGuest: false, lastSeen: Date.now(), gender: g as any }],
          onSelect: () => {},
          onClose: () => {},
          selectedIndex: 0,
        })
      );
      const dmPane = renderToStaticMarkup(
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(
            AuthContext.Provider,
            {
              value: {
                user: {
                  id: 'u-me',
                  nickname: 'Me',
                  avatar: '🌸',
                  isGuest: false,
                  is18Verified: false,
                  ageDeclarationAccepted: false,
                  languagePreference: 'en',
                },
                isLoading: false,
                is18Verified: false,
                ageDeclarationAccepted: false,
                hasActiveSession: true,
                login: async () => ({ success: true }),
                loginGuest: async () => ({ success: true }),
                register: async () => ({ success: true }),
                logout: async () => {},
                verify18: () => {},
                revoke18: () => {},
                confirmAgeDeclaration: async () => ({ success: true }),
                updateUser: async () => ({ success: true }),
                deleteAccount: async () => ({ success: true }),
              } as any,
            },
            React.createElement(
              CallProvider,
              null,
              React.createElement(PrivateChatPane, {
                conversationId: 'conv_test',
                partner: { id: 'u-x', nickname: 'NeutralUser', avatar: '🎭', gender: g as any, isGuest: false },
                currentUser: { id: 'u-me', nickname: 'Me', avatar: '🌸', isGuest: false },
                onClose: () => {},
                language: 'en',
              })
            )
          )
        )
      );

      for (const html of [badge, modal, menu, mention, dmPane]) {
        if (html.includes('♂') || html.includes('Male') || html.includes('#3498DB')) {
          allNeutralSafe = false;
        }
      }
    }
    assert(
      allNeutralSafe,
      'B4 & B5: Missing, null, empty, and prefer_not_to_say genders render neutral styling with zero Male/♂/#3498DB fallback'
    );

    // B6: Worker /presence propagates registered female gender and omits missing registered gender cleanly
    const regFemPresence = await worker.fetch(
      new Request('https://chatlustora.test/api/chat/rooms/room-bangla/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${femJwt}` },
        body: JSON.stringify({ id: 'member-female-1' }),
      }),
      env as any,
      {} as any
    );
    const regFemPresJson = (await regFemPresence.json()) as any;
    const foundRegFem = regFemPresJson.members?.find((m: any) => m.id === 'member-female-1');

    currentMockJwtUserId = 'member-nogender-1';
    const noGenderJwt = createMockMemberJwt('member-nogender-1', {
      email: 'mystery@chatlustora.test',
      user_metadata: { nickname: 'MysteryUser', avatar_url: '🎭' },
    });
    const noGenderPresence = await worker.fetch(
      new Request('https://chatlustora.test/api/chat/rooms/room-bangla/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${noGenderJwt}` },
        body: JSON.stringify({ id: 'member-nogender-1', gender: 'male' }), // attempt client spoof
      }),
      env as any,
      {} as any
    );
    const noGenderPresJson = (await noGenderPresence.json()) as any;
    const foundNoGender = noGenderPresJson.members?.find((m: any) => m.id === 'member-nogender-1');

    assert(
      regFemPresence.status === 200 &&
        foundRegFem?.gender === 'female' &&
        noGenderPresence.status === 200 &&
        foundNoGender?.gender === undefined,
      'B6: Worker presence propagates verified female user_metadata and never fabricates/spoofs male for missing gender'
    );

    // =========================================================================
    // C. PUBLIC ROOM HISTORY ISOLATION (C1–C5)
    // =========================================================================
    console.log('\n--- C. Public Room History Isolation (C1–C5) ---');

    // C1: Enter Room A -> loads Room A messages only (Worker `before` pagination + databaseService.getRoomMessages)
    setTestAuthTokenResolver(() => femJwt);
    const banglaLatest2 = await worker.fetch(
      new Request('https://chatlustora.test/api/chat/rooms/room-bangla/messages?limit=2', {
        headers: { Authorization: `Bearer ${femJwt}` },
      }),
      env as any,
      {} as any
    );
    const banglaLatest2Json = (await banglaLatest2.json()) as any;
    const banglaOlder = await databaseService.getRoomMessages(
      'room-bangla',
      10,
      '2026-11-28T09:10:00.000Z',
      supabaseTestClient
    );
    const fetchedBanglaAll = await messagingService.fetchRoomHistory('room-bangla', 50);

    assert(
      banglaLatest2.status === 200 &&
        banglaLatest2Json.messages?.length === 2 &&
        banglaLatest2Json.messages[0].id === 'msg-bangla-2' &&
        banglaLatest2Json.messages[1].id === 'msg-bangla-3' &&
        banglaOlder.length === 2 &&
        banglaOlder[0].id === 'msg-bangla-1' &&
        banglaOlder[1].id === 'msg-bangla-2' &&
        fetchedBanglaAll.messages.length === 3 &&
        fetchedBanglaAll.messages.every((m) => m.roomId === 'room-bangla'),
      'C1: Entering Room A loads only Room A history cleanly with chronological order and `before` pagination'
    );

    // C2: Switch Room A -> Room B clears Room A messages and isolates Room B
    const fetchedIndianAll = await messagingService.fetchRoomHistory('room-indian', 50);
    const roomBSwitched = reconcileRoomMessages({
      prevMessages: [], // cleared on activeRoom.id change before fetch completes
      incomingMessages: fetchedIndianAll.messages,
      capturedRoomId: 'room-indian',
      activeRoomId: 'room-indian',
      mode: 'history_initial',
    });
    assert(
      Array.isArray(roomBSwitched) &&
        roomBSwitched.length === 1 &&
        roomBSwitched[0].id === 'msg-indian-1' &&
        roomBSwitched.every((m) => m.roomId === 'room-indian'),
      'C2: Switching to Room B clears Room A state and displays only Room B history'
    );

    // C3: Return Room B -> Room A reloads Room A messages cleanly
    const returnedRoomA = reconcileRoomMessages({
      prevMessages: [],
      incomingMessages: fetchedBanglaAll.messages,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-bangla',
      mode: 'history_initial',
    });
    assert(
      Array.isArray(returnedRoomA) &&
        returnedRoomA.length === 3 &&
        returnedRoomA.every((m) => m.roomId === 'room-bangla'),
      'C3: Returning from Room B to Room A cleanly reloads Room A history'
    );

    // C4: Slow delayed Room A response arriving after switching to Room B is dropped cleanly
    const staleDelayedResult = reconcileRoomMessages({
      prevMessages: roomBSwitched || [],
      incomingMessages: fetchedBanglaAll.messages,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-indian',
      mode: 'history_initial',
    });
    assert(
      staleDelayedResult === null,
      'C4: Delayed Room A fetch resolving after switching to Room B returns null and cannot overwrite Room B'
    );

    // C5: Duplicate messages between history + live stream + optimistic clientNonce reconcile without duplication
    const withOptimistic = [
      ...(returnedRoomA || []),
      {
        id: 'temp-1',
        roomId: 'room-bangla',
        senderId: 'member-female-1',
        content: 'New live msg',
        clientNonce: 'nonce-abc',
        status: 'sending',
        timestamp: '2026-11-28T09:11:00.000Z',
      },
    ];
    const afterRealtimeDupes = reconcileRoomMessages({
      prevMessages: withOptimistic,
      incomingMessages: [
        fetchedBanglaAll.messages[2], // duplicate of msg-bangla-3 already in history
        {
          id: 'real-msg-4',
          roomId: 'room-bangla',
          senderId: 'member-female-1',
          content: 'New live msg',
          clientNonce: 'nonce-abc',
          timestamp: '2026-11-28T09:11:00.500Z',
        },
        {
          id: 'real-msg-4', // repeated broadcast delivery
          roomId: 'room-bangla',
          senderId: 'member-female-1',
          content: 'New live msg',
          clientNonce: 'nonce-abc',
          timestamp: '2026-11-28T09:11:00.500Z',
        },
      ],
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-bangla',
      mode: 'realtime_append',
    });
    assert(
      Array.isArray(afterRealtimeDupes) &&
        afterRealtimeDupes.length === 4 &&
        afterRealtimeDupes.filter((m) => m.id === 'msg-bangla-3').length === 1 &&
        afterRealtimeDupes.filter((m) => m.id === 'real-msg-4').length === 1 &&
        !afterRealtimeDupes.some((m) => m.id === 'temp-1'),
      'C5: History + duplicate realtime broadcasts + optimistic clientNonce reconcile cleanly into 4 unique messages'
    );

    // =========================================================================
    // D. REAL-TIME PARTICIPANT BAR (D1–D8)
    // =========================================================================
    console.log('\n--- D. Real-time Participant Bar (D1–D8) ---');

    const rtServer = new MockRealtimePresenceServer();
    const clientA = new MockSupabaseRealtimeClient(rtServer, 'isolate-A-client');
    const clientB = new MockSupabaseRealtimeClient(rtServer, 'isolate-B-client');

    let rosterSeenByA: any[] = [];
    let rosterSeenByB: any[] = [];

    // D1: Client A joins Room A -> appears immediately
    const unsubA = databaseService.trackPresence(
      'room-bangla',
      { id: 'user-A', nickname: 'Alice', avatar: '🌸', isGuest: false, gender: 'female', onlineVisibility: 'online' },
      (m) => {
        rosterSeenByA = m;
      },
      clientA
    );
    assert(
      rosterSeenByA.length === 1 && rosterSeenByA[0].id === 'user-A',
      'D1: Client A joining Room A appears immediately in Room A active participants'
    );

    // D4: Client B (on a different Worker isolate) joins Room A -> both see identical cross-isolate Realtime roster
    const unsubB = databaseService.trackPresence(
      'room-bangla',
      { id: 'guest-B', nickname: 'BobGuest', avatar: '⚡', isGuest: true, gender: 'male', onlineVisibility: 'online' },
      (m) => {
        rosterSeenByB = m;
      },
      clientB
    );
    assert(
      rosterSeenByA.length === 2 &&
        rosterSeenByB.length === 2 &&
        rosterSeenByA.some((m) => m.id === 'guest-B') &&
        rosterSeenByB.some((m) => m.id === 'user-A'),
      'D4: Cross-isolate clients share synchronized Realtime Presence roster (even without shared Worker HTTP Map)'
    );

    // D2: Client A leaves Room A -> Client B immediately drops Client A from roster
    unsubA();
    assert(
      rosterSeenByB.length === 1 && rosterSeenByB[0].id === 'guest-B',
      'D2: Client A leaving Room A removes Client A from active participants immediately'
    );

    // D3: Last participant leaves -> empty [] sync accepted and clears stale list
    unsubB();
    const observerClient = new MockSupabaseRealtimeClient(rtServer, 'observer-client');
    let observerRoster: any[] = [{ id: 'stale-ghost', nickname: 'Ghost', avatar: '👻', isGuest: true, lastSeen: 1 }];
    const unsubObserver = databaseService.trackPresence(
      'room-bangla',
      { id: 'stealth-obs', nickname: 'Mod', avatar: '🕶️', isGuest: false, onlineVisibility: 'stealth_invisible' },
      (members) => {
        const next = resolvePresenceRosterUpdate({
          source: 'realtime',
          isRealtimeAuthoritative: true,
          capturedRoomId: 'room-bangla',
          activeRoomId: 'room-bangla',
          members,
        });
        if (next !== null) observerRoster = next;
      },
      observerClient
    );
    assert(
      Array.isArray(observerRoster) && observerRoster.length === 0,
      'D3: Empty [] Realtime presence sync is accepted cleanly and clears stale participants'
    );

    // D5: Duplicate presence refs / reconnects deduplicate cleanly
    const extractedDedup = extractActivePresenceMembers({
      'user-X': [
        { id: 'user-X', nickname: 'Ria', avatar: '🌸', isGuest: false, gender: 'female', lastSeen: 100 },
        { id: 'user-X', nickname: 'Ria', avatar: '🌸', isGuest: false, gender: 'female', lastSeen: 300 },
      ],
    });
    assert(
      extractedDedup.length === 1 && extractedDedup[0].lastSeen === 300,
      'D5: Reconnect / duplicate presence refs deduplicate to a single active participant'
    );

    // D6: Switching Room A -> Room B cleans up Room A roster & count channels cleanly
    const switchClient = new MockSupabaseRealtimeClient(rtServer, 'switch-client');
    let switchRoster: any[] = [];
    const leaveRoomA = databaseService.trackPresence(
      'room-bangla',
      { id: 'user-switch', nickname: 'Switcher', avatar: '🔥', isGuest: false, gender: 'female', onlineVisibility: 'online' },
      (m) => {
        switchRoster = m;
      },
      switchClient
    );
    const banglaChannelsBefore = switchClient.removedChannels.length;
    leaveRoomA(); // cleanup on switching away from room-bangla
    const banglaCleanedUp =
      switchClient.removedChannels.some((c) => c.topic === 'public_room_presence:room-bangla') &&
      switchClient.removedChannels.some((c) => c.topic === 'public_room_presence_count:room-bangla');
    const leaveRoomB = databaseService.trackPresence(
      'room-indian',
      { id: 'user-switch', nickname: 'Switcher', avatar: '🔥', isGuest: false, gender: 'female', onlineVisibility: 'online' },
      (m) => {
        switchRoster = m;
      },
      switchClient
    );
    assert(
      banglaChannelsBefore === 0 &&
        banglaCleanedUp &&
        switchRoster.length === 1 &&
        switchRoster[0].id === 'user-switch' &&
        !observerRoster.some((m) => m.id === 'user-switch'),
      'D6: Switching Room A -> Room B removes old Room A roster/count channels and loads Room B roster independently'
    );
    leaveRoomB();

    // D7: Stealth user excluded from active roster and count channel while still observing visible participants
    const visibleClient = new MockSupabaseRealtimeClient(rtServer, 'visible-client');
    const unsubVis = databaseService.trackPresence(
      'room-bangla',
      { id: 'vis-1', nickname: 'Visible1', avatar: '🌟', isGuest: false, onlineVisibility: 'online' },
      () => {},
      visibleClient
    );
    const stealthAlreadyHasZeroTracks =
      !observerClient.channelsCreated.some((c) => c.trackCount > 0) &&
      !observerClient.channelsCreated.some((c) => c.topic.startsWith('public_room_presence_count:')) &&
      observerRoster.length === 1 &&
      observerRoster[0].id === 'vis-1' &&
      !observerRoster.some((m) => m.id === 'stealth-obs');
    assert(
      stealthAlreadyHasZeroTracks,
      'D7: Stealth user never tracks on roster or count channels while still observing visible participants'
    );
    unsubVis();
    unsubObserver();

    // D8: Isolate-local worker_http & worker_sse presence payloads cannot overwrite/resurrect when Realtime is authoritative
    const sseAttempt = resolvePresenceRosterUpdate({
      source: 'worker_sse',
      isRealtimeAuthoritative: true,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-bangla',
      members: [{ id: 'ghost-isolate-user', nickname: 'StaleIsolate', avatar: '👻', isGuest: true, lastSeen: Date.now() }],
    });
    const httpAttempt = resolvePresenceRosterUpdate({
      source: 'worker_http',
      isRealtimeAuthoritative: true,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-bangla',
      members: [{ id: 'ghost-http-user', nickname: 'StaleHttp', avatar: '👻', isGuest: true, lastSeen: Date.now() }],
    });
    const staleRoomRealtime = resolvePresenceRosterUpdate({
      source: 'realtime',
      isRealtimeAuthoritative: true,
      capturedRoomId: 'room-bangla',
      activeRoomId: 'room-indian',
      members: [{ id: 'vis-1', nickname: 'Visible1', avatar: '🌟', isGuest: false, lastSeen: Date.now() }],
    });
    assert(
      sseAttempt === null && httpAttempt === null && staleRoomRealtime === null,
      'D8: Isolate-local Worker SSE/HTTP presence & mismatched-room syncs are rejected when Realtime Presence is authoritative'
    );

    // Source invariant sanity check on PublicChatPage & AuthContext
    const publicChatSrc = fs.readFileSync(path.resolve('src/pages/PublicChatPage.tsx'), 'utf8');
    assert(
      publicChatSrc.includes('setMessages([])') &&
        publicChatSrc.includes('setOnlineMembers(') &&
        publicChatSrc.includes('reconcileRoomMessages') &&
        publicChatSrc.includes('resolvePresenceRosterUpdate'),
      'Source Invariant: PublicChatPage wires room-switch clears and authoritative reconcilers'
    );
  } finally {
    setTestAuthTokenResolver(null);
    globalThis.fetch = origFetch;
    localStorage.clear();
  }

  console.log('\n=============================================================================');
  console.log(`  TEST RESULTS: ${passedTests} PASSED / ${failedTests} FAILED (TOTAL: ${totalTests})`);
  console.log('=============================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runPhase1Tests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
