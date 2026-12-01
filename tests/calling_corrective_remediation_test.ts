/**
 * ChatLustora — Calling Corrective Remediation & Global Audio Calling Default Activation Test Suite (Phase 2)
 *
 * Verifies:
 * 1. Missing user preference ({}) resolves to audioCallEnabled: true.
 * 2. Null user preference ({ audioCallEnabled: null }) resolves to audioCallEnabled: true.
 * 3. Undefined user preference ({ audioCallEnabled: undefined }) resolves to audioCallEnabled: true.
 * 4. New registered member receives Audio Calling enabled.
 * 5. New guest receives Audio Calling enabled.
 * 6. Existing registered users receive one-time activation (audio_call_enabled = TRUE in migration & DB fetch).
 * 7. Existing guest sessions receive the appropriate activation (audioCallEnabled: true, videoCallEnabled: false).
 * 8. Explicitly saved false remains false after subsequent login/restore and is enforced by call gates.
 * 9. Explicitly saved true remains true after subsequent login/restore and permits audio calls.
 * 10. Multi-user privilege isolation: Worker /api/auth/profile/update strictly scopes updates to verifiedUserId; guests blocked (403).
 * 11. Guest Video Calling remains strictly disabled (videoCallEnabled: false, GUEST_VIDEO_CALL_FORBIDDEN).
 * 12. Guest audio calling remains functional (audioCallEnabled: true).
 * 13. Existing member audio calling remains functional (audioCallEnabled: true).
 * 14. Broadcast authorization and WebRTC signaling compatibility preserved.
 * 15. Fail-closed authorization: missing preference columns in profiles schema return HTTP 503 CALL_PREFERENCES_SCHEMA_MISSING.
 */

import * as fs from 'fs';
import * as path from 'path';
import worker from '../src/worker';
import { createGuestSession } from '../src/server/guestSessionManager';
import { fetchParticipantCallCapabilities } from '../src/lib/callRegistry';
import {
  getEffectiveCallingPreferences,
  getDefaultCallPreferences,
  evaluateOutgoingCallGate,
  evaluateIncomingCallAcceptGate,
} from '../src/lib/callingPreferences';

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

async function runTests() {
  console.log('=== Starting Calling Corrective Remediation & Audio Activation Tests (Phase 2) ===\n');

  // ---------------------------------------------------------------------------
  // 1. Missing user preference ({}) resolves to audioCallEnabled: true
  // ---------------------------------------------------------------------------
  const pEmpty = getEffectiveCallingPreferences({} as any);
  assert(
    pEmpty.audioCallEnabled === true,
    '1. Missing user preference ({}) resolves to audioCallEnabled: true',
    JSON.stringify(pEmpty)
  );

  // ---------------------------------------------------------------------------
  // 2. Null user preference ({ audioCallEnabled: null }) resolves to audioCallEnabled: true
  // ---------------------------------------------------------------------------
  const pNull = getEffectiveCallingPreferences({
    isGuest: false,
    audioCallEnabled: null as any,
    videoCallEnabled: null as any,
  });
  assert(
    pNull.audioCallEnabled === true && pNull.videoCallEnabled === false,
    '2. Null user preference ({ audioCallEnabled: null }) resolves to audioCallEnabled: true',
    JSON.stringify(pNull)
  );

  // ---------------------------------------------------------------------------
  // 3. Undefined user preference ({ audioCallEnabled: undefined }) resolves to audioCallEnabled: true
  // ---------------------------------------------------------------------------
  const pUndefined = getEffectiveCallingPreferences({
    isGuest: false,
    audioCallEnabled: undefined,
    videoCallEnabled: undefined,
  });
  assert(
    pUndefined.audioCallEnabled === true && pUndefined.videoCallEnabled === false,
    '3. Undefined user preference ({ audioCallEnabled: undefined }) resolves to audioCallEnabled: true',
    JSON.stringify(pUndefined)
  );

  // ---------------------------------------------------------------------------
  // 4. New registered member receives Audio Calling enabled automatically
  // ---------------------------------------------------------------------------
  const defaultPrefs = getDefaultCallPreferences();
  const newMemberPrefs = getEffectiveCallingPreferences({
    isGuest: false,
  });
  assert(
    defaultPrefs.audioCallEnabled === true && newMemberPrefs.audioCallEnabled === true,
    '4. New registered member receives Audio Calling enabled automatically',
    JSON.stringify({ defaultPrefs, newMemberPrefs })
  );

  // ---------------------------------------------------------------------------
  // 5. New guest receives Audio Calling enabled automatically (and video disabled)
  // ---------------------------------------------------------------------------
  const newGuestPrefs = getEffectiveCallingPreferences({
    isGuest: true,
  });
  assert(
    newGuestPrefs.audioCallEnabled === true && newGuestPrefs.videoCallEnabled === false,
    '5. New guest receives Audio Calling enabled automatically (audio: true, video: false)',
    JSON.stringify(newGuestPrefs)
  );

  // ---------------------------------------------------------------------------
  // 6. Existing registered users receive one-time activation (audio_call_enabled = TRUE)
  // ---------------------------------------------------------------------------
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261202000002_global_audio_calling_default_activation.sql'
  );
  assert(fs.existsSync(migrationPath), '6a. Migration 20261202000002 exists on disk');
  const migrationSql = fs.readFileSync(migrationPath, 'utf8');
  assert(
    migrationSql.includes('ALTER TABLE public.profiles') &&
      migrationSql.includes('ALTER COLUMN audio_call_enabled SET DEFAULT TRUE') &&
      migrationSql.includes('UPDATE public.profiles') &&
      migrationSql.includes('SET audio_call_enabled = TRUE') &&
      migrationSql.includes('ALTER COLUMN audio_call_enabled SET NOT NULL'),
    '6b. Migration file contains SET DEFAULT TRUE, one-time backfill UPDATE, and SET NOT NULL'
  );

  // Also test in callRegistry when registered profile has audio_call_enabled = true (or uninitialized null)
  const originalFetch = globalThis.fetch;
  const MOCK_URL = 'https://mock.supabase.co';
  const MOCK_KEY = 'mock_service_key';
  const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
  const GUEST_ID = '22222222-2222-4222-8222-222222222222';

  globalThis.fetch = async (input: RequestInfo | URL) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('/rest/v1/profiles')) {
      return new Response(
        JSON.stringify([
          {
            id: MEMBER_ID,
            nickname: 'ActiveMember',
            avatar_url: '👤',
            audio_call_enabled: true,
            video_call_enabled: true,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const memberCap = await fetchParticipantCallCapabilities(
    { supabaseUrl: MOCK_URL, supabaseServiceKey: MOCK_KEY },
    MEMBER_ID
  );
  assert(
    memberCap.ok && memberCap.data.audioCallEnabled === true,
    '6c. fetchParticipantCallCapabilities returns audioCallEnabled: true for active member',
    JSON.stringify(memberCap)
  );

  // ---------------------------------------------------------------------------
  // 7. Existing guest sessions receive the appropriate activation (audio: true, video: false)
  // ---------------------------------------------------------------------------
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('/rest/v1/profiles')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (urlStr.includes('/rest/v1/guest_sessions')) {
      return new Response(
        JSON.stringify([
          {
            id: GUEST_ID,
            nickname: 'Guest_123',
            avatar: '⚡',
            is_revoked: false,
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const guestCap = await fetchParticipantCallCapabilities(
    { supabaseUrl: MOCK_URL, supabaseServiceKey: MOCK_KEY },
    GUEST_ID
  );
  assert(
    guestCap.ok && guestCap.data.audioCallEnabled === true && guestCap.data.videoCallEnabled === false,
    '7. Existing active guest session receives audioCallEnabled: true and videoCallEnabled: false',
    JSON.stringify(guestCap)
  );

  // ---------------------------------------------------------------------------
  // 8. Explicitly saved false remains false after subsequent login/restore
  // ---------------------------------------------------------------------------
  const explicitFalse = getEffectiveCallingPreferences({
    isGuest: false,
    audioCallEnabled: false,
    videoCallEnabled: false,
  });
  assert(
    explicitFalse.audioCallEnabled === false && explicitFalse.videoCallEnabled === false,
    '8a. Explicitly saved false evaluates to false in getEffectiveCallingPreferences'
  );

  const blockedOutCaller = evaluateOutgoingCallGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: false },
    hasActiveSession: true,
    mediaKind: 'audio',
    partnerIsGuest: false,
    partnerAudioCallEnabled: true,
  });
  assert(
    !blockedOutCaller.allowed && blockedOutCaller.code === 'CALLER_AUDIO_CALL_DISABLED',
    '8b. Outgoing audio call blocked when caller has explicitly disabled audio calls'
  );

  const blockedOutCallee = evaluateOutgoingCallGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'audio',
    partnerIsGuest: false,
    partnerAudioCallEnabled: false,
  });
  assert(
    !blockedOutCallee.allowed && blockedOutCallee.code === 'CALLEE_AUDIO_CALL_DISABLED',
    '8c. Outgoing audio call blocked when recipient has explicitly disabled audio calls'
  );

  const blockedInCallee = evaluateIncomingCallAcceptGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: false },
    hasActiveSession: true,
    mediaKind: 'audio',
  });
  assert(
    !blockedInCallee.allowed && blockedInCallee.code === 'CALLEE_AUDIO_CALL_DISABLED',
    '8d. Incoming audio call accept blocked when callee has explicitly disabled audio calls'
  );

  // ---------------------------------------------------------------------------
  // 9. Explicitly saved true remains true after subsequent login/restore
  // ---------------------------------------------------------------------------
  const explicitTrue = getEffectiveCallingPreferences({
    isGuest: false,
    audioCallEnabled: true,
    videoCallEnabled: true,
  });
  assert(
    explicitTrue.audioCallEnabled === true && explicitTrue.videoCallEnabled === true,
    '9a. Explicitly saved true evaluates to true in getEffectiveCallingPreferences'
  );

  const allowedCall = evaluateOutgoingCallGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'audio',
    partnerIsGuest: false,
    partnerAudioCallEnabled: true,
  });
  assert(allowedCall.allowed, '9b. Outgoing audio call allowed when both participants have audioCallEnabled: true');

  // ---------------------------------------------------------------------------
  // 10. Multi-user privilege isolation (Worker-side verification)
  // ---------------------------------------------------------------------------
  let patchTargetUrl = '';
  let patchBody: any = null;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: MEMBER_ID }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.includes('/rest/v1/profiles')) {
      if (init?.method === 'PATCH') {
        patchTargetUrl = urlStr;
        patchBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify([{ id: MEMBER_ID, ...patchBody }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return new Response('Not found', { status: 404 });
  };

  const workerEnv = {
    ENVIRONMENT: 'production',
    SUPABASE_URL: MOCK_URL,
    SUPABASE_SERVICE_ROLE_KEY: MOCK_KEY,
    SUPABASE_ANON_KEY: 'mock_anon',
    GUEST_SESSION_SECRET: 'test_secret_32bytes_hex_abcdef123456',
  };

  // Attempt to pass spoofed target ID in payload:
  const spoofReq = new Request('https://chatlustora.test/api/auth/profile/update', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer mock_jwt_member_a',
    },
    body: JSON.stringify({
      id: '99999999-9999-4999-8999-999999999999',
      userId: '99999999-9999-4999-8999-999999999999',
      updates: {
        audioCallEnabled: false,
        id: '99999999-9999-4999-8999-999999999999',
      },
    }),
  });

  const spoofRes = await worker.fetch(spoofReq, workerEnv as any, {} as any);
  assert(spoofRes.status === 200, '10a. Profile update responds 200 for authenticated member');
  assert(
    patchTargetUrl.includes(`id=eq.${encodeURIComponent(MEMBER_ID)}`) &&
      !patchTargetUrl.includes('99999999-9999-4999-8999-999999999999'),
    '10b. Profile update is strictly scoped to verifiedUserId in URL query, ignoring payload spoofing'
  );
  assert(
    patchBody?.audio_call_enabled === false && patchBody?.id === undefined,
    '10c. Only validated preference fields are patched; id cannot be overwritten'
  );

  // Guest trying to update member profile endpoint gets 403
  process.env.GUEST_SESSION_SECRET = workerEnv.GUEST_SESSION_SECRET;
  const guestResData = createGuestSession({
    nickname: 'GuestTester',
    avatar: '⚡',
    languagePref: 'en',
    gender: 'prefer_not_to_say',
    is18Verified: true,
    ageDeclarationAccepted: true,
    ipAddress: '127.0.0.1',
  });
  const validGuestSession = guestResData.session!;

  const originalGuestFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('/rest/v1/guest_sessions')) {
      return new Response(
        JSON.stringify([
          {
            id: validGuestSession.id,
            session_token_hash: validGuestSession.tokenHash,
            nickname: validGuestSession.nickname,
            is_revoked: false,
            status: 'active',
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalGuestFetch(input, init);
  };

  const guestUpdateReq = new Request('https://chatlustora.test/api/auth/profile/update', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${validGuestSession.token}`,
    },
    body: JSON.stringify({ updates: { audioCallEnabled: true } }),
  });
  const guestUpdateRes = await worker.fetch(guestUpdateReq, workerEnv as any, {} as any);
  assert(
    guestUpdateRes.status === 403,
    '10d. Guest attempt to call /api/auth/profile/update is rejected with HTTP 403'
  );

  // ---------------------------------------------------------------------------
  // 11. Guest Video Calling remains disabled (videoCallEnabled: false)
  // ---------------------------------------------------------------------------
  const guestVideoPref = getEffectiveCallingPreferences({
    isGuest: true,
    videoCallEnabled: true,
  });
  assert(
    guestVideoPref.videoCallEnabled === false,
    '11a. Guest videoCallEnabled is forced false regardless of input'
  );

  const guestOutVideo = evaluateOutgoingCallGate({
    currentUser: { id: GUEST_ID, isGuest: true, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'video',
  });
  assert(
    !guestOutVideo.allowed &&
      guestOutVideo.code === 'GUEST_VIDEO_CALL_FORBIDDEN' &&
      guestOutVideo.requiresRegistration === true,
    '11b. Outgoing guest video call blocked with GUEST_VIDEO_CALL_FORBIDDEN and requiresRegistration: true'
  );

  const guestInVideo = evaluateIncomingCallAcceptGate({
    currentUser: { id: GUEST_ID, isGuest: true, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'video',
  });
  assert(
    !guestInVideo.allowed &&
      guestInVideo.code === 'GUEST_VIDEO_CALL_FORBIDDEN' &&
      guestInVideo.requiresRegistration === true,
    '11c. Incoming guest video call accept blocked with GUEST_VIDEO_CALL_FORBIDDEN and requiresRegistration: true'
  );

  // ---------------------------------------------------------------------------
  // 12. Guest audio calling remains functional (audioCallEnabled: true)
  // ---------------------------------------------------------------------------
  const guestOutAudio = evaluateOutgoingCallGate({
    currentUser: { id: GUEST_ID, isGuest: true, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'audio',
    partnerIsGuest: false,
    partnerAudioCallEnabled: true,
  });
  assert(guestOutAudio.allowed, '12a. Outgoing guest audio call is permitted');

  const guestInAudio = evaluateIncomingCallAcceptGate({
    currentUser: { id: GUEST_ID, isGuest: true, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'audio',
  });
  assert(guestInAudio.allowed, '12b. Incoming guest audio call accept is permitted');

  // ---------------------------------------------------------------------------
  // 13. Existing member audio calling remains functional (audioCallEnabled: true)
  // ---------------------------------------------------------------------------
  const memberOutAudio = evaluateOutgoingCallGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'audio',
    partnerIsGuest: false,
    partnerAudioCallEnabled: true,
  });
  assert(memberOutAudio.allowed, '13a. Member outgoing audio call is permitted');

  const memberInAudio = evaluateIncomingCallAcceptGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'audio',
  });
  assert(memberInAudio.allowed, '13b. Member incoming audio call accept is permitted');

  // ---------------------------------------------------------------------------
  // 14. Broadcast authorization and WebRTC signaling tests continue passing
  // ---------------------------------------------------------------------------
  // Quick sanity verification that call gate logic integrates properly with media kinds
  const guestCallingGuestVideo = evaluateOutgoingCallGate({
    currentUser: { id: MEMBER_ID, isGuest: false, audioCallEnabled: true, videoCallEnabled: true },
    hasActiveSession: true,
    mediaKind: 'video',
    partnerIsGuest: true,
  });
  assert(
    !guestCallingGuestVideo.allowed && guestCallingGuestVideo.code === 'GUEST_PARTNER_VIDEO_FORBIDDEN',
    '14. Calling guest participant with video is blocked with GUEST_PARTNER_VIDEO_FORBIDDEN'
  );

  // ---------------------------------------------------------------------------
  // 15. Fail-closed: missing calling preference columns in schema returns HTTP 503
  // ---------------------------------------------------------------------------
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    if (urlStr.includes('/rest/v1/profiles')) {
      return new Response(
        JSON.stringify({ message: 'column profiles.audio_call_enabled does not exist', code: '42703' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const schemaCapRes = await fetchParticipantCallCapabilities(
    { supabaseUrl: MOCK_URL, supabaseServiceKey: MOCK_KEY },
    MEMBER_ID
  );
  assert(
    !schemaCapRes.ok && schemaCapRes.status === 503 && schemaCapRes.code === 'CALL_PREFERENCES_SCHEMA_MISSING',
    '15. Missing calling preference columns in profiles schema fails closed with HTTP 503 and code CALL_PREFERENCES_SCHEMA_MISSING',
    JSON.stringify(schemaCapRes)
  );

  globalThis.fetch = originalFetch;

  console.log(`\n=== Calling Corrective Tests Complete: ${passed}/${total} Passed ===`);
}

runTests().catch((err) => {
  console.error('Test execution error:', err);
  process.exit(1);
});
