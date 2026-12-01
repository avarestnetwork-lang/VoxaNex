/**
 * ChatLustora — Broadcast Enhancement & Stabilization Regression Suite
 *
 * Covers:
 * 1. Worker SFU timeout lifecycle (504 SFU_UPSTREAM_TIMEOUT / 502 network errors) & privacy redaction.
 * 2. FloatingBroadcastViewer draggable geometry, viewport clamping, control exclusion & persistent media guards.
 * 3. Smart room-scoped broadcast announcements (~5m reminder, deduplication, immediate end/room cleanup, Watch Live validation).
 * 4. Server-authoritative viewer count formatting vs honest unavailable state (zero fabricated numbers).
 * 5. Clean video-only UI privacy checks (zero filenames, zero repeat labels, zero SFU provider leaks).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import worker from '../src/worker';
import {
  clampFloatingPosition,
  computeDraggedPosition,
  getDefaultFloatingPosition,
  isInteractiveDragExcludedTarget,
} from '../src/utils/floatingWindowDrag';
import {
  AnnouncementTrackerEntry,
  BROADCAST_ANNOUNCEMENT_REMINDER_MS,
  reconcileBroadcastAnnouncements,
  RoomBroadcastAnnouncement,
  validateWatchLiveAction,
} from '../src/utils/broadcastAnnouncements';
import { formatLiveViewerBadge } from '../src/utils/viewerCount';
import { RoomBroadcast } from '../src/types';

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
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: userId,
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  );
  return `${header}.${payload}.sig_${userId}`;
}

const BROADCASTER_ID = '11111111-1111-4111-8111-111111111111';
const VIEWER_ID = '22222222-2222-4222-8222-222222222222';
const jwtBroadcaster = createMockJwt(BROADCASTER_ID);
const jwtViewer = createMockJwt(VIEWER_ID);

const MOCK_SUPABASE_URL = 'https://mock.supabase.co';
const MOCK_CALLS_APP_ID = 'cf_calls_app_id_test';
const MOCK_CALLS_APP_SECRET = 'cf_calls_app_secret_test';

function createWorkerEnv(sfuTimeoutMs: string = '150') {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: 'test_guest_secret_32bytes_hex_1234',
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: 'mock_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: 'mock_service_key',
    CALLS_APP_ID: MOCK_CALLS_APP_ID,
    CALLS_APP_SECRET: MOCK_CALLS_APP_SECRET,
    SFU_TIMEOUT_MS: sfuTimeoutMs,
  };
}

const originalFetch = globalThis.fetch;

async function runTests() {
  console.log('=== Starting Broadcast Enhancement Regression Tests ===\n');

  try {
    // -------------------------------------------------------------------------
    // SECTION 1: Worker SFU Timeout Lifecycle & Viewer Privacy Redaction
    // -------------------------------------------------------------------------
    console.log('--- Section 1: Worker SFU Timeout Lifecycle & Metadata Redaction ---');

    const mockBroadcastRow = {
      id: 'bcast_privacy_1',
      room_id: 'room-bangla',
      broadcaster_id: BROADCASTER_ID,
      broadcaster_nickname: 'David',
      broadcaster_avatar: '🦁',
      sfu_session_id: 'cf_pub_sess_1',
      status: 'live',
      published_tracks: [
        { mid: '0', trackName: 'bcast_privacy_1_video_0', kind: 'video' },
        { mid: '1', trackName: 'bcast_privacy_1_audio_0', kind: 'audio' },
      ],
      source_type: 'local_video',
      video_file_name: 'angelina video.mp4',
      is_looping: true,
      viewer_count: 0,
      started_at: new Date().toISOString(),
      last_heartbeat_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      ended_at: null,
      ended_reason: null,
    };

    let sfuBehavior: 'normal' | 'abort_timeout' | 'network_error' = 'normal';

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
        const authHeader = (init?.headers as any)?.Authorization || (init?.headers as any)?.authorization || '';
        const token = authHeader.replace(/^Bearer\s+/i, '');
        if (token === jwtBroadcaster) {
          return new Response(JSON.stringify({ id: BROADCASTER_ID }), { status: 200 });
        }
        if (token === jwtViewer) {
          return new Response(JSON.stringify({ id: VIEWER_ID }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      }

      if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcasts`)) {
        const method = (init?.method || 'GET').toUpperCase();
        if (method === 'GET') {
          return new Response(JSON.stringify([mockBroadcastRow]), { status: 200 });
        }
        return new Response(JSON.stringify([mockBroadcastRow]), { status: 200 });
      }

      if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
        if (sfuBehavior === 'abort_timeout') {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          throw err;
        }
        if (sfuBehavior === 'network_error') {
          throw new Error('upstream socket disconnected');
        }
        if (urlStr.endsWith('/sessions/new')) {
          // Simulate slow response body read bounded by AbortSignal
          return {
            ok: true,
            status: 201,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: () =>
              new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                  const e = new Error('Body read aborted');
                  e.name = 'AbortError';
                  reject(e);
                });
              }),
          } as unknown as Response;
        }
      }

      return originalFetch(input, init);
    };

    // 1a. Non-broadcaster room listing strips videoFileName, isLooping, and sourceType
    const viewerListRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        method: 'GET',
        headers: { Authorization: `Bearer ${jwtViewer}` },
      }),
      createWorkerEnv(),
      {} as any
    );
    const viewerListJson: any = await viewerListRes.json();
    const viewerBcast = viewerListJson.broadcasts?.[0];
    assert(
      viewerListRes.status === 200 &&
        viewerBcast &&
        viewerBcast.videoFileName === undefined &&
        viewerBcast.isLooping === undefined &&
        viewerBcast.sourceType === undefined &&
        viewerBcast.viewerCountAvailable === false,
      '1a. GET /api/broadcast/room/:roomId redacts videoFileName, isLooping, sourceType and keeps viewerCountAvailable=false'
    );

    // 1b. Broadcaster listing also omits videoFileName & isLooping
    const pubListRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        method: 'GET',
        headers: { Authorization: `Bearer ${jwtBroadcaster}` },
      }),
      createWorkerEnv(),
      {} as any
    );
    const pubListJson: any = await pubListRes.json();
    const pubBcast = pubListJson.broadcasts?.[0];
    assert(
      pubListRes.status === 200 &&
        pubBcast &&
        pubBcast.videoFileName === undefined &&
        pubBcast.isLooping === undefined,
      '1b. Broadcaster room listing also redacts videoFileName and isLooping'
    );

    // 1c. Stalled response body on SFU subscribe session creation returns 504 SFU_UPSTREAM_TIMEOUT
    sfuBehavior = 'normal';
    const stalledSubBodyRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwtViewer}` },
        body: JSON.stringify({ broadcastId: 'bcast_privacy_1' }),
      }),
      createWorkerEnv('120'),
      {} as any
    );
    const stalledSubBodyJson: any = await stalledSubBodyRes.json();
    assert(
      stalledSubBodyRes.status === 504 && stalledSubBodyJson.code === 'SFU_UPSTREAM_TIMEOUT',
      '1c. Stalled SFU response body during subscribe aborts and returns HTTP 504 SFU_UPSTREAM_TIMEOUT'
    );

    // 1d. Timeout / AbortError on /api/broadcast/tracks/new and /api/broadcast/renegotiate return 504
    sfuBehavior = 'abort_timeout';
    const tracksTimeoutRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/tracks/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwtBroadcaster}` },
        body: JSON.stringify({
          broadcastId: 'bcast_privacy_1',
          sessionId: 'cf_pub_sess_1',
          sessionDescription: { type: 'offer', sdp: 'v=0...' },
          tracks: [{ location: 'local', mid: '0', trackName: 't0' }],
        }),
      }),
      createWorkerEnv(),
      {} as any
    );
    const tracksTimeoutJson: any = await tracksTimeoutRes.json();
    assert(
      tracksTimeoutRes.status === 504 && tracksTimeoutJson.code === 'SFU_UPSTREAM_TIMEOUT',
      '1d. Timeout on /api/broadcast/tracks/new returns HTTP 504 SFU_UPSTREAM_TIMEOUT'
    );

    const renegTimeoutRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/renegotiate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwtBroadcaster}` },
        body: JSON.stringify({
          broadcastId: 'bcast_privacy_1',
          sessionId: 'cf_pub_sess_1',
          sessionDescription: { type: 'answer', sdp: 'v=0...' },
        }),
      }),
      createWorkerEnv(),
      {} as any
    );
    const renegTimeoutJson: any = await renegTimeoutRes.json();
    assert(
      renegTimeoutRes.status === 504 && renegTimeoutJson.code === 'SFU_UPSTREAM_TIMEOUT',
      '1e. Timeout on /api/broadcast/renegotiate returns HTTP 504 SFU_UPSTREAM_TIMEOUT'
    );

    // 1f. Network error on /api/broadcast/tracks/new returns 502 SFU_UPSTREAM_NETWORK_ERROR
    sfuBehavior = 'network_error';
    const tracksNetErrRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/tracks/new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwtBroadcaster}` },
        body: JSON.stringify({
          broadcastId: 'bcast_privacy_1',
          sessionId: 'cf_pub_sess_1',
          sessionDescription: { type: 'offer', sdp: 'v=0...' },
          tracks: [{ location: 'local', mid: '0', trackName: 't0' }],
        }),
      }),
      createWorkerEnv(),
      {} as any
    );
    const tracksNetErrJson: any = await tracksNetErrRes.json();
    assert(
      tracksNetErrRes.status === 502 && tracksNetErrJson.code === 'SFU_UPSTREAM_NETWORK_ERROR',
      '1f. Upstream network failure on /api/broadcast/tracks/new returns HTTP 502 SFU_UPSTREAM_NETWORK_ERROR'
    );

    // -------------------------------------------------------------------------
    // SECTION 2: Draggable Window Positioning, Clamping & Control Exclusion
    // -------------------------------------------------------------------------
    console.log('\n--- Section 2: Draggable Floating Window Geometry & Persistence ---');

    const desktopVp = { width: 1280, height: 800 };
    const desktopWin = { width: 320, height: 368 };
    const defPos = getDefaultFloatingPosition(desktopVp, desktopWin);
    assert(
      defPos.x === 1280 - 320 - 16 && defPos.y === 800 - 368 - 80,
      '2a. Default floating position sits cleanly at bottom-right with safe margins'
    );

    // Drag up-left on desktop
    const movedPos = computeDraggedPosition({
      startPos: defPos,
      startPointer: { x: 1000, y: 500 },
      currentPointer: { x: 600, y: 200 },
      viewport: desktopVp,
      winSize: desktopWin,
    });
    assert(
      movedPos.x === defPos.x - 400 && movedPos.y === defPos.y - 300,
      '2b. Pointer drag computes exact delta on desktop'
    );

    // Clamp extreme mobile touch drag off-screen
    const clampedNegative = computeDraggedPosition({
      startPos: { x: 100, y: 100 },
      startPointer: { x: 120, y: 120 },
      currentPointer: { x: -500, y: -300 },
      viewport: { width: 375, height: 667, safeTop: 12, safeLeft: 4 },
      winSize: { width: 288, height: 320 },
    });
    assert(
      clampedNegative.x === 12 && clampedNegative.y === 20,
      '2c. Clamping keeps dragged window inside left/top viewport edges + safe insets'
    );

    const clampedResize = clampFloatingPosition(
      { x: 900, y: 500 },
      { width: 360, height: 640 },
      { width: 288, height: 320 }
    );
    assert(
      clampedResize.x === 360 - 288 - 8 && clampedResize.y === 640 - 320 - 8,
      '2d. Viewport resize re-clamps window strictly inside smaller mobile screen'
    );

    // Interactive target exclusion checks
    const buttonTarget = { tagName: 'BUTTON', parentElement: null };
    const svgInsideNoDrag = {
      tagName: 'svg',
      parentElement: {
        tagName: 'BUTTON',
        getAttribute: (k: string) => (k === 'data-no-drag' ? 'true' : null),
        parentElement: null,
      },
    };
    const headerTitle = {
      tagName: 'SPAN',
      getAttribute: () => null,
      parentElement: { tagName: 'DIV', getAttribute: () => null, parentElement: null },
    };
    assert(
      isInteractiveDragExcludedTarget(buttonTarget) === true &&
        isInteractiveDragExcludedTarget(svgInsideNoDrag) === true &&
        isInteractiveDragExcludedTarget(headerTitle) === false,
      '2e. Drag exclusion blocks header buttons/icons while permitting header drag handle'
    );

    // Static lifecycle & persistence verification in FloatingBroadcastViewer.tsx
    const viewerSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/components/chat/FloatingBroadcastViewer.tsx'),
      'utf8'
    );
    const hasMinimizedHiddenContainer =
      viewerSrc.includes('displayMode === \'minimized\'') &&
      viewerSrc.includes('-left-[9999px]') &&
      viewerSrc.includes('<video\n            ref={videoRef}');
    const sfuEffectDepsMatch = viewerSrc.match(
      /initMedia\(\);\s*return \(\) => \{[\s\S]*?\};\s*\}, \[([^\]]+)\]/
    );
    const sfuDeps = sfuEffectDepsMatch?.[1] || '';
    const sfuIsolatedFromDragDisplay =
      Boolean(sfuEffectDepsMatch) &&
      !sfuDeps.includes('displayMode') &&
      !sfuDeps.includes('normalPosition') &&
      !sfuDeps.includes('isDragging');

    assert(
      hasMinimizedHiddenContainer && sfuIsolatedFromDragDisplay,
      '2f. Minimized mode keeps single <video> mounted and drag/display state stays outside SFU useEffect deps'
    );

    // -------------------------------------------------------------------------
    // SECTION 3: Room-Scoped Smart Broadcast Announcements & Watch Live
    // -------------------------------------------------------------------------
    console.log('\n--- Section 3: Smart Broadcast Announcements & Watch Live Guard ---');

    const trackerMap = new Map<string, AnnouncementTrackerEntry>();
    let announcements: RoomBroadcastAnnouncement[] = [];
    const t0 = 1_700_000_000_000;

    const connectingBcast: RoomBroadcast = {
      id: 'b_conn',
      roomId: 'room-bangla',
      broadcasterId: BROADCASTER_ID,
      broadcasterNickname: 'David',
      broadcasterAvatar: '🦁',
      status: 'connecting',
      startedAt: t0,
      viewerCount: 0,
      viewerCountAvailable: false,
      sessionId: 'sess_1',
      tracks: [],
    };

    // 3a. Connecting / trackless broadcast is NOT announced
    announcements = reconcileBroadcastAnnouncements({
      activeRoomId: 'room-bangla',
      broadcasts: [connectingBcast],
      trackerMap,
      existingAnnouncements: announcements,
      nowMs: t0,
    });
    assert(
      announcements.length === 0,
      '3a. Connecting or trackless broadcast never triggers a room announcement'
    );

    // 3b. Confirmed LIVE broadcast with tracks emits single notice in matching room
    const liveBcast: RoomBroadcast = {
      ...connectingBcast,
      id: 'b_live_1',
      status: 'live',
      tracks: [{ mid: '0', trackName: 'v0', kind: 'video' }],
      expiresAt: t0 + 1_000_000,
    };
    const otherRoomLive: RoomBroadcast = {
      ...liveBcast,
      id: 'b_other_room',
      roomId: 'room-english',
      broadcasterNickname: 'StrangerOtherRoom',
    };

    announcements = reconcileBroadcastAnnouncements({
      activeRoomId: 'room-bangla',
      broadcasts: [liveBcast, otherRoomLive],
      trackerMap,
      existingAnnouncements: announcements,
      nowMs: t0 + 2000,
    });
    assert(
      announcements.length === 1 &&
        announcements[0].roomId === 'room-bangla' &&
        announcements[0].content === 'David is broadcasting live now!',
      '3b. Confirmed LIVE broadcast announces once in active room and excludes other rooms'
    );

    // 3c. Repeated 7s polling/rerender within 5m produces ZERO duplicate announcements
    for (let step = 1; step <= 10; step++) {
      announcements = reconcileBroadcastAnnouncements({
        activeRoomId: 'room-bangla',
        broadcasts: [liveBcast],
        trackerMap,
        existingAnnouncements: announcements,
        nowMs: t0 + 2000 + step * 7000,
      });
    }
    assert(
      announcements.length === 1,
      '3c. Repeated 7s polling inside reminder window emits zero duplicate announcements'
    );

    // 3d. Reminder triggers cleanly after BROADCAST_ANNOUNCEMENT_REMINDER_MS (5 minutes)
    announcements = reconcileBroadcastAnnouncements({
      activeRoomId: 'room-bangla',
      broadcasts: [liveBcast],
      trackerMap,
      existingAnnouncements: announcements,
      nowMs: t0 + 2000 + BROADCAST_ANNOUNCEMENT_REMINDER_MS,
    });
    assert(
      announcements.length === 2 &&
        announcements[1].content === 'David is still broadcasting live now!' &&
        announcements[1].reminderCycle === 1,
      '3d. Controlled 5-minute reminder appends exactly once while broadcast stays LIVE'
    );

    // 3e. Watch Live validation prevents duplicate subscription if already watching
    const alreadyOpenRes = validateWatchLiveAction({
      broadcastId: 'b_live_1',
      activeRoomId: 'room-bangla',
      broadcasts: [liveBcast],
      activeViewerBroadcast: liveBcast,
      isViewerEnded: false,
      nowMs: t0 + 5000,
    });
    assert(
      alreadyOpenRes.ok === true && alreadyOpenRes.action === 'already_open',
      '3e. Clicking Watch Live while already watching returns already_open (no duplicate SFU subscribe)'
    );

    // 3f. Broadcast termination removes announcements & blocks stale Watch Live clicks
    announcements = reconcileBroadcastAnnouncements({
      activeRoomId: 'room-bangla',
      broadcasts: [],
      trackerMap,
      existingAnnouncements: announcements,
      nowMs: t0 + 2000 + BROADCAST_ANNOUNCEMENT_REMINDER_MS + 5000,
    });
    const staleWatchRes = validateWatchLiveAction({
      broadcastId: 'b_live_1',
      activeRoomId: 'room-bangla',
      broadcasts: [],
      activeViewerBroadcast: null,
      isViewerEnded: false,
      nowMs: t0 + 2000 + BROADCAST_ANNOUNCEMENT_REMINDER_MS + 5000,
    });
    assert(
      announcements.length === 0 && trackerMap.size === 0 && staleWatchRes.ok === false,
      '3f. Ended broadcast clears announcements/timers immediately and Watch Live rejects stale clicks'
    );

    // -------------------------------------------------------------------------
    // SECTION 4: Server-Authoritative Viewer Count vs Neutral Unavailable State
    // -------------------------------------------------------------------------
    console.log('\n--- Section 4: Viewer Count Honesty & Formatting ---');

    const unavailableBadge = formatLiveViewerBadge({ viewerCount: 0, viewerCountAvailable: false });
    const availableBadge = formatLiveViewerBadge({ viewerCount: 14, viewerCountAvailable: true });
    assert(
      unavailableBadge.isAvailable === false &&
        unavailableBadge.count === null &&
        unavailableBadge.badgeText === 'LIVE' &&
        unavailableBadge.watchingText === 'Viewers —',
      '4a. Unavailable viewer tracking shows neutral LIVE / Viewers — instead of fabricated 0'
    );
    assert(
      availableBadge.isAvailable === true &&
        availableBadge.count === 14 &&
        availableBadge.badgeText === 'LIVE · 14 Watching',
      '4b. Available authoritative viewer count formats as LIVE · 14 Watching'
    );

    // -------------------------------------------------------------------------
    // SECTION 5: Clean UI Privacy & Internal Auto-Repeat Guards
    // -------------------------------------------------------------------------
    console.log('\n--- Section 5: Clean Video-Only UI & Repeat Isolation Checks ---');

    const chatPageSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/pages/PublicChatPage.tsx'),
      'utf8'
    );

    const forbiddenUiTokens = [
      'angelina',
      'Infinite Auto-Repeat',
      'Live Remote SFU Stream',
      'Cloudflare Calls',
      'CALLS_APP_ID',
      'CALLS_APP_SECRET',
      'Loop: #',
      'displayFileName',
      'bcast.videoFileName',
      '(Looping)',
      'previewVideoFile.name',
    ];

    const leakedInViewer = forbiddenUiTokens.filter((t) => viewerSrc.includes(t));
    const leakedInChatPage = forbiddenUiTokens.filter((t) => chatPageSrc.includes(t));

    assert(
      leakedInViewer.length === 0 && leakedInChatPage.length === 0,
      '5a. Zero filename, repeat counter, or SFU provider strings exist in FloatingBroadcastViewer or PublicChatPage UI',
      `leakedInViewer=[${leakedInViewer.join(',')}], leakedInChatPage=[${leakedInChatPage.join(',')}]`
    );

    const repeatGatedInViewer =
      viewerSrc.includes('loop={isBroadcaster && isLocalVideo}') &&
      viewerSrc.includes('if (!video || !isBroadcaster || !isLocalVideo) return;') &&
      viewerSrc.includes('videoEl.loop = false;');

    assert(
      repeatGatedInViewer,
      '5b. Automatic video repeat is internal-only and strictly restricted to broadcaster prerecorded local_video'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log(`\n=== Test Summary ===`);
  console.log(`Total: ${total}`);
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Enhancement test error:', err);
  process.exit(1);
});
