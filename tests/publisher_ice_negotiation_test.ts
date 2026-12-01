/**
 * ChatLustora — Publisher ICE Negotiation Recovery Regression Test Suite
 *
 * Verifies all 10 required scenarios:
 * 1. Successful publisher ICE connection
 * 2. ICE gathering completion before SDP submission
 * 3. ICE gathering timeout with proper cleanup
 * 4. ICE connection failure with useful sanitized diagnostics
 * 5. Invalid or unavailable TURN response
 * 6. Cloudflare SFU error response
 * 7. Required publisher renegotiation
 * 8. Peer connection cleanup after failure
 * 9. Broadcast is not marked live before connection succeeds
 * 10. Guest viewing and publisher authentication remain unchanged
 */

// Minimal Node browser shims before importing app modules
const storageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => storageMap.get(k) ?? null,
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};

(globalThis as any).window = {
  location: {
    origin: 'https://chatlustora.test',
    pathname: '/',
    href: 'https://chatlustora.test/',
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
  sanitizeClientIceServers,
  waitForIceGatheringComplete,
} from '../src/services/broadcastService';
import { setTestAuthTokenResolver } from '../src/services/messagingService';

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

const PUBLISHER_ID = '11111111-1111-4111-8111-111111111111';
const GUEST_SECRET = 'test_guest_session_secret_32bytes_hex_1234';
process.env.GUEST_SESSION_SECRET = GUEST_SECRET;
const MOCK_CALLS_APP_ID = 'cf_calls_app_secret_id_ice_test';
const MOCK_CALLS_APP_SECRET = 'cf_calls_secret_token_ice_test';
const MOCK_TURN_TOKEN_ID = 'cf_turn_token_id_secret_123';
const MOCK_TURN_API_TOKEN = 'cf_turn_api_token_secret_456';
const MOCK_TURN_USERNAME = 'cf_temp_turn_user_secret';
const MOCK_TURN_CREDENTIAL = 'cf_temp_turn_cred_secret';
const MOCK_SUPABASE_URL = 'https://mock-ice.supabase.co';
const MOCK_SERVICE_KEY = 'mock_service_role_jwt_key';

PROFILE_ROWS.set(PUBLISHER_ID, {
  id: PUBLISHER_ID,
  nickname: 'PublisherAlice',
  avatar: '🦊',
  gender: 'female',
});

type TurnMockMode =
  | 'cf_object'
  | 'cf_array'
  | 'cf_500'
  | 'cf_broken_no_creds'
  | 'disabled';

type SfuTrackMockMode =
  | 'ok_answer'
  | 'ok_renegotiate_offer'
  | 'empty_remote_sdp'
  | 'sfu_error_400'
  | 'sfu_track_error';

let turnMockMode: TurnMockMode = 'cf_object';
let sfuTrackMockMode: SfuTrackMockMode = 'ok_answer';
let sfuSessionCounter = 1;
const sfuRequestsLog: Array<{ method: string; url: string; body?: any }> = [];
const workerApiLog: Array<{ method: string; path: string }> = [];

function createEnv(overrides: Record<string, any> = {}) {
  return {
    ENVIRONMENT: 'production',
    GUEST_SESSION_SECRET: GUEST_SECRET,
    SUPABASE_URL: MOCK_SUPABASE_URL,
    SUPABASE_ANON_KEY: 'mock_anon_key',
    SUPABASE_SERVICE_ROLE_KEY: MOCK_SERVICE_KEY,
    CALLS_APP_ID: MOCK_CALLS_APP_ID,
    CALLS_APP_SECRET: MOCK_CALLS_APP_SECRET,
    TURN_TOKEN_ID: ` ${MOCK_TURN_TOKEN_ID} `,
    TURN_API_TOKEN: ` ${MOCK_TURN_API_TOKEN}\n`,
    ...overrides,
  };
}

let activeEnv = createEnv();

function matchEqParam(searchParams: URLSearchParams, key: string): string | null {
  const val = searchParams.get(key);
  if (!val || !val.startsWith('eq.')) return null;
  return val.slice(3);
}

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

  if (urlStr.startsWith('/api/')) {
    const method = (init?.method || 'GET').toUpperCase();
    workerApiLog.push({ method, path: urlStr });
    const req = new Request(`https://chatlustora.test${urlStr}`, init);
    return worker.fetch(req, activeEnv, {} as any);
  }

  // Supabase Auth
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

  // Supabase Guest Sessions
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/guest_sessions`)) {
    const parsed = new URL(urlStr);
    const tokenHash = matchEqParam(parsed.searchParams, 'session_token_hash');
    const row = tokenHash ? GUEST_ROWS.get(tokenHash) : null;
    return new Response(JSON.stringify(row ? [row] : []), { status: 200 });
  }

  // Supabase Profiles
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/profiles`)) {
    const parsed = new URL(urlStr);
    const id = matchEqParam(parsed.searchParams, 'id');
    const prof = id ? PROFILE_ROWS.get(id) : null;
    return new Response(JSON.stringify(prof ? [prof] : []), { status: 200 });
  }

  // Supabase room_broadcasts registry
  if (urlStr.startsWith(`${MOCK_SUPABASE_URL}/rest/v1/room_broadcasts`)) {
    const parsed = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    const filterRows = (rows: MockRoomBroadcastRow[]) =>
      rows.filter((row) => {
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
          if (gtExp.startsWith('gt.') && !(rowExpMs > new Date(gtExp.slice(3)).getTime())) return false;
          if (gtExp.startsWith('lte.') && !(rowExpMs <= new Date(gtExp.slice(4)).getTime())) return false;
        }
        return true;
      });

    if (method === 'GET') {
      return new Response(JSON.stringify(filterRows(REGISTRY_ROWS)), { status: 200 });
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
      for (const row of matched) Object.assign(row, patch);
      return new Response(JSON.stringify(matched), { status: 200 });
    }
  }

  // Cloudflare Realtime TURN mock
  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/turn/keys/')) {
    if (turnMockMode === 'cf_500') {
      return new Response(JSON.stringify({ error: 'TURN service unavailable' }), { status: 500 });
    }
    if (turnMockMode === 'cf_broken_no_creds') {
      return new Response(
        JSON.stringify({
          iceServers: {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'stun:stun.cloudflare.com:3478'],
          },
        }),
        { status: 200 }
      );
    }
    if (turnMockMode === 'cf_array') {
      return new Response(
        JSON.stringify({
          iceServers: [
            {
              urls: ['stun:stun.cloudflare.com:3478', 'turn:turn.cloudflare.com:3478?transport=udp'],
              username: MOCK_TURN_USERNAME,
              credential: MOCK_TURN_CREDENTIAL,
            },
          ],
        }),
        { status: 200 }
      );
    }
    // Default cf_object: matches actual Cloudflare Realtime TURN API single-object shape
    return new Response(
      JSON.stringify({
        iceServers: {
          urls: [
            'stun:stun.cloudflare.com:3478',
            'turn:turn.cloudflare.com:3478?transport=udp',
            'turn:turn.cloudflare.com:3478?transport=tcp',
            'turns:turn.cloudflare.com:5349?transport=tcp',
          ],
          username: MOCK_TURN_USERNAME,
          credential: MOCK_TURN_CREDENTIAL,
        },
      }),
      { status: 200 }
    );
  }

  // Cloudflare Calls SFU mock
  if (urlStr.startsWith('https://rtc.live.cloudflare.com/v1/apps/')) {
    const method = (init?.method || 'GET').toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    sfuRequestsLog.push({ method, url: urlStr, body: parsedBody });

    if (urlStr.endsWith('/sessions/new') && method === 'POST') {
      return new Response(JSON.stringify({ sessionId: `cf_sfu_sess_${sfuSessionCounter++}` }), { status: 201 });
    }

    if (urlStr.endsWith('/tracks/new') && method === 'POST') {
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

      if (sfuTrackMockMode === 'sfu_error_400') {
        return new Response(
          JSON.stringify({
            errorCode: 'invalid_session_description',
            errorDescription: 'Cloudflare SFU rejected local SDP offer.',
          }),
          { status: 400 }
        );
      }
      if (sfuTrackMockMode === 'sfu_track_error') {
        return new Response(
          JSON.stringify({
            tracks: (parsedBody?.tracks || []).map((t: any) => ({
              ...t,
              errorCode: 'track_publish_rejected',
              errorDescription: 'Publisher track rejected by SFU.',
            })),
          }),
          { status: 200 }
        );
      }
      if (sfuTrackMockMode === 'empty_remote_sdp') {
        return new Response(
          JSON.stringify({
            requiresImmediateRenegotiation: false,
            sessionDescription: { type: 'answer', sdp: '' },
            tracks: (parsedBody?.tracks || []).map((t: any) => ({ mid: t.mid, trackName: t.trackName })),
          }),
          { status: 200 }
        );
      }
      if (sfuTrackMockMode === 'ok_renegotiate_offer') {
        return new Response(
          JSON.stringify({
            requiresImmediateRenegotiation: true,
            sessionDescription: {
              type: 'offer',
              sdp: 'v=0\r\no=- 88888 2 IN IP4 198.51.100.10\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=candidate:1 1 udp 2122260223 198.51.100.10 54400 typ host\r\n',
            },
            tracks: (parsedBody?.tracks || []).map((t: any) => ({ mid: t.mid, trackName: t.trackName })),
          }),
          { status: 200 }
        );
      }

      return new Response(
        JSON.stringify({
          requiresImmediateRenegotiation: false,
          sessionDescription: {
            type: 'answer',
            sdp: 'v=0\r\no=- 54321 2 IN IP4 198.51.100.20\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=candidate:1 1 udp 2122260223 198.51.100.20 50000 typ host\r\n',
          },
          tracks: (parsedBody?.tracks || []).map((t: any) => ({ mid: t.mid, trackName: t.trackName })),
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

  throw new Error(`Unexpected unmocked fetch URL in test: ${urlStr}`);
};

class MockMediaStreamTrack {
  public id: string;
  public kind: 'audio' | 'video';
  public readyState: 'live' | 'ended' = 'live';
  constructor(kind: 'audio' | 'video', id?: string) {
    this.kind = kind;
    this.id = id || `${kind}_${Math.random().toString(36).slice(2, 7)}`;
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

interface MockPcBehavior {
  gatherMode?: 'delayed_candidates' | 'null_candidate_only' | 'hang_forever';
  iceConnectMode?: 'connect_delayed' | 'pre_failed' | 'async_failed' | 'never_connect';
}

class ConfigurableMockPeerConnection {
  public iceGatheringState: RTCIceGatheringState = 'new';
  public connectionState: RTCPeerConnectionState = 'new';
  public iceConnectionState: RTCIceConnectionState = 'new';
  public signalingState: RTCSignalingState = 'stable';
  public localDescription: RTCSessionDescriptionInit | null = null;
  public remoteDescription: RTCSessionDescriptionInit | null = null;
  public ontrack: ((ev: any) => void) | null = null;
  public closed = false;
  public createAnswerCount = 0;
  public listeners = new Map<string, Set<(ev?: any) => void>>();
  public transceivers: any[] = [];
  public behavior: MockPcBehavior;
  public rtcConfig: RTCConfiguration;

  constructor(rtcConfig: RTCConfiguration, behavior: MockPcBehavior = {}) {
    this.rtcConfig = rtcConfig;
    this.behavior = {
      gatherMode: behavior.gatherMode || 'delayed_candidates',
      iceConnectMode: behavior.iceConnectMode || 'connect_delayed',
    };
  }

  addEventListener(type: string, cb: (ev?: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(cb);
  }
  removeEventListener(type: string, cb: (ev?: any) => void) {
    this.listeners.get(type)?.delete(cb);
  }
  totalActiveListeners(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
  emit(type: string, ev?: any) {
    for (const cb of Array.from(this.listeners.get(type) || [])) {
      cb(ev);
    }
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
    this.createAnswerCount++;
    return {
      type: 'answer',
      sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=candidate:1 1 udp 2122260223 198.51.100.5 55555 typ srflx\r\n',
    };
  }
  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = { ...desc };
    if (desc.type === 'offer') {
      this.signalingState = 'have-local-offer';
    } else {
      this.signalingState = 'stable';
    }
    this.iceGatheringState = 'gathering';
    this.emit('icegatheringstatechange');

    if (this.behavior.gatherMode === 'hang_forever') {
      return;
    }

    if (this.behavior.gatherMode === 'null_candidate_only') {
      setTimeout(() => {
        if (this.closed) return;
        this.localDescription = {
          ...this.localDescription!,
          sdp: `${this.localDescription?.sdp || ''}a=candidate:2 1 udp 1686052607 203.0.113.44 41234 typ srflx raddr 192.168.1.2 rport 41234\r\n`,
        };
        this.emit('icecandidate', {
          candidate: {
            candidate: 'candidate:2 1 udp 1686052607 203.0.113.44 41234 typ srflx',
            type: 'srflx',
          },
        });
      }, 15);
      setTimeout(() => {
        if (this.closed) return;
        // Simulate browser firing end-of-candidates (candidate: null) even before icegatheringstatechange
        this.emit('icecandidate', { candidate: null });
      }, 45);
      return;
    }

    // delayed_candidates
    setTimeout(() => {
      if (this.closed) return;
      this.emit('icecandidate', {
        candidate: {
          candidate: 'candidate:1 1 udp 1686052607 203.0.113.10 51000 typ srflx',
          type: 'srflx',
        },
      });
    }, 15);
    setTimeout(() => {
      if (this.closed) return;
      this.localDescription = {
        ...this.localDescription!,
        sdp: `${this.localDescription?.sdp || ''}a=candidate:2 1 udp 41885439 198.51.100.99 61000 typ relay\r\n`,
      };
      this.emit('icecandidate', {
        candidate: {
          candidate: 'candidate:2 1 udp 41885439 198.51.100.99 61000 typ relay',
          type: 'relay',
        },
      });
    }, 30);
    setTimeout(() => {
      if (this.closed) return;
      this.iceGatheringState = 'complete';
      this.emit('icegatheringstatechange');
      this.emit('icecandidate', { candidate: null });
    }, 50);
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';

    if (this.behavior.iceConnectMode === 'pre_failed') {
      // Transition to failed before waitForPeerConnectionConnected attaches
      this.connectionState = 'failed';
      this.iceConnectionState = 'failed';
      this.emit('iceconnectionstatechange');
      this.emit('connectionstatechange');
      return;
    }

    if (this.behavior.iceConnectMode === 'async_failed') {
      setTimeout(() => {
        if (this.closed) return;
        this.connectionState = 'failed';
        this.iceConnectionState = 'failed';
        this.emit('iceconnectionstatechange');
        this.emit('connectionstatechange');
      }, 25);
      return;
    }

    if (this.behavior.iceConnectMode === 'never_connect') {
      this.connectionState = 'connecting';
      this.iceConnectionState = 'checking';
      return;
    }

    setTimeout(() => {
      if (this.closed) return;
      this.connectionState = 'connected';
      this.iceConnectionState = 'connected';
      this.emit('iceconnectionstatechange');
      this.emit('connectionstatechange');
      if (desc.type === 'offer' && this.ontrack) {
        const remoteVideo = new MockMediaStreamTrack('video', 'remote_vid_1');
        const remoteAudio = new MockMediaStreamTrack('audio', 'remote_aud_1');
        const stream = new MockMediaStream([remoteVideo, remoteAudio]);
        this.ontrack({ track: remoteVideo, streams: [stream] });
        this.ontrack({ track: remoteAudio, streams: [stream] });
      }
    }, 20);
  }

  close() {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

(globalThis as any).RTCPeerConnection = ConfigurableMockPeerConnection;
(globalThis as any).RTCSessionDescription = MockRTCSessionDescription;
(globalThis as any).MediaStream = MockMediaStream;

async function runTests() {
  console.log('\n--- Starting Publisher ICE Negotiation Recovery Test Suite ---\n');
  const publisherJwt = createMockJwt(PUBLISHER_ID);

  // =========================================================================
  // Scenario 1: Successful publisher ICE connection
  // =========================================================================
  setTestAuthTokenResolver(async () => publisherJwt);
  turnMockMode = 'cf_object';
  sfuTrackMockMode = 'ok_answer';
  REGISTRY_ROWS.length = 0;

  const startRes1 = await broadcastService.startBroadcast('room_ice_1');
  assert(startRes1.success && !!startRes1.broadcast, '1. Start broadcast creates connecting session');

  let pc1Ref: ConfigurableMockPeerConnection | null = null;
  const stream1 = new MockMediaStream([new MockMediaStreamTrack('audio'), new MockMediaStreamTrack('video')]) as any;
  const pubRes1 = await broadcastService.publishStreamToSfu({
    broadcast: startRes1.broadcast!,
    stream: stream1,
    createPeerConnection: (cfg) => {
      pc1Ref = new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'connect_delayed',
      });
      return pc1Ref as any;
    },
  });

  assert(pubRes1.success === true, '1. Successful publisher ICE connection succeeds');
  assert(pubRes1.broadcast?.status === 'live', '1. Broadcast transitions to live only after ICE connects');
  assert(pubRes1.diagnostics?.hasTurnServer === true, '1. Diagnostics record Cloudflare TURN availability');
  assert(
    Boolean(pubRes1.diagnostics?.candidateTypes.includes('srflx')) &&
      Boolean(pubRes1.diagnostics?.candidateTypes.includes('relay')),
    '1. Diagnostics capture gathered srflx and relay candidate types',
    JSON.stringify(pubRes1.diagnostics)
  );
  assert(pc1Ref !== null && pc1Ref.totalActiveListeners() === 0, '1. Diagnostic listeners cleaned up after success');

  // =========================================================================
  // Scenario 2: ICE gathering completion before SDP submission
  // =========================================================================
  sfuRequestsLog.length = 0;
  const startRes2 = await broadcastService.startBroadcast('room_ice_2');
  const stream2 = new MockMediaStream([new MockMediaStreamTrack('video')]) as any;
  const pubRes2 = await broadcastService.publishStreamToSfu({
    broadcast: startRes2.broadcast!,
    stream: stream2,
    createPeerConnection: (cfg) =>
      new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'null_candidate_only',
        iceConnectMode: 'connect_delayed',
      }) as any,
  });

  const tracksNewReq = sfuRequestsLog.find((r) => r.url.endsWith('/tracks/new'));
  const submittedSdp = String(tracksNewReq?.body?.sessionDescription?.sdp || '');
  assert(pubRes2.success === true, '2. Publisher succeeds when end-of-candidates arrives via null icecandidate');
  assert(
    submittedSdp.includes('a=candidate:') && submittedSdp.includes('typ srflx'),
    '2. Local SDP submitted to /tracks/new contains gathered ICE candidates before upload'
  );

  // =========================================================================
  // Scenario 3: ICE gathering timeout with proper cleanup
  // =========================================================================
  const stalledPc = new ConfigurableMockPeerConnection(
    { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] },
    { gatherMode: 'hang_forever' }
  );
  stalledPc.iceGatheringState = 'gathering';
  const t0 = Date.now();
  await waitForIceGatheringComplete(stalledPc as any, 70);
  const elapsed = Date.now() - t0;
  assert(elapsed >= 50 && elapsed < 500, `3. ICE gathering resolves cleanly at bounded timeout (${elapsed}ms)`);
  assert(
    stalledPc.totalActiveListeners() === 0,
    '3. ICE gathering timeout removes all listeners with zero leaks',
    `remaining=${stalledPc.totalActiveListeners()}`
  );

  // =========================================================================
  // Scenario 4: ICE connection failure with useful sanitized diagnostics
  // =========================================================================
  const capturedWarns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: any[]) => {
    capturedWarns.push(args.map((a) => String(a)).join(' '));
  };

  let pc4Ref: ConfigurableMockPeerConnection | null = null;
  const startRes4 = await broadcastService.startBroadcast('room_ice_4');
  const stream4 = new MockMediaStream([new MockMediaStreamTrack('video')]) as any;
  const pubRes4 = await broadcastService.publishStreamToSfu({
    broadcast: startRes4.broadcast!,
    stream: stream4,
    createPeerConnection: (cfg) => {
      pc4Ref = new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'pre_failed',
      });
      return pc4Ref as any;
    },
  });
  console.warn = origWarn;

  const combinedDiagLog = `${pubRes4.error || ''} ${capturedWarns.join(' ')}`;
  assert(pubRes4.success === false, '4. ICE failure fails closed');
  assert(
    Boolean(pubRes4.diagnostics) &&
      pubRes4.diagnostics!.iceConnectionState === 'failed' &&
      pubRes4.diagnostics!.connectionState === 'failed',
    '4. Failure returns structured ICE state diagnostics'
  );
  assert(
    !combinedDiagLog.includes(MOCK_TURN_CREDENTIAL) &&
      !combinedDiagLog.includes(MOCK_TURN_USERNAME) &&
      !combinedDiagLog.includes(MOCK_CALLS_APP_SECRET) &&
      !combinedDiagLog.includes(publisherJwt) &&
      !combinedDiagLog.includes('v=0') &&
      !combinedDiagLog.includes('203.0.113.') &&
      !combinedDiagLog.includes('198.51.100.'),
    '4. Sanitized diagnostics contain zero credentials, JWTs, raw SDPs, or IP addresses'
  );

  // =========================================================================
  // Scenario 5: Invalid or unavailable TURN response
  // =========================================================================
  turnMockMode = 'cf_object';
  const iceObjRes = await broadcastService.fetchBroadcastIceServers();
  const objHasTurn = iceObjRes.some(
    (s) =>
      (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => u.startsWith('turn:')) &&
      s.username === MOCK_TURN_USERNAME &&
      s.credential === MOCK_TURN_CREDENTIAL
  );
  assert(objHasTurn, '5a. Worker sanitizeIceServers preserves Cloudflare single-object TURN response');

  turnMockMode = 'cf_500';
  const iceFallbackRes = await broadcastService.fetchBroadcastIceServers();
  const fallbackHasGoogleStun = iceFallbackRes.some((s) =>
    (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => u.includes('stun.l.google.com'))
  );
  assert(fallbackHasGoogleStun && iceFallbackRes.length >= 1, '5b. TURN HTTP 500 falls back cleanly to STUN servers');

  turnMockMode = 'cf_broken_no_creds';
  const iceNoCredRawRes = await worker.fetch(
    new Request('https://chatlustora.test/api/webrtc/ice-servers', {
      headers: { Authorization: `Bearer ${publisherJwt}` },
    }),
    activeEnv,
    {} as any
  );
  const iceNoCredJson: any = await iceNoCredRawRes.json();
  assert(
    iceNoCredRawRes.status === 200 && iceNoCredJson.turnConfigured === false,
    '5c. Broken credential-less TURN response sets turnConfigured=false and drops broken TURN URL'
  );

  // Client sanitizer also drops credential-less TURN while retaining STUN
  const sanitizedClient = sanitizeClientIceServers([
    { urls: ['turn:broken.example:3478', 'stun:stun.cloudflare.com:3478'] },
    { urls: 'turn:also-broken.example:3478' },
  ]);
  assert(
    sanitizedClient.length === 1 && sanitizedClient[0].urls === 'stun:stun.cloudflare.com:3478',
    '5d. Client sanitizeClientIceServers strips broken TURN entries without credentials'
  );

  // =========================================================================
  // Scenario 6: Cloudflare SFU error response
  // =========================================================================
  turnMockMode = 'cf_object';
  sfuTrackMockMode = 'sfu_error_400';
  let pc6Ref: ConfigurableMockPeerConnection | null = null;
  const startRes6 = await broadcastService.startBroadcast('room_ice_6');
  const stream6 = new MockMediaStream([new MockMediaStreamTrack('video')]) as any;
  const pubRes6 = await broadcastService.publishStreamToSfu({
    broadcast: startRes6.broadcast!,
    stream: stream6,
    createPeerConnection: (cfg) => {
      pc6Ref = new ConfigurableMockPeerConnection(cfg);
      return pc6Ref as any;
    },
  });
  assert(pubRes6.success === false, '6. Cloudflare SFU HTTP 400 error returns structured failure');
  assert(pc6Ref !== null && pc6Ref.closed === true, '6. Peer connection closed on Cloudflare SFU error');

  // =========================================================================
  // Scenario 7: Required publisher renegotiation
  // =========================================================================
  sfuTrackMockMode = 'ok_renegotiate_offer';
  sfuRequestsLog.length = 0;
  let pc7Ref: ConfigurableMockPeerConnection | null = null;
  const startRes7 = await broadcastService.startBroadcast('room_ice_7');
  const stream7 = new MockMediaStream([new MockMediaStreamTrack('audio'), new MockMediaStreamTrack('video')]) as any;
  const pubRes7 = await broadcastService.publishStreamToSfu({
    broadcast: startRes7.broadcast!,
    stream: stream7,
    createPeerConnection: (cfg) => {
      pc7Ref = new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'connect_delayed',
      });
      return pc7Ref as any;
    },
  });
  const renegCalled = sfuRequestsLog.some((r) => r.url.endsWith('/renegotiate') && r.method === 'PUT');
  assert(pubRes7.success === true, '7. Publisher succeeds when SFU requires immediate renegotiation');
  assert(
    renegCalled && pc7Ref !== null && pc7Ref.createAnswerCount === 1 && pubRes7.diagnostics?.renegotiationAttempted === true,
    '7. Publisher creates answer and completes PUT /renegotiate'
  );

  // =========================================================================
  // Scenario 8: Peer connection cleanup after failure (empty remote SDP & async ICE fail)
  // =========================================================================
  sfuTrackMockMode = 'empty_remote_sdp';
  let pc8aRef: ConfigurableMockPeerConnection | null = null;
  const startRes8a = await broadcastService.startBroadcast('room_ice_8a');
  await broadcastService.publishStreamToSfu({
    broadcast: startRes8a.broadcast!,
    stream: new MockMediaStream([new MockMediaStreamTrack('video')]) as any,
    createPeerConnection: (cfg) => {
      pc8aRef = new ConfigurableMockPeerConnection(cfg);
      return pc8aRef as any;
    },
  });
  assert(
    pc8aRef !== null && pc8aRef.closed === true && pc8aRef.totalActiveListeners() === 0,
    '8a. Peer connection closed & listeners detached on empty remote SDP'
  );

  sfuTrackMockMode = 'ok_answer';
  let pc8bRef: ConfigurableMockPeerConnection | null = null;
  const startRes8b = await broadcastService.startBroadcast('room_ice_8b');
  await broadcastService.publishStreamToSfu({
    broadcast: startRes8b.broadcast!,
    stream: new MockMediaStream([new MockMediaStreamTrack('video')]) as any,
    createPeerConnection: (cfg) => {
      pc8bRef = new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'async_failed',
      });
      return pc8bRef as any;
    },
  });
  assert(
    pc8bRef !== null && pc8bRef.closed === true && pc8bRef.totalActiveListeners() === 0,
    '8b. Peer connection closed & listeners detached after async ICE failure'
  );

  // =========================================================================
  // Scenario 9: Broadcast is not marked live before connection succeeds
  // =========================================================================
  workerApiLog.length = 0;
  REGISTRY_ROWS.length = 0;
  const startRes9 = await broadcastService.startBroadcast('room_ice_9');
  const broadcastId9 = startRes9.broadcast!.id;
  const pubRes9 = await broadcastService.publishStreamToSfu({
    broadcast: startRes9.broadcast!,
    stream: new MockMediaStream([new MockMediaStreamTrack('video')]) as any,
    createPeerConnection: (cfg) =>
      new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'async_failed',
      }) as any,
  });
  const heartbeatCalledOnFailure = workerApiLog.some((w) => w.path === '/api/broadcast/heartbeat');
  const row9 = REGISTRY_ROWS.find((r) => r.id === broadcastId9);
  assert(pubRes9.success === false, '9. Failed publish returns success=false');
  assert(!heartbeatCalledOnFailure, '9. Heartbeat live activation is NOT called when ICE negotiation fails');
  assert(row9?.status === 'connecting', '9. Registry broadcast row remains connecting, never marked live', `status=${row9?.status}`);

  // =========================================================================
  // Scenario 10: Guest viewing and publisher authentication remain unchanged
  // =========================================================================
  const startRes10 = await broadcastService.startBroadcast('room_ice_10');
  const livePub10 = await broadcastService.publishStreamToSfu({
    broadcast: startRes10.broadcast!,
    stream: new MockMediaStream([new MockMediaStreamTrack('audio'), new MockMediaStreamTrack('video')]) as any,
    createPeerConnection: (cfg) =>
      new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'connect_delayed',
      }) as any,
  });
  assert(livePub10.success && livePub10.broadcast?.status === 'live', '10a. Registered publisher goes live');

  const guestRes = createGuestSession({
    nickname: 'GuestViewer',
    avatar: '🐶',
    languagePref: 'en',
    gender: 'male',
    is18Verified: false,
    ageDeclarationAccepted: false,
    ipAddress: '127.0.0.55',
  });
  const guestSession = guestRes.session!;
  GUEST_ROWS.set(guestSession.tokenHash, {
    id: guestSession.id,
    session_token_hash: guestSession.tokenHash,
    nickname: guestSession.nickname,
    is_revoked: false,
    status: 'active',
    expires_at: new Date(guestSession.expiresAt).toISOString(),
    is_18_verified: false,
  });

  // Switch client token resolver to genuine guest session token
  setTestAuthTokenResolver(async (opts) => (opts?.isGuest === false ? null : guestSession.token));

  const guestBlockedStart = await broadcastService.startBroadcast('room_ice_10');
  assert(
    guestBlockedStart.success === false && guestBlockedStart.code === 'REGISTERED_MEMBER_AUTH_REQUIRED',
    '10b. Guest cannot bypass registered-member publisher authentication'
  );

  const rawGuestStartRes = await worker.fetch(
    new Request('https://chatlustora.test/api/broadcast/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guestSession.token}`,
      },
      body: JSON.stringify({ roomId: 'room_ice_10' }),
    }),
    activeEnv,
    {} as any
  );
  assert(rawGuestStartRes.status === 403, '10c. Worker rejects guest token on /api/broadcast/start with 403');

  const guestIce = await broadcastService.fetchBroadcastIceServers();
  assert(guestIce.length >= 1, '10d. Guest viewer can fetch ICE servers cleanly');

  const guestSubRes = await broadcastService.subscribeViewerToSfu({
    broadcastId: startRes10.broadcast!.id,
    createPeerConnection: (cfg) =>
      new ConfigurableMockPeerConnection(cfg, {
        gatherMode: 'delayed_candidates',
        iceConnectMode: 'connect_delayed',
      }) as any,
  });
  assert(
    guestSubRes.success === true && (guestSubRes.remoteStream?.getTracks().length || 0) >= 1,
    '10e. Guest viewer subscribes and receives remote broadcast tracks cleanly'
  );

  console.log(`\nSummary: ${passed}/${total} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Unhandled test error:', err);
  process.exit(1);
});
