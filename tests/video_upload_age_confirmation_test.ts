import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import worker from '../src/worker';
import { AuthContext } from '../src/context/AuthContext';
import { RouterProvider } from '../src/context/RouterContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { ThemeProvider } from '../src/context/ThemeContext';
import { PrivateChatProvider } from '../src/context/PrivateChatContext';
import { ConsentProvider } from '../src/context/ConsentContext';
import { VideoUploadPage } from '../src/pages/VideoUploadPage';
import { guestSessionService } from '../src/services/guestSessionService';
import {
  clearPersistedMemberAgeDeclaration,
  getPersistedMemberAgeDeclaration,
  persistMemberAgeDeclaration,
} from '../src/services/authService';
import type { UserProfile } from '../src/types';

// Minimal valid MP4 header for Worker upload authorization verification
const VALID_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // 'ftyp'
  0x69, 0x73, 0x6f, 0x6d, // 'isom'
  0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
  0x6d, 0x70, 0x34, 0x31,
]);

function installDomStoragePolyfill() {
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
      href: 'https://chatlustora.com/videos/upload',
      pathname: '/videos/upload',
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
  };
  return store;
}

function renderVideoUploadWithAuth(authValue: Record<string, any>): string {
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
            { value: fullAuthValue as any },
            React.createElement(
              RouterProvider,
              null,
              React.createElement(
                PrivateChatProvider,
                null,
                React.createElement(VideoUploadPage, null)
              )
            )
          )
        )
      )
    )
  );
}

async function runTests() {
  console.log('--- STARTING VIDEO UPLOAD 18+ CONFIRMATION TESTS ---');
  const storageStore = installDomStoragePolyfill();
  const originalFetch = globalThis.fetch;

  const dbGuestSessions: any[] = [];
  const dbVideos: any[] = [];
  const r2Objects = new Map<string, Uint8Array>();

  const workerEnv = {
    ENVIRONMENT: 'production',
    SUPABASE_URL: 'https://supabase.test',
    SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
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

  let forceAgeDeclServerError = false;

  (globalThis as any).fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    // Route client /api/* calls through real Worker fetch handler
    if (rawUrl.startsWith('/api/')) {
      if (rawUrl === '/api/guest/session/age-declaration' && forceAgeDeclServerError) {
        return new Response(
          JSON.stringify({ success: false, error: 'Database age declaration update failed (HTTP 500).' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const req = new Request(`https://chatlustora.com${rawUrl}`, init);
      return worker.fetch(req, workerEnv as any, {} as any);
    }

    if (rawUrl.startsWith('https://supabase.test/rest/v1/guest_sessions')) {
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
        return new Response(JSON.stringify(row ? [row] : []), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (rawUrl.startsWith('https://supabase.test/rest/v1/videos')) {
      const method = (init?.method || 'GET').toUpperCase();
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        const row = { id: body.id || crypto.randomUUID(), created_at: new Date().toISOString(), ...body };
        dbVideos.push(row);
        return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify(dbVideos), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (rawUrl.startsWith('https://supabase.test/rest/v1/user_restrictions')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return originalFetch(input as any, init);
  };

  try {
    // 1. Source inspection assertions (no misleading verification wording, uses ageDeclarationAccepted)
    const uploadPageSrc = fs.readFileSync(path.join(process.cwd(), 'src/pages/VideoUploadPage.tsx'), 'utf8');
    assert.ok(uploadPageSrc.includes('ageDeclarationAccepted'), 'VideoUploadPage reads ageDeclarationAccepted');
    assert.strictEqual(
      uploadPageSrc.includes('Confirm 18+ Verification'),
      false,
      'Misleading "Confirm 18+ Verification" button label must be replaced'
    );
    assert.strictEqual(
      uploadPageSrc.includes('18+ Age Verification Required'),
      false,
      'Misleading "18+ Age Verification Required" heading must be replaced'
    );

    // 2. Guest with no declaration sees confirmation screen (and NOT upload form)
    const createGuestRes = await guestSessionService.createSession({
      nickname: 'UploadGuest_BD',
      avatar: '⚡',
      languagePref: 'en',
      is18Verified: false,
      ageDeclarationAccepted: false,
    });
    assert.strictEqual(createGuestRes.success, true, 'Guest session created successfully');
    assert.strictEqual(createGuestRes.session?.ageDeclarationAccepted, false);
    assert.strictEqual(createGuestRes.session?.is18Verified, false);

    const initialGuestToken = createGuestRes.session!.token;
    const guestProfileUndeclared: UserProfile = {
      id: createGuestRes.session!.id,
      nickname: createGuestRes.session!.nickname,
      avatar: createGuestRes.session!.avatar,
      isGuest: true,
      is18Verified: false,
      ageDeclarationAccepted: false,
      languagePreference: 'en',
      safeFilterEnabled: true,
      notificationSounds: true,
      audioCallEnabled: true,
      videoCallEnabled: false,
      createdAt: new Date().toISOString(),
    };

    const guestGateHtml = renderVideoUploadWithAuth({
      user: guestProfileUndeclared,
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: false,
      confirmAgeDeclaration: async () => ({ success: true }),
    });
    assert.ok(guestGateHtml.includes('18+ Age Confirmation Required'), 'Guest without declaration sees confirmation screen');
    assert.ok(guestGateHtml.includes('Confirm I Am 18+ (Self-Declaration)'), 'Confirmation CTA rendered clearly');
    assert.strictEqual(guestGateHtml.includes('Upload Community Video'), false, 'Upload form hidden until declared');
    console.log('✅ [PASSED] Guest without declaration sees confirmation screen');

    // Verify backend blocks upload before declaration (403)
    const preDeclForm = new FormData();
    preDeclForm.append('title', 'Guest Pre-Declaration Clip');
    preDeclForm.append('categorySlug', 'entertainment');
    preDeclForm.append('uploaderAttestationAccepted', 'true');
    preDeclForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'clip.mp4');
    const preDeclUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${initialGuestToken}` },
        body: preDeclForm,
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(preDeclUploadRes.status, 403, 'Backend rejects undeclared guest upload with HTTP 403');

    // 3. Failed guest declaration request surfaces actionable error & preserves gate state
    forceAgeDeclServerError = true;
    const failedDeclRes = await guestSessionService.updateAgeDeclaration(true);
    forceAgeDeclServerError = false;
    assert.strictEqual(failedDeclRes.success, false);
    assert.ok(failedDeclRes.error && failedDeclRes.error.includes('Database age declaration update failed'), 'Failed guest declaration returns actionable error');
    assert.strictEqual(storageStore.get('vx_guest_token'), initialGuestToken, 'Failed declaration must not overwrite stored guest token');
    console.log('✅ [PASSED] Failed guest declaration returns actionable error cleanly');

    // 4. Guest confirms successfully -> Worker signs dec18: true, keeps is18Verified: false, unlocks form immediately & allows upload
    const confirmGuestRes = await guestSessionService.updateAgeDeclaration(true);
    assert.strictEqual(confirmGuestRes.success, true, 'Guest declaration confirms via /api/guest/session/age-declaration');
    assert.strictEqual(confirmGuestRes.session?.ageDeclarationAccepted, true, 'ageDeclarationAccepted updated to true');
    assert.strictEqual(confirmGuestRes.session?.is18Verified, false, 'is18Verified MUST remain false after self-declaration');
    const updatedGuestToken = confirmGuestRes.session!.token;
    assert.notStrictEqual(updatedGuestToken, initialGuestToken, 'Signed guest token rotated');
    assert.strictEqual(storageStore.get('vx_guest_token'), updatedGuestToken, 'Rotated guest token persisted to localStorage');

    const guestUnlockedHtml = renderVideoUploadWithAuth({
      user: {
        ...guestProfileUndeclared,
        ageDeclarationAccepted: true,
        is18Verified: false,
        verificationMethod: 'self_declaration',
      },
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: true,
    });
    assert.ok(guestUnlockedHtml.includes('Upload Community Video'), 'Guest sees upload form immediately after confirmation');
    assert.strictEqual(guestUnlockedHtml.includes('18+ Age Confirmation Required'), false);

    // Backend now permits upload using the newly signed guest token (pending_review)
    const postDeclForm = new FormData();
    postDeclForm.append('title', 'Guest Post-Declaration Clip');
    postDeclForm.append('categorySlug', 'entertainment');
    postDeclForm.append('uploaderAttestationAccepted', 'true');
    postDeclForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'clip.mp4');
    const postDeclUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${updatedGuestToken}` },
        body: postDeclForm,
      }),
      workerEnv as any,
      {} as any
    );
    assert.strictEqual(postDeclUploadRes.status, 201, 'Declared guest completes backend upload successfully');
    console.log('✅ [PASSED] Guest confirms 18+ declaration, keeps is18Verified=false, unlocks form, and uploads');

    // 5. Refresh preserves guest declaration state via server validation
    const refreshedGuestCheck = await guestSessionService.validateSession();
    assert.strictEqual(refreshedGuestCheck.valid, true);
    assert.strictEqual(refreshedGuestCheck.session?.ageDeclarationAccepted, true, 'Page refresh restores guest ageDeclarationAccepted=true');
    assert.strictEqual(refreshedGuestCheck.session?.is18Verified, false, 'Page refresh preserves guest is18Verified=false');
    console.log('✅ [PASSED] Guest declaration state preserved across page refresh');

    // 6. Registered member without declaration sees confirmation screen; confirming unlocks upload form while keeping is18Verified=false
    const memberId = '33333333-3333-4333-8333-333333333333';
    clearPersistedMemberAgeDeclaration(memberId);
    assert.strictEqual(getPersistedMemberAgeDeclaration(memberId), false);

    const memberUndeclared: UserProfile = {
      id: memberId,
      nickname: 'DhakaMember',
      avatar: '🛡️',
      isGuest: false,
      is18Verified: false,
      ageDeclarationAccepted: false,
      languagePreference: 'en',
      safeFilterEnabled: true,
      notificationSounds: true,
      audioCallEnabled: true,
      videoCallEnabled: true,
      createdAt: new Date().toISOString(),
    };

    const memberGateHtml = renderVideoUploadWithAuth({
      user: memberUndeclared,
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: false,
    });
    assert.ok(memberGateHtml.includes('18+ Age Confirmation Required'), 'Registered member without declaration sees confirmation screen');
    assert.strictEqual(memberGateHtml.includes('Upload Community Video'), false);

    persistMemberAgeDeclaration(memberId, true);
    assert.strictEqual(getPersistedMemberAgeDeclaration(memberId), true, 'Member declaration persisted for refresh restoration');

    const memberUnlockedHtml = renderVideoUploadWithAuth({
      user: {
        ...memberUndeclared,
        ageDeclarationAccepted: true,
        is18Verified: false,
        verificationMethod: 'self_declaration',
      },
      hasActiveSession: true,
      is18Verified: false,
      ageDeclarationAccepted: true,
    });
    assert.ok(memberUnlockedHtml.includes('Upload Community Video'), 'Registered member sees upload form after confirmation while is18Verified stays false');
    assert.strictEqual(memberUnlockedHtml.includes('18+ Age Confirmation Required'), false);
    console.log('✅ [PASSED] Registered member confirmation, upload unlock, refresh persistence, and is18Verified=false isolation verified');

    console.log('\n--- ALL VIDEO UPLOAD 18+ CONFIRMATION TESTS PASSED ---');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runTests().catch((err) => {
  console.error('❌ Video Upload 18+ Confirmation test failed:', err);
  process.exit(1);
});
