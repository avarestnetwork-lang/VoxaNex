import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import worker, { signAdminToken, verifyAdminToken } from '../src/worker';
import { adminAuthMiddleware } from '../src/server/adminAuthMiddleware';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runPhase1AdminSecurityTests() {
  console.log('\n================================================================');
  console.log('  PHASE 1 ADMIN BUILD, SECURITY & AUTHORIZATION REGRESSION SUITE');
  console.log('================================================================\n');

  let assertions = 0;
  const check = (condition: boolean, message: string) => {
    assertions++;
    assert(condition, message);
  };

  const TEST_USER = 'ops_admin_phase1';
  const TEST_PASS = 'Phase1!StrongAdminSecret#2026';
  const TEST_HASH = bcrypt.hashSync(TEST_PASS, 10);
  const TEST_SECRET = 'phase1_worker_jwt_secret_minimum_32_characters_9876543210';

  const SUPABASE_URL = 'https://mock-admin-supabase.supabase.co';
  const SUPABASE_SERVICE_ROLE_KEY =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig';

  const originalFetch = globalThis.fetch;
  let backendProxyHits = 0;

  // Mock Supabase REST & external BACKEND_URL
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (reqUrl.startsWith('https://backend.untrusted.internal')) {
      backendProxyHits++;
      return new Response(JSON.stringify({ leakedProxy: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (reqUrl.startsWith(`${SUPABASE_URL}/rest/v1/reports`)) {
      if (init?.method === 'PATCH') {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify([
          {
            id: 'rep-1',
            target_type: 'user',
            reported_user_id: 'usr-1',
            reported_target_text: 'Spammer',
            category: 'spam',
            details: 'Flooding room',
            status: 'received',
            created_at: new Date().toISOString(),
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (reqUrl.startsWith(`${SUPABASE_URL}/rest/v1/user_restrictions`)) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (reqUrl.startsWith(`${SUPABASE_URL}/rest/v1/moderation_appeals`)) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (reqUrl.startsWith(`${SUPABASE_URL}/rest/v1/moderation_audit_logs`)) {
      if (init?.method === 'POST') {
        return new Response(null, { status: 201 });
      }
      return new Response(
        JSON.stringify([
          {
            id: 'aud-1',
            actor_id: TEST_USER,
            actor_nickname: TEST_USER,
            actor_role: 'admin',
            action: 'resolve_report',
            target_type: 'report',
            target_id: 'rep-1',
            details: {},
            created_at: new Date().toISOString(),
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (reqUrl.startsWith(`${SUPABASE_URL}/rest/v1/media_uploads`)) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response(JSON.stringify({ error: 'Unexpected fetch target in test: ' + reqUrl }), { status: 500 });
  }) as typeof fetch;

  try {
    const baseEnv = {
      ADMIN_USER: TEST_USER,
      ADMIN_PASS_HASH: TEST_HASH,
      JWT_SECRET: TEST_SECRET,
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY,
      BACKEND_URL: 'https://backend.untrusted.internal',
    };

    const req = (
      path: string,
      method = 'GET',
      body: unknown = null,
      headers: Record<string, string> = {}
    ) =>
      new Request(`https://chatlustora.com${path}`, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : null,
      });

    // -------------------------------------------------------------------------
    // 1-6. Admin Login Edge Cases, Whitespace Secrets, Empty Inputs
    // -------------------------------------------------------------------------
    console.log('1. Testing /api/admin/login credentials, whitespace secrets, empty inputs...');
    {
      const emptyUserRes = await worker.fetch(
        req('/api/admin/login', 'POST', { username: '   ', password: TEST_PASS }),
        baseEnv,
        {}
      );
      check(emptyUserRes.status === 400, 'Empty/whitespace username rejected with 400');

      const emptyPassRes = await worker.fetch(
        req('/api/admin/login', 'POST', { username: TEST_USER, password: '' }),
        baseEnv,
        {}
      );
      check(emptyPassRes.status === 400, 'Empty password rejected with 400');

      const whitespaceSecretRes = await worker.fetch(
        req('/api/admin/login', 'POST', { username: TEST_USER, password: TEST_PASS }),
        { ...baseEnv, JWT_SECRET: '                                        ' },
        {}
      );
      check(whitespaceSecretRes.status === 503, 'Whitespace-only 40-space JWT_SECRET rejected with 503');

      const wrongMethodRes = await worker.fetch(req('/api/admin/login', 'GET'), baseEnv, {});
      check(wrongMethodRes.status === 405, 'GET /api/admin/login returns 405');

      const wrongUserRes = await worker.fetch(
        req('/api/admin/login', 'POST', { username: 'bad_user', password: TEST_PASS }, { 'CF-Connecting-IP': '10.0.0.1' }),
        baseEnv,
        {}
      );
      check(wrongUserRes.status === 401, 'Wrong username returns 401');

      const wrongPassRes = await worker.fetch(
        req('/api/admin/login', 'POST', { username: TEST_USER, password: 'wrong' }, { 'CF-Connecting-IP': '10.0.0.2' }),
        baseEnv,
        {}
      );
      check(wrongPassRes.status === 401, 'Wrong password returns 401');

      const okLogin = await worker.fetch(
        req('/api/admin/login', 'POST', { username: TEST_USER, password: TEST_PASS }, { Origin: 'https://chatlustora.com', 'CF-Connecting-IP': '10.0.0.3' }),
        baseEnv,
        {}
      );
      check(okLogin.status === 200, 'Valid admin login with trusted Origin succeeds (200)');
      check(okLogin.headers.get('Cache-Control') === 'private, no-store', 'Login emits Cache-Control: private, no-store');
      const setCookie = okLogin.headers.get('Set-Cookie') || '';
      check(
        setCookie.includes('HttpOnly') &&
          setCookie.includes('Secure') &&
          setCookie.includes('SameSite=Strict') &&
          setCookie.includes('Max-Age=28800'),
        'Admin cookie enforces HttpOnly, Secure, SameSite=Strict, Max-Age=28800'
      );

      const adminToken = setCookie.split(';')[0].slice('admin_token='.length);
      const verified = await verifyAdminToken(adminToken, TEST_SECRET);
      check(verified.valid && verified.payload?.sub === TEST_USER, 'Issued admin token verifies cleanly');

      // Cookie parsing with '=' inside value (base64 padding / multiple cookies)
      const meMultiCookie = await worker.fetch(
        req('/api/admin/me', 'GET', null, {
          Cookie: `foo=bar=baz; admin_token=${adminToken}; theme=dark`,
        }),
        baseEnv,
        {}
      );
      check(meMultiCookie.status === 200, '/api/admin/me parses multiple cookies accurately');
      check(meMultiCookie.headers.get('Cache-Control') === 'private, no-store', '/api/admin/me emits private, no-store');
    }

    // -------------------------------------------------------------------------
    // 7. Unauthenticated & Header-Spoofed /api/admin/* Access (Including BACKEND_URL)
    // -------------------------------------------------------------------------
    console.log('2. Testing fail-closed authorization across all /api/admin/* routes & BACKEND_URL...');
    {
      const adminRoutes: Array<{ path: string; method: string; body?: unknown }> = [
        { path: '/api/admin', method: 'GET' },
        { path: '/api/admin/reports', method: 'GET' },
        { path: '/api/admin//reports/', method: 'GET' },
        { path: '/api/admin/reports/rep-1', method: 'PATCH', body: { status: 'resolved' } },
        { path: '/api/admin/reports/rep-1/status', method: 'POST', body: { status: 'resolved' } },
        { path: '/api/admin/restrictions', method: 'GET' },
        { path: '/api/admin/restrictions', method: 'POST', body: { userId: 'u1', type: 'warning', reason: 'test' } },
        { path: '/api/admin/restrictions/u1/lift', method: 'POST', body: { reason: 'ok' } },
        { path: '/api/admin/appeals', method: 'GET' },
        { path: '/api/admin/appeals/app-1/review', method: 'POST', body: { status: 'accepted' } },
        { path: '/api/admin/audit-logs', method: 'GET' },
        { path: '/api/admin/settings', method: 'GET' },
        { path: '/api/admin/settings', method: 'POST', body: { featureFlags: { randomMatchingEnabled: false } } },
        { path: '/api/admin/metrics', method: 'GET' },
        { path: '/api/admin/media', method: 'GET' },
        { path: '/api/admin/media/med-1', method: 'DELETE' },
        { path: '/api/admin/rooms', method: 'GET' },
        { path: '/api/admin/rooms/room-1', method: 'DELETE' },
        { path: '/api/admin/moderators', method: 'GET' },
        { path: '/api/admin/moderators', method: 'POST', body: { roomId: 'r1', userId: 'u1', username: 'm' } },
        { path: '/api/admin/age-assurance/config', method: 'GET' },
        { path: '/api/admin/age-assurance/revoke', method: 'POST', body: { userId: 'u1' } },
        { path: '/api/admin/nonexistent-secret-endpoint', method: 'GET' },
      ];

      for (const route of adminRoutes) {
        const res = await worker.fetch(
          req(route.path, route.method, route.body || null, {
            'x-user-role': 'admin',
            'x-user-id': 'spoofed_admin',
          }),
          baseEnv,
          {}
        );
        check(
          res.status === 401,
          `Unauthenticated spoofed ${route.method} ${route.path} rejected with 401 (got ${res.status})`
        );
      }

      check(backendProxyHits === 0, 'BACKEND_URL was NEVER reached by unauthenticated /api/admin/* requests');
    }

    // -------------------------------------------------------------------------
    // 8. Moderator Role Rejection on Admin-Only Endpoints (403 on admin routes, 401 on /me)
    // -------------------------------------------------------------------------
    console.log('3. Testing moderator credential rejection on Admin-only endpoints...');
    {
      // Construct a valid HMAC token with role: 'moderator' using signAdminToken helper
      const modWorkerToken = await signAdminToken(
        {
          sub: 'mod_staff_user',
          role: 'moderator',
          iat: Date.now(),
          exp: Date.now() + 3600_000,
        },
        TEST_SECRET
      );

      const meRes = await worker.fetch(
        req('/api/admin/me', 'GET', null, { Cookie: `admin_token=${modWorkerToken}` }),
        baseEnv,
        {}
      );
      check(meRes.status === 401, 'Moderator token rejected on /api/admin/me (401)');

      const modReportsRes = await worker.fetch(
        req('/api/admin/reports', 'GET', null, {
          Cookie: `admin_token=${modWorkerToken}`,
          'x-user-role': 'admin',
        }),
        baseEnv,
        {}
      );
      check(
        modReportsRes.status === 403,
        `Moderator token rejected on /api/admin/reports even with x-user-role: admin (403, got ${modReportsRes.status})`
      );

      const modSettingsRes = await worker.fetch(
        req('/api/admin/settings', 'POST', { featureFlags: { guestAccessEnabled: false } }, {
          Cookie: `admin_token=${modWorkerToken}`,
        }),
        baseEnv,
        {}
      );
      check(modSettingsRes.status === 403, 'Moderator token rejected on POST /api/admin/settings (403)');

      // Forged Express/Supabase Bearer JWT rejected on Worker admin routes
      const expressStyleJwt = jwt.sign({ role: 'admin', username: 'forged' }, TEST_SECRET, {
        algorithm: 'HS256',
        issuer: 'chatlustora-auth',
        audience: 'chatlustora-admin',
      });
      const bearerRes = await worker.fetch(
        req('/api/admin/reports', 'GET', null, { Authorization: `Bearer ${expressStyleJwt}` }),
        baseEnv,
        {}
      );
      check(bearerRes.status === 401, 'Non-Worker Bearer JWT rejected on Worker admin route (401)');
    }

    // -------------------------------------------------------------------------
    // 9. CSRF Protections (Worker + Express adminAuthMiddleware)
    // -------------------------------------------------------------------------
    console.log('4. Testing CSRF protection across Worker & Express adminAuthMiddleware...');
    {
      const loginRes = await worker.fetch(
        req('/api/admin/login', 'POST', { username: TEST_USER, password: TEST_PASS }, { 'CF-Connecting-IP': '10.0.0.9' }),
        baseEnv,
        {}
      );
      const adminToken = (loginRes.headers.get('Set-Cookie') || '').split(';')[0].slice('admin_token='.length);

      // Worker CSRF tests on login, logout, and authenticated mutation
      const crossOriginLogin = await worker.fetch(
        req('/api/admin/login', 'POST', { username: TEST_USER, password: TEST_PASS }, { Origin: 'https://evil.example' }),
        baseEnv,
        {}
      );
      check(crossOriginLogin.status === 403, 'Worker rejects cross-origin POST /api/admin/login (403)');

      const nullOriginMutation = await worker.fetch(
        req(
          '/api/admin/settings',
          'POST',
          { featureFlags: { guestAccessEnabled: false } },
          { Cookie: `admin_token=${adminToken}`, Origin: 'null' }
        ),
        baseEnv,
        {}
      );
      check(nullOriginMutation.status === 403, 'Worker rejects Origin: null on admin mutation (403)');

      const badRefererLogout = await worker.fetch(
        req('/api/admin/logout', 'POST', null, {
          Cookie: `admin_token=${adminToken}`,
          Referer: 'https://evil.example/csrf.html',
        }),
        baseEnv,
        {}
      );
      check(badRefererLogout.status === 403, 'Worker rejects untrusted Referer on POST /api/admin/logout (403)');

      const secFetchCrossSite = await worker.fetch(
        req(
          '/api/admin/settings',
          'POST',
          { featureFlags: { guestAccessEnabled: false } },
          { Cookie: `admin_token=${adminToken}`, 'Sec-Fetch-Site': 'cross-site' }
        ),
        baseEnv,
        {}
      );
      check(secFetchCrossSite.status === 403, 'Worker rejects Sec-Fetch-Site: cross-site on admin mutation (403)');

      // Authorized same-origin admin CRUD passes & resolves natively via Supabase REST
      const validReportsRes = await worker.fetch(
        req('/api/admin/reports', 'GET', null, { Cookie: `admin_token=${adminToken}` }),
        baseEnv,
        {}
      );
      check(validReportsRes.status === 200, 'Authenticated admin GET /api/admin/reports succeeds (200)');
      const validReportsJson = (await validReportsRes.json()) as any;
      check(Array.isArray(validReportsJson.reports) && validReportsJson.reports.length === 1, 'Reports returned accurately');

      const validAuditRes = await worker.fetch(
        req('/api/admin/audit-logs', 'GET', null, { Cookie: `admin_token=${adminToken}` }),
        baseEnv,
        {}
      );
      check(validAuditRes.status === 200, 'Authenticated admin GET /api/admin/audit-logs succeeds (200)');
      const validAuditJson = (await validAuditRes.json()) as any;
      check(
        Array.isArray(validAuditJson.auditLogs) && validAuditJson.auditLogs.length === 1 && Array.isArray(validAuditJson.logs),
        'Audit logs response provides compatible auditLogs and logs arrays'
      );

      const validSettingsRes = await worker.fetch(
        req(
          '/api/admin/settings',
          'POST',
          { featureFlags: { communityForumEnabled: false } },
          { Cookie: `admin_token=${adminToken}`, Origin: 'https://chatlustora.com' }
        ),
        baseEnv,
        {}
      );
      check(validSettingsRes.status === 200, 'Same-origin admin POST /api/admin/settings succeeds (200)');

      const modInvalidUuidRes = await worker.fetch(
        req(
          '/api/admin/moderators',
          'POST',
          { roomId: 'room-bangla', userId: 'u1', username: 'mod1' },
          { Cookie: `admin_token=${adminToken}`, Origin: 'https://chatlustora.com' }
        ),
        baseEnv,
        {}
      );
      check(
        modInvalidUuidRes.status === 400,
        'Moderator creation requires valid registered member UUID (400 on non-UUID)'
      );

      // Verify super_user signed token cannot access /api/admin/overview or /api/admin/super-users
      const superUserToken = await signAdminToken(
        { sub: 'super1', role: 'super_user', iat: Date.now(), exp: Date.now() + 3600_000 },
        TEST_SECRET
      );
      const superUserAdminRes = await worker.fetch(
        req('/api/admin/super-users', 'GET', null, { Cookie: `admin_token=${superUserToken}` }),
        baseEnv,
        {}
      );
      check(
        superUserAdminRes.status === 403,
        'Super User role cannot enter Admin governance console (403)'
      );

      // Verify immutable audit logs reject DELETE/POST/PATCH (405 Method Not Allowed)
      const auditDeleteRes = await worker.fetch(
        req('/api/admin/audit-logs/log-1', 'DELETE', null, {
          Cookie: `admin_token=${adminToken}`,
          Origin: 'https://chatlustora.com',
        }),
        baseEnv,
        {}
      );
      check(
        auditDeleteRes.status === 405,
        'Immutable audit logs reject DELETE mutation with 405 Method Not Allowed'
      );

      // Express adminAuthMiddleware CSRF Origin: null test
      process.env.JWT_SECRET = TEST_SECRET;
      const expressAdminJwt = jwt.sign({ role: 'admin', username: TEST_USER }, TEST_SECRET, {
        algorithm: 'HS256',
        issuer: 'chatlustora-auth',
        audience: 'chatlustora-admin',
      });
      let mwStatus = 200;
      let mwNext = false;
      const mwRes: any = {
        status(code: number) {
          mwStatus = code;
          return this;
        },
        json() {
          return this;
        },
      };
      adminAuthMiddleware('admin')(
        {
          method: 'POST',
          headers: {
            cookie: `admin_token=${expressAdminJwt}`,
            origin: 'null',
            host: 'chatlustora.com',
          },
        } as any,
        mwRes,
        () => {
          mwNext = true;
        }
      );
      check(!mwNext && mwStatus === 403, 'Express adminAuthMiddleware rejects Origin: null with 403');
    }

    // -------------------------------------------------------------------------
    // 10. Fail-Closed Missing DB in Production Admin Read
    // -------------------------------------------------------------------------
    console.log('5. Testing fail-closed DB absence in production vs dev mode...');
    {
      const prodNoDbEnv = {
        ADMIN_USER: TEST_USER,
        ADMIN_PASS_HASH: TEST_HASH,
        JWT_SECRET: TEST_SECRET,
      };
      const token = await signAdminToken(
        { sub: TEST_USER, role: 'admin', iat: Date.now(), exp: Date.now() + 3600_000 },
        TEST_SECRET
      );
      const noDbReports = await worker.fetch(
        req('/api/admin/reports', 'GET', null, { Cookie: `admin_token=${token}` }),
        prodNoDbEnv,
        {}
      );
      check(noDbReports.status === 503, 'Production admin reports fails closed (503) when Supabase service key missing');
    }

    console.log(`\n✅ ALL ${assertions} PHASE 1 ADMIN SECURITY ASSERTIONS PASSED!\n`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

runPhase1AdminSecurityTests().catch((err) => {
  console.error('\n❌ PHASE 1 ADMIN SECURITY TEST FAILED:', err.message);
  if (err.stack) console.error(err.stack);
  process.exit(1);
});
