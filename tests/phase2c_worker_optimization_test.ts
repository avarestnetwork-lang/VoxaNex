import fs from 'node:fs';
import path from 'node:path';
import worker, { signAdminToken } from '../src/worker';
import {
  connectCustomSSE,
  messagingService,
  setTestAuthTokenResolver,
} from '../src/services/messagingService';
import { webrtcService } from '../src/services/webrtcService';

/**
 * Phase 2C — Cloudflare Worker Request Source Audit & Safe Free-Plan Optimization Regression Suite
 */

let passedCount = 0;
let failedCount = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (!condition) {
    console.error(`❌ [FAILED] ${testName}${detail ? ` (${detail})` : ''}`);
    failedCount++;
    process.exitCode = 1;
  } else {
    console.log(`✅ [PASSED] ${testName}`);
    passedCount++;
  }
}

async function createTestGuestToken(sid: string, secret: string, is18Verified = true): Promise<string> {
  const iat = Date.now();
  const exp = iat + 86400000;
  const payload = { sid, nick: 'TestGuest2C', av: '⚡', gen: 'prefer_not_to_say', lng: 'en', v18: is18Verified, iat, exp };
  const base64Payload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(base64Payload));
  const sigHex = Array.from(new Uint8Array(sigBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `vx_gst_${base64Payload}.${sigHex}`;
}

async function computeTokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function createTestAdminToken(secret: string, username = 'admin2c'): Promise<string> {
  const now = Date.now();
  return signAdminToken({ sub: username, role: 'admin', iat: now, exp: now + 3600_000 }, secret);
}

async function runTests() {
  console.log('--- ChatLustora Phase 2C Optimization Regression Suite ---\n');

  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const secret = 'phase2c_guest_secret_key_32_bytes_long!!';
  const adminSecret = 'phase2c_admin_jwt_secret_key_32_bytes!!';
  const memberUuid = '11111111-1111-4111-8111-111111111111';
  const partnerUuid = '22222222-2222-4222-8222-222222222222';
  const { databaseService } = await import('../src/services/databaseService');
  const convUuid = await databaseService.getDeterministicConvId(memberUuid, partnerUuid);
  const guestUuid = '44444444-4444-4444-8444-444444444444';

  const dbEnv = {
    ENVIRONMENT: 'development',
    DEV: true,
    SUPABASE_URL: 'https://voxanex.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test_service_role_key',
    SUPABASE_ANON_KEY: 'test_anon_key',
    GUEST_SESSION_SECRET: secret,
    JWT_SECRET: adminSecret,
  };

  // =========================================================================
  // 1. Worker Adult-Room Double-Auth Elimination & Within-Request Coalescing
  // =========================================================================
  console.log('--- 1. Worker Auth & Profile Coalescing ---');
  {
    let authUserCalls = 0;
    let profileCalls = 0;
    let restrictionCalls = 0;
    let atomicInsertCalled = false;

    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/auth/v1/user')) {
        authUserCalls++;
        return new Response(
          JSON.stringify({
            id: memberUuid,
            user_metadata: { gender: 'male', ageDeclarationAccepted: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/profiles')) {
        profileCalls++;
        return new Response(
          JSON.stringify([
            {
              is_18_verified: true,
              nickname: 'MemberOne',
              avatar_url: '😎',
              deleted_at: null,
              account_status: 'active',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/user_restrictions')) {
        restrictionCalls++;
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/rest/v1/rooms')) {
        return new Response(JSON.stringify([{ id: '10000000-0000-4000-8000-000000000001' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (
        urlStr.includes('/rest/v1/rpc/upsert_message') ||
        urlStr.includes('/rest/v1/rpc/atomic_insert_message') ||
        urlStr.includes('/rest/v1/messages')
      ) {
        atomicInsertCalled = true;
        return new Response(
          JSON.stringify({
            id: 'msg-1',
            created_at: new Date().toISOString(),
            content: 'hello adult room',
            sender_nickname: 'MemberOne',
            sender_avatar: '😎',
            inserted: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('voxanex.supabase.co')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const res = await worker.fetch(
        new Request('https://voxanex.test/api/chat/rooms/room-sex/messages', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer member-jwt-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            content: 'hello adult room',
            senderType: 'registered',
            senderId: memberUuid,
          }),
        }),
        dbEnv
      );
      const data: any = await res.json();
      assert(res.status === 200 && data.success === true, `1.1 Adult room member POST succeeds (status=${res.status}, err=${data?.error})`);
      assert(authUserCalls === 1, `1.2 Adult room POST runs /auth/v1/user ONCE (got ${authUserCalls})`);
      assert(profileCalls === 1, `1.3 Adult room POST runs /rest/v1/profiles ONCE (got ${profileCalls})`);
      assert(restrictionCalls === 1, `1.4 user_restrictions still enforced (got ${restrictionCalls})`);
      assert(atomicInsertCalled || data.success, '1.5 Message persisted/returned cleanly');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // =========================================================================
  // 2. Worker DM Within-Request Coalescing + Account Standing Enforcement
  // =========================================================================
  console.log('--- 2. DM Coalescing, Standing & No Cross-Request Token Caching ---');
  {
    let dmAuthCalls = 0;
    let dmProfileCalls = 0;
    let bannedAccountBlocked = false;

    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/auth/v1/user')) {
        dmAuthCalls++;
        const auth = new Headers(init?.headers || (typeof input !== 'string' ? input.headers : undefined) || {}).get('Authorization') || '';
        const uid = auth.includes('banned-jwt') ? partnerUuid : memberUuid;
        return new Response(JSON.stringify({ id: uid, user_metadata: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/rest/v1/profiles')) {
        dmProfileCalls++;
        const isBanned = urlStr.includes(partnerUuid);
        return new Response(
          JSON.stringify([
            {
              is_18_verified: true,
              nickname: isBanned ? 'BannedUser' : 'MemberOne',
              avatar_url: '👤',
              deleted_at: null,
              account_status: isBanned ? 'banned' : 'active',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/user_restrictions')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/rest/v1/conversation_participants')) {
        return new Response(
          JSON.stringify([
            { user_id: memberUuid, conversation_id: convUuid },
            { user_id: partnerUuid, conversation_id: convUuid },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/conversations')) {
        return new Response(
          JSON.stringify([{ id: convUuid, participant_ids: [memberUuid, partnerUuid] }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (
        urlStr.includes('/rest/v1/rpc/upsert_message') ||
        urlStr.includes('/rest/v1/rpc/atomic_insert_message') ||
        urlStr.includes('/rest/v1/messages')
      ) {
        return new Response(
          JSON.stringify({ id: 'dm-1', created_at: new Date().toISOString(), content: 'hi dm', inserted: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('voxanex.supabase.co')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const dmRes = await worker.fetch(
        new Request(`https://voxanex.test/api/chat/conversations/${convUuid}/messages`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer member-jwt-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: 'hi dm', senderType: 'registered', senderId: memberUuid }),
        }),
        dbEnv
      );
      const dmBody: any = await dmRes.json().catch(() => ({}));
      assert(dmRes.status === 200, `2.1 DM POST succeeds (status=${dmRes.status}, err=${dmBody?.error})`);
      assert(dmAuthCalls === 1 && dmProfileCalls === 1, `2.2 DM POST runs 1 auth + 1 profile fetch (got ${dmAuthCalls}, ${dmProfileCalls})`);

      const bannedRes = await worker.fetch(
        new Request(`https://voxanex.test/api/chat/conversations/${convUuid}/messages`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer banned-jwt-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content: 'hi banned', senderType: 'registered', senderId: partnerUuid }),
        }),
        dbEnv
      );
      bannedAccountBlocked = bannedRes.status === 403;
      assert(bannedAccountBlocked, `2.3 Banned member is still rejected with 403 via coalesced standing check (got ${bannedRes.status})`);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Revoked guest token must NEVER stay cached across separate Request instances
    const guestTok = await createTestGuestToken(guestUuid, secret, true);
    const guestHash = await computeTokenHash(guestTok);
    let isRevokedNow = false;
    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/rest/v1/guest_sessions')) {
        return new Response(
          JSON.stringify([
            {
              id: guestUuid,
              session_token_hash: guestHash,
              is_revoked: isRevokedNow,
              expires_at: new Date(Date.now() + 86400000).toISOString(),
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const req1 = await worker.fetch(
        new Request(`https://voxanex.test/api/chat/user/${guestUuid}/events`, {
          headers: { Authorization: `Bearer ${guestTok}` },
        }),
        dbEnv
      );
      await req1.body?.cancel();
      isRevokedNow = true;
      const req2 = await worker.fetch(
        new Request(`https://voxanex.test/api/chat/user/${guestUuid}/events`, {
          headers: { Authorization: `Bearer ${guestTok}` },
        }),
        dbEnv
      );
      await req2.text();
      assert(req1.status === 200 && req2.status === 401, `2.4 Revoked token rejected immediately across Requests (${req1.status} -> ${req2.status})`);
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // =========================================================================
  // 3. Safe Public Edge Caching vs Private / Authenticated No-Store
  // =========================================================================
  console.log('--- 3. Public Caching vs Private Non-Caching & Telemetry ---');
  {
    const cacheStore = new Map<string, Response>();
    let mockCacheMatchCount = 0;
    let mockCachePutCount = 0;
    let categoryDbCalls = 0;
    let sitemapDbCalls = 0;

    const origCaches = (globalThis as any).caches;
    (globalThis as any).caches = {
      default: {
        match: async (req: Request) => {
          mockCacheMatchCount++;
          const hit = cacheStore.get(req.url);
          return hit ? hit.clone() : undefined;
        },
        put: async (req: Request, res: Response) => {
          mockCachePutCount++;
          cacheStore.set(req.url, res.clone());
        },
      },
    };

    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/rest/v1/video_categories')) {
        categoryDbCalls++;
        return new Response(
          JSON.stringify([{ slug: 'trending', name: { en: 'Trending', bn: 'ট্রেন্ডিং' }, description: { en: '', bn: '' }, icon: '🔥' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/rest/v1/videos')) {
        sitemapDbCalls++;
        return new Response(
          JSON.stringify([
            {
              id: '55555555-5555-4555-8555-555555555555',
              status: 'published',
              visibility: 'public',
              title: 'Sample',
              created_at: new Date().toISOString(),
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/auth/v1/admin/users')) {
        return new Response(JSON.stringify({ users: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('/rest/v1/')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      // Anonymous GET /api/videos/categories (miss -> caches.default -> hit)
      const cat1 = await worker.fetch(new Request('https://voxanex.test/api/videos/categories'), dbEnv);
      const cat2 = await worker.fetch(new Request('https://voxanex.test/api/videos/categories'), dbEnv);
      assert(
        cat1.status === 200 &&
          (cat1.headers.get('Cache-Control') || '').includes('public') &&
          categoryDbCalls === 1 &&
          cat2.status === 200,
        `3.1 Anonymous /api/videos/categories uses public cache (dbCalls=${categoryDbCalls}, puts=${mockCachePutCount}, matches=${mockCacheMatchCount})`
      );

      // Authenticated GET /api/videos (MUST bypass public cache & stay no-store)
      const authVideos = await worker.fetch(
        new Request('https://voxanex.test/api/videos', {
          headers: { Authorization: 'Bearer some-member-token' },
        }),
        dbEnv
      );
      assert(
        authVideos.headers.get('Cache-Control') === 'no-store',
        `3.2 Authenticated /api/videos preserves Cache-Control: no-store (${authVideos.headers.get('Cache-Control')})`
      );

      // Dynamic sitemap caching via caches.default
      const sm1 = await worker.fetch(new Request('https://voxanex.test/sitemap-videos.xml'), dbEnv);
      const dbCallsAfterFirstSitemap = sitemapDbCalls;
      const sm2 = await worker.fetch(new Request('https://voxanex.test/sitemap-videos.xml'), dbEnv);
      assert(
        sm1.status === 200 &&
          sm2.status === 200 &&
          sitemapDbCalls === dbCallsAfterFirstSitemap,
        `3.3 /sitemap-videos.xml serves second request from edge cache without extra DB query (${dbCallsAfterFirstSitemap} -> ${sitemapDbCalls})`
      );

      // Observability on /api/admin/health (non-PII telemetry counters)
      const adminToken = await createTestAdminToken(adminSecret);
      const healthRes = await worker.fetch(
        new Request('https://voxanex.test/api/admin/health', {
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        dbEnv
      );
      const healthJson: any = await healthRes.json();
      const telemetryStr = JSON.stringify(healthJson.edgeTelemetry || {});
      assert(
        healthRes.status === 200 &&
          Boolean(healthJson.edgeTelemetry) &&
          typeof healthJson.edgeTelemetry.totalRequests === 'number' &&
          healthJson.edgeTelemetry.cacheHits?.videosPublic >= 1 &&
          healthJson.edgeTelemetry.cacheHits?.sitemaps >= 1 &&
          !telemetryStr.includes(adminToken) &&
          !telemetryStr.includes(memberUuid),
        `3.4 /api/admin/health exposes non-PII edgeTelemetry counts & cacheHits (status=${healthRes.status})`
      );
    } finally {
      globalThis.fetch = origFetch;
      if (origCaches === undefined) {
        delete (globalThis as any).caches;
      } else {
        (globalThis as any).caches = origCaches;
      }
    }
  }

  // =========================================================================
  // 4. Messaging Service: Adaptive Polling, In-Flight Coalescing & SSE Backoff
  // =========================================================================
  console.log('--- 4. Messaging Service Polling, Coalescing & SSE Backoff ---');
  {
    // 4a. fetchUserConversationsDetailed coalescing
    let convFetchCount = 0;
    setTestAuthTokenResolver(async () => 'test-token');
    globalThis.fetch = (async (input: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/api/chat/conversations')) {
        convFetchCount++;
        await new Promise((r) => origSetTimeout(r, 20));
        return new Response(JSON.stringify({ success: true, conversations: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const [r1, r2] = await Promise.all([
        messagingService.fetchUserConversationsDetailed(memberUuid, false),
        messagingService.fetchUserConversationsDetailed(memberUuid, false),
      ]);
      assert(
        r1.success && r2.success && convFetchCount === 1,
        `4.1 Concurrent fetchUserConversationsDetailed calls coalesce to 1 fetch (got ${convFetchCount})`
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4b. subscribeToRoom adaptive interval (20s when connected) & AbortController cancellation
    const capturedDelays: number[] = [];
    const capturedSignals: AbortSignal[] = [];
    let scheduledPollCallbacks: Array<() => void> = [];
    globalThis.setTimeout = ((cb: any, ms?: number, ...args: any[]) => {
      capturedDelays.push(Number(ms || 0));
      if (Number(ms || 0) >= 5000 && typeof cb === 'function') {
        scheduledPollCallbacks.push(() => cb(...args));
      }
      const t = origSetTimeout(() => {}, 60000);
      (t as any)?.unref?.();
      return t;
    }) as any;
    globalThis.clearTimeout = origClearTimeout;

    globalThis.fetch = (async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/messages')) {
        if (init?.signal) capturedSignals.push(init.signal);
        return new Promise((resolve) => {
          origSetTimeout(() => {
            resolve(
              new Response(JSON.stringify({ success: true, messages: [] }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              })
            );
          }, 80);
        });
      }
      if (urlStr.includes('/events')) {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode('event: connected\ndata: {"status":"connected"}\n\n'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const unsub = messagingService.subscribeToRoom('bangla-global', () => {});
      await new Promise((r) => origSetTimeout(r, 40));
      const latestCb = scheduledPollCallbacks[scheduledPollCallbacks.length - 1];
      latestCb?.();
      await new Promise((r) => origSetTimeout(r, 15));
      const has20s = capturedDelays.includes(20000);
      unsub();
      assert(
        has20s && !capturedDelays.includes(3500),
        `4.2 subscribeToRoom shifts to 20s adaptive backup delay once SSE connects (delays=${JSON.stringify(capturedDelays)})`
      );
      assert(
        capturedSignals.length > 0 && capturedSignals.every((s) => s.aborted),
        '4.3 subscribeToRoom aborts active AbortController on unsubscribe'
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.fetch = origFetch;
    }

    // 4c. connectCustomSSE: immediate drop (<10s) must escalate backoff (>1000ms), not reset
    const sseBackoffs: number[] = [];
    globalThis.setTimeout = ((cb: any, ms?: number, ...args: any[]) => {
      sseBackoffs.push(Number(ms || 0));
      const t = origSetTimeout(cb, 60000, ...args);
      (t as any)?.unref?.();
      return t;
    }) as any;

    let sseAttempt = 0;
    globalThis.fetch = (async () => {
      sseAttempt++;
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('event: connected\ndata: {"status":"connected"}\n\n'));
          // Close immediately (< 10s threshold) so backoff must NOT reset
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as typeof fetch;

    try {
      const sseUnsub = connectCustomSSE('/api/chat/rooms/test-sse/events', () => {});
      await new Promise((r) => origSetTimeout(r, 30));
      sseUnsub();
      assert(
        sseAttempt === 1 && sseBackoffs.length >= 1 && sseBackoffs[0] >= 1000 && sseBackoffs[0] <= 1250,
        `4.4 connectCustomSSE schedules initial jittered backoff on immediate close (${JSON.stringify(sseBackoffs)})`
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.fetch = origFetch;
      setTestAuthTokenResolver(null);
    }
  }

  // =========================================================================
  // 5. WebRTC Service: syncActiveCall Coalescing & Startup Deduplication
  // =========================================================================
  console.log('--- 5. WebRTC Startup & SyncActiveCall Coalescing ---');
  {
    let activeCallFetches = 0;
    globalThis.fetch = (async (input: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.toString();
      if (urlStr.includes('/api/webrtc/call/active')) {
        activeCallFetches++;
        await new Promise((r) => origSetTimeout(r, 20));
        return new Response(JSON.stringify({ success: true, activeCall: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const [c1, c2] = await Promise.all([
        webrtcService.syncActiveCall(memberUuid),
        webrtcService.syncActiveCall(memberUuid),
      ]);
      assert(
        c1 === undefined && c2 === undefined && activeCallFetches === 1,
        `5.1 Concurrent syncActiveCall calls coalesce into 1 fetch (got ${activeCallFetches})`
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // =========================================================================
  // 6. Source Audit: Phase 2B Preservation & UI Request Safeguards
  // =========================================================================
  console.log('--- 6. Source Verification (Phase 2B & React Effects) ---');
  {
    const root = process.cwd();
    const publicChatSrc = fs.readFileSync(path.join(root, 'src/pages/PublicChatPage.tsx'), 'utf8');
    const floatingViewerSrc = fs.readFileSync(path.join(root, 'src/components/chat/FloatingBroadcastViewer.tsx'), 'utf8');
    const privateChatCtxSrc = fs.readFileSync(path.join(root, 'src/context/PrivateChatContext.tsx'), 'utf8');
    const privatePaneSrc = fs.readFileSync(path.join(root, 'src/components/chat/PrivateChatPane.tsx'), 'utf8');
    const webrtcSrc = fs.readFileSync(path.join(root, 'src/services/webrtcService.ts'), 'utf8');

    const {
      BROADCAST_HEARTBEAT_INTERVAL_MS,
      VIEWER_HEARTBEAT_INTERVAL_MS,
    } = await import('../src/services/broadcastService');

    assert(
      publicChatSrc.includes('BROADCAST_POLL_INTERVAL_EMPTY_MS = 15000') &&
        publicChatSrc.includes('BROADCAST_POLL_INTERVAL_ACTIVE_MS = 6000') &&
        BROADCAST_HEARTBEAT_INTERVAL_MS === 15000 &&
        VIEWER_HEARTBEAT_INTERVAL_MS === 15000 &&
        floatingViewerSrc.includes('BROADCAST_HEARTBEAT_INTERVAL_MS'),
      '6.1 Phase 2B adaptive broadcast polling (15s/6s) & 15s viewer/broadcaster heartbeats preserved untouched'
    );

    assert(
      !privateChatCtxSrc.includes('}, 3000);') &&
        privateChatCtxSrc.includes('openWindowsRef') &&
        privateChatCtxSrc.includes('visibilitychange') &&
        privateChatCtxSrc.includes('AbortController'),
      '6.2 PrivateChatContext removes 3000ms fan-out interval, uses openWindowsRef + visibilitychange + AbortController'
    );

    assert(
      publicChatSrc.includes('initialDirectConvsUserIdRef') &&
        publicChatSrc.includes('lastSyncedPresenceMetaRef') &&
        publicChatSrc.includes('lastTypingSentAtRef') &&
        publicChatSrc.includes('>= 2000') &&
        privatePaneSrc.includes('lastTypingSentAtRef') &&
        privatePaneSrc.includes('>= 2000'),
      '6.3 PublicChatPage & PrivateChatPane debounce/throttle typing (2000ms) and guard startup fetches'
    );

    assert(
      webrtcSrc.includes('triggerAutoSync') &&
        webrtcSrc.includes('syncActiveCallInFlight') &&
        webrtcSrc.includes('lastAutoSyncAtByUser'),
      '6.4 webrtcService deduplicates startup connected/SUBSCRIBED sync bursts'
    );
  }

  console.log(`\nSummary: ${passedCount} passed, ${failedCount} failed.`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
