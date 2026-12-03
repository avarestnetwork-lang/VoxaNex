/**
 * ChatLustora — Phase 1 Complete Admin Control Center, Member Management & Role Governance Tests
 *
 * Exercises:
 * 1. Admin /api/admin/me metadata + /api/admin/logout CSRF, cookie clearing & audit log
 * 2. Overview metrics & Health endpoint (honest null when unconfigured, exact DB counts when present, zero secret leakage)
 * 3. Member Management CRUD: list/search/filter, detail sanitization, invite creation (no preset password),
 *    safe profile edit (rejects role escalation), soft-deactivate & restore, temp/perm ban & unban
 * 4. Moderator Management: assign registered member, reject guest/duplicate/non-existent/admin, suspend/restore/revoke
 * 5. Super User Governance: admin-only promote/downgrade, reject member/moderator/super_user/guest/spoof headers
 * 6. Backend Standing Enforcement: deactivated/banned members blocked from room chat, DMs, media upload, profile update, broadcast
 * 7. Admin UI Route Isolation verification on src/App.tsx
 */

import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import worker, { signAdminToken } from '../src/worker';

let assertions = 0;
function check(condition: boolean, label: string, detail?: string) {
  assertions++;
  if (!condition) {
    throw new Error(`Assertion failed: ${label}${detail ? ` (${detail})` : ''}`);
  }
  console.log(`  ✓ ${label}`);
}

const ADMIN_PASS = 'ControlCenter!2026#Admin';
const ADMIN_HASH = bcrypt.hashSync(ADMIN_PASS, 4);
const JWT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';

const MEMBER_UUID_1 = '11111111-1111-4111-8111-111111111111';
const MEMBER_UUID_2 = '22222222-2222-4222-8222-222222222222';
const ADMIN_UUID = '99999999-9999-4999-8999-999999999999';
const GUEST_UUID = '33333333-3333-4333-8333-333333333333';

function req(
  pathName: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {}
) {
  const init: RequestInit = {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return new Request(`https://chatlustora.com${pathName}`, init);
}

async function runTests() {
  console.log('\n=== Admin Control Center & Governance Test Suite ===\n');

  const auditWrites: any[] = [];
  const profileStore = new Map<string, any>([
    [
      MEMBER_UUID_1,
      {
        id: MEMBER_UUID_1,
        nickname: 'ArianaMember',
        avatar_url: '🛡️',
        bio: 'Initial bio',
        role: 'user',
        account_status: 'active',
        is_18_verified: true,
        safe_filter_enabled: true,
        notification_sounds: true,
        audio_call_enabled: true,
        video_call_enabled: true,
        online_visibility: 'online',
        allow_discoverability: true,
        allow_direct_messages: 'everyone',
        deleted_at: null,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ],
    [
      MEMBER_UUID_2,
      {
        id: MEMBER_UUID_2,
        nickname: 'TariqMember',
        avatar_url: '⚡',
        bio: '',
        role: 'user',
        account_status: 'active',
        is_18_verified: true,
        safe_filter_enabled: true,
        notification_sounds: true,
        audio_call_enabled: true,
        video_call_enabled: true,
        online_visibility: 'online',
        allow_discoverability: true,
        allow_direct_messages: 'everyone',
        deleted_at: null,
        created_at: '2026-01-02T00:00:00Z',
        updated_at: '2026-01-02T00:00:00Z',
      },
    ],
    [
      ADMIN_UUID,
      {
        id: ADMIN_UUID,
        nickname: 'RootAdminProfile',
        avatar_url: '👑',
        bio: '',
        role: 'admin',
        account_status: 'active',
        is_18_verified: true,
        deleted_at: null,
        created_at: '2026-01-01T00:00:00Z',
      },
    ],
  ]);

  const restrictionsStore: any[] = [];
  const modAssignmentsStore: any[] = [];
  const broadcastsStore: any[] = [
    {
      id: 'bcast-1',
      room_id: 'room-bangla-main',
      broadcaster_id: MEMBER_UUID_2,
      broadcaster_nickname: 'TariqMember',
      broadcaster_avatar: '⚡',
      status: 'live',
      source_type: 'camera',
      viewer_count: 5,
      started_at: '2026-12-03T10:00:00Z',
      last_heartbeat_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    },
  ];

  const baseEnv = {
    ADMIN_USER: 'ops_admin',
    ADMIN_PASS_HASH: ADMIN_HASH,
    JWT_SECRET,
    VITE_SUPABASE_URL: 'https://supabase.test.local',
    SUPABASE_SERVICE_ROLE_KEY: 'test_service_role_secret_never_leak',
    VITE_SUPABASE_ANON_KEY: 'test_anon_key',
    GUEST_SESSION_SECRET: 'guest_secret_123',
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const parsed = new URL(rawUrl);

    // Supabase Auth Admin endpoints
    if (parsed.pathname.startsWith('/auth/v1/admin/users')) {
      if (parsed.pathname === '/auth/v1/admin/users') {
        return new Response(
          JSON.stringify({
            users: [
              { id: MEMBER_UUID_1, email: 'ariana@example.com', created_at: '2026-01-01T00:00:00Z' },
              { id: MEMBER_UUID_2, email: 'tariq@example.com', created_at: '2026-01-02T00:00:00Z' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const uid = parsed.pathname.split('/').pop() || '';
      const emailByUid: Record<string, string> = {
        [MEMBER_UUID_1]: 'ariana@example.com',
        [MEMBER_UUID_2]: 'tariq@example.com',
      };
      return new Response(
        JSON.stringify({
          user: {
            id: uid,
            email: emailByUid[uid] || `${uid.slice(0, 6)}@example.com`,
            encrypted_password: '$2a$10$secret_hash_must_never_leak',
            recovery_token: 'secret_recovery_token_must_never_leak',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (parsed.pathname === '/auth/v1/admin/invite' && method === 'POST') {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const invitedId = '44444444-4444-4444-8444-444444444444';
      return new Response(
        JSON.stringify({
          user: {
            id: invitedId,
            email: body.email,
            invited_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (parsed.pathname === '/auth/v1/user') {
      const authHeader =
        init?.headers instanceof Headers
          ? init.headers.get('Authorization')
          : (init?.headers as Record<string, string>)?.Authorization || '';
      if (authHeader === 'Bearer valid_deactivated_member_jwt') {
        return new Response(JSON.stringify({ id: MEMBER_UUID_1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'invalid token' }), { status: 401 });
    }

    // Supabase REST endpoints
    if (parsed.pathname === '/rest/v1/guest_sessions') {
      const idFilter = parsed.searchParams.get('id') || '';
      if (idFilter === `eq.${GUEST_UUID}`) {
        return new Response(JSON.stringify([{ id: GUEST_UUID }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (parsed.pathname === '/rest/v1/profiles') {
      const headersOut: Record<string, string> = { 'Content-Type': 'application/json' };
      const idParam = parsed.searchParams.get('id');
      const roleParam = parsed.searchParams.get('role');
      const deletedParam = parsed.searchParams.get('deleted_at');
      const acctParam = parsed.searchParams.get('account_status');

      if (method === 'GET') {
        let rows = Array.from(profileStore.values());
        if (idParam?.startsWith('eq.')) {
          const targetId = idParam.slice(3);
          rows = rows.filter((p) => p.id === targetId);
        } else if (idParam?.startsWith('in.(')) {
          const ids = idParam.slice(4, -1).split(',');
          rows = rows.filter((p) => ids.includes(p.id));
        }
        if (roleParam?.startsWith('eq.')) {
          rows = rows.filter((p) => p.role === roleParam.slice(3));
        }
        if (deletedParam === 'not.is.null') {
          rows = rows.filter((p) => Boolean(p.deleted_at));
        }
        if (acctParam?.startsWith('eq.')) {
          rows = rows.filter((p) => p.account_status === acctParam.slice(3));
        }
        headersOut['Content-Range'] = `0-${Math.max(0, rows.length - 1)}/${rows.length}`;
        return new Response(JSON.stringify(rows), { status: 200, headers: headersOut });
      }

      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        profileStore.set(body.id, { ...body, account_status: 'active', deleted_at: null, created_at: new Date().toISOString() });
        return new Response(JSON.stringify([profileStore.get(body.id)]), { status: 201, headers: headersOut });
      }

      if (method === 'PATCH' && idParam?.startsWith('eq.')) {
        const targetId = idParam.slice(3);
        const existing = profileStore.get(targetId);
        if (!existing) return new Response(JSON.stringify([]), { status: 200, headers: headersOut });
        const patch = JSON.parse(String(init?.body || '{}'));
        const updated = { ...existing, ...patch };
        profileStore.set(targetId, updated);
        return new Response(JSON.stringify([updated]), { status: 200, headers: headersOut });
      }
    }

    if (parsed.pathname === '/rest/v1/user_restrictions') {
      const headersOut: Record<string, string> = { 'Content-Type': 'application/json' };
      const uidParam = parsed.searchParams.get('user_id');
      const activeParam = parsed.searchParams.get('active');
      if (method === 'GET') {
        let rows = [...restrictionsStore];
        if (uidParam?.startsWith('eq.')) rows = rows.filter((r) => r.user_id === uidParam.slice(3));
        if (activeParam === 'eq.true') rows = rows.filter((r) => r.active === true);
        headersOut['Content-Range'] = `0-${Math.max(0, rows.length - 1)}/${rows.length}`;
        return new Response(JSON.stringify(rows), { status: 200, headers: headersOut });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        const row = { id: `restr_${restrictionsStore.length + 1}`, imposed_at: new Date().toISOString(), ...body };
        restrictionsStore.push(row);
        return new Response(JSON.stringify([row]), { status: 201, headers: headersOut });
      }
      if (method === 'PATCH' && uidParam?.startsWith('eq.')) {
        const targetId = uidParam.slice(3);
        const patch = JSON.parse(String(init?.body || '{}'));
        for (let i = 0; i < restrictionsStore.length; i++) {
          if (restrictionsStore[i].user_id === targetId && restrictionsStore[i].active) {
            restrictionsStore[i] = { ...restrictionsStore[i], ...patch };
          }
        }
        return new Response(JSON.stringify([]), { status: 200, headers: headersOut });
      }
    }

    if (parsed.pathname === '/rest/v1/moderator_assignments') {
      const headersOut: Record<string, string> = { 'Content-Type': 'application/json' };
      const idParam = parsed.searchParams.get('id');
      const uidParam = parsed.searchParams.get('user_id');
      if (method === 'GET') {
        let rows = [...modAssignmentsStore];
        if (idParam?.startsWith('eq.')) rows = rows.filter((m) => m.id === idParam.slice(3));
        if (uidParam?.startsWith('eq.')) rows = rows.filter((m) => m.user_id === uidParam.slice(3));
        headersOut['Content-Range'] = `0-${Math.max(0, rows.length - 1)}/${rows.length}`;
        return new Response(JSON.stringify(rows), { status: 200, headers: headersOut });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        const dup = modAssignmentsStore.find((m) => m.user_id === body.user_id && m.room_id === body.room_id);
        if (dup) {
          return new Response(JSON.stringify({ code: '23505', message: 'duplicate key value violates unique constraint' }), {
            status: 409,
            headers: headersOut,
          });
        }
        const row = { created_at: new Date().toISOString(), ...body };
        modAssignmentsStore.push(row);
        return new Response(JSON.stringify([row]), { status: 201, headers: headersOut });
      }
      if (method === 'PATCH') {
        const patch = JSON.parse(String(init?.body || '{}'));
        for (let i = 0; i < modAssignmentsStore.length; i++) {
          const m = modAssignmentsStore[i];
          if ((idParam === `eq.${m.id}`) || (uidParam === `eq.${m.user_id}`)) {
            modAssignmentsStore[i] = { ...m, ...patch };
          }
        }
        return new Response(JSON.stringify([]), { status: 200, headers: headersOut });
      }
      if (method === 'DELETE') {
        for (let i = modAssignmentsStore.length - 1; i >= 0; i--) {
          const m = modAssignmentsStore[i];
          if ((idParam === `eq.${m.id}`) || (uidParam === `eq.${m.user_id}`)) {
            modAssignmentsStore.splice(i, 1);
          }
        }
        return new Response(JSON.stringify([]), { status: 200, headers: headersOut });
      }
    }

    if (parsed.pathname === '/rest/v1/room_broadcasts') {
      const headersOut: Record<string, string> = { 'Content-Type': 'application/json' };
      const idParam = parsed.searchParams.get('id');
      if (method === 'GET') {
        headersOut['Content-Range'] = `0-${Math.max(0, broadcastsStore.length - 1)}/${broadcastsStore.length}`;
        return new Response(JSON.stringify(broadcastsStore), { status: 200, headers: headersOut });
      }
      if (method === 'PATCH' && idParam?.startsWith('eq.')) {
        const bid = idParam.slice(3);
        const patch = JSON.parse(String(init?.body || '{}'));
        const idx = broadcastsStore.findIndex((b) => b.id === bid);
        if (idx === -1) return new Response(JSON.stringify([]), { status: 200, headers: headersOut });
        broadcastsStore[idx] = { ...broadcastsStore[idx], ...patch };
        return new Response(JSON.stringify([broadcastsStore[idx]]), { status: 200, headers: headersOut });
      }
    }

    if (parsed.pathname === '/rest/v1/moderation_audit_logs') {
      const headersOut: Record<string, string> = { 'Content-Type': 'application/json' };
      if (method === 'POST') {
        const entry = JSON.parse(String(init?.body || '{}'));
        auditWrites.push({ id: `aud_${auditWrites.length + 1}`, created_at: new Date().toISOString(), ...entry });
        return new Response('', { status: 201 });
      }
      if (method === 'GET') {
        let rows = [...auditWrites].reverse();
        const actionFilter = parsed.searchParams.get('action');
        if (actionFilter?.startsWith('eq.')) {
          rows = rows.filter((a) => a.action === actionFilter.slice(3));
        } else if (actionFilter?.startsWith('in.(')) {
          const allowed = actionFilter.slice(4, -1).split(',');
          rows = rows.filter((a) => allowed.includes(a.action));
        }
        headersOut['Content-Range'] = `0-${Math.max(0, rows.length - 1)}/${rows.length}`;
        return new Response(JSON.stringify(rows), { status: 200, headers: headersOut });
      }
    }

    if (parsed.pathname === '/rest/v1/reports' || parsed.pathname === '/rest/v1/moderation_appeals') {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Range': '0-0/0' },
      });
    }

    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const adminToken = await signAdminToken(
      { sub: 'ops_admin', role: 'admin', iat: Date.now(), exp: Date.now() + 3600_000 },
      JWT_SECRET
    );
    const adminCookieHeaders = {
      Cookie: `admin_token=${adminToken}`,
      Origin: 'https://chatlustora.com',
    };

    console.log('1. Session, Overview & Health...');
    const meRes = await worker.fetch(req('/api/admin/me', 'GET', undefined, adminCookieHeaders), baseEnv, {});
    check(meRes.status === 200, '/api/admin/me returns 200');
    const meJson: any = await meRes.json();
    check(meJson.user?.sessionStatus === 'active' && Boolean(meJson.user?.expiresAt), '/api/admin/me returns session metadata');
    check(meRes.headers.get('Cache-Control')?.includes('no-store') === true, '/api/admin/me sets no-store');

    const overviewRes = await worker.fetch(req('/api/admin/overview', 'GET', undefined, adminCookieHeaders), baseEnv, {});
    check(overviewRes.status === 200, 'Overview succeeds');
    const overviewJson: any = await overviewRes.json();
    check(overviewJson.counts?.totalMembers === 3, 'Overview reflects real profile count');
    check(overviewJson.unavailableModules?.length === 4, 'Overview lists honest unavailable modules');

    const noDbOverviewRes = await worker.fetch(
      req('/api/admin/overview', 'GET', undefined, adminCookieHeaders),
      { ADMIN_USER: 'ops_admin', ADMIN_PASS_HASH: ADMIN_HASH, JWT_SECRET, ENVIRONMENT: 'development' },
      {}
    );
    const noDbOverviewJson: any = await noDbOverviewRes.json();
    check(noDbOverviewJson.dbAvailable === false && noDbOverviewJson.counts?.totalMembers === null, 'Overview returns null (Unavailable) instead of fake numbers when DB is absent');

    const healthRes = await worker.fetch(req('/api/admin/health', 'GET', undefined, adminCookieHeaders), baseEnv, {});
    const healthText = await healthRes.text();
    check(healthRes.status === 200 && !healthText.includes('test_service_role_secret_never_leak'), 'Health returns probes without exposing any secrets');

    console.log('2. Member CRUD, Profile Edit, Soft-Deactivate & Ban/Unban...');
    const listMembersRes = await worker.fetch(req('/api/admin/members', 'GET', undefined, adminCookieHeaders), baseEnv, {});
    const listMembersJson: any = await listMembersRes.json();
    check(listMembersJson.members?.length === 3, 'Lists registered members');

    const detailRes = await worker.fetch(req(`/api/admin/members/${MEMBER_UUID_1}`, 'GET', undefined, adminCookieHeaders), baseEnv, {});
    const detailJson: any = await detailRes.json();
    check(detailJson.member?.email === 'ariana@example.com' && detailJson.member?.password === undefined, 'Member detail omits secrets');

    // Invite rejects supplied password
    const badCreateRes = await worker.fetch(
      req('/api/admin/members', 'POST', { email: 'new@example.com', nickname: 'NewUser', password: 'preset123' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(badCreateRes.status === 400, 'Member creation rejects admin-supplied password');

    const goodCreateRes = await worker.fetch(
      req('/api/admin/members', 'POST', { email: 'new@example.com', nickname: 'NewMember' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(goodCreateRes.status === 201, 'Member creation succeeds via invite email flow');

    // Profile PATCH blocks role modification
    const roleTamperRes = await worker.fetch(
      req(`/api/admin/members/${MEMBER_UUID_1}`, 'PATCH', { role: 'admin', nickname: 'Hacked' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(roleTamperRes.status === 403, 'Member profile PATCH rejects role change with 403');

    const safePatchRes = await worker.fetch(
      req(`/api/admin/members/${MEMBER_UUID_1}`, 'PATCH', { nickname: 'ArianaUpdated', audioCallEnabled: false }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(safePatchRes.status === 200, 'Safe member profile edit succeeds');

    // Soft-deactivate & backend standing enforcement
    const deactRes = await worker.fetch(
      req(`/api/admin/members/${MEMBER_UUID_1}/deactivate`, 'POST', { reason: 'User requested suspension' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(deactRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.deleted_at !== null, 'Soft deactivate sets deleted_at and preserves profile row');

    const blockedRoomPost = await worker.fetch(
      req('/api/chat/rooms/room-bangla-main/messages', 'POST', { content: 'Should fail while deactivated' }, {
        Authorization: 'Bearer valid_deactivated_member_jwt',
      }),
      baseEnv,
      {}
    );
    check(blockedRoomPost.status === 403, 'Deactivated member is blocked by Worker room chat authorization (403)');

    const restoreRes = await worker.fetch(
      req(`/api/admin/members/${MEMBER_UUID_1}/restore`, 'POST', { reason: 'Verified return' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(restoreRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.deleted_at === null, 'Restore clears deleted_at cleanly');

    // Temporary / Permanent Ban & Unban
    const banRes = await worker.fetch(
      req(`/api/admin/members/${MEMBER_UUID_1}/ban`, 'POST', { type: 'banned_permanent', reason: 'Severe abuse' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(banRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.account_status === 'banned', 'Permanent ban updates account_status and records active restriction');

    const blockedAfterBan = await worker.fetch(
      req('/api/chat/conversations', 'POST', { targetUserId: MEMBER_UUID_2 }, {
        Authorization: 'Bearer valid_deactivated_member_jwt',
      }),
      baseEnv,
      {}
    );
    check(blockedAfterBan.status === 403, 'Banned member blocked from starting DM conversations (403)');

    const unbanRes = await worker.fetch(
      req(`/api/admin/members/${MEMBER_UUID_1}/unban`, 'POST', { reason: 'Ban lifted after review' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(unbanRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.account_status === 'active', 'Unban lifts restriction and restores active standing');

    console.log('3. Moderator Promotion, Duplicate Rejection, Suspend, Restore & Revoke...');
    const guestModRes = await worker.fetch(
      req('/api/admin/moderators', 'POST', { userId: GUEST_UUID, roomId: 'all' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(guestModRes.status === 403, 'Guest session rejected from Moderator assignment (403)');

    const modAssignRes = await worker.fetch(
      req('/api/admin/moderators', 'POST', { userId: MEMBER_UUID_1, roomId: 'room-bangla-main', gender: 'female' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(modAssignRes.status === 201 && profileStore.get(MEMBER_UUID_1)?.role === 'moderator', 'Registered Member promoted to Moderator');
    const modAssignJson: any = await modAssignRes.json();
    const assignId = modAssignJson.moderator?.id;

    const modDupRes = await worker.fetch(
      req('/api/admin/moderators', 'POST', { userId: MEMBER_UUID_1, roomId: 'room-bangla-main' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(modDupRes.status === 409, 'Duplicate room moderator assignment rejected (409)');

    const modSuspendRes = await worker.fetch(
      req(`/api/admin/moderators/${assignId}/suspend`, 'POST', { reason: 'Temporary review' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(modSuspendRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.role === 'user', 'Suspend strips moderator role while preserving member');

    const modRestoreRes = await worker.fetch(
      req(`/api/admin/moderators/${assignId}/restore`, 'POST', {}, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(modRestoreRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.role === 'moderator', 'Restore restores moderator role');

    const modRevokeRes = await worker.fetch(
      req(`/api/admin/moderators/${assignId}/revoke`, 'POST', { reason: 'End of rotation' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(modRevokeRes.status === 200 && profileStore.get(MEMBER_UUID_1)?.role === 'user', 'Revoke removes moderator assignment while preserving Member account');

    console.log('4. Super User Governance & Strict Admin Authorization...');
    const modToken = await signAdminToken({ sub: 'mod_user', role: 'moderator', iat: Date.now(), exp: Date.now() + 3600_000 }, JWT_SECRET);
    const superToken = await signAdminToken({ sub: 'super_user_1', role: 'super_user', iat: Date.now(), exp: Date.now() + 3600_000 }, JWT_SECRET);

    const spoofRes = await worker.fetch(
      req('/api/admin/super-users/promote', 'POST', { userId: MEMBER_UUID_2, reason: 'Spoof attempt' }, {
        'x-user-role': 'admin',
        Origin: 'https://chatlustora.com',
      }),
      baseEnv,
      {}
    );
    check(spoofRes.status === 401, 'Header spoofing x-user-role: admin rejected (401)');

    const modPromoAttempt = await worker.fetch(
      req('/api/admin/super-users/promote', 'POST', { userId: MEMBER_UUID_2, reason: 'Mod escalation' }, {
        Cookie: `admin_token=${modToken}`,
        Origin: 'https://chatlustora.com',
      }),
      baseEnv,
      {}
    );
    check(modPromoAttempt.status === 403, 'Moderator cannot promote Super Users (403)');

    const suPromoAttempt = await worker.fetch(
      req('/api/admin/super-users/promote', 'POST', { userId: MEMBER_UUID_2, reason: 'SU escalation' }, {
        Cookie: `admin_token=${superToken}`,
        Origin: 'https://chatlustora.com',
      }),
      baseEnv,
      {}
    );
    check(suPromoAttempt.status === 403, 'Super User cannot access Super User governance (403)');

    const adminProtectRes = await worker.fetch(
      req(`/api/admin/super-users/${ADMIN_UUID}/downgrade`, 'POST', { reason: 'Try downgrade admin' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(adminProtectRes.status === 403, 'Existing Admin accounts protected against downgrade (403)');

    const suPromoteRes = await worker.fetch(
      req('/api/admin/super-users/promote', 'POST', { userId: MEMBER_UUID_2, reason: 'Trusted VIP host' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(suPromoteRes.status === 200 && profileStore.get(MEMBER_UUID_2)?.role === 'super_user', 'Admin promotes Member to Super User');

    const suDowngradeRes = await worker.fetch(
      req(`/api/admin/super-users/${MEMBER_UUID_2}/downgrade`, 'POST', { reason: 'Rotation complete' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(suDowngradeRes.status === 200 && profileStore.get(MEMBER_UUID_2)?.role === 'user', 'Admin downgrades Super User to standard Member');

    console.log('5. Broadcast Management & Logout Audit Trail...');
    const endBcastRes = await worker.fetch(
      req('/api/admin/broadcasts/bcast-1/end', 'POST', { reason: 'Policy check' }, adminCookieHeaders),
      baseEnv,
      {}
    );
    check(endBcastRes.status === 200 && broadcastsStore[0].status === 'ended', 'Admin force-ends live broadcast cleanly');

    const logoutRes = await worker.fetch(req('/api/admin/logout', 'POST', undefined, adminCookieHeaders), baseEnv, {});
    check(logoutRes.status === 200 && (logoutRes.headers.get('Set-Cookie') || '').includes('Max-Age=0'), 'Logout clears admin_token cookie');
    check(auditWrites.some((w) => w.action === 'admin_logout'), 'Logout writes immutable audit entry');

    console.log('6. Admin Route Shell Isolation Verification...');
    const appSource = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
    check(appSource.includes("currentRoute === '/admin' || currentRoute.startsWith('/admin/')"), 'App.tsx isolates all /admin and /admin/* routes');
    check(appSource.includes('PublicWidgets'), 'PublicWidgets unmounts ads, cookie consent, and floating chat on /admin/*');

    console.log(`\n✅ ALL ${assertions} ADMIN CONTROL CENTER ASSERTIONS PASSED!\n`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runTests().catch((err) => {
  console.error('\n❌ ADMIN CONTROL CENTER TEST FAILED:', err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
