import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import worker, { signAdminToken } from '../src/worker';
import { EXOCLICK_CONFIG } from '../src/config/adsConfig';
import {
  fetchAndResolveVast,
  isSafeHttpUrl,
  parseVastSkipOffset,
  parseVastXml,
  VastEventTracker,
} from '../src/lib/vastParser';
import { createPresignedR2Url, resolveVideoR2Config } from '../src/lib/videoR2';

// Minimal valid MP4 ftyp header (ISO BMFF 'isom')
const VALID_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // 'ftyp'
  0x69, 0x73, 0x6f, 0x6d, // 'isom'
  0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d,
  0x6d, 0x70, 0x34, 0x31,
]);

// Disguised HTML payload pretending to be MP4
const SPOOFED_HTML_BYTES = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function createSignedGuestToken(session: Record<string, any>, secret: string): Promise<{ token: string; tokenHash: string }> {
  const encoded = base64UrlEncode(JSON.stringify(session));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encoded));
  const sigHex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const token = `vx_gst_${encoded}.${sigHex}`;
  const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const tokenHash = Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return { token, tokenHash };
}

function createInMemoryVideoEnv() {
  const r2Objects = new Map<string, { bytes: Uint8Array; options: any }>();
  const chatMediaObjects = new Map<string, any>();

  const tables = {
    video_categories: [
      { slug: 'trending', name: { en: 'Trending', bn: 'ট্রেন্ডিং' }, description: { en: 'Trending', bn: 'ট্রেন্ডিং' }, icon: '🔥' },
      { slug: 'live-streams', name: { en: 'Live & Cam Replays', bn: 'লাইভ' }, description: { en: 'Live streams', bn: 'লাইভ' }, icon: '📡' },
      { slug: 'entertainment', name: { en: 'Entertainment', bn: 'বিনোদন' }, description: { en: 'Entertainment', bn: 'বিনোদন' }, icon: '🎵' },
    ] as any[],
    videos: [] as any[],
    video_reports: [] as any[],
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
    ] as any[],
    video_ad_events: [] as any[],
    moderation_audit_logs: [] as any[],
    profiles: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        nickname: 'VerifiedCreator_BD',
        role: 'user',
        account_status: 'active',
        is_18_verified: true,
      },
    ] as any[],
    guest_sessions: [] as any[],
    user_restrictions: [] as any[],
  };

  let failNextVideoDbInsert = false;

  const env = {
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
    CHAT_MEDIA: {
      put: async (k: string, v: any) => {
        chatMediaObjects.set(k, v);
      },
      get: async (k: string) => chatMediaObjects.get(k) || null,
      delete: async (k: string) => {
        chatMediaObjects.delete(k);
      },
    },
    VIDEO_MEDIA: {
      put: async (k: string, v: Uint8Array, opts: any) => {
        r2Objects.set(k, { bytes: new Uint8Array(v), options: opts });
      },
      get: async (k: string) => r2Objects.get(k) || null,
      delete: async (k: string | string[]) => {
        const list = Array.isArray(k) ? k : [k];
        list.forEach((key) => r2Objects.delete(key));
      },
    },
  };

  const originalFetch = globalThis.fetch;

  const installFetchMock = () => {
    (globalThis as any).fetch = async (input: any, init: any = {}) => {
      const urlStr = typeof input === 'string' ? input : input.url;
      if (urlStr.startsWith('https://supabase.test/auth/v1/user')) {
        const auth = new Headers(init.headers || {}).get('Authorization') || '';
        if (auth.includes('member-valid-jwt')) {
          return new Response(
            JSON.stringify({
              id: '11111111-1111-4111-8111-111111111111',
              user_metadata: { gender: 'male', age_declaration_accepted: true, is_18_verified: true },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ error: 'Invalid JWT' }), { status: 401 });
      }

      if (urlStr.startsWith('https://supabase.test/rest/v1/')) {
        const u = new URL(urlStr);
        const table = u.pathname.replace('/rest/v1/', '');
        const method = (init.method || 'GET').toUpperCase();

        if (method === 'GET') {
          let rows: any[] = [...((tables as any)[table] || [])];
          u.searchParams.forEach((val, key) => {
            if (key === 'select' || key === 'order' || key === 'limit' || key === 'offset' || key === 'or') return;
            if (val.startsWith('eq.')) {
              const target = val.slice(3);
              rows = rows.filter((r) => String(r[key]) === target);
            } else if (val.startsWith('ilike.')) {
              const target = val.slice(6).toLowerCase();
              rows = rows.filter((r) => String(r[key] || '').toLowerCase() === target);
            }
          });
          return new Response(JSON.stringify(rows), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          if (table === 'videos' && failNextVideoDbInsert) {
            failNextVideoDbInsert = false;
            return new Response(JSON.stringify({ message: 'Simulated DB insert failure' }), { status: 500 });
          }
          if (table === 'video_ad_settings') {
            tables.video_ad_settings[0] = { ...tables.video_ad_settings[0], ...body };
            return new Response(JSON.stringify([tables.video_ad_settings[0]]), { status: 200 });
          }
          const row = {
            id: body.id || crypto.randomUUID(),
            created_at: body.created_at || new Date().toISOString(),
            ...body,
          };
          ((tables as any)[table] || []).push(row);
          return new Response(JSON.stringify([row]), { status: 201 });
        }

        if (method === 'PATCH') {
          const body = JSON.parse(String(init.body || '{}'));
          const rows: any[] = (tables as any)[table] || [];
          const idEq = u.searchParams.get('id');
          const matched: any[] = [];
          for (let i = 0; i < rows.length; i++) {
            if (!idEq || `eq.${rows[i].id}` === idEq) {
              rows[i] = { ...rows[i], ...body };
              matched.push(rows[i]);
            }
          }
          return new Response(JSON.stringify(matched), { status: 200 });
        }
      }

      return originalFetch(input, init);
    };
  };

  return {
    env,
    tables,
    r2Objects,
    chatMediaObjects,
    setFailNextInsert: (v: boolean) => {
      failNextVideoDbInsert = v;
    },
    installFetchMock,
    restoreFetch: () => {
      (globalThis as any).fetch = originalFetch;
    },
  };
}

async function runTests() {
  console.log('--- STARTING PHASE 1.1: CHATLUSTORA VIDEO PLATFORM COMPREHENSIVE AUDIT TESTS ---');
  const ctx = createInMemoryVideoEnv();
  ctx.installFetchMock();

  try {
    // 1. Verify ExoClick Zone 6119832 in Ads Config & preserve non-video 6109970
    console.log('\n[TEST 1] ExoClick Zone 6119832 & Static Integrity Checks');
    assert.strictEqual(EXOCLICK_CONFIG.inStreamVastZoneId, '6119832');
    assert.strictEqual(EXOCLICK_CONFIG.inStreamVastUrl, 'https://s.magsrv.com/v1/vast.php?idz=6119832');
    assert.strictEqual(EXOCLICK_CONFIG.horizontalVastZoneId, '6109970');
    assert.strictEqual(EXOCLICK_CONFIG.horizontalVastUrl, 'https://s.magsrv.com/v1/vast.php?idz=6109970');

    // Verify no FALLBACK_VIDEOS / BigBuckBunny / ElephantsDream remain and Video Platform never uses non-video 6109970
    const filesToScan = [
      'src/pages/VideoGalleryPage.tsx',
      'src/pages/VideoWatchPage.tsx',
      'src/pages/VideoCategoryPage.tsx',
      'src/pages/VideoSearchPage.tsx',
      'src/pages/VideoUploadPage.tsx',
      'src/pages/CreatorProfilePage.tsx',
      'src/components/ads/InStreamVastVideoPlayer.tsx',
      'src/lib/videoPlatformApi.ts',
      'src/worker.ts',
    ];
    for (const relPath of filesToScan) {
      const content = fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
      assert.strictEqual(content.includes('BigBuckBunny'), false, `${relPath} must not contain BigBuckBunny`);
      assert.strictEqual(content.includes('ElephantsDream'), false, `${relPath} must not contain ElephantsDream`);
      assert.strictEqual(content.includes('FALLBACK_VIDEOS'), false, `${relPath} must not contain FALLBACK_VIDEOS`);
      assert.strictEqual(content.includes('6109970'), false, `${relPath} must not contain non-video zone 6109970`);
    }
    const wranglerText = fs.readFileSync(path.join(process.cwd(), 'wrangler.toml'), 'utf8');
    assert.ok(wranglerText.includes('binding = "CHAT_MEDIA"'), 'CHAT_MEDIA R2 binding preserved');
    assert.ok(wranglerText.includes('binding = "VIDEO_MEDIA"'), 'VIDEO_MEDIA R2 binding configured');
    assert.ok(wranglerText.includes('bucket_name = "chatlustora-videos"'), 'chatlustora-videos bucket configured');
    console.log('✅ [PASSED] ExoClick zone 6119832, wrangler R2 bindings, and zero sample/fallback data verified');

    // 2. Fail-closed DB & R2 config checks
    console.log('\n[TEST 2] Fail-Closed DB & R2 Storage Validation');
    const dbMissingRes = await worker.fetch(new Request('https://chatlustora.com/api/videos'), {} as any, {} as any);
    assert.strictEqual(dbMissingRes.status, 503);

    const partialR2 = resolveVideoR2Config({
      VIDEO_R2_ACCOUNT_ID: 'f482b7248341d9d6da3fc8be5c8203a7',
      VIDEO_R2_BUCKET_NAME: 'chatlustora-videos',
    });
    assert.strictEqual(partialR2.configured, false);
    assert.ok(!partialR2.configured && partialR2.missingKeys.includes('VIDEO_R2_ACCESS_KEY_ID'));

    // Test AWS SigV4 URL generator
    const fullR2 = resolveVideoR2Config(ctx.env);
    assert.strictEqual(fullR2.configured, true);
    if (fullR2.configured) {
      const signed = await createPresignedR2Url({
        config: fullR2.config,
        method: 'GET',
        objectKey: 'videos/2026-12/test.mp4',
        expiresInSeconds: 300,
      });
      assert.ok(signed.url.startsWith('https://f482b7248341d9d6da3fc8be5c8203a7.r2.cloudflarestorage.com/chatlustora-videos/videos/2026-12/test.mp4'));
      assert.ok(signed.url.includes('X-Amz-Algorithm=AWS4-HMAC-SHA256'));
      assert.ok(signed.url.includes('X-Amz-Signature='));
    }
    console.log('✅ [PASSED] Missing config fails closed cleanly and R2 SigV4 URLs sign properly');

    // 3. Unauthenticated upload & spoofed payload rejection
    console.log('\n[TEST 3] Upload Authentication, Magic Bytes & Spoofed Field Enforcement');
    const unauthForm = new FormData();
    unauthForm.append('title', 'Unauthorized Upload');
    unauthForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'clip.mp4');
    const unauthUploadRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', { method: 'POST', body: unauthForm }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(unauthUploadRes.status, 401);

    // Disguised HTML uploaded by authenticated member
    const badMimeForm = new FormData();
    badMimeForm.append('title', 'Disguised HTML');
    badMimeForm.append('categorySlug', 'entertainment');
    badMimeForm.append('uploaderAttestationAccepted', 'true');
    badMimeForm.append('file', new Blob([SPOOFED_HTML_BYTES], { type: 'video/mp4' }), 'payload.mp4');
    const badMimeRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer member-valid-jwt' },
        body: badMimeForm,
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(badMimeRes.status, 400);

    // Rollback test when DB fails after R2 upload
    ctx.setFailNextInsert(true);
    const rollbackForm = new FormData();
    rollbackForm.append('title', 'Rollback Verification Clip');
    rollbackForm.append('categorySlug', 'entertainment');
    rollbackForm.append('uploaderAttestationAccepted', 'true');
    rollbackForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'rollback.mp4');
    const rollbackRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer member-valid-jwt' },
        body: rollbackForm,
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(rollbackRes.status, 502);
    assert.strictEqual(ctx.r2Objects.size, 0, 'R2 object must be deleted when DB metadata insert fails');

    // Valid upload WITH spoofed uploaderNickname, uploaderId, status='published', isFeatured=true
    const validForm = new FormData();
    validForm.append('title', 'Genuine Community Clip');
    validForm.append('description', 'Recorded safely by verified user');
    validForm.append('categorySlug', 'entertainment');
    validForm.append('uploaderAttestationAccepted', 'true');
    validForm.append('uploaderId', '99999999-9999-4999-8999-999999999999');
    validForm.append('uploaderNickname', 'SpoofedAdmin');
    validForm.append('status', 'published');
    validForm.append('isFeatured', 'true');
    validForm.append('file', new Blob([VALID_MP4_BYTES], { type: 'video/mp4' }), 'genuine.mp4');

    const uploadOkRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/upload', {
        method: 'POST',
        headers: { Authorization: 'Bearer member-valid-jwt' },
        body: validForm,
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(uploadOkRes.status, 201);
    const uploadOkData: any = await uploadOkRes.json();
    assert.strictEqual(uploadOkData.video.status, 'pending_review', 'Status must ALWAYS force pending_review');
    assert.strictEqual(uploadOkData.video.uploaderNickname, 'VerifiedCreator_BD', 'Nickname must come from DB');
    assert.strictEqual(uploadOkData.video.isFeatured, false, 'isFeatured spoof must be ignored');
    assert.strictEqual(ctx.r2Objects.size, 1, 'Video stored strictly in VIDEO_MEDIA');
    assert.strictEqual(ctx.chatMediaObjects.size, 0, 'CHAT_MEDIA must remain completely untouched');
    const createdVideoId = uploadOkData.video.id;
    console.log('✅ [PASSED] Authenticated upload enforces pending_review, magic bytes, spoof prevention, and R2 rollback');

    // 4. Pending video visibility & R2 fail-closed playback
    console.log('\n[TEST 4] Pending Video Isolation & Admin-Only Publishing');
    const pendingListRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos'),
      ctx.env as any,
      {} as any
    );
    const pendingListData: any = await pendingListRes.json();
    assert.strictEqual(pendingListData.videos.length, 0, 'Pending video must not appear in public feed');

    const pendingDetailRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${createdVideoId}`),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(pendingDetailRes.status, 404, 'Pending video must return 404 on public detail endpoint');

    const unknownDetailRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/00000000-0000-4000-8000-000000000000'),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(unknownDetailRes.status, 404, 'Unknown ID returns 404');

    // Moderator token MUST be rejected with 403 on Admin approve
    const nowMs = Date.now();
    const modJwt = await signAdminToken(
      { sub: 'ModUser', role: 'moderator', iat: nowMs, exp: nowMs + 3600_000 },
      ctx.env.JWT_SECRET
    );
    const modApproveRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/admin/videos/${createdVideoId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${modJwt}`,
          Origin: 'https://chatlustora.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(modApproveRes.status, 403, 'Moderator must be blocked from Admin video publish');

    // Valid Admin JWT approves and logs audit entry
    const adminJwt = await signAdminToken(
      { sub: 'SuperAdmin', role: 'admin', iat: nowMs, exp: nowMs + 3600_000 },
      ctx.env.JWT_SECRET
    );
    const adminApproveRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/admin/videos/${createdVideoId}/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          Origin: 'https://chatlustora.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isTrending: true }),
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(adminApproveRes.status, 200);
    const adminApproveData: any = await adminApproveRes.json();
    assert.strictEqual(adminApproveData.video.status, 'published');
    assert.strictEqual(ctx.tables.moderation_audit_logs.length, 1);
    assert.strictEqual(ctx.tables.moderation_audit_logs[0].action, 'approve_video');

    // Published video now returns 200 + signed R2 playback URL
    const pubDetailRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${createdVideoId}`),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(pubDetailRes.status, 200);
    const pubDetailData: any = await pubDetailRes.json();
    assert.ok(pubDetailData.video.videoUrl.includes('X-Amz-Signature='), 'Signed R2 playback URL generated');

    // Fail-closed 503 playback if R2 secret removed
    const missingSecretEnv = { ...ctx.env, VIDEO_R2_SECRET_ACCESS_KEY: '' };
    const noR2PlayRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${createdVideoId}`),
      missingSecretEnv as any,
      {} as any
    );
    assert.strictEqual(noR2PlayRes.status, 503, 'Missing R2 secret fails playback closed with 503');
    console.log('✅ [PASSED] Admin-only publish + audit log + Moderator 403 + signed R2 playback + 503 fail-closed verified');

    // 5. Verified Reporting + Admin Takedown
    console.log('\n[TEST 5] Video Reporting Pipeline & Admin Takedown');
    const unauthReport = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${createdVideoId}/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'spam' }),
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(unauthReport.status, 401);

    const guestSid = '22222222-2222-4222-8222-222222222222';
    const guestNow = Date.now();
    const { token: guestToken, tokenHash: guestTokenHash } = await createSignedGuestToken(
      {
        sid: guestSid,
        nick: 'GuestReviewer',
        av: '🌙',
        lng: 'en',
        dec18: true,
        iat: guestNow,
        exp: guestNow + 3600_000,
      },
      ctx.env.GUEST_SESSION_SECRET
    );
    ctx.tables.guest_sessions.push({
      id: guestSid,
      session_token_hash: guestTokenHash,
      is_revoked: false,
      is_18_verified: true,
      expires_at: new Date(guestNow + 3600_000).toISOString(),
    });
    const validReportRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${createdVideoId}/report`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${guestToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'copyright', reporterId: 'spoofed-id', details: 'Check rights' }),
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(validReportRes.status, 201);
    assert.strictEqual(ctx.tables.video_reports.length, 1);
    assert.strictEqual(ctx.tables.video_reports[0].reporter_guest_id, guestSid);

    // Admin takedown + purge R2
    const takedownRes = await worker.fetch(
      new Request(`https://chatlustora.com/api/admin/videos/${createdVideoId}/takedown`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          Origin: 'https://chatlustora.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'Confirmed copyright removal', deleteObject: true }),
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(takedownRes.status, 200);
    assert.strictEqual(ctx.r2Objects.size, 0, 'R2 object purged on Admin takedown');
    const afterTakedownPlay = await worker.fetch(
      new Request(`https://chatlustora.com/api/videos/${createdVideoId}`),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(afterTakedownPlay.status, 404, 'Taken-down video blocked from playback');
    console.log('✅ [PASSED] Authenticated report persistence, spoof prevention & Admin takedown verified');

    // 6. VAST Ad Settings & Safe VAST Parser / Deduplication
    console.log('\n[TEST 6] VAST Config Security, XML Parsing & Single-Fire Tracking');
    const adSettingsRes = await worker.fetch(
      new Request('https://chatlustora.com/api/videos/ad-settings'),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(adSettingsRes.status, 200);
    const adSettingsData: any = await adSettingsRes.json();
    assert.strictEqual(adSettingsData.settings.vastUrl, 'https://s.magsrv.com/v1/vast.php?idz=6119832');

    const modAdUpdate = await worker.fetch(
      new Request('https://chatlustora.com/api/admin/videos/ad-settings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${modJwt}`,
          Origin: 'https://chatlustora.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ vastUrl: 'https://attacker.example/vast.xml' }),
      }),
      ctx.env as any,
      {} as any
    );
    assert.strictEqual(modAdUpdate.status, 403);

    assert.strictEqual(isSafeHttpUrl('javascript:alert(1)'), false);
    assert.strictEqual(parseVastSkipOffset('00:00:05'), 5);

    const sampleVastXml = `
      <VAST version="3.0">
        <Ad id="1">
          <InLine>
            <Impression><![CDATA[https://track.example/imp]]></Impression>
            <Creatives>
              <Creative>
                <Linear skipoffset="00:00:05">
                  <TrackingEvents>
                    <Tracking event="start">https://track.example/start</Tracking>
                    <Tracking event="complete">https://track.example/complete</Tracking>
                  </TrackingEvents>
                  <VideoClicks>
                    <ClickThrough>https://sponsor.example/landing</ClickThrough>
                  </VideoClicks>
                  <MediaFiles>
                    <MediaFile type="video/mp4">https://cdn.example/ad.mp4</MediaFile>
                  </MediaFiles>
                </Linear>
              </Creative>
            </Creatives>
          </InLine>
        </Ad>
      </VAST>
    `;
    const parsedVast = parseVastXml(sampleVastXml);
    assert.ok(parsedVast);
    assert.strictEqual(parsedVast?.mediaFileUrl, 'https://cdn.example/ad.mp4');
    assert.strictEqual(parsedVast?.skipOffsetSeconds, 5);

    const firedUrls: string[] = [];
    const tracker = new VastEventTracker(parsedVast!, (u) => firedUrls.push(u));
    assert.strictEqual(tracker.fireOnce('impression'), true);
    assert.strictEqual(tracker.fireOnce('impression'), false, 'Duplicate impression must not fire');
    assert.strictEqual(tracker.fireOnce('start'), true);
    assert.strictEqual(firedUrls.length, 2);

    assert.strictEqual(parseVastXml('<broken><xml'), null, 'Malformed VAST XML fails gracefully');
    const timeoutGraceful = await fetchAndResolveVast('javascript:alert(1)');
    assert.strictEqual(timeoutGraceful, null);
    console.log('✅ [PASSED] VAST parser, URL security, deduplication & Admin-only config verified');

    console.log('\n--- ALL PHASE 1.1 VIDEO PLATFORM TESTS PASSED SUCCESSFULLY ---');
  } finally {
    ctx.restoreFetch();
  }
}

runTests().catch((err) => {
  console.error('❌ Phase 1.1 Video Platform test failed:', err);
  process.exit(1);
});
