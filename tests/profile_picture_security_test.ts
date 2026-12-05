/**
 * ChatLustora — Profile Picture Upload, Storage, Persistence, Rollback, AvatarView & Dashboard Test Suite
 *
 * Validates:
 * 1. Magic bytes binary validation (JPEG, PNG, WebP, GIF accepted; SVG, EXE, mismatch rejected)
 * 2. Authentication, tampered token rejection (401), and cross-user target rejection (403)
 * 3. Guest avatar upload, overwrite, R2 keying, GET security headers & reload persistence (/api/guest/validate)
 * 4. Member avatar upload, multipart FormData upload, overwrite & profile DB persistence
 * 5. Owner-only modification & anti-spoofing on /api/auth/profile/update (403)
 * 6. Path traversal & identifier validation on GET /api/profile/avatar/:userId (400 / 404)
 * 7. 5 MB file size limit enforcement (413)
 * 8. Dev server (server.ts) parity tests
 * 9. Fail-closed DB error rollback & R2 storage failure preservation (previous working avatar intact)
 * 10. AvatarView fallback safety unit tests (valid URLs, imgError fallback, malformed/unsafe URLs never render URL text, emoji preserved)
 * 11. MemberDashboardPage & site-wide UI invariants (valid routes including /av-chat, image preview & cleanup, loading/error/empty states, AvatarView usage)
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import worker from '../src/worker';
import { validateMediaBinary } from '../src/lib/mediaValidation';
import { createExpressApp } from '../server';
import { resolveAvatarRenderState, resolveSafeFallbackText } from '../src/components/common/AvatarView';

let testCount = 0;
let passedCount = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  testCount++;
  if (!condition) {
    console.error(`❌ [FAILED] ${testName}${detail ? ` — ${detail}` : ''}`);
    process.exitCode = 1;
    throw new Error(`Assertion failed: ${testName}${detail ? ` (${detail})` : ''}`);
  } else {
    passedCount++;
    console.log(`✅ [PASSED] ${testName}`);
  }
}

// ---------------------------------------------------------------------------
// Mock R2 Storage Implementation (with optional put failure injection)
// ---------------------------------------------------------------------------
class MockR2Bucket {
  store: Map<string, { body: Uint8Array; httpMetadata: any; customMetadata: any }> = new Map();
  failNextPut = false;

  async put(key: string, value: any, options?: any) {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error('Simulated R2 write outage');
    }

    let bytes: Uint8Array;
    if (value instanceof Uint8Array) {
      bytes = value;
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value);
    } else if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else {
      bytes = new Uint8Array(await new Response(value).arrayBuffer());
    }

    this.store.set(key, {
      body: bytes,
      httpMetadata: options?.httpMetadata || {},
      customMetadata: options?.customMetadata || {},
    });
    return { key };
  }

  async get(key: string) {
    const item = this.store.get(key);
    if (!item) return null;
    return {
      body: item.body,
      httpMetadata: item.httpMetadata,
      customMetadata: item.customMetadata,
    };
  }

  async delete(key: string | string[]) {
    const keys = Array.isArray(key) ? key : [key];
    for (const k of keys) {
      this.store.delete(k);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Helpers: Cryptographic Tokens & Sample Images
// ---------------------------------------------------------------------------
const TEST_GUEST_SECRET = 'chatlustora-super-secure-guest-hmac-secret-key-32-chars-long';
const SUPABASE_URL = 'https://mock-supabase.chatlustora.internal';
const SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key-chatlustora';

function toBase64Url(str: string): string {
  const binary = encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (_, p1) =>
    String.fromCharCode(parseInt(p1, 16))
  );
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function computeTokenHash(token: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function createSignedGuestToken(
  session: { sid: string; nick: string; dec18?: boolean; v18?: boolean; exp?: number },
  secret: string
): Promise<string> {
  const now = Date.now();
  const payload = {
    sid: session.sid,
    nick: session.nick,
    iat: now,
    exp: session.exp || now + 24 * 60 * 60 * 1000,
    dec18: Boolean(session.dec18),
    v18: Boolean(session.v18),
  };

  const base64Payload = toBase64Url(JSON.stringify(payload));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret.trim()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuffer = await crypto.subtle.sign('HMAC', key, encoder.encode(base64Payload));
  const sigBytes = Array.from(new Uint8Array(sigBuffer));
  const sigHex = sigBytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `vx_gst_${base64Payload}.${sigHex}`;
}

function createValidJpegBytes(): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  bytes[4] = 0x00;
  bytes[5] = 0x10;
  bytes[6] = 0x4a; // J
  bytes[7] = 0x46; // F
  bytes[8] = 0x49; // I
  bytes[9] = 0x46; // F
  bytes[62] = 0xff;
  bytes[63] = 0xd9;
  return bytes;
}

function createValidPngBytes(): Uint8Array {
  const bytes = new Uint8Array(64);
  bytes[0] = 0x89;
  bytes[1] = 0x50;
  bytes[2] = 0x4e;
  bytes[3] = 0x47;
  bytes[4] = 0x0d;
  bytes[5] = 0x0a;
  bytes[6] = 0x1a;
  bytes[7] = 0x0a;
  return bytes;
}

function createValidWebpBytes(): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x52; // R
  bytes[1] = 0x49; // I
  bytes[2] = 0x46; // F
  bytes[3] = 0x46; // F
  bytes[8] = 0x57; // W
  bytes[9] = 0x45; // E
  bytes[10] = 0x42; // B
  bytes[11] = 0x50; // P
  return bytes;
}

function createValidGifBytes(): Uint8Array {
  return new TextEncoder().encode('GIF89a.......');
}

// ---------------------------------------------------------------------------
// TEST SUITE EXECUTION
// ---------------------------------------------------------------------------
async function runTestSuite() {
  console.log('🚀 Starting Profile Picture Security, Persistence & Dashboard Test Suite...\n');

  process.env.GUEST_SESSION_SECRET = TEST_GUEST_SECRET;

  const mockR2 = new MockR2Bucket();
  const workerEnv = {
    CHAT_MEDIA: mockR2,
    GUEST_SESSION_SECRET: TEST_GUEST_SECRET,
    GUEST_JWT_SECRET: TEST_GUEST_SECRET,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
  };

  const guestId = crypto.randomUUID();
  const guestToken = await createSignedGuestToken(
    { sid: guestId, nick: 'CoolGuest', dec18: true, exp: Date.now() + 3600000 },
    TEST_GUEST_SECRET
  );
  const guestTokenHash = await computeTokenHash(guestToken);

  const memberId = crypto.randomUUID();
  const memberToken = 'valid-member-jwt-67890';
  const freshMemberId = crypto.randomUUID();
  const freshMemberToken = 'valid-member-jwt-fresh-111';
  const victimId = crypto.randomUUID();

  const mockMembers = new Map<string, any>([
    [
      memberToken,
      {
        id: memberId,
        email: 'member@chatlustora.com',
        user_metadata: { gender: 'female', ageDeclarationAccepted: true },
      },
    ],
    [
      freshMemberToken,
      {
        id: freshMemberId,
        email: 'fresh@chatlustora.com',
        user_metadata: { gender: 'male', ageDeclarationAccepted: true },
      },
    ],
  ]);

  const mockProfiles = new Map<string, any>([
    [
      memberId,
      {
        id: memberId,
        nickname: 'LustoraMember',
        avatar_url: '👤',
        is_18_verified: false,
        is_banned: false,
        is_suspended: false,
      },
    ],
    [
      freshMemberId,
      {
        id: freshMemberId,
        nickname: 'FreshMember',
        avatar_url: '👤',
        is_18_verified: false,
        is_banned: false,
        is_suspended: false,
      },
    ],
  ]);

  const mockGuestSessions = new Map<string, any>([
    [
      guestId,
      {
        id: guestId,
        nickname: 'CoolGuest',
        session_token_hash: guestTokenHash,
        is_revoked: false,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        avatar: '⚡',
      },
    ],
  ]);

  let failNextProfilePatch = false;
  let failNextGuestPatch = false;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (urlStr.startsWith(`${SUPABASE_URL}/auth/v1/user`)) {
      const headersObj: any = init?.headers || {};
      const authHeader =
        typeof headersObj.get === 'function'
          ? headersObj.get('Authorization') || headersObj.get('authorization') || ''
          : headersObj['Authorization'] || headersObj['authorization'] || '';
      const token = authHeader.replace('Bearer ', '').trim();
      const member = mockMembers.get(token);
      if (member) {
        return new Response(JSON.stringify(member), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'Invalid JWT' }), { status: 401 });
    }

    if (urlStr.includes('/rest/v1/guest_sessions')) {
      const parsed = new URL(urlStr);
      const hashParam = parsed.searchParams.get('session_token_hash');
      const idParam = parsed.searchParams.get('id');
      const hash = hashParam ? hashParam.replace(/^eq\./, '') : '';
      const qId = idParam ? idParam.replace(/^eq\./, '') : '';
      const session = Array.from(mockGuestSessions.values()).find(
        (s) => (hash && s.session_token_hash === hash) || (qId && s.id === qId)
      );

      if (init?.method === 'PATCH') {
        if (failNextGuestPatch) {
          failNextGuestPatch = false;
          return new Response(JSON.stringify({ error: 'Simulated Guest DB failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const body = JSON.parse((init.body as string) || '{}');
        if (session && body.avatar) {
          session.avatar = body.avatar;
        }
        return new Response(JSON.stringify(session ? [session] : []), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify(session ? [session] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (urlStr.includes('/rest/v1/profiles')) {
      const parsed = new URL(urlStr);
      const idParam = parsed.searchParams.get('id');
      const targetId = idParam ? idParam.replace(/^eq\./, '') : memberId;
      const profile = mockProfiles.get(targetId);

      if (init?.method === 'PATCH') {
        if (failNextProfilePatch) {
          failNextProfilePatch = false;
          return new Response(JSON.stringify({ error: 'Simulated Supabase PATCH failure' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const body = JSON.parse((init.body as string) || '{}');
        if (profile) {
          Object.assign(profile, body);
        }
        return new Response(JSON.stringify(profile ? [profile] : []), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify(profile ? [profile] : []), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return originalFetch(input, init);
  };

  try {
    // -------------------------------------------------------------------------
    // SUITE 1: Binary validation function unit tests
    // -------------------------------------------------------------------------
    console.log('--- Suite 1: Magic Bytes & Binary Validation ---');

    const validJpeg = validateMediaBinary({
      fileName: 'photo.jpg',
      mimeType: 'image/jpeg',
      bytes: createValidJpegBytes(),
      imageOnly: true,
    });
    assert(validJpeg.valid === true && validJpeg.canonicalMime === 'image/jpeg', 'Valid JPEG bytes recognized');

    const validPng = validateMediaBinary({
      fileName: 'photo.png',
      mimeType: 'image/png',
      bytes: createValidPngBytes(),
      imageOnly: true,
    });
    assert(validPng.valid === true && validPng.canonicalMime === 'image/png', 'Valid PNG bytes recognized');

    const validWebp = validateMediaBinary({
      fileName: 'photo.webp',
      mimeType: 'image/webp',
      bytes: createValidWebpBytes(),
      imageOnly: true,
    });
    assert(validWebp.valid === true && validWebp.canonicalMime === 'image/webp', 'Valid WebP bytes recognized');

    const validGif = validateMediaBinary({
      fileName: 'animation.gif',
      mimeType: 'image/gif',
      bytes: createValidGifBytes(),
      imageOnly: true,
    });
    assert(validGif.valid === true && validGif.canonicalMime === 'image/gif', 'Valid GIF bytes recognized');

    const mismatch = validateMediaBinary({
      fileName: 'fake.jpg',
      mimeType: 'image/jpeg',
      bytes: createValidPngBytes(),
      imageOnly: true,
    });
    assert(mismatch.valid === false, 'Mismatched declared type vs magic bytes rejected');

    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgCheck = validateMediaBinary({
      fileName: 'avatar.svg',
      mimeType: 'image/svg+xml',
      bytes: svgBytes,
      imageOnly: true,
    });
    assert(svgCheck.valid === false, 'SVG rejected from avatar uploads');

    const exeBytes = new Uint8Array(64);
    exeBytes[0] = 0x4d;
    exeBytes[1] = 0x5a; // MZ header
    const exeCheck = validateMediaBinary({
      fileName: 'malware.exe',
      mimeType: 'image/jpeg',
      bytes: exeBytes,
      imageOnly: true,
    });
    assert(exeCheck.valid === false, 'Executable binary signature rejected');

    // -------------------------------------------------------------------------
    // SUITE 2: Worker Authentication, Cross-User Target Rejection
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 2: Worker Authentication & Cross-User Upload Rejection ---');

    const unauthReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: createValidJpegBytes() as unknown as BodyInit,
      headers: { 'Content-Type': 'image/jpeg' },
    });
    const unauthRes = await worker.fetch(unauthReq, workerEnv, {} as any);
    assert(unauthRes.status === 401, 'Unauthenticated upload rejected with 401');

    const tamperedToken = guestToken.slice(0, -6) + 'xxxxxx';
    const tamperedReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: createValidJpegBytes() as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/jpeg',
        Authorization: `Bearer ${tamperedToken}`,
      },
    });
    const tamperedRes = await worker.fetch(tamperedReq, workerEnv, {} as any);
    assert(tamperedRes.status === 401, 'Tampered guest token rejected with 401');

    const crossHeaderReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: createValidJpegBytes() as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/jpeg',
        Authorization: `Bearer ${memberToken}`,
        'x-target-user-id': victimId,
      },
    });
    const crossHeaderRes = await worker.fetch(crossHeaderReq, workerEnv, {} as any);
    assert(crossHeaderRes.status === 403, 'Cross-user target header upload attempt rejected with 403');

    const crossForm = new FormData();
    crossForm.append('targetUserId', victimId);
    crossForm.append('file', new File([createValidPngBytes() as unknown as BlobPart], 'a.png', { type: 'image/png' }));
    const crossFormReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: crossForm,
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    const crossFormRes = await worker.fetch(crossFormReq, workerEnv, {} as any);
    assert(crossFormRes.status === 403, 'Cross-user FormData upload attempt rejected with 403');

    // -------------------------------------------------------------------------
    // SUITE 3: Guest Profile Picture Upload, Overwrite & Session Reload Persistence
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 3: Guest Avatar Upload, Replacement & Reload Validation ---');

    const guestJpeg = createValidJpegBytes();
    const guestUploadReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: guestJpeg as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/jpeg',
        Authorization: `Bearer ${guestToken}`,
        'x-file-name': 'my-guest-avatar.jpg',
      },
    });
    const guestUploadRes = await worker.fetch(guestUploadReq, workerEnv, {} as any);
    assert(guestUploadRes.status === 200, 'Guest avatar upload succeeded with 200');
    const guestUploadJson: any = await guestUploadRes.json();
    assert(guestUploadJson.success === true, 'Upload response indicates success');
    assert(guestUploadJson.avatarUrl.startsWith(`/api/profile/avatar/${guestId}`), 'Avatar URL points strictly to guest ID');

    const storedGuestObj = await mockR2.get(`avatars/objects/${guestId}`);
    assert(storedGuestObj !== null, 'Avatar stored under avatars/objects/${guestId}');
    assert(storedGuestObj?.httpMetadata?.contentType === 'image/jpeg', 'Stored with canonical image/jpeg content type');

    const getGuestAvatarReq = new Request(`https://chatlustora.com/api/profile/avatar/${guestId}`, { method: 'GET' });
    const getGuestAvatarRes = await worker.fetch(getGuestAvatarReq, workerEnv, {} as any);
    assert(getGuestAvatarRes.status === 200, 'GET guest avatar returns 200');
    assert(getGuestAvatarRes.headers.get('Content-Type') === 'image/jpeg', 'GET returns correct Content-Type');
    assert(getGuestAvatarRes.headers.get('Cache-Control')?.includes('public'), 'Cache-Control header is public');
    assert(getGuestAvatarRes.headers.get('X-Content-Type-Options') === 'nosniff', 'X-Content-Type-Options is nosniff');

    const guestPng = createValidPngBytes();
    const guestReplaceReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: guestPng as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/png',
        Authorization: `Bearer ${guestToken}`,
        'x-file-name': 'new-avatar.png',
      },
    });
    const guestReplaceRes = await worker.fetch(guestReplaceReq, workerEnv, {} as any);
    assert(guestReplaceRes.status === 200, 'Guest avatar replacement succeeded');
    const guestReplaceJson: any = await guestReplaceRes.json();
    const updatedGuestObj = await mockR2.get(`avatars/objects/${guestId}`);
    assert(updatedGuestObj?.httpMetadata?.contentType === 'image/png', 'R2 object updated in-place with new PNG type');

    // Simulate page reload via /api/guest/validate
    const validateReq = new Request('https://chatlustora.com/api/guest/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: guestToken }),
    });
    const validateRes = await worker.fetch(validateReq, workerEnv, {} as any);
    assert(validateRes.status === 200, 'Guest /api/guest/validate returns 200 after avatar update');
    const validateJson: any = await validateRes.json();
    assert(
      validateJson.valid === true && validateJson.session?.avatar === guestReplaceJson.avatarUrl,
      'Guest session reload via /api/guest/validate returns persisted uploaded avatarUrl (not old emoji)'
    );

    // -------------------------------------------------------------------------
    // SUITE 4: Member Profile Picture Upload (Binary + Multipart FormData)
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 4: Member Avatar Upload, Multipart FormData & Replacement ---');

    const memberWebp = createValidWebpBytes();
    const memberUploadReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: memberWebp as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/webp',
        Authorization: `Bearer ${memberToken}`,
        'x-file-name': 'avatar.webp',
      },
    });
    const memberUploadRes = await worker.fetch(memberUploadReq, workerEnv, {} as any);
    assert(memberUploadRes.status === 200, 'Member avatar upload succeeded with 200');
    const memberUploadJson: any = await memberUploadRes.json();
    assert(memberUploadJson.avatarUrl.startsWith(`/api/profile/avatar/${memberId}`), 'Member avatar URL derived from member identity');
    assert(mockProfiles.get(memberId)?.avatar_url === memberUploadJson.avatarUrl, 'Member profile DB record persisted avatar_url');

    const storedMemberObj = await mockR2.get(`avatars/objects/${memberId}`);
    assert(storedMemberObj !== null && storedMemberObj.httpMetadata?.contentType === 'image/webp', 'Member WebP avatar stored in R2');

    // Multipart FormData replacement (browser File upload)
    const memberForm = new FormData();
    memberForm.append('file', new File([createValidJpegBytes() as unknown as BlobPart], 'photo.jpg', { type: 'image/jpeg' }));
    const memberFormReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: memberForm,
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    const memberFormRes = await worker.fetch(memberFormReq, workerEnv, {} as any);
    assert(memberFormRes.status === 200, 'Member multipart/form-data JPEG replacement succeeded with 200');
    const memberFormJson: any = await memberFormRes.json();
    assert(mockProfiles.get(memberId)?.avatar_url === memberFormJson.avatarUrl, 'Profile DB updated after multipart upload');

    // -------------------------------------------------------------------------
    // SUITE 5: Owner-Only Modification & Spoofing Prevention
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 5: Anti-Impersonation & Authorization Enforcement ---');

    const maliciousUpdateReq = new Request('https://chatlustora.com/api/auth/profile/update', {
      method: 'POST',
      body: JSON.stringify({ updates: { avatar: `/api/profile/avatar/${victimId}` } }),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
      },
    });
    const maliciousUpdateRes = await worker.fetch(maliciousUpdateReq, workerEnv, {} as any);
    assert(maliciousUpdateRes.status === 403, 'Attempt to set avatar to another user rejected with 403 Forbidden');

    const legitimateUpdateReq = new Request('https://chatlustora.com/api/auth/profile/update', {
      method: 'POST',
      body: JSON.stringify({ updates: { avatar: `/api/profile/avatar/${memberId}?v=123456` } }),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
      },
    });
    const legitimateUpdateRes = await worker.fetch(legitimateUpdateReq, workerEnv, {} as any);
    assert(legitimateUpdateRes.status === 200, 'Member updating to their own avatar URL succeeds with 200');

    const guestProfileUpdateReq = new Request('https://chatlustora.com/api/auth/profile/update', {
      method: 'POST',
      body: JSON.stringify({ updates: { nickname: 'Hacker' } }),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guestToken}`,
      },
    });
    const guestProfileUpdateRes = await worker.fetch(guestProfileUpdateReq, workerEnv, {} as any);
    assert(guestProfileUpdateRes.status === 403, 'Guest caller cannot access member profile update endpoint (403)');

    // -------------------------------------------------------------------------
    // SUITE 6: Path Traversal & Identifier Validation on GET
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 6: Path Traversal & Sanitization on GET ---');

    const pathTraversalReq = new Request('https://chatlustora.com/api/profile/avatar/..%2f..%2fetc%2fpasswd', { method: 'GET' });
    const pathTraversalRes = await worker.fetch(pathTraversalReq, workerEnv, {} as any);
    assert(pathTraversalRes.status === 400, 'Path traversal encoded slash rejected with 400');

    const invalidCharReq = new Request('https://chatlustora.com/api/profile/avatar/user!@%23$%', { method: 'GET' });
    const invalidCharRes = await worker.fetch(invalidCharReq, workerEnv, {} as any);
    assert(invalidCharRes.status === 400, 'Invalid characters in identifier rejected with 400');

    const nonExistentReq = new Request('https://chatlustora.com/api/profile/avatar/non_existent_user_123', { method: 'GET' });
    const nonExistentRes = await worker.fetch(nonExistentReq, workerEnv, {} as any);
    assert(nonExistentRes.status === 404, 'Non-existent avatar returns 404');

    // -------------------------------------------------------------------------
    // SUITE 7: File Size Limit (5 MB)
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 7: File Size Enforcement ---');

    const oversizedBytes = new Uint8Array(6 * 1024 * 1024);
    oversizedBytes[0] = 0xff;
    oversizedBytes[1] = 0xd8;
    oversizedBytes[2] = 0xff;

    const oversizedReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: oversizedBytes as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/jpeg',
        Authorization: `Bearer ${memberToken}`,
      },
    });
    const oversizedRes = await worker.fetch(oversizedReq, workerEnv, {} as any);
    assert(oversizedRes.status === 413, 'File exceeding 5 MB rejected with 413 Payload Too Large');

    // -------------------------------------------------------------------------
    // SUITE 8: Dev Server (server.ts) Parity Test
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 8: Dev Server (server.ts) API Parity ---');

    const app = createExpressApp({
      supabaseUrl: SUPABASE_URL,
      supabaseServiceKey: SUPABASE_SERVICE_ROLE_KEY,
      supabaseAnonKey: 'mock-anon',
    });

    const server = app.listen(0);
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const devUploadRes = await originalFetch(`${baseUrl}/api/profile/avatar/upload`, {
        method: 'POST',
        body: Buffer.from(createValidPngBytes()),
        headers: {
          'Content-Type': 'image/png',
          Authorization: `Bearer ${guestToken}`,
          'x-file-name': 'dev-avatar.png',
        },
      });
      assert(devUploadRes.status === 200, 'Dev server avatar upload succeeds');
      const devUploadJson: any = await devUploadRes.json();
      assert(devUploadJson.success === true, 'Dev server response indicates success');

      const devGetRes = await originalFetch(`${baseUrl}/api/profile/avatar/${guestId}`);
      assert(devGetRes.status === 200, 'Dev server GET avatar returns 200');
      assert(devGetRes.headers.get('content-type') === 'image/png', 'Dev server returns correct content-type');
      assert(devGetRes.headers.get('x-content-type-options') === 'nosniff', 'Dev server sets nosniff');

      const devMaliciousRes = await originalFetch(`${baseUrl}/api/auth/profile/update`, {
        method: 'POST',
        body: JSON.stringify({ updates: { avatar: `/api/profile/avatar/${victimId}` } }),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${memberToken}`,
        },
      });
      assert(devMaliciousRes.status === 403, 'Dev server rejects avatar spoofing with 403');
    } finally {
      server.close();
    }

    // -------------------------------------------------------------------------
    // SUITE 9: Fail-Closed DB Error Rollback & R2 Storage Failure Preservation
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 9: Fail-Closed DB Persistence & R2 Rollback Safety ---');

    // 9a: DB PATCH failure on first upload cleans up orphan R2 object
    failNextProfilePatch = true;
    const freshUploadFailReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: createValidPngBytes() as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/png',
        Authorization: `Bearer ${freshMemberToken}`,
      },
    });
    const freshUploadFailRes = await worker.fetch(freshUploadFailReq, workerEnv, {} as any);
    assert(freshUploadFailRes.status === 500, 'First upload DB PATCH failure fails closed with 500');
    assert((await mockR2.get(`avatars/objects/${freshMemberId}`)) === null, 'Failed initial upload rolls back (deletes) R2 object');
    assert(mockProfiles.get(freshMemberId)?.avatar_url === '👤', 'Failed initial upload leaves member DB avatar unchanged');

    // 9b: DB PATCH failure on replacement upload restores previous working avatar in R2
    const beforeRollbackAvatarUrl = mockProfiles.get(memberId)?.avatar_url;
    const beforeRollbackObj = await mockR2.get(`avatars/objects/${memberId}`);
    assert(beforeRollbackObj?.httpMetadata?.contentType === 'image/jpeg', 'Precondition: member has working JPEG avatar');

    failNextProfilePatch = true;
    const replaceFailReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: createValidPngBytes() as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/png',
        Authorization: `Bearer ${memberToken}`,
      },
    });
    const replaceFailRes = await worker.fetch(replaceFailReq, workerEnv, {} as any);
    assert(replaceFailRes.status === 500, 'Replacement upload DB PATCH failure fails closed with 500');
    const afterRollbackObj = await mockR2.get(`avatars/objects/${memberId}`);
    assert(afterRollbackObj?.httpMetadata?.contentType === 'image/jpeg', 'Failed replacement restores previous JPEG MIME in R2');
    assert(
      Buffer.from(afterRollbackObj?.body || []).equals(Buffer.from(beforeRollbackObj?.body || [])),
      'Failed replacement restores exact previous avatar bytes in R2'
    );
    assert(mockProfiles.get(memberId)?.avatar_url === beforeRollbackAvatarUrl, 'Failed replacement preserves previous DB avatar_url');

    // 9c: R2 put failure leaves DB and previous avatar untouched
    mockR2.failNextPut = true;
    const r2OutageReq = new Request('https://chatlustora.com/api/profile/avatar/upload', {
      method: 'POST',
      body: createValidGifBytes() as unknown as BodyInit,
      headers: {
        'Content-Type': 'image/gif',
        Authorization: `Bearer ${memberToken}`,
      },
    });
    const r2OutageRes = await worker.fetch(r2OutageReq, workerEnv, {} as any);
    assert(r2OutageRes.status === 500, 'R2 outage during upload returns 500');
    assert(mockProfiles.get(memberId)?.avatar_url === beforeRollbackAvatarUrl, 'R2 outage leaves DB avatar_url untouched');
    assert((await mockR2.get(`avatars/objects/${memberId}`))?.httpMetadata?.contentType === 'image/jpeg', 'R2 outage keeps existing R2 object intact');

    // -------------------------------------------------------------------------
    // SUITE 10: AvatarView Safe Rendering & Fallback Logic Unit Tests
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 10: AvatarView Safe Fallback & Anti-URL-Text-Leak ---');

    const imgState = resolveAvatarRenderState(`/api/profile/avatar/${memberId}?v=10`, false, '👤');
    assert(
      imgState.mode === 'image' && imgState.src === `/api/profile/avatar/${memberId}?v=10`,
      'Valid /api/profile/avatar/ URL enters image mode'
    );

    const brokenImgState = resolveAvatarRenderState(`/api/profile/avatar/${memberId}?v=10`, true, '👤');
    assert(
      brokenImgState.mode === 'fallback' &&
        brokenImgState.text === '👤' &&
        !brokenImgState.text.includes('/api/profile/avatar'),
      'Broken image (imgError=true) renders fallback icon and NEVER exposes URL text'
    );

    const blobPreviewState = resolveAvatarRenderState('blob:https://chatlustora.com/abc-123', false, '⚡');
    assert(blobPreviewState.mode === 'image', 'Safe local blob: preview URL enters image mode');

    const unsafeJsState = resolveAvatarRenderState('javascript:alert(1)', false, '👤');
    assert(
      unsafeJsState.mode === 'fallback' && unsafeJsState.text === '👤',
      'javascript: URL rejected and replaced with safe fallback icon'
    );

    const unsafeSvgState = resolveAvatarRenderState('data:image/svg+xml,<svg></svg>', false, '⚡');
    assert(
      unsafeSvgState.mode === 'fallback' && unsafeSvgState.text === '⚡',
      'data:image/svg+xml URL rejected and replaced with safe fallback icon'
    );

    const traversalPathState = resolveAvatarRenderState('/api/profile/avatar/../../secret.png', false, '👤');
    assert(
      traversalPathState.mode === 'fallback' && !traversalPathState.text.includes('secret.png'),
      'Traversal path rejected and never leaks raw path text'
    );

    const bareFileState = resolveAvatarRenderState('broken-avatar.png', false, '👤');
    assert(
      bareFileState.mode === 'fallback' && bareFileState.text === '👤',
      'Bare filename never renders as raw text'
    );

    const emojiState = resolveAvatarRenderState('🦊', false, '👤');
    assert(emojiState.mode === 'fallback' && emojiState.text === '🦊', 'Emoji avatar renders cleanly as emoji');

    assert(resolveSafeFallbackText('https://bad.url/x.png') === '👤', 'URL-like fallback prop sanitized to 👤');

    // -------------------------------------------------------------------------
    // SUITE 11: Member Dashboard & Site-Wide AvatarView Static Audit
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 11: Member Dashboard & Site-Wide AvatarView Integration Audit ---');

    const dashboardSrc = fs.readFileSync(path.resolve('src/pages/MemberDashboardPage.tsx'), 'utf-8');
    assert(dashboardSrc.includes("navigate('/av-chat')"), 'Dashboard routes Cam & Voice to verified /av-chat route');
    assert(!dashboardSrc.includes('/voice-webcam'), 'Dashboard contains no broken /voice-webcam links');
    assert(
      dashboardSrc.includes('URL.createObjectURL') && dashboardSrc.includes('URL.revokeObjectURL'),
      'Dashboard avatar modal previews selected images safely with objectURL lifecycle cleanup'
    );
    assert(
      dashboardSrc.includes('loadingSocialData') && dashboardSrc.includes('socialDataError'),
      'Dashboard implements loading skeletons and error retry states for connections & blocked lists'
    );
    assert(
      dashboardSrc.includes('<AvatarView'),
      'Dashboard uses AvatarView for profile hero, upload preview, connections, and blocked users'
    );
    assert(
      !dashboardSrc.includes('safetyService.deleteAccount'),
      'Dashboard preserves single account deletion path via AuthContext.deleteAccount'
    );

    const navbarSrc = fs.readFileSync(path.resolve('src/components/layout/Navbar.tsx'), 'utf-8');
    const floatingSrc = fs.readFileSync(path.resolve('src/components/chat/FloatingChatManager.tsx'), 'utf-8');
    const mentionSrc = fs.readFileSync(path.resolve('src/components/chat/MentionAutocomplete.tsx'), 'utf-8');
    const callCtxSrc = fs.readFileSync(path.resolve('src/context/CallContext.tsx'), 'utf-8');
    const guestEntrySrc = fs.readFileSync(path.resolve('src/pages/GuestEntryPage.tsx'), 'utf-8');
    const voicePageSrc = fs.readFileSync(path.resolve('src/pages/VoiceWebcamPage.tsx'), 'utf-8');
    const randomPageSrc = fs.readFileSync(path.resolve('src/pages/RandomMatchingPage.tsx'), 'utf-8');

    const rawTextAvatarChildPattern = />\s*\{[^}]*(?:\.avatar|partnerAvatar|targetAvatar|broadcasterAvatar)[^}]*\}\s*</;

    assert(navbarSrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(navbarSrc), 'Navbar uses AvatarView without raw avatar text child');
    assert(floatingSrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(floatingSrc), 'FloatingChatManager uses AvatarView without raw avatar text child');
    assert(mentionSrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(mentionSrc), 'MentionAutocomplete uses AvatarView without raw avatar text child');
    assert(callCtxSrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(callCtxSrc), 'CallContext uses AvatarView without raw avatar text child');
    assert(guestEntrySrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(guestEntrySrc), 'GuestEntryPage uses AvatarView without raw avatar text child');
    assert(voicePageSrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(voicePageSrc), 'VoiceWebcamPage uses AvatarView without raw avatar text child');
    assert(randomPageSrc.includes('<AvatarView') && !rawTextAvatarChildPattern.test(randomPageSrc), 'RandomMatchingPage uses AvatarView without raw avatar text child');

    console.log(`\n🎉 All ${passedCount}/${testCount} test cases PASSED successfully!`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
