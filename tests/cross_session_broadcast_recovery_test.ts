/**
 * ChatLustora — Cross-Session Broadcast Recovery Regression Test Suite
 *
 * Verifies:
 * 1. Cross-isolate durable broadcast registry (no workerRoomBroadcasts in-memory Map)
 * 2. Publisher SFU session start -> local capture/offer -> tracks/new -> ICE connected -> live heartbeat
 * 3. Viewer SFU subscribe -> remote pull -> SFU offer -> client answer -> renegotiate -> ontrack MediaStream
 * 4. Guest vs Registered authorization, self-subscribe block, and non-owner 403 guards
 * 5. 18+ Adult Room enforcement for both broadcasters and viewers
 * 6. Lease expiration (stale heartbeat reaping) and explicit owner end cleanup
 * 7. Viewer disconnect isolation (does not end broadcaster stream)
 * 8. Upstream SFU error handling, missing secrets (503), and missing DB schema fail-closed (503)
 * 9. Secret hygiene (CALLS_APP_ID / CALLS_APP_SECRET never exposed to client)
 */

import * as fs from 'fs';

// Minimal Node browser shims before importing app modules
const storageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};

let currentPath = '/';
(globalThis as any).window = {
  location: {
    origin: 'https://chatlustora.test',
    get pathname() {
      return currentPath;
    },
    set pathname(v: string) {
      currentPath = v;
    },
    get href() {
      return `https://chatlustora.test${currentPath}`;
    },
  },
  history: {
    pushState: () => {},
    replaceState: () => {},
  },
  scrollTo: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};

import worker from '../src/worker';
import { createGuestSession } from '../src/server/guestSessionManager';
import {
  broadcastService,
  buildLocalTrackDescriptors,
} from '../src/services/broadcastService';
import { setTestAuthTokenResolver } from '../src/services/messagingService';
import {
  reapExpiredBroadcasts,
  getBroadcastById,
} from '../src/lib/broadcastRegistry';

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

interface MockRoomBroadcastRow {
  id: string;
  room_id: string;
  broadcaster_id: string;
  broadcaster_nickname: string;
  broadcaster_avatar: string;
  sfu_session_id: string;
  status: 'connecting' | 'live' | 'reconnecting' | 'ended';
  published_tracks: any[];
  source_type: 'camera' | 'local_video';
  video_file_name: string | null;
  is_looping: boolean;
  viewer_count: number;
  started_at: string;
  last_heartbeat_at: string;
  expires_at: string;
  ended_at: string | null;
  ended_reason: string | null;
  created_at: string;
  updated_at: string;
}

const REGISTRY_ROWS: MockRoomBroadcastRow[] = [];
const GUEST_ROWS = new Map<string, any>();
const PROFILE_ROWS = new Map<string, { id: string; nickname: string; avatar: string; gender: string }>();

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const GUEST_SECRET = 'test_guest_session_secret_32bytes_hex_1234';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;
const MOCK_CALLS_APP_ID = 'cf_calls_app_secret_id_999';
const MOCK_CALLS_APP_SECRET = 'cf_calls_secret_token_do_not_leak_999';
const MOCK_SUPABASE_URL = 'https://mock-project.supabase.co';
const MOCK_SERVICE_KEY = 'mock_service_role_jwt_key';

PROFILE_ROWS.set(USER_A, { id: USER_A, nickname: 'BroadcasterAlice', avatar: '🦊', gender: 'female' });
PROFILE_ROWS.set(USER_B, { id: USER_B, nickname: 'ViewerBob', avatar: '🦁', gender: 'male' });

let simulateSchemaMissing = false;
let simulateSfuTrackErrorCode: string | null = null;
let sfuSessionCounter = 1;
const sfuCallsLog: Array<{ method: string; url: string; body?: any }> = [];

function createBaseEnv(overrides: Record<string, any> = {}) {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: GUEST_SECRET,
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: 'mock_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
    CALLS_APP_ID: MOCK_CALLS_APP_ID,
    CALLS_APP_SECRET: MOCK_CALLS_APP_SECRET,
    ...overrides,
  };
}

function matchEqParam(searchParams: URLSearchParams, key: string): string | null {
  const val = searchParams.get(key);
  if (!val || !val.startsWith('eq.')) return null;
  return val.slice(3);
}

// Intercept global fetch for Supabase REST + Cloudflare Calls SFU + Worker self-routing
const originalFetch = globalThis.fetch;
let activeWorkerEnv = createBaseEnv();

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  // 1. Browser-relative /api/* calls go directly through worker.fetch (independent invocation per request!)
  if (urlStr.startsWith('/api/')) {
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(req, activeWorkerEnv, {} as any);
  }

  // 2. Supabase Auth (/auth/v1/user)
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/auth/v1/user`)) {
    const authHeader =
      (init?.headers as Record<string, string>)?.Authorization ||
      (init?.headers as Record<string, string>)?.authorization ||
      '';
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (token.startsWith('ey')) {
      try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (payload?.sub) {
          return new Response(JSON.stringify({ id: payload.sub, email: `${payload.sub}@test.local` }), { status: 200 });
        }
      } catch {}
    }
    return new Response(JSON.stringify({ error: 'Invalid token' }), { status: 401 });
  }

  // 3. Supabase Guest Sessions Verification
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/guest_sessions`)) {
    const parsed = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      const row = {
        id: body.id,
        session_token_hash: body.session_token_hash,
        is_revoked: false,
        expires_at: body.expires_at,
        is_18_verified: Boolean(body.is_18_verified),
      };
      GUEST_ROWS.set(row.session_token_hash, row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    const tokenHash = matchEqParam(parsed.searchParams, 'session_token_hash');
    const row = tokenHash ? GUEST_ROWS.get(tokenHash) : null;
    return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
  }

  // 4. Supabase Profiles Lookup
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/profiles`)) {
    const parsed = new URL(urlStr);
    const id = matchEqParam(parsed.searchParams, 'id');
    const prof = id ? PROFILE_ROWS.get(id) : null;
    return new Response(JSON.stringify(prof ? [prof] : []), { status: 200 });
  }

  // 5. Supabase Durable room_broadcasts Registry
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcasts`)) {
    if (simulateSchemaMissing) {
      return new Response(
        JSON.stringify({
          code: 'PGRST205',
          message: "Could not find the table 'public.room_broadcasts' in the schema cache",
        }),
        { status: 404 }
      );
    }

    const parsed = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    const filterRows = (rows: MockRoomBroadcastRow[]) => {
      return rows.filter((row) => {
        const eqRoom = matchEqParam(parsed.searchParams, 'room_id');
        if (eqRoom !== null && row.room_id !== eqRoom) return false;

        const eqId = matchEqParam(parsed.searchParams, 'id');
        if (eqId !== null && row.id !== eqId) return false;

        const eqBroadcaster = matchEqParam(parsed.searchParams, 'broadcaster_id');
        if (eqBroadcaster !== null && row.broadcaster_id !== eqBroadcaster) return false;

        const eqStatus = matchEqParam(parsed.searchParams, 'status');
        if (eqStatus !== null && row.status !== eqStatus) return false;

        const inStatus = parsed.searchParams.get('status');
        if (inStatus && inStatus.startsWith('in.(') && inStatus.endsWith(')')) {
          const allowed = inStatus.slice(4, -1).split(',');
          if (!allowed.includes(row.status)) return false;
        }

        const gtExp = parsed.searchParams.get('expires_at');
        if (gtExp) {
          const rowExpMs = new Date(row.expires_at).getTime();
          if (gtExp.startsWith('gt.')) {
            const cmpMs = new Date(gtExp.slice(3)).getTime();
            if (!(rowExpMs > cmpMs)) return false;
          } else if (gtExp.startsWith('lte.')) {
            const cmpMs = new Date(gtExp.slice(4)).getTime();
            if (!(rowExpMs <= cmpMs)) return false;
          }
        }

        return true;
      });
    };

    if (method === 'GET') {
      const matched = filterRows(REGISTRY_ROWS).sort(
        (a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
      );
      return new Response(JSON.stringify(matched), { status: 200 });
    }

    if (method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}'));
      const newRow: MockRoomBroadcastRow = {
        ...body,
        ended_at: body.ended_at ?? null,
        ended_reason: body.ended_reason ?? null,
      };
      REGISTRY_ROWS.push(newRow);
      return new Response(JSON.stringify([newRow]), { status: 201 });
    }

    if (method === 'PATCH') {
      const patch = JSON.parse(String(init?.body || '{}'));
      const matched = filterRows(REGISTRY_ROWS);
      for (const row of matched) {
        Object.assign(row, patch);
      }
      return new Response(JSON.stringify(matched), { status: 200 });
    }
  }

  // 6. Cloudflare Realtime SFU (Calls API Mock)
  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const method = (init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    sfuCallsLog.push({ method, url: urlStr, body: parsedBody });

    if (urlStr.endsWith('/sessions/new') && method === 'POST') {
      const sid = `cf_sfu_sess_${sfuSessionCounter++}`;
      return new Response(JSON.stringify({ sessionId: sid }), { status: 201 });
    }

    if (urlStr.endsWith('/tracks/new') && method === 'POST') {
      if (simulateSfuTrackErrorCode) {
        return new Response(
          JSON.stringify({
            tracks: (parsedBody?.tracks || []).map((t: any) => ({
              ...t,
              errorCode: simulateSfuTrackErrorCode,
              errorDescription: 'Track not found on remote peer.',
            })),
          }),
          { status: 200 }
        );
      }

      const isPull = Array.isArray(parsedBody?.tracks) && parsedBody.tracks.some((t: any) => t.location === 'remote');
      if (isPull) {
        return new Response(
          JSON.stringify({
            requiresImmediateRenegotiation: true,
            sessionDescription: {
              type: 'offer',
              sdp: 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=sendonly\r\n',
            },
            tracks: parsedBody.tracks.map((t: any, i: number) => ({
              mid: String(i),
              trackName: t.trackName,
              sessionId: t.sessionId,
            })),
          }),
          { status: 200 }
        );
      }

      return new Response(
        JSON.stringify({
          requiresImmediateRenegotiation: false,
          sessionDescription: {
            type: 'answer',
            sdp: 'v=0\r\no=- 54321 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=recvonly\r\n',
          },
          tracks: (parsedBody?.tracks || []).map((t: any) => ({
            mid: t.mid,
            trackName: t.trackName,
          })),
        }),
        { status: 200 }
      );
    }

    if (urlStr.endsWith('/renegotiate') && method === 'PUT') {
      return new Response(
        JSON.stringify({
          sessionDescription: parsedBody?.sessionDescription,
        }),
        { status: 200 }
      );
    }
  }

  return originalFetch(input as any, init);
};

// Minimal WebRTC classes mocked for Node execution of publishStreamToSfu / subscribeViewerToSfu
class MockMediaStreamTrack {
  public id: string;
  public kind: 'audio' | 'video';
  public readyState: 'live' | 'ended' = 'live';
  constructor(kind: 'audio' | 'video', id?: string) {
    this.kind = kind;
    this.id = id || `${kind}_track_${Math.random().toString(36).slice(2, 7)}`;
  }
  stop() {
    this.readyState = 'ended';
  }
}

class MockMediaStream {
  private tracks: MockMediaStreamTrack[];
  constructor(tracks: MockMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }
  addTrack(t: MockMediaStreamTrack) {
    this.tracks.push(t);
  }
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
}

class MockRTCSessionDescription {
  public type: RTCSdpType;
  public sdp: string;
  constructor(init: RTCSessionDescriptionInit) {
    this.type = init.type;
    this.sdp = init.sdp || '';
  }
}

class MockRTCPeerConnection {
  public iceGatheringState: RTCIceGatheringState = 'complete';
  public connectionState: RTCPeerConnectionState = 'new';
  public iceConnectionState: RTCIceConnectionState = 'new';
  public localDescription: RTCSessionDescriptionInit | null = null;
  public remoteDescription: RTCSessionDescriptionInit | null = null;
  public ontrack: ((ev: any) => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public closed = false;
  private listeners = new Map<string, Set<() => void>>();
  private transceivers: any[] = [];

  addEventListener(type: string, cb: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }
  removeEventListener(type: string, cb: () => void) {
    this.listeners.get(type)?.delete(cb);
  }
  private emit(type: string) {
    if (type === 'connectionstatechange') this.onconnectionstatechange?.();
    if (type === 'iceconnectionstatechange') this.oniceconnectionstatechange?.();
    for (const cb of this.listeners.get(type) || []) cb();
  }

  addTransceiver(track: MockMediaStreamTrack) {
    const mid = String(this.transceivers.length);
    const t = { mid, sender: { track } };
    this.transceivers.push(t);
    return t;
  }
  addTrack(track: MockMediaStreamTrack) {
    return this.addTransceiver(track);
  }
  getTransceivers() {
    return this.transceivers;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'offer',
      sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\n',
    };
  }
  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'answer',
      sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\n',
    };
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc;
  }
  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteDescription = desc;
    // Simulate ICE/DTLS completing after SDP exchange
    setTimeout(() => {
      if (this.closed) return;
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this.emit('connectionstatechange');
      this.emit('iceconnectionstatechange');
      if (desc.type === 'offer' && this.ontrack) {
        const remoteVideo = new MockMediaStreamTrack('video', 'remote_vid_1');
        const remoteAudio = new MockMediaStreamTrack('audio', 'remote_aud_1');
        const stream = new MockMediaStream([remoteVideo, remoteAudio]);
        this.ontrack({ track: remoteVideo, streams: [stream] });
        this.ontrack({ track: remoteAudio, streams: [stream] });
      }
    }, 10);
  }
  close() {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

(globalThis as any).RTCPeerConnection = MockRTCPeerConnection;
(globalThis as any).RTCSessionDescription = MockRTCSessionDescription;
(globalThis as any).MediaStream = MockMediaStream;

async function runTests() {
  console.log('\n--- Starting ChatLustora Cross-Session Broadcast Recovery Tests ---\n');

  const userAJwt = createMockJwt(USER_A);
  const userBJwt = createMockJwt(USER_B);

  const gUnverifiedRes = createGuestSession({
    nickname: 'GuestYoung',
    avatar: '🐱',
    languagePref: 'en',
    gender: 'male',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.10',
  });
  const gAdultRes = createGuestSession({
    nickname: 'GuestAdult',
    avatar: '🦊',
    languagePref: 'en',
    gender: 'female',
    is18Verified: true,
    ageDeclarationAccepted: true,
    ipAddress: '127.0.0.11',
  });

  const guestUnverified = gUnverifiedRes.session!;
  const guestAdult = gAdultRes.session!;
  for (const gs of [guestUnverified, guestAdult]) {
    GUEST_ROWS.set(gs.tokenHash, {
      id: gs.id,
      session_token_hash: gs.tokenHash,
      is_revoked: false,
      expires_at: new Date(gs.expiresAt).toISOString(),
      is_18_verified: gs.is18Verified,
    });
  }

  // ---------------------------------------------------------------------------
  // TEST 1: Missing Worker SFU secrets return safe 503 unavailable state
  // ---------------------------------------------------------------------------
  {
    const noSfuEnv = createBaseEnv({ CALLS_APP_ID: '', CALLS_APP_SECRET: '' });
    const statusRes = await worker.fetch(new Request('https://chatlustora.test/api/broadcast/status'), noSfuEnv, {} as any);
    const statusBody: any = await statusRes.json();
    assert(
      statusRes.status === 200 && statusBody.sfuConfigured === false && statusBody.missingBindings.includes('CALLS_APP_ID'),
      '1. /api/broadcast/status reports missing CALLS_APP_ID/CALLS_APP_SECRET safely'
    );

    const startRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAJwt}` },
        body: JSON.stringify({ roomId: 'room-bangla', sourceType: 'camera' }),
      }),
      noSfuEnv,
      {} as any
    );
    const startBody: any = await startRes.json();
    assert(
      startRes.status === 503 && startBody.unavailable === true,
      '1b. /api/broadcast/start fails closed with HTTP 503 when SFU credentials missing'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 2: Missing public.room_broadcasts table fails closed (never Map fallback)
  // ---------------------------------------------------------------------------
  {
    simulateSchemaMissing = true;
    const res = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        headers: { Authorization: `Bearer ${userBJwt}` },
      }),
      activeWorkerEnv,
      {} as any
    );
    const data: any = await res.json();
    simulateSchemaMissing = false;
    assert(
      res.status === 503 && data.code === 'BROADCAST_REGISTRY_SCHEMA_MISSING',
      '2. Missing public.room_broadcasts table fails closed with HTTP 503 diagnostic instead of Map fallback'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 3: Guest cannot start broadcast (403); Unauthenticated gets 401
  // ---------------------------------------------------------------------------
  {
    const guestStart = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestAdult.token}` },
        body: JSON.stringify({ roomId: 'room-bangla' }),
      }),
      activeWorkerEnv,
      {} as any
    );
    assert(guestStart.status === 403, '3a. Guest attempting /api/broadcast/start is rejected with HTTP 403');

    const unauthRoom = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla'),
      activeWorkerEnv,
      {} as any
    );
    assert(unauthRoom.status === 401, '3b. Unauthenticated caller reading room broadcasts gets HTTP 401');
  }

  // ---------------------------------------------------------------------------
  // TEST 4: Broadcaster SFU Start -> Publish Tracks -> No premature LIVE -> Cross-Session Discovery
  // ---------------------------------------------------------------------------
  let liveBroadcast: any = null;
  let publisherPc: any = null;
  {
    setTestAuthTokenResolver(async () => userAJwt);

    // Step 4a: Start broadcast -> creates connecting row (NOT visible to viewers yet!)
    const startRes = await broadcastService.startBroadcast('bangla', {
      sourceType: 'local_video',
      videoFileName: '../../clips/my_demo_video.mp4',
    });
    assert(
      Boolean(startRes.success && startRes.broadcast && startRes.broadcast.status === 'connecting' && startRes.broadcast.roomId === 'room-bangla'),
      '4a. /start creates durable broadcast in connecting state and canonicalizes room slug to room-bangla'
    );
    assert(
      startRes.broadcast?.videoFileName === 'my_demo_video.mp4',
      '4b. Filename sanitization strips directory path traversal safely'
    );

    // Verify independent isolate query does NOT list connecting trackless broadcast as LIVE yet
    const preLiveListRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        headers: { Authorization: `Bearer ${userBJwt}` },
      }),
      createBaseEnv(),
      {} as any
    );
    const preLiveData: any = await preLiveListRes.json();
    assert(
      preLiveListRes.status === 200 && preLiveData.broadcasts.length === 0,
      '4c. Un-published connecting preview does NOT appear as LIVE in another session'
    );

    // Step 4d: Publisher captures tracks & negotiates with Cloudflare Calls SFU via publishStreamToSfu
    const fakeVideoTrack = new MockMediaStreamTrack('video', 'local_v1');
    const fakeAudioTrack = new MockMediaStreamTrack('audio', 'local_a1');
    const fakeStream = new MockMediaStream([fakeVideoTrack, fakeAudioTrack]) as unknown as MediaStream;

    const pubResult = await broadcastService.publishStreamToSfu({
      broadcast: startRes.broadcast!,
      stream: fakeStream,
      createPeerConnection: () => new MockRTCPeerConnection() as unknown as RTCPeerConnection,
    });

    assert(
      pubResult.success === true && pubResult.broadcast?.status === 'live',
      '4d. Broadcaster publishStreamToSfu negotiates tracks/new, connects ICE, and promotes broadcast to LIVE'
    );
    assert(
      Boolean(pubResult.broadcast?.tracks && pubResult.broadcast.tracks.length === 2),
      '4e. Published audio + video track descriptors are saved in durable broadcast registry'
    );

    liveBroadcast = pubResult.broadcast;
    publisherPc = pubResult.peerConnection;

    // Step 4f: Completely separate Worker isolate / session reads room-bangla AND slug bangla
    const isolateBRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        headers: { Authorization: `Bearer ${userBJwt}` },
      }),
      createBaseEnv(),
      {} as any
    );
    const isolateBData: any = await isolateBRes.json();
    assert(
      isolateBRes.status === 200 &&
        isolateBData.broadcasts.length === 1 &&
        isolateBData.broadcasts[0].id === liveBroadcast.id &&
        isolateBData.broadcasts[0].tracks.length === 2,
      '4f. Independent Worker isolate sees active live broadcast & published tracks immediately'
    );

    // Guest viewer can also discover registered broadcaster in non-adult room
    const guestRoomRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/bangla', {
        headers: { Authorization: `Bearer ${guestUnverified.token}` },
      }),
      createBaseEnv(),
      {} as any
    );
    const guestRoomData: any = await guestRoomRes.json();
    assert(
      guestRoomRes.status === 200 && guestRoomData.broadcasts.length === 1,
      '4g. Guest viewer discovers active broadcaster via room slug in non-adult room'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 5: Viewer SFU Subscribe -> Offer/Answer Renegotiation -> Remote MediaStream
  // ---------------------------------------------------------------------------
  let viewerPc: MockRTCPeerConnection | null = null;
  {
    setTestAuthTokenResolver(async () => userBJwt);
    let receivedStream: MediaStream | null = null;

    const subRes = await broadcastService.subscribeViewerToSfu({
      broadcastId: liveBroadcast.id,
      onRemoteStream: (stream) => {
        receivedStream = stream;
      },
      createPeerConnection: () => new MockRTCPeerConnection() as unknown as RTCPeerConnection,
    });

    // Allow microtask/timeout 20ms for MockRTCPeerConnection.setRemoteDescription ontrack event
    await new Promise((r) => setTimeout(r, 30));

    viewerPc = subRes.peerConnection as unknown as MockRTCPeerConnection;
    assert(subRes.success === true && Boolean(subRes.subscriberSessionId), '5a. Viewer creates subscriber SFU session');
    assert(
      sfuCallsLog.some((c) => c.url.includes('/tracks/new') && c.body?.tracks?.[0]?.location === 'remote' && c.body?.tracks?.[0]?.sessionId === liveBroadcast.sessionId),
      '5b. Worker pulls broadcaster remote tracks (location: remote) using publisher sessionId & trackNames'
    );
    assert(
      sfuCallsLog.some((c) => c.url.includes('/renegotiate') && c.method === 'PUT' && c.body?.sessionDescription?.type === 'answer'),
      '5c. Viewer sends SDP answer to Cloudflare Calls /renegotiate (PUT) when SFU issues offer'
    );
    assert(
      Boolean(receivedStream && (receivedStream as any).getTracks().length === 2),
      '5d. Viewer attaches remote video + audio MediaStream tracks via pc.ontrack'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 6: Self-subscribe block & Non-owner 403 guards
  // ---------------------------------------------------------------------------
  {
    const selfSubRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAJwt}` },
        body: JSON.stringify({ broadcastId: liveBroadcast.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    assert(selfSubRes.status === 400, '6a. Broadcaster cannot subscribe to own stream as viewer (HTTP 400)');

    const nonOwnerEnd = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBJwt}` },
        body: JSON.stringify({ broadcastId: liveBroadcast.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    assert(nonOwnerEnd.status === 403, '6b. Unauthorized user cannot end another user broadcast (HTTP 403)');

    const nonOwnerHeartbeat = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBJwt}` },
        body: JSON.stringify({ broadcastId: liveBroadcast.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    assert(nonOwnerHeartbeat.status === 403, '6c. Unauthorized user cannot heartbeat another user broadcast (HTTP 403)');
  }

  // ---------------------------------------------------------------------------
  // TEST 7: Viewer disconnect isolation preserves broadcaster live state
  // ---------------------------------------------------------------------------
  {
    viewerPc?.close();
    const afterViewerClose = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        headers: { Authorization: `Bearer ${guestAdult.token}` },
      }),
      createBaseEnv(),
      {} as any
    );
    const data: any = await afterViewerClose.json();
    assert(
      afterViewerClose.status === 200 && data.broadcasts.length === 1 && data.broadcasts[0].id === liveBroadcast.id,
      '7. Viewer closing its connection does NOT terminate broadcaster active stream'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 8: 18+ Adult Room authorization for broadcasters and viewers
  // ---------------------------------------------------------------------------
  {
    // Unverified guest trying to read room-sex broadcasts -> 403
    const unverifiedAdultRead = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-sex', {
        headers: { Authorization: `Bearer ${guestUnverified.token}` },
      }),
      createBaseEnv(),
      {} as any
    );
    assert(unverifiedAdultRead.status === 403, '8a. Unverified guest blocked from reading 18+ adult room broadcasts (403)');

    // Broadcaster starts live stream in adult room-sex
    setTestAuthTokenResolver(async () => userAJwt);
    const adultStart = await broadcastService.startBroadcast('room-sex', { sourceType: 'camera' });
    assert(adultStart.success && Boolean(adultStart.broadcast), '8b. Registered user starts broadcast in 18+ room-sex');

    const adultStream = new MockMediaStream([new MockMediaStreamTrack('video')]) as unknown as MediaStream;
    const adultPub = await broadcastService.publishStreamToSfu({
      broadcast: adultStart.broadcast!,
      stream: adultStream,
      createPeerConnection: () => new MockRTCPeerConnection() as unknown as RTCPeerConnection,
    });
    assert(adultPub.success === true, '8c. Adult room broadcast published to SFU');

    // Unverified guest trying to subscribe to adult broadcast -> 403
    const unverifiedSub = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestUnverified.token}` },
        body: JSON.stringify({ broadcastId: adultPub.broadcast!.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    assert(unverifiedSub.status === 403, '8d. Unverified guest blocked from subscribing to 18+ adult broadcast (403)');

    // Age-verified guest CAN list & subscribe to adult room broadcast -> 200
    const verifiedAdultRead = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-sex', {
        headers: { Authorization: `Bearer ${guestAdult.token}` },
      }),
      createBaseEnv(),
      {} as any
    );
    const verifiedAdultSub = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${guestAdult.token}` },
        body: JSON.stringify({ broadcastId: adultPub.broadcast!.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    assert(
      verifiedAdultRead.status === 200 && verifiedAdultSub.status === 200,
      '8e. 18+ verified guest can discover and subscribe to adult room broadcast'
    );
    adultPub.peerConnection?.close();
  }

  // ---------------------------------------------------------------------------
  // TEST 9: Stale heartbeat expiration automatically reaps abandoned broadcasts
  // ---------------------------------------------------------------------------
  {
    const row = REGISTRY_ROWS.find((r) => r.id === liveBroadcast.id);
    assert(Boolean(row), '9a. Located durable registry row for lease expiry verification');
    if (row) {
      row.expires_at = new Date(Date.now() - 5_000).toISOString();
    }

    await reapExpiredBroadcasts({ supabaseUrl: MOCK_SUPABASE_URL, supabaseServiceKey: MOCK_SERVICE_KEY }, 'room-bangla');
    const listAfterExpire = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/room/room-bangla', {
        headers: { Authorization: `Bearer ${userBJwt}` },
      }),
      createBaseEnv(),
      {} as any
    );
    const listData: any = await listAfterExpire.json();
    assert(
      listData.broadcasts.length === 0 && row?.status === 'ended' && row?.ended_reason === 'heartbeat_expired',
      '9b. Expired heartbeat lease automatically marks broadcast ended and removes it from room list'
    );

    const subExpired = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBJwt}` },
        body: JSON.stringify({ broadcastId: liveBroadcast.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    assert(subExpired.status === 404, '9c. Subscribing to an expired broadcast returns HTTP 404');
  }

  // ---------------------------------------------------------------------------
  // TEST 10: Owner explicit end removes broadcast & SFU error blocks false LIVE
  // ---------------------------------------------------------------------------
  {
    setTestAuthTokenResolver(async () => userAJwt);
    const s2 = await broadcastService.startBroadcast('room-bangla', { sourceType: 'camera' });
    simulateSfuTrackErrorCode = 'not_found_track_error';

    const failPub = await broadcastService.publishStreamToSfu({
      broadcast: s2.broadcast!,
      stream: new MockMediaStream([new MockMediaStreamTrack('video')]) as unknown as MediaStream,
      createPeerConnection: () => new MockRTCPeerConnection() as unknown as RTCPeerConnection,
    });
    simulateSfuTrackErrorCode = null;
    assert(failPub.success === false, '10a. Upstream SFU track error prevents false LIVE state');

    const checkRegistry = await getBroadcastById(
      { supabaseUrl: MOCK_SUPABASE_URL, supabaseServiceKey: MOCK_SERVICE_KEY },
      s2.broadcast!.id
    );
    assert(
      checkRegistry.data?.status === 'connecting',
      '10b. Failed SFU tracks/new does NOT promote broadcast to live'
    );

    // Now owner explicitly ends broadcast
    const endRes = await worker.fetch(
      new Request('https://chatlustora.test/api/broadcast/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAJwt}` },
        body: JSON.stringify({ broadcastId: s2.broadcast!.id }),
      }),
      createBaseEnv(),
      {} as any
    );
    const endData: any = await endRes.json();
    assert(endRes.status === 200 && endData.success === true, '10c. Owner cleanly ends broadcast with HTTP 200');
  }

  // ---------------------------------------------------------------------------
  // TEST 11: Helper unit check & Source/Secret Hygiene verification
  // ---------------------------------------------------------------------------
  {
    const pc = new MockRTCPeerConnection() as unknown as RTCPeerConnection;
    pc.addTransceiver(new MockMediaStreamTrack('video') as any);
    pc.addTransceiver(new MockMediaStreamTrack('audio') as any);
    const { sfuTracks, trackMeta } = buildLocalTrackDescriptors(pc, 'bcast_unit_1');
    assert(
      sfuTracks.length === 2 &&
        sfuTracks[0].location === 'local' &&
        sfuTracks[0].mid === '0' &&
        trackMeta[1].kind === 'audio',
      '11a. buildLocalTrackDescriptors produces Cloudflare Calls MID/trackName mappings'
    );

    const workerSrc = fs.readFileSync('src/worker.ts', 'utf8');
    const clientBroadcastSrc = fs.readFileSync('src/services/broadcastService.ts', 'utf8');
    const viewerSrc = fs.readFileSync('src/components/chat/FloatingBroadcastViewer.tsx', 'utf8');
    const chatPageSrc = fs.readFileSync('src/pages/PublicChatPage.tsx', 'utf8');

    assert(!workerSrc.includes('workerRoomBroadcasts'), '11b. Single-isolate workerRoomBroadcasts Map removed from src/worker.ts');
    assert(
      !clientBroadcastSrc.includes('VITE_CALLS_APP') &&
        !clientBroadcastSrc.includes('rtc.live.cloudflare.com') &&
        !viewerSrc.includes('VITE_CALLS_APP') &&
        !viewerSrc.includes('rtc.live.cloudflare.com') &&
        !chatPageSrc.includes('VITE_CALLS_APP') &&
        !chatPageSrc.includes('rtc.live.cloudflare.com'),
      '11c. Cloudflare Calls secrets and upstream rtc.live.cloudflare.com API stay strictly server-side'
    );
    assert(
      !JSON.stringify(REGISTRY_ROWS).includes(MOCK_CALLS_APP_SECRET) && !JSON.stringify(sfuCallsLog).includes(MOCK_CALLS_APP_SECRET),
      '11d. Cloudflare Calls API secret never appears in broadcast registry rows or client payloads'
    );
  }

  publisherPc?.close();

  console.log(`\n=== Cross-Session Broadcast Recovery Tests: ${passed}/${total} Passed, ${failed} Failed ===\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test suite failure:', err);
  process.exit(1);
});
