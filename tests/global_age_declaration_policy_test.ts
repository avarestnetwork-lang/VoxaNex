import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as esbuild from 'esbuild';
import React from 'react';
import { renderToString } from 'react-dom/server';
import worker from '../src/worker';
import { guestSessionService } from '../src/services/guestSessionService';
import type { UserProfile } from '../src/types';

const VALID_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d,
  0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
  0x6d, 0x70, 0x34, 0x31,
]);

function installDomPolyfills(initialPath: string = '/') {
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
    key: (idx: number) => Array.from(store.keys())[idx] || null,
    get length() {
      return store.size;
    },
  };

  (globalThis as any).localStorage = storage;
  (globalThis as any).window = {
    location: {
      href: `https://chatlustora.com${initialPath}`,
      pathname: initialPath,
      search: '',
      hash: '',
      origin: 'https://chatlustora.com',
    },
    history: {
      state: null,
      replaceState: (_state: any, _title: string, url: string) => {
        if (typeof url === 'string') {
          (globalThis as any).window.location.pathname = url.split('?')[0];
          (globalThis as any).window.location.href = `https://chatlustora.com${url}`;
        }
      },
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
  };
  return store;
}

async function runGlobalPolicyTests() {
  console.log('\n========================================================================');
  console.log('  CHATLUSTORA: GLOBAL ONE-TIME 18+ CONFIRMATION POLICY TESTS');
  console.log('========================================================================\n');

  const originalFetch = globalThis.fetch;
  const originalLocalStorage = (globalThis as any).localStorage;
  const originalWindow = (globalThis as any).window;
  const ts = Date.now();
  const tmpAuthEntryPath = path.join(os.tmpdir(), `voxanex_global_age_entry_${ts}.ts`);
  const tmpAuthBundlePath = path.join(os.tmpdir(), `voxanex_global_age_bundle_${ts}.mjs`);
  const tmpUiEntryPath = path.join(os.tmpdir(), `voxanex_global_ui_entry_${ts}.ts`);
  const tmpUiBundlePath = path.join(process.cwd(), `.tmp_voxanex_global_ui_bundle_${ts}.mjs`);

  const storageStore = installDomPolyfills('/');
  const supabaseUrl = 'https://test-policy-mock.supabase.co';
  const supabaseAnonKey = 'test_anon_key_for_global_policy_tests';

  const dbGuestSessions: any[] = [];
  const dbVideos: any[] = [];
  const r2Objects = new Map<string, Uint8Array>();

  const workerEnv = {
    ENVIRONMENT: 'production',
    SUPABASE_URL: supabaseUrl,
    SUPABASE_ANON_KEY: supabaseAnonKey,
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    JWT_SECRET: 'test-jwt-secret-1234567890abcdef',
    GUEST_SESSION_SECRET: 'test-guest-secret-1234567890abcdef',
    VIDEO_R2_ACCOUNT_ID: 'f482b7248341d9d6da3fc8be5c8203a7',
    VIDEO_R2_BUCKET_NAME: 'chatlustora-videos',
    VIDEO_R2_ACCESS_KEY_ID: 'test-r2-access-key',
    VIDEO_R2_SECRET_ACCESS_KEY: 'test-r2-secret-key',
    VIDEO_MEDIA: {
      put: async (k: string, v: Uint8Array) => {
        r2Objects.set(k, new Uint8Array(v));
      },
      get: async (k: string) => r2Objects.get(k) || null,
      delete: async (k: string | string[]) => {
        (Array.isArray(k) ? k : [k]).forEach((key) => r2Objects.delete(key));
      },
    },
  };

  try {
    // Bundle Auth + Supabase client
    fs.writeFileSync(
      tmpAuthEntryPath,
      `export { authService, getPersistedMemberAgeDeclaration, persistMemberAgeDeclaration, clearPersistedMemberAgeDeclaration } from ${JSON.stringify(
        path.resolve('src/services/authService.ts')
      )};\nexport { getSupabaseClient } from ${JSON.stringify(path.resolve('src/lib/supabaseClient.ts'))};\n`
    );

    await esbuild.build({
      entryPoints: [tmpAuthEntryPath],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile: tmpAuthBundlePath,
      define: {
        'import.meta.env': JSON.stringify({
          VITE_SUPABASE_URL: supabaseUrl,
          VITE_SUPABASE_ANON_KEY: supabaseAnonKey,
        }),
      },
    });

    const bundledAuth = await import(`${tmpAuthBundlePath}?t=${ts}`);
    const configuredAuthService = bundledAuth.authService;

    // Bundle UI components with image asset loader so Vite asset imports render in Node SSR
    fs.writeFileSync(
      tmpUiEntryPath,
      [
        `export { AuthContext } from ${JSON.stringify(path.resolve('src/context/AuthContext.tsx'))};`,
        `export { RouterProvider } from ${JSON.stringify(path.resolve('src/context/RouterContext.tsx'))};`,
        `export { LanguageProvider } from ${JSON.stringify(path.resolve('src/context/LanguageContext.tsx'))};`,
        `export { ThemeProvider } from ${JSON.stringify(path.resolve('src/context/ThemeContext.tsx'))};`,
        `export { PrivateChatProvider } from ${JSON.stringify(path.resolve('src/context/PrivateChatContext.tsx'))};`,
        `export { ConsentProvider } from ${JSON.stringify(path.resolve('src/context/ConsentContext.tsx'))};`,
        `export { VideoGalleryPage } from ${JSON.stringify(path.resolve('src/pages/VideoGalleryPage.tsx'))};`,
        `export { VideoUploadPage } from ${JSON.stringify(path.resolve('src/pages/VideoUploadPage.tsx'))};`,
        `export { VideoDashboardShell } from ${JSON.stringify(path.resolve('src/components/video/VideoDashboardShell.tsx'))};`,
        `export { ProfileSettingsPage } from ${JSON.stringify(path.resolve('src/pages/ProfileSettingsPage.tsx'))};`,
        `export { GuestEntryPage } from ${JSON.stringify(path.resolve('src/pages/GuestEntryPage.tsx'))};`,
      ].join('\n')
    );

    await esbuild.build({
      entryPoints: [tmpUiEntryPath],
      bundle: true,
      format: 'esm',
      platform: 'node',
      packages: 'external',
      loader: { '.jpg': 'dataurl', '.png': 'dataurl', '.svg': 'dataurl' },
      outfile: tmpUiBundlePath,
    });

    const uiMod = await import(`${tmpUiBundlePath}?t=${ts}`);

    const renderWithAuth = (component: React.ReactElement, authValue: Record<string, any>): string => {
      const fullAuthValue = {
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
        ...authValue,
      };

      return renderToString(
        React.createElement(
          uiMod.ConsentProvider,
          null,
          React.createElement(
            uiMod.ThemeProvider,
            null,
            React.createElement(
              uiMod.LanguageProvider,
              null,
              React.createElement(
                uiMod.AuthContext.Provider,
                { value: fullAuthValue as any },
                React.createElement(
                  uiMod.RouterProvider,
                  null,
                  React.createElement(uiMod.PrivateChatProvider, null, component)
                )
              )
            )
          )
        )
      );
    };

    // -------------------------------------------------------------------------
    // PART 1: Registered Member One-Time Registration -> Email Confirm -> Re-login
    // -------------------------------------------------------------------------
    const memberId = '77777777-7777-4777-8777-777777777777';
    let storedMemberMetadata: Record<string, any> = {};
    let forceUpdateUserError = false;

    (globalThis as any).fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (rawUrl.startsWith('/api/')) {
        const req = new Request(`https://chatlustora.com${rawUrl}`, init);
        return worker.fetch(req, workerEnv as any, {} as any);
      }

      if (rawUrl.startsWith(`${supabaseUrl}/auth/v1/signup`)) {
        const body = JSON.parse(String(init?.body || '{}'));
        storedMemberMetadata = { ...(body.data || {}) };
        return new Response(
          JSON.stringify({
            id: memberId,
            aud: 'authenticated',
            role: 'authenticated',
            email: body.email,
            confirmation_sent_at: '2026-12-04T00:00:00.000Z',
            user_metadata: storedMemberMetadata,
            created_at: '2026-12-04T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (rawUrl.startsWith(`${supabaseUrl}/auth/v1/token`)) {
        return new Response(
          JSON.stringify({
            access_token: 'mock-member-jwt-access-token',
            token_type: 'bearer',
            expires_in: 3600,
            refresh_token: 'mock-member-refresh-token',
            user: {
              id: memberId,
              aud: 'authenticated',
              role: 'authenticated',
              email: 'member18@example.com',
              user_metadata: storedMemberMetadata,
              created_at: '2026-12-04T00:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (rawUrl.startsWith(`${supabaseUrl}/auth/v1/user`)) {
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'PUT') {
          if (forceUpdateUserError) {
            return new Response(
              JSON.stringify({ message: 'Too many requests' }),
              { status: 429, headers: { 'Content-Type': 'application/json' } }
            );
          }
          const body = JSON.parse(String(init?.body || '{}'));
          storedMemberMetadata = { ...storedMemberMetadata, ...(body.data || {}) };
          return new Response(
            JSON.stringify({
              id: memberId,
              aud: 'authenticated',
              role: 'authenticated',
              email: 'member18@example.com',
              user_metadata: storedMemberMetadata,
              created_at: '2026-12-04T00:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            id: memberId,
            aud: 'authenticated',
            role: 'authenticated',
            email: 'member18@example.com',
            user_metadata: storedMemberMetadata,
            created_at: '2026-12-04T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (rawUrl.startsWith(`${supabaseUrl}/auth/v1/logout`)) {
        return new Response(null, { status: 204 });
      }

      if (rawUrl.startsWith(`${supabaseUrl}/rest/v1/profiles`)) {
        return new Response(
          JSON.stringify({
            id: memberId,
            nickname: storedMemberMetadata.nickname || 'Member18',
            avatar_url: '🛡️',
            bio: '',
            is_18_verified: false,
            verified_at: null,
            verification_method: 'pending',
            safe_filter_enabled: true,
            notification_sounds: true,
            audio_call_enabled: true,
            video_call_enabled: true,
            role: 'user',
            account_status: 'active',
            deleted_at: null,
            created_at: '2026-12-04T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (rawUrl.startsWith(`${supabaseUrl}/rest/v1/guest_sessions`)) {
        const u = new URL(rawUrl);
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body || '{}'));
          dbGuestSessions.push(body);
          return new Response(JSON.stringify([body]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'GET') {
          const hashParam = u.searchParams.get('session_token_hash');
          const hash = hashParam?.startsWith('eq.') ? hashParam.slice(3) : hashParam;
          const found = dbGuestSessions.filter((s) => s.session_token_hash === hash);
          return new Response(JSON.stringify(found), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (method === 'PATCH') {
          const hashParam = u.searchParams.get('session_token_hash');
          const hash = hashParam?.startsWith('eq.') ? hashParam.slice(3) : hashParam;
          const body = JSON.parse(String(init?.body || '{}'));
          const row = dbGuestSessions.find((s) => s.session_token_hash === hash);
          if (row) Object.assign(row, body);
          return new Response(JSON.stringify(row ? [row] : []), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }

      if (rawUrl.startsWith(`${supabaseUrl}/rest/v1/videos`)) {
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body || '{}'));
          const row = { id: body.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...body };
          dbVideos.push(row);
          return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(dbVideos), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (rawUrl.startsWith(`${supabaseUrl}/rest/v1/user_restrictions`) || rawUrl.startsWith(`${supabaseUrl}/rest/v1/chat_rooms`) || rawUrl.startsWith(`${supabaseUrl}/rest/v1/messages`)) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return originalFetch(input as any, init);
    };

    // 1. Register member with ageDeclarationAccepted = true (email confirmation required)
    const regRes = await configuredAuthService.register(
      'member18@example.com',
      'StrongPass!123',
      'Member18',
      'male',
      'bn',
      true
    );
    assert.strictEqual(regRes.success, true, '1a. Registration with 18+ confirmation succeeds');
    assert.strictEqual(regRes.requiresEmailConfirmation, true, '1b. Email confirmation required flow returns cleanly');
    assert.strictEqual(storedMemberMetadata.ageDeclarationAccepted, true, '1c. Supabase user_metadata stores ageDeclarationAccepted=true during registration');
    console.log('✅ [PASSED] Member registration saves ageDeclarationAccepted=true in Supabase metadata even before email confirmation');

    // 2. Member logs in cleanly after confirming email (no prior localStorage entry!)
    storageStore.clear();
    const loginRes = await configuredAuthService.login('member18@example.com', 'StrongPass!123');
    assert.strictEqual(loginRes.success, true, '2a. Post-confirmation member login succeeds');
    assert.strictEqual(loginRes.user?.ageDeclarationAccepted, true, '2b. Login restores ageDeclarationAccepted=true from Supabase user_metadata');
    assert.strictEqual(loginRes.user?.is18Verified, false, '2c. Self-declaration MUST keep is18Verified=false');
    assert.strictEqual(loginRes.user?.verificationMethod, 'self_declaration', '2d. verificationMethod is self_declaration');

    // 3. Logout wipes localStorage, then fresh login STILL restores ageDeclarationAccepted=true from Supabase
    await configuredAuthService.logout();
    assert.strictEqual(bundledAuth.getPersistedMemberAgeDeclaration(memberId), false, '3a. Logout clears local member age cache');
    const reLoginRes = await configuredAuthService.login('member18@example.com', 'StrongPass!123');
    assert.strictEqual(reLoginRes.user?.ageDeclarationAccepted, true, '3b. Fresh login after logout restores ageDeclarationAccepted=true from Supabase');
    assert.strictEqual(reLoginRes.user?.is18Verified, false, '3c. Re-login keeps is18Verified=false');
    console.log('✅ [PASSED] Member logout + re-login preserves ageDeclarationAccepted=true without setting is18Verified');

    // 4. Member revocation fails closed on Supabase error, succeeds cleanly when Supabase succeeds, and overrides local cache
    forceUpdateUserError = true;
    const failedRevoke = await configuredAuthService.updateAgeDeclarationPreference(false);
    forceUpdateUserError = false;
    assert.strictEqual(failedRevoke.success, false, '4a. Failed Supabase updateUser fails closed on revocation');
    assert.strictEqual(storedMemberMetadata.ageDeclarationAccepted, true, '4b. Metadata remains unchanged on error');

    const revokeMemberRes = await configuredAuthService.updateAgeDeclarationPreference(false);
    assert.strictEqual(revokeMemberRes.success, true, '4c. Revoking member age declaration persists false to user_metadata');
    assert.strictEqual(storedMemberMetadata.ageDeclarationAccepted, false, '4d. Server metadata now false');
    bundledAuth.persistMemberAgeDeclaration(memberId, true);
    const revokedProfile = await configuredAuthService.getProfile(memberId, {
      id: memberId,
      user_metadata: storedMemberMetadata,
    });
    assert.strictEqual(revokedProfile?.ageDeclarationAccepted, false, '4e. Explicit metadata=false overrides stale localStorage');
    console.log('✅ [PASSED] Member revocation fails closed on errors and overrides stale local cache');

    // -------------------------------------------------------------------------
    // PART 2: Guest One-Time Confirmation Reuse Across Entire Platform
    // -------------------------------------------------------------------------
    storageStore.clear();
    const guestCreate = await guestSessionService.createSession({
      nickname: 'GlobalGuest_01',
      avatar: '⚡',
      languagePref: 'en',
      gender: 'male',
      is18Verified: false,
      ageDeclarationAccepted: true,
    });
    assert.strictEqual(guestCreate.success, true, '5a. Guest enters once with 18+ confirmation');
    assert.strictEqual(guestCreate.session?.ageDeclarationAccepted, true);
    assert.strictEqual(guestCreate.session?.is18Verified, false);
    assert.strictEqual(dbGuestSessions[0]?.is_18_verified, false, '5b. DB is_18_verified remains false');
    assert.strictEqual(dbGuestSessions[0]?.verified_at, null, '5c. DB verified_at remains null');

    const guestProfileDeclared: UserProfile = {
      id: guestCreate.session!.id,
      nickname: guestCreate.session!.nickname,
      avatar: guestCreate.session!.avatar,
      isGuest: true,
      is18Verified: false,
      ageDeclarationAccepted: true,
      verificationMethod: 'self_declaration',
      languagePreference: 'en',
      safeFilterEnabled: true,
      notificationSounds: true,
      audioCallEnabled: true,
      videoCallEnabled: false,
      createdAt: new Date().toISOString(),
    };

    const guestAuthValue = {
      user: guestProfileDeclared,
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: true,
      confirmAgeDeclaration: async () => ({ success: true }),
    };

    // 6. Verify Video Gallery, Video Upload, Video Dashboard Shell, Profile Settings, and /age-gate reuse declaration without prompting
    const galleryHtml = renderWithAuth(React.createElement(uiMod.VideoGalleryPage, null), guestAuthValue);
    assert.ok(galleryHtml.includes('18+ Age Confirmation Active'), '6a. VideoGalleryPage reuses ageDeclarationAccepted without re-prompting');
    assert.strictEqual(galleryHtml.includes('Confirm 18+ Age Verification'), false, '6b. No duplicate verification CTA shown');

    const uploadHtml = renderWithAuth(React.createElement(uiMod.VideoUploadPage, null), guestAuthValue);
    assert.ok(uploadHtml.includes('Upload Community Video'), '6c. VideoUploadPage unlocks immediately without re-prompting');
    assert.strictEqual(uploadHtml.includes('18+ Age Confirmation Required'), false);

    const shellHtml = renderWithAuth(
      React.createElement(uiMod.VideoDashboardShell, { activeNavId: 'home' }, React.createElement('div', null, 'child')),
      guestAuthValue
    );
    assert.ok(shellHtml.includes('18+ Age Declaration Active'), '6d. VideoDashboardShell header displays 18+ declaration badge');

    const settingsHtml = renderWithAuth(React.createElement(uiMod.ProfileSettingsPage, null), guestAuthValue);
    assert.ok(settingsHtml.includes('18+ Confirmed'), '6e. ProfileSettingsPage displays 18+ Confirmed');
    assert.ok(settingsHtml.includes('Review or Revoke 18+ Declaration'), '6f. ProfileSettingsPage allows managing declaration');
    assert.strictEqual(settingsHtml.includes('Verify Adult Access'), false);

    (globalThis as any).window.location.pathname = '/age-gate';
    (globalThis as any).window.location.href = 'https://chatlustora.com/age-gate';
    const ageGateActiveHtml = renderWithAuth(React.createElement(uiMod.GuestEntryPage, null), guestAuthValue);
    assert.ok(
      ageGateActiveHtml.includes('Your active session already has 18+ age confirmation enabled.'),
      '6g. /age-gate recognizes already-confirmed session without re-prompting'
    );
    console.log('✅ [PASSED] Video Gallery, Video Upload, Shell, Profile Settings, and /age-gate reuse single 18+ declaration cleanly');

    // 7. Backend enforces one signed guest declaration across adult rooms, broadcast, and video upload AND keeps guest video calls blocked
    const token = guestCreate.session!.token;
    const roomAccessRes = await worker.fetch(
      new Request('https://chatlustora.com/api/chat/rooms/sex/messages', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(roomAccessRes.status, 200, '7a. Declared guest accesses 18+ adult chat room without re-confirmation');

    const videoUploadForm = new FormData();
    videoUploadForm.append('title', 'Global Policy Upload Test');
    videoUploadForm.append('categorySlug', 'entertainment');
    videoUploadForm.append('uploaderAttestationAccepted', 'true');
    videoUploadForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'clip.mp4');
    const videoUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: videoUploadForm,
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(videoUploadRes.status, 201, '7b. Declared guest uploads video using initial entry declaration');

    const guestVideoCallRes = await worker.fetch(
      new Request('https://chatlustora.com/api/webrtc/call/initiate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          callerId: guestCreate.session!.id,
          calleeId: memberId,
          mediaKind: 'video',
          conversationId: 'conv_test',
        }),
      }),
      workerEnv as any,
      {} as any
    );
    const guestVideoCallBody: any = await guestVideoCallRes.json();
    assert.strictEqual(guestVideoCallRes.status, 403, '7c. Guest video call remains forbidden even after 18+ declaration');
    assert.strictEqual(guestVideoCallBody.code, 'GUEST_VIDEO_CALL_FORBIDDEN', '7d. Explicit GUEST_VIDEO_CALL_FORBIDDEN preserved');

    // 8. Revoking via /api/guest/session/age-declaration immediately closes adult rooms & video upload & updates UI
    const revokeRes = await guestSessionService.updateAgeDeclaration(false);
    assert.strictEqual(revokeRes.success, true, '8a. Guest revokes 18+ declaration cleanly');
    assert.strictEqual(revokeRes.session?.ageDeclarationAccepted, false);
    const revokedToken = revokeRes.session!.token;

    const blockedRoomRes = await worker.fetch(
      new Request('https://chatlustora.com/api/chat/rooms/sex/messages', {
        headers: { Authorization: `Bearer ${revokedToken}` },
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(blockedRoomRes.status, 403, '8b. Revoked guest is blocked from 18+ adult room (HTTP 403)');

    const revokedUploadForm = new FormData();
    revokedUploadForm.append('title', 'Revoked Clip');
    revokedUploadForm.append('categorySlug', 'entertainment');
    revokedUploadForm.append('uploaderAttestationAccepted', 'true');
    revokedUploadForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'clip.mp4');
    const blockedUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${revokedToken}` },
        body: revokedUploadForm,
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(blockedUploadRes.status, 403, '8c. Revoked guest is blocked from video upload (HTTP 403)');

    // Old pre-revoke token cannot be replayed after rotation
    const replayRoomRes = await worker.fetch(
      new Request('https://chatlustora.com/api/chat/rooms/sex/messages', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(replayRoomRes.status, 401, '8d. Pre-rotation token fails closed (HTTP 401)');

    // Verify UI immediately reflects unconfirmed state
    const unconfirmedGalleryHtml = renderWithAuth(React.createElement(uiMod.VideoGalleryPage, null), {
      user: { ...guestProfileDeclared, ageDeclarationAccepted: false },
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: false,
    });
    assert.ok(unconfirmedGalleryHtml.includes('Confirm 18+ Eligibility'), '8e. Revoked state shows Confirm 18+ Eligibility on VideoGalleryPage');

    const unconfirmedSettingsHtml = renderWithAuth(React.createElement(uiMod.ProfileSettingsPage, null), {
      user: { ...guestProfileDeclared, ageDeclarationAccepted: false },
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: false,
    });
    assert.ok(unconfirmedSettingsHtml.includes('Not Confirmed'), '8f. Revoked state shows Not Confirmed in ProfileSettingsPage');

    const guestEntrySrc = fs.readFileSync(path.join(process.cwd(), 'src/pages/GuestEntryPage.tsx'), 'utf8');
    assert.ok(
      guestEntrySrc.includes('registerWithAccount(email, password, accountNickname.trim(), gender, adultConfirmed)'),
      '9a. GuestEntryPage forwards adultConfirmed to registerWithAccount'
    );
    assert.ok(
      guestEntrySrc.includes('handleRevokeAgeDeclaration'),
      '9b. GuestEntryPage uses persisted handleRevokeAgeDeclaration handler on /age-gate'
    );

    console.log('\n========================================================================');
    console.log('  ALL GLOBAL ONE-TIME 18+ CONFIRMATION POLICY TESTS PASSED');
    console.log('========================================================================\n');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLocalStorage !== undefined) {
      (globalThis as any).localStorage = originalLocalStorage;
    } else {
      delete (globalThis as any).localStorage;
    }
    if (originalWindow !== undefined) {
      (globalThis as any).window = originalWindow;
    } else {
      delete (globalThis as any).window;
    }
    for (const p of [tmpAuthEntryPath, tmpAuthBundlePath, tmpUiEntryPath, tmpUiBundlePath]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
}

runGlobalPolicyTests().catch((err) => {
  console.error('❌ Global 18+ Policy Test failed:', err);
  process.exit(1);
});
