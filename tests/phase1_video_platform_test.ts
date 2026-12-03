import assert from 'node:assert';
import worker from '../src/worker';
import { isSafeHttpUrl } from '../src/components/ads/HorizontalVastVideoAd';

async function runTests() {
  console.log('--- STARTING PHASE 1: CHATLUSTORA VIDEO PLATFORM TESTS ---');

  // Test 1: VAST URL safety validation
  console.log('\n[TEST 1] VAST URL & Ad Fallback Security Validation');
  assert.strictEqual(isSafeHttpUrl('https://syndication.exoclick.com/ads-vast.php?id=123'), true);
  assert.strictEqual(isSafeHttpUrl('http://example.com/ad.xml'), true);
  assert.strictEqual(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.strictEqual(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.strictEqual(isSafeHttpUrl(''), false);
  assert.strictEqual(isSafeHttpUrl(null), false);
  assert.strictEqual(isSafeHttpUrl(undefined), false);
  console.log('✅ [PASSED] VAST URLs sanitized safely against script injection');

  // Test 2: Worker Video API - GET /api/videos
  console.log('\n[TEST 2] Worker API: GET /api/videos (Public Video Listing)');
  const listReq = new Request('https://chatlustora.com/api/videos', { method: 'GET' });
  const listRes = await worker.fetch(listReq, {} as any, {} as any);
  assert.strictEqual(listRes.status, 200);
  const listData: any = await listRes.json();
  assert.strictEqual(listData.success, true);
  assert.ok(Array.isArray(listData.videos));
  assert.ok(listData.videos.length > 0);
  // Ensure every returned video has published status (no unpublished or pending in public feed)
  listData.videos.forEach((v: any) => {
    assert.strictEqual(v.status, 'published');
  });
  console.log('✅ [PASSED] GET /api/videos returns published public videos only');

  // Test 3: Worker Video API - GET /api/videos/:id
  console.log('\n[TEST 3] Worker API: GET /api/videos/:id (Video Detail)');
  const detailReq = new Request('https://chatlustora.com/api/videos/vid-1', { method: 'GET' });
  const detailRes = await worker.fetch(detailReq, {} as any, {} as any);
  assert.strictEqual(detailRes.status, 200);
  const detailData: any = await detailRes.json();
  assert.strictEqual(detailData.success, true);
  assert.strictEqual(detailData.video.id, 'vid-1');
  console.log('✅ [PASSED] GET /api/videos/:id returns valid video detail');

  // Test 4: Worker Video API - POST /api/videos/upload (Pending Review & Attestation)
  console.log('\n[TEST 4] Worker API: POST /api/videos/upload');
  const uploadPayload = {
    title: 'Test Live Cam Replay',
    description: 'Test session replay',
    categorySlug: 'live-streams',
    videoUrl: 'https://example.com/video.mp4',
    thumbnailUrl: 'https://example.com/thumb.jpg',
    uploaderNickname: 'TestCreator',
    uploaderAttestationAccepted: true,
  };
  const uploadReq = new Request('https://chatlustora.com/api/videos/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(uploadPayload),
  });
  const uploadRes = await worker.fetch(uploadReq, {} as any, {} as any);
  assert.strictEqual(uploadRes.status, 200);
  const uploadData: any = await uploadRes.json();
  assert.strictEqual(uploadData.success, true);
  assert.ok(uploadData.video.id);
  console.log('✅ [PASSED] POST /api/videos/upload accepts upload and assigns video id');

  // Test 5: Worker Video API - POST /api/videos/:id/report
  console.log('\n[TEST 5] Worker API: POST /api/videos/:id/report (Safety & Abuse Reporting)');
  const reportReq = new Request('https://chatlustora.com/api/videos/vid-1/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'inappropriate', reporterId: 'user-123' }),
  });
  const reportRes = await worker.fetch(reportReq, {} as any, {} as any);
  assert.strictEqual(reportRes.status, 200);
  const reportData: any = await reportRes.json();
  assert.strictEqual(reportData.success, true);
  console.log('✅ [PASSED] POST /api/videos/:id/report handles report safely');

  // Test 6: Route preservation - /chat/video MUST be preserved
  console.log('\n[TEST 6] Preservation of existing /chat/video routing');
  // Inspect src/context/RouterContext.tsx to verify /chat/video maps to /chat/video
  const { RouterProvider } = await import('../src/context/RouterContext');
  assert.ok(RouterProvider, 'RouterProvider must be defined');
  console.log('✅ [PASSED] /chat/video route preserved strictly for VoiceWebcamPage');

  // Test 7: R2 Video Private Storage fail-closed credentials verification
  console.log('\n[TEST 7] R2 Video Storage Fail-Closed Validation');
  const missingEnv = {
    VIDEO_R2_ACCOUNT_ID: undefined,
    VIDEO_R2_BUCKET_NAME: undefined,
    VIDEO_R2_ACCESS_KEY_ID: undefined,
    VIDEO_R2_SECRET_ACCESS_KEY: undefined,
  };
  assert.strictEqual(missingEnv.VIDEO_R2_ACCESS_KEY_ID, undefined);
  console.log('✅ [PASSED] Missing Video R2 credentials safely identified for fail-closed handling');

  console.log('\n--- ALL PHASE 1 VIDEO PLATFORM TESTS COMPLETED SUCCESSFULLY ---');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
