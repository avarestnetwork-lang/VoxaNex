import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import module from 'node:module';
import path from 'node:path';
import crypto from 'node:crypto';
import React from 'react';
import { renderToString } from 'react-dom/server';
import worker, { signAdminToken } from '../src/worker';
import { createExpressApp } from '../server';
import { AuthContext } from '../src/context/AuthContext';
import { RouterProvider } from '../src/context/RouterContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { ThemeProvider } from '../src/context/ThemeContext';
import { PrivateChatProvider } from '../src/context/PrivateChatContext';
import { ConsentProvider } from '../src/context/ConsentContext';
import { VideoWatchPage } from '../src/pages/VideoWatchPage';
import { VideoUploadPage } from '../src/pages/VideoUploadPage';
import { InStreamVastVideoPlayer } from '../src/components/ads/InStreamVastVideoPlayer';
import { AdminVideosSection } from '../src/components/admin/AdminVideosSection';
import { LandingPage } from '../src/pages/LandingPage';
import { VideoPlatformFooter } from '../src/components/video/VideoBrandLogo';

if (typeof (module as any).registerHooks === 'function') {
  (module as any).registerHooks({
    load(url: string, context: any, nextLoad: any) {
      if (/\.(png|jpe?g|webp|gif|svg|css)(\?.*)?$/i.test(url)) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export default ${JSON.stringify(url)};`,
        };
      }
      return nextLoad(url, context);
    },
  });
}

const MEMBER_VERIFIED_UNDECLARED_ID = '22222222-2222-4222-8222-222222222222';
const MEMBER_DECLARED_ID = '33333333-3333-4333-8333-333333333333';
const MOD_MEMBER_ID = '44444444-4444-4444-8444-444444444444';

const VIDEO_PUB_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const VIDEO_PUB_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const VIDEO_SHORT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const VIDEO_UNLISTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
const VIDEO_PENDING = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5';
const VIDEO_TAKEDOWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6';

const JWT_SECRET = 'video_redesign_audit_jwt_secret_1234567890';
const GUEST_SECRET = 'video_redesign_audit_guest_secret_1234567890';

const VALID_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d,
  0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
  0x6d, 0x70, 0x34, 0x31,
]);

function installBrowserShims(pathname = '/videos') {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
    key: (i: number) => Array.from(store.keys())[i] || null,
    get length() {
      return store.size;
    },
  };

  (globalThis as any).localStorage = storage;
  (globalThis as any).sessionStorage = storage;
  (globalThis as any).window = {
    location: {
      href: `https://chatlustora.com${pathname}`,
      pathname,
      search: '',
      hash: '',
      origin: 'https://chatlustora.com',
    },
    history: {
      state: null,
      replaceState: () => {},
      pushState: () => {},
    },
    matchMedia: () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: () => {},
    removeEventListener: () => {},
    localStorage: storage,
    sessionStorage: storage,
    scrollTo: () => {},
  };
}

function renderWithProviders(element: React.ReactElement, pathname = '/videos', authOverrides: Record<string, any> = {}): string {
  installBrowserShims(pathname);
  const fullAuth = {
    user: {
      id: '',
      nickname: '',
      avatar: '👤',
      isGuest: true,
      role: 'guest',
      is18Verified: false,
      ageDeclarationAccepted: false,
    },
    hasActiveSession: false,
    is18Verified: false,
    ageDeclarationAccepted: false,
    confirmAgeDeclaration: async () => ({ success: true }),
    hasPermission: () => true,
    isLoading: false,
    isSupabaseActive: false,
    passwordRecoveryStatus: 'idle',
    passwordRecoveryError: null,
    verify18: () => {},
    revoke18: () => {},
    setNickname: async () => ({ success: true }),
    setAvatar: async () => ({ success: true }),
    loginGuest: async () => ({ success: true }),
    loginWithAccount: async () => ({ success: true }),
    registerWithAccount: async () => ({ success: true }),
    requestPasswordReset: async () => ({ success: true }),
    completePasswordReset: async () => ({ success: true }),
    deleteAccount: async () => ({ success: true, message: 'ok' }),
    logout: async () => ({ success: true }),
    updatePreferences: async () => ({ success: true }),
    ...authOverrides,
  };

  return renderToString(
    React.createElement(
      ConsentProvider,
      null,
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(
          LanguageProvider,
          null,
          React.createElement(
            AuthContext.Provider,
            { value: fullAuth as any },
            React.createElement(
              RouterProvider,
              null,
              React.createElement(PrivateChatProvider, null, element)
            )
          )
        )
      )
    )
  );
}

function createAuditTestEnv() {
  const r2Objects = new Map<string, { bytes: Uint8Array; options: any }>();

  const tables: Record<string, any[]> = {
    profiles: [
      {
        id: MEMBER_VERIFIED_UNDECLARED_ID,
        nickname: 'SpoofedMetaMember',
        role: 'user',
        account_status: 'active',
        is_18_verified: false,
        age_declaration_accepted: false,
        deleted_at: null,
      },
      {
        id: MEMBER_DECLARED_ID,
        nickname: 'DeclaredCreatorBD',
        role: 'user',
        account_status: 'active',
        is_18_verified: false,
        age_declaration_accepted: true,
        deleted_at: null,
      },
      {
        id: MOD_MEMBER_ID,
        nickname: 'RoomModUser',
        role: 'moderator',
        account_status: 'active',
        is_18_verified: true,
        age_declaration_accepted: true,
        deleted_at: null,
      },
    ],
    guest_sessions: [],
    user_restrictions: [],
    moderator_assignments: [],
    moderation_audit_logs: [],
    video_ad_settings: [
      {
        id: 1,
        enabled: true,
        vast_url: 'https://s.magsrv.com/v1/vast.php?idz=6119832',
        pre_roll_enabled: true,
        mid_roll_enabled: false,
        mid_roll_delay_seconds: 120,
        post_roll_enabled: false,
        skip_seconds: 5,
        frequency: 'every_video',
        max_upload_size_mb: 100,
        max_video_duration_seconds: 1800,
      },
    ],
    video_platform_settings: [
      {
        id: 1,
        playback_speed_enabled: true,
        pip_enabled: true,
        keyboard_shortcuts_enabled: true,
        double_tap_seek_enabled: true,
        auto_play_next: false,
        hero_h1: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
        hero_description: 'Watch real curated community clips on ChatLustora Video Hub.',
        hero_cta_label: 'Watch Now',
        seo_title: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
        seo_meta_description: 'Free Porn Videos & XXX Movies - Sex Videos Tube on ChatLustora Video Hub.',
      },
    ],
    video_categories: [
      { slug: 'entertainment', name: { en: 'Entertainment', bn: 'বিনোদন' }, description: { en: 'Entertainment', bn: 'বিনোদন' }, icon: '🎵' },
      { slug: 'deshi-culture', name: { en: 'Deshi Culture', bn: 'দেশি কালচার' }, description: { en: 'Deshi clips', bn: 'দেশি' }, icon: '🌶️' },
      { slug: 'trending', name: { en: 'Trending', bn: 'ট্রেন্ডিং' }, description: { en: 'Trending', bn: 'ট্রেন্ডিং' }, icon: '🔥' },
    ],
    video_tags: [
      { slug: 'bangla', name: { en: 'bangla', bn: 'বাংলা' }, created_by: 'ops_admin', created_at: '2026-12-01T00:00:00Z' },
      { slug: 'hd', name: { en: 'hd', bn: 'এইচডি' }, created_by: 'ops_admin', created_at: '2026-12-01T00:00:00Z' },
    ],
    videos: [
      {
        id: VIDEO_PUB_1,
        uploader_id: MEMBER_DECLARED_ID,
        uploader_nickname: 'DeclaredCreatorBD',
        title: 'Dhaka Midnight Studio Session',
        description: 'Official published public video #1',
        category_slug: 'deshi-culture',
        tags: ['bangla', 'hd'],
        seo_title: 'Dhaka Midnight Studio Session SEO',
        seo_meta_description: 'Watch Dhaka Midnight Studio Session in HD.',
        is_short: false,
        likes_count: 15,
        dislikes_count: 1,
        comments_count: 0,
        r2_object_key: 'videos/2026/pub1.mp4',
        thumbnail_r2_key: 'thumbs/2026/pub1.jpg',
        duration_seconds: 240,
        view_count: 900,
        status: 'published',
        visibility: 'public',
        is_featured: true,
        is_trending: true,
        uploader_attestation_accepted: true,
        created_at: '2026-12-03T10:00:00Z',
        published_at: '2026-12-03T10:05:00Z',
      },
      {
        id: VIDEO_PUB_2,
        uploader_id: MEMBER_DECLARED_ID,
        uploader_nickname: 'DeclaredCreatorBD',
        title: 'Popular Kolkata Lounge Clip',
        description: 'Most viewed video',
        category_slug: 'entertainment',
        tags: ['hd'],
        is_short: false,
        likes_count: 40,
        dislikes_count: 2,
        comments_count: 0,
        r2_object_key: 'videos/2026/pub2.mp4',
        duration_seconds: 180,
        view_count: 2500,
        status: 'published',
        visibility: 'public',
        is_featured: false,
        is_trending: false,
        uploader_attestation_accepted: true,
        created_at: '2026-12-04T10:00:00Z',
        published_at: '2026-12-04T10:05:00Z',
      },
      {
        id: VIDEO_SHORT_1,
        uploader_id: MEMBER_DECLARED_ID,
        uploader_nickname: 'DeclaredCreatorBD',
        title: 'Quick Vertical Reel #Short',
        description: 'Short clip',
        category_slug: 'deshi-culture',
        tags: ['bangla'],
        is_short: true,
        likes_count: 8,
        dislikes_count: 0,
        comments_count: 0,
        r2_object_key: 'videos/2026/short1.mp4',
        duration_seconds: 32,
        view_count: 350,
        status: 'published',
        visibility: 'public',
        is_featured: false,
        is_trending: true,
        uploader_attestation_accepted: true,
        created_at: '2026-12-05T08:00:00Z',
        published_at: '2026-12-05T08:05:00Z',
      },
      {
        id: VIDEO_UNLISTED,
        uploader_id: MEMBER_DECLARED_ID,
        uploader_nickname: 'DeclaredCreatorBD',
        title: 'Unlisted Secret Clip',
        description: 'Must not show on public gallery or sitemap',
        category_slug: 'entertainment',
        tags: [],
        is_short: false,
        r2_object_key: 'videos/2026/unlisted.mp4',
        duration_seconds: 120,
        view_count: 10,
        status: 'published',
        visibility: 'unlisted',
        uploader_attestation_accepted: true,
        created_at: '2026-12-05T07:00:00Z',
        published_at: '2026-12-05T07:05:00Z',
      },
      {
        id: VIDEO_PENDING,
        uploader_id: MEMBER_DECLARED_ID,
        uploader_nickname: 'DeclaredCreatorBD',
        title: 'Pending Review Clip',
        description: 'Must stay hidden from gallery & sitemap',
        category_slug: 'entertainment',
        tags: [],
        is_short: false,
        r2_object_key: 'videos/2026/pending.mp4',
        duration_seconds: 90,
        view_count: 0,
        status: 'pending_review',
        visibility: 'public',
        uploader_attestation_accepted: true,
        created_at: '2026-12-05T06:00:00Z',
      },
      {
        id: VIDEO_TAKEDOWN,
        uploader_id: MEMBER_DECLARED_ID,
        uploader_nickname: 'DeclaredCreatorBD',
        title: 'Takedown Clip',
        description: 'Removed video',
        category_slug: 'entertainment',
        tags: [],
        is_short: false,
        r2_object_key: 'videos/2026/takedown.mp4',
        duration_seconds: 90,
        view_count: 100,
        status: 'takedown',
        visibility: 'public',
        uploader_attestation_accepted: true,
        created_at: '2026-12-05T05:00:00Z',
      },
    ],
    video_reactions: [],
    video_favorites: [],
    video_comments: [],
    creator_subscriptions: [],
    video_reports: [],
    video_ad_events: [],
    room_presence: [],
    rooms: [
      { id: 'room-adult-test', name: '18+ Adult Room', category: 'adult', age_restricted: true, visibility: 'public', is_active: true },
    ],
  };

  const env = {
    ENVIRONMENT: 'production',
    SUPABASE_URL: 'https://supabase.test',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
    JWT_SECRET,
    GUEST_SESSION_SECRET: GUEST_SECRET,
    ADMIN_USER: 'ops_admin',
    ADMIN_PASS_HASH: 'unused-when-signed',
    VIDEO_R2_ACCOUNT_ID: 'f482b7248341d9d6da3fc8be5c8203a7',
    VIDEO_R2_BUCKET_NAME: 'chatlustora-videos',
    VIDEO_R2_ACCESS_KEY_ID: 'test-r2-access-key',
    VIDEO_R2_SECRET_ACCESS_KEY: 'test-r2-secret-key',
    VIDEO_MEDIA: {
      put: async (k: string, v: Uint8Array, opts: any) => {
        r2Objects.set(k, { bytes: new Uint8Array(v), options: opts });
      },
      get: async (k: string) => r2Objects.get(k) || null,
      delete: async (k: string | string[]) => {
        (Array.isArray(k) ? k : [k]).forEach((key) => r2Objects.delete(key));
      },
    },
  };

  const originalFetch = globalThis.fetch;

  const installFetchMock = () => {
    (globalThis as any).fetch = async (input: any, init: any = {}) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (urlStr.startsWith('https://supabase.test/auth/v1/user')) {
        const auth = new Headers(init.headers || {}).get('Authorization') || '';
        if (auth === 'Bearer jwt-spoofed-meta') {
          // Attacker forged user_metadata.is_18_verified = true AND age_declaration_accepted = false
          return new Response(
            JSON.stringify({
              id: MEMBER_VERIFIED_UNDECLARED_ID,
              user_metadata: { is_18_verified: true, age_declaration_accepted: false, gender: 'male' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (auth === 'Bearer jwt-declared-member') {
          return new Response(
            JSON.stringify({
              id: MEMBER_DECLARED_ID,
              user_metadata: { is_18_verified: false, age_declaration_accepted: true, gender: 'female' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (auth === 'Bearer jwt-mod-member') {
          return new Response(
            JSON.stringify({
              id: MOD_MEMBER_ID,
              user_metadata: { is_18_verified: true, age_declaration_accepted: true },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
      }

      if (urlStr.startsWith('https://supabase.test/rest/v1/')) {
        const u = new URL(urlStr);
        const table = u.pathname.replace('/rest/v1/', '');
        const method = (init.method || 'GET').toUpperCase();
        const rows = tables[table] || [];

        const matchesFilters = (row: any): boolean => {
          for (const [key, val] of u.searchParams.entries()) {
            if (['select', 'order', 'limit', 'offset', 'or'].includes(key)) continue;
            if (val.startsWith('eq.')) {
              if (String(row[key]) !== val.slice(3)) return false;
            } else if (val.startsWith('ilike.')) {
              if (String(row[key] || '').toLowerCase() !== val.slice(6).toLowerCase()) return false;
            } else if (val.startsWith('cs.{') && val.endsWith('}')) {
              const targetTag = val.slice(4, -1);
              const arr = Array.isArray(row[key]) ? row[key] : [];
              if (!arr.includes(targetTag)) return false;
            }
          }
          return true;
        };

        if (method === 'GET') {
          let filtered = rows.filter(matchesFilters);
          const orderParam = u.searchParams.get('order');
          if (orderParam) {
            const firstClause = orderParam.split(',')[0];
            const [col, dir] = firstClause.split('.');
            const asc = dir === 'asc';
            filtered = [...filtered].sort((a, b) => {
              const av = a[col];
              const bv = b[col];
              if (typeof av === 'number' && typeof bv === 'number') {
                return asc ? av - bv : bv - av;
              }
              return asc
                ? String(av || '').localeCompare(String(bv || ''))
                : String(bv || '').localeCompare(String(av || ''));
            });
          }
          const offset = Number(u.searchParams.get('offset') || 0);
          const limit = Number(u.searchParams.get('limit') || filtered.length || 100);
          const paged = filtered.slice(offset, offset + limit);
          return new Response(JSON.stringify(paged), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Content-Range': `0-${Math.max(0, paged.length - 1)}/${filtered.length}`,
            },
          });
        }

        if (method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          const prefer = new Headers(init.headers || {}).get('Prefer') || '';
          if (prefer.includes('merge-duplicates') && body.id !== undefined) {
            const idx = rows.findIndex((r) => String(r.id) === String(body.id));
            if (idx >= 0) {
              rows[idx] = { ...rows[idx], ...body };
              return new Response(JSON.stringify([rows[idx]]), { status: 200 });
            }
          }
          const created = {
            id: body.id || crypto.randomUUID(),
            created_at: body.created_at || new Date().toISOString(),
            ...body,
          };
          rows.push(created);
          return new Response(JSON.stringify([created]), { status: 201 });
        }

        if (method === 'PATCH') {
          const body = JSON.parse(String(init.body || '{}'));
          const matched: any[] = [];
          for (let i = 0; i < rows.length; i++) {
            if (matchesFilters(rows[i])) {
              rows[i] = { ...rows[i], ...body };
              matched.push(rows[i]);
            }
          }
          return new Response(JSON.stringify(matched), { status: 200 });
        }

        if (method === 'DELETE') {
          for (let i = rows.length - 1; i >= 0; i--) {
            if (matchesFilters(rows[i])) {
              rows.splice(i, 1);
            }
          }
          return new Response(JSON.stringify([]), { status: 200 });
        }
      }

      return originalFetch(input, init);
    };
  };

  return {
    env,
    tables,
    installFetchMock,
    restoreFetch: () => {
      (globalThis as any).fetch = originalFetch;
    },
  };
}

async function runTests() {
  console.log('========================================================================');
  console.log(' CHATLUSTORA VIDEO REDESIGN, PLAYER, SEO/ADMIN & 18+ SECURITY AUDIT TESTS');
  console.log('========================================================================');

  const ctx = createAuditTestEnv();
  const originalEnv = { ...process.env };
  process.env.GUEST_SESSION_SECRET = GUEST_SECRET;
  ctx.installFetchMock();

  const app = createExpressApp({
    supabaseUrl: 'https://supabase.test',
    supabaseServiceKey: 'service-role-key',
    supabaseAnonKey: 'anon-key',
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const expressOrigin = `http://127.0.0.1:${port}`;

  try {
    // 1. Centralized 18+ Security Audit & PoC Verification
    console.log('\n[1] Centralized 18+ Verification & Spoofing Rejection...');
    const forgedUploadFd = new FormData();
    forgedUploadFd.append('title', 'Forged Metadata Upload Attempt');
    forgedUploadFd.append('categorySlug', 'entertainment');
    forgedUploadFd.append('uploaderAttestationAccepted', 'true');
    forgedUploadFd.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'clip.mp4');

    const forgedUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-spoofed-meta' },
        body: forgedUploadFd,
      }),
      ctx.env as any
    );
    assert.strictEqual(forgedUploadRes.status, 403, 'Forged user_metadata.is_18_verified MUST NOT bypass video upload 18+ gate');

    const forgedRoomJoinRes = await worker.fetch(
      new Request('https://chatlustora.com/api/chat/rooms/sex/presence', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer jwt-spoofed-meta',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ memberId: MEMBER_VERIFIED_UNDECLARED_ID, action: 'join' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(forgedRoomJoinRes.status, 403, 'Forged user_metadata.is_18_verified MUST NOT authorize adult room presence');

    const declaredUploadFd = new FormData();
    declaredUploadFd.append('title', 'Legit Declared Video Upload');
    declaredUploadFd.append('categorySlug', 'deshi-culture');
    declaredUploadFd.append('tags', JSON.stringify(['#bangla', 'Night-Show']));
    declaredUploadFd.append('isShort', 'true');
    declaredUploadFd.append('uploaderAttestationAccepted', 'true');
    declaredUploadFd.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'legit.mp4');

    const declaredUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-declared-member' },
        body: declaredUploadFd,
      }),
      ctx.env as any
    );
    assert.strictEqual(declaredUploadRes.status, 201, 'Member with age_declaration_accepted=true unlocks video upload once without re-asking');
    const declaredUploadJson: any = await declaredUploadRes.json();
    assert.strictEqual(declaredUploadJson.video.status, 'pending_review');
    assert.strictEqual(declaredUploadJson.video.isShort, true);
    assert.deepStrictEqual(declaredUploadJson.video.tags, ['bangla', 'night-show']);

    // Express /api/guest/session fail-closed check (ignores body is18Verified: true)
    const guestCreateRes = await fetch(`${expressOrigin}/api/guest/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nickname: 'AuditGuest99',
        avatar: '🌙',
        language: 'en',
        is18Verified: true,
        ageDeclarationAccepted: false,
      }),
    });
    assert.strictEqual(guestCreateRes.status, 200);
    const guestJson: any = await guestCreateRes.json();
    assert.strictEqual(guestJson.session.is18Verified, false, 'Express /api/guest/session MUST fail closed on client-supplied is18Verified');
    assert.strictEqual(guestJson.session.ageDeclarationAccepted, false);

    // Express /api/matchmaking/join ignores body is18Verified: true spoofing and derives adult eligibility from signed token
    const matchJoinRes = await fetch(`${expressOrigin}/api/matchmaking/join`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guestJson.session.token}`,
      },
      body: JSON.stringify({
        userId: guestJson.session.id,
        nickname: guestJson.session.nickname,
        isGuest: true,
        is18Verified: true,
        ageDeclarationAccepted: true,
      }),
    });
    assert.strictEqual(matchJoinRes.status, 200);
    const matchJoinJson: any = await matchJoinRes.json();
    assert.strictEqual(
      matchJoinJson.ticket?.is18Verified,
      false,
      'Matchmaking MUST ignore body is18Verified=true spoofing and use signed token claim'
    );
    if (matchJoinJson.ticket?.id) {
      await fetch(`${expressOrigin}/api/matchmaking/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: matchJoinJson.ticket.id, userId: guestJson.session.id }),
      });
    }

    // 2. Admin RBAC & Full Video CRUD (Settings, Categories, Tags, Video SEO Edit)
    console.log('\n[2] Admin RBAC & Video Platform Management CRUD...');
    const adminToken = await signAdminToken(
      { sub: 'ops_admin', role: 'admin', iat: Date.now(), exp: Date.now() + 3600_000 },
      JWT_SECRET
    );
    const adminHeaders = {
      Cookie: `admin_token=${adminToken}`,
      Origin: 'https://chatlustora.com',
      'Content-Type': 'application/json',
    };

    const anonSettingsRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/platform-settings', { method: 'GET' }),
      ctx.env as any
    );
    assert.strictEqual(anonSettingsRes.status, 401, 'Anonymous caller rejected on Admin settings');

    const modToken = await signAdminToken(
      { sub: 'room_mod', role: 'moderator', iat: Date.now(), exp: Date.now() + 3600_000 },
      JWT_SECRET
    );
    const modCatRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/categories', {
        method: 'POST',
        headers: {
          Cookie: `admin_token=${modToken}`,
          Origin: 'https://chatlustora.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ slug: 'mod-try', nameEn: 'Mod Try' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(modCatRes.status, 403, 'Non-admin moderator rejected with 403 on Admin category CRUD');

    const memberNoCookieRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/categories', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer jwt-mod-member',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ slug: 'mod-try', nameEn: 'Mod Try' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(memberNoCookieRes.status, 401, 'Member JWT without admin cookie rejected with 401 on Admin endpoint');

    // Save Hero H1 / SEO & Player settings
    const saveSettingsRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/platform-settings', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          heroH1: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
          seoTitle: 'Free Porn Videos & XXX Movies - Sex Videos Tube',
          playbackSpeedEnabled: true,
          pipEnabled: false,
          autoPlayNext: true,
        }),
      }),
      ctx.env as any
    );
    assert.strictEqual(saveSettingsRes.status, 200);
    const pubSettingsRes = await worker.fetch(new Request('https://chatlustora.com/api/videos/settings'), ctx.env as any);
    const pubSettingsJson: any = await pubSettingsRes.json();
    assert.strictEqual(pubSettingsJson.settings.heroH1, 'Free Porn Videos & XXX Movies - Sex Videos Tube');
    assert.strictEqual(pubSettingsJson.settings.pipEnabled, false);
    assert.strictEqual(pubSettingsJson.settings.autoPlayNext, true);

    // Categories CRUD + duplicate 409 + safe delete reassign
    const createCatRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/categories', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ slug: 'live-cam-hits', nameEn: 'Live Cam Hits', nameBn: 'লাইভ ক্যাম' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(createCatRes.status, 201);

    const dupCatRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/categories', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ slug: 'live-cam-hits', nameEn: 'Dup' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(dupCatRes.status, 409, 'Duplicate category slug rejected with 409');

    // Delete deshi-culture -> reassigns VIDEO_PUB_1 & VIDEO_SHORT_1 to 'entertainment' without deleting videos
    const totalVideosBeforeCatDel = ctx.tables.videos.length;
    const delCatRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/categories/deshi-culture?reassignTo=entertainment', {
        method: 'DELETE',
        headers: adminHeaders,
      }),
      ctx.env as any
    );
    assert.strictEqual(delCatRes.status, 200);
    assert.strictEqual(ctx.tables.videos.length, totalVideosBeforeCatDel, 'Deleting category MUST NOT delete any videos');
    const reassignedVideo = ctx.tables.videos.find((v) => v.id === VIDEO_PUB_1);
    assert.strictEqual(reassignedVideo?.category_slug, 'entertainment', 'Associated videos safely reassigned');

    // Tags CRUD + duplicate 409 + unlink without deleting video
    const createTagRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/tags', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ slug: 'exclusive', nameEn: 'Exclusive' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(createTagRes.status, 201);

    const dupTagRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/tags', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ slug: 'exclusive', nameEn: 'Exclusive' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(dupTagRes.status, 409, 'Duplicate tag rejected with 409');

    const delTagRes = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/tags/bangla', {
        method: 'DELETE',
        headers: adminHeaders,
      }),
      ctx.env as any
    );
    assert.strictEqual(delTagRes.status, 200);
    assert.strictEqual(ctx.tables.videos.length, totalVideosBeforeCatDel, 'Deleting tag MUST NOT delete videos');
    assert.ok(!ctx.tables.videos.find((v) => v.id === VIDEO_PUB_1)!.tags.includes('bangla'), 'Tag unlinked cleanly');

    // Admin full video SEO/tags/status/isShort edit
    const patchVideoRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/admin/videos/${VIDEO_PUB_1}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({
          title: 'Dhaka Studio Remastered HD',
          seoTitle: 'Dhaka Studio Remastered SEO',
          seoMetaDescription: 'Custom video SEO meta description.',
          tags: ['hd', 'exclusive'],
          isShort: false,
          visibility: 'public',
        }),
      }),
      ctx.env as any
    );
    assert.strictEqual(patchVideoRes.status, 200);
    const patchVideoJson: any = await patchVideoRes.json();
    assert.strictEqual(patchVideoJson.video.seoTitle, 'Dhaka Studio Remastered SEO');
    assert.deepStrictEqual(patchVideoJson.video.tags, ['hd', 'exclusive']);

    // 3. Public Feeds, Engagement APIs & Dynamic Sitemaps (Worker + Express bridge)
    console.log('\n[3] Public Video APIs, Engagement & Dynamic Sitemaps...');
    const popularFeedRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos?sort=popular'),
      ctx.env as any
    );
    assert.strictEqual(popularFeedRes.status, 200);
    const popularJson: any = await popularFeedRes.json();
    assert.strictEqual(popularJson.videos[0].id, VIDEO_PUB_2, 'Popular sort orders by view_count descending');
    assert.ok(
      !popularJson.videos.some((v: any) => [VIDEO_UNLISTED, VIDEO_PENDING, VIDEO_TAKEDOWN].includes(v.id)),
      'Public feed excludes unlisted, pending_review, and takedown videos'
    );

    const shortsFeedRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos?shorts=true'),
      ctx.env as any
    );
    const shortsJson: any = await shortsFeedRes.json();
    assert.ok(shortsJson.videos.every((v: any) => v.isShort === true), 'Shorts filter returns only Shorts');

    // Engagement persistence: reaction, favorite, comments, subscribe
    const reactRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${VIDEO_PUB_1}/reaction`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer jwt-declared-member',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reaction: 'like' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(reactRes.status, 200);
    const favRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${VIDEO_PUB_1}/favorite`, {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-declared-member' },
      }),
      ctx.env as any
    );
    assert.strictEqual(favRes.status, 200);
    const postCommentRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${VIDEO_PUB_1}/comments`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer jwt-declared-member',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: 'Awesome HD community upload!' }),
      }),
      ctx.env as any
    );
    assert.strictEqual(postCommentRes.status, 201);
    const subRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/creator/DeclaredCreatorBD/subscribe', {
        method: 'POST',
        headers: { Authorization: 'Bearer jwt-declared-member' },
      }),
      ctx.env as any
    );
    assert.strictEqual(subRes.status, 200);

    const engSummaryRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${VIDEO_PUB_1}/engagement`, {
        headers: { Authorization: 'Bearer jwt-declared-member' },
      }),
      ctx.env as any
    );
    const engSummaryJson: any = await engSummaryRes.json();
    assert.strictEqual(engSummaryJson.engagement.viewerReaction, 'like');
    assert.strictEqual(engSummaryJson.engagement.viewerFavorited, true);
    assert.strictEqual(engSummaryJson.engagement.viewerSubscribed, true);
    assert.strictEqual(engSummaryJson.engagement.commentsCount, 1);

    // Dynamic Sitemaps on Worker AND Express
    for (const targetUrl of ['https://chatlustora.com/sitemap.xml', 'https://chatlustora.com/sitemap-videos.xml']) {
      const workerMapRes = await worker.fetch(new Request(targetUrl), ctx.env as any);
      assert.strictEqual(workerMapRes.status, 200);
      assert.ok(workerMapRes.headers.get('Content-Type')?.includes('application/xml'));
      const xml = await workerMapRes.text();
      assert.ok(xml.includes(`https://chatlustora.com/videos/watch/${VIDEO_PUB_1}`), 'Sitemap includes published public video 1');
      assert.ok(xml.includes(`https://chatlustora.com/videos/watch/${VIDEO_PUB_2}`), 'Sitemap includes published public video 2');
      assert.ok(!xml.includes(VIDEO_UNLISTED), 'Sitemap excludes unlisted video');
      assert.ok(!xml.includes(VIDEO_PENDING), 'Sitemap excludes pending_review video');
      assert.ok(!xml.includes(VIDEO_TAKEDOWN), 'Sitemap excludes takedown video');
      assert.ok(!xml.includes('.r2.cloudflarestorage.com'), 'Sitemap NEVER exposes raw or signed R2 URLs');
    }

    const expressSitemapRes = await fetch(`${expressOrigin}/sitemap-videos.xml`);
    assert.strictEqual(expressSitemapRes.status, 200);
    const expressXml = await expressSitemapRes.text();
    assert.ok(expressXml.includes(VIDEO_PUB_1) && !expressXml.includes(VIDEO_PENDING), 'Express /sitemap-videos.xml mirrors dynamic Worker output');

    // 4. UI Rendering, Branding Separation & Regression Checks
    console.log('\n[4] SSR UI, Video Player, Upload Tag/Short & Community Preservation...');
    const { VideoGalleryPage } = await import('../src/pages/VideoGalleryPage');
    const galleryHtml = renderWithProviders(React.createElement(VideoGalleryPage, null), '/videos');
    assert.ok(
      galleryHtml.includes('Free Porn Videos &amp; XXX Movies - Sex Videos Tube') ||
        galleryHtml.includes('Free Porn Videos & XXX Movies - Sex Videos Tube'),
      'VideoGalleryPage renders Video Hub Hero H1'
    );
    assert.ok(galleryHtml.includes('18+ Video Tube'), 'VideoGalleryPage uses isolated VideoBrandLogo');
    assert.ok(!galleryHtml.includes('BangladeshiChatHub') && !galleryHtml.includes('(1.2k)'), 'No fake counts in gallery');

    const footerHtml = renderWithProviders(React.createElement(VideoPlatformFooter, null), '/videos');
    assert.ok(footerHtml.includes('18+ Video Tube') && footerHtml.includes('Moderated Streaming'));

    const playerHtml = renderWithProviders(
      React.createElement(InStreamVastVideoPlayer, {
        videoId: VIDEO_PUB_1,
        videoUrl: 'https://example.com/demo.mp4',
        title: 'Test Player Video',
        adSettings: {
          enabled: false,
          vastUrl: '',
          preRollEnabled: false,
          midRollEnabled: false,
          midRollDelaySeconds: 120,
          postRollEnabled: false,
          skipSeconds: 5,
          frequency: 'every_video',
        },
        playerSettings: {
          playbackSpeedEnabled: true,
          pipEnabled: true,
          keyboardShortcutsEnabled: true,
          doubleTapSeekEnabled: true,
          autoPlayNext: false,
        },
      }),
      `/videos/watch/${VIDEO_PUB_1}`
    );
    assert.ok(playerHtml.includes('Rewind 10 seconds'), 'Player renders -10s rewind button');
    assert.ok(playerHtml.includes('Forward 10 seconds'), 'Player renders +10s forward button');
    assert.ok(playerHtml.includes('Playback speed'), 'Player renders speed selector');
    assert.ok(!playerHtml.includes('Picture in Picture'), 'PiP button stays hidden cleanly when unsupported');

    const watchHtml = renderWithProviders(React.createElement(VideoWatchPage, null), `/videos/watch/${VIDEO_PUB_1}`);
    assert.ok(watchHtml.includes('aria-label="Back to Video Hub"') || watchHtml.includes('Back to Video Hub'));

    const uploadHtmlDeclared = renderWithProviders(
      React.createElement(VideoUploadPage, null),
      '/videos/upload',
      {
        hasActiveSession: true,
        ageDeclarationAccepted: true,
        is18Verified: false,
        user: {
          id: MEMBER_DECLARED_ID,
          nickname: 'DeclaredCreatorBD',
          avatar: '👤',
          isGuest: false,
          role: 'user',
          is18Verified: false,
          ageDeclarationAccepted: true,
        },
      }
    );
    assert.ok(!uploadHtmlDeclared.includes('Confirm 18+ Verification'), 'Declared user enters upload form without re-asking');
    assert.ok(uploadHtmlDeclared.includes('Short Clip') || uploadHtmlDeclared.includes('#tag'), 'Upload page renders tags & Short option');

    const adminHtml = renderWithProviders(
      React.createElement(AdminVideosSection, {
        onUnauthorized: () => {},
        onFeedback: () => {},
      }),
      '/admin'
    );
    assert.ok(adminHtml.includes('Categories') && adminHtml.includes('Tags') && adminHtml.includes('Player'));

    // Verify Community pages remain untouched by adult Video Hub SEO text
    const landingHtml = renderWithProviders(React.createElement(LandingPage, null), '/');
    assert.ok(!landingHtml.includes('Free Porn Videos &amp; XXX Movies'), 'Community LandingPage copy untouched');
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
    assert.ok(!indexHtml.includes('Free Porn Videos & XXX Movies'), 'Community index.html untouched');

    console.log('\n========================================================================');
    console.log(' ALL VIDEO PLATFORM REDESIGN, PLAYER, SEO/ADMIN & 18+ SECURITY TESTS PASSED!');
    console.log('========================================================================');
  } finally {
    ctx.restoreFetch();
    process.env = originalEnv;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runTests().catch((err) => {
  console.error('❌ TEST FAILURE:', err);
  process.exit(1);
});
