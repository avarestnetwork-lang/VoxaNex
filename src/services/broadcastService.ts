import {
  BroadcastLifecycleStatus,
  BroadcastPublishedTrack,
  IceServerConfig,
  RoomBroadcast,
} from '../types';
import { getAuthToken } from './messagingService';

export interface BroadcastStatusResponse {
  success: boolean;
  sfuConfigured: boolean;
  registryConfigured?: boolean;
  missingBindings?: string[];
  error?: string;
}

export interface RoomBroadcastsResponse {
  success: boolean;
  statusCode?: number;
  sfuConfigured: boolean;
  broadcasts: RoomBroadcast[];
  code?: string;
  error?: string;
}

export interface StartBroadcastResponse {
  success: boolean;
  statusCode?: number;
  broadcast?: RoomBroadcast;
  unavailable?: boolean;
  missingBindings?: string[];
  code?: string;
  correlationId?: string;
  upstreamStatus?: number;
  upstreamContentType?: string;
  upstreamErrorCode?: string;
  upstreamErrorDescription?: string;
  error?: string;
}

export interface PublishTracksResponse {
  success: boolean;
  statusCode?: number;
  data?: {
    sessionDescription?: RTCSessionDescriptionInit;
    requiresImmediateRenegotiation?: boolean;
    tracks?: Array<{
      mid?: string;
      trackName?: string;
      sessionId?: string;
      errorCode?: string;
      errorDescription?: string;
    }>;
  };
  broadcast?: RoomBroadcast;
  unavailable?: boolean;
  code?: string;
  correlationId?: string;
  upstreamStatus?: number;
  error?: string;
}

export interface SubscribeBroadcastResponse {
  success: boolean;
  statusCode?: number;
  sessionId?: string;
  subscriberToken?: string;
  broadcasterSessionId?: string;
  tracks?: BroadcastPublishedTrack[];
  sfuOffer?: RTCSessionDescriptionInit | null;
  requiresImmediateRenegotiation?: boolean;
  sfuTracks?: any[];
  unavailable?: boolean;
  code?: string;
  correlationId?: string;
  upstreamStatus?: number;
  upstreamContentType?: string;
  upstreamErrorCode?: string;
  upstreamErrorDescription?: string;
  error?: string;
}

export interface RenegotiateResponse {
  success: boolean;
  statusCode?: number;
  data?: {
    sessionDescription?: RTCSessionDescriptionInit;
    requiresImmediateRenegotiation?: boolean;
  };
  code?: string;
  correlationId?: string;
  upstreamStatus?: number;
  error?: string;
}

export interface HeartbeatResponse {
  success: boolean;
  statusCode?: number;
  broadcast?: RoomBroadcast;
  code?: string;
  error?: string;
}

export interface ViewerHeartbeatResponse {
  success: boolean;
  statusCode?: number;
  broadcastId?: string;
  viewerCount?: number;
  viewerCountAvailable?: boolean;
  code?: string;
  error?: string;
}

export const BROADCAST_HEARTBEAT_INTERVAL_MS = 15_000;
export const VIEWER_HEARTBEAT_INTERVAL_MS = 15_000;

const VIEWER_INSTANCE_STORAGE_KEY = 'vx_broadcast_viewer_instance_id';
const VIEWER_INSTANCE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let memoryViewerInstanceId: string | null = null;

function generateViewerInstanceUuid(): string {
  const c = (globalThis as any)?.crypto;
  if (c && typeof c.randomUUID === 'function') {
    return String(c.randomUUID()).toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Return a tab-scoped viewerInstanceId stored in sessionStorage (never localStorage),
 * falling back to per-tab in-memory storage if sessionStorage is unavailable.
 */
export function getOrCreateViewerInstanceId(): string {
  try {
    const ss = (globalThis as any)?.sessionStorage;
    if (ss && typeof ss.getItem === 'function' && typeof ss.setItem === 'function') {
      const existing = ss.getItem(VIEWER_INSTANCE_STORAGE_KEY);
      if (existing && VIEWER_INSTANCE_UUID_RE.test(existing.trim())) {
        const clean = existing.trim().toLowerCase();
        memoryViewerInstanceId = clean;
        return clean;
      }
      const created = generateViewerInstanceUuid();
      ss.setItem(VIEWER_INSTANCE_STORAGE_KEY, created);
      memoryViewerInstanceId = created;
      return created;
    }
  } catch {
    // sessionStorage unavailable (e.g., restricted context or test sandbox)
  }

  if (!memoryViewerInstanceId || !VIEWER_INSTANCE_UUID_RE.test(memoryViewerInstanceId)) {
    memoryViewerInstanceId = generateViewerInstanceUuid();
  }
  return memoryViewerInstanceId;
}

const DEFAULT_BROADCAST_ICE_SERVERS: IceServerConfig[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

export interface SanitizedIceDiagnostics {
  iceServerCount: number;
  hasTurnServer: boolean;
  iceGatheringState: RTCIceGatheringState | string;
  iceConnectionState: RTCIceConnectionState | string;
  connectionState: RTCPeerConnectionState | string;
  signalingState: string;
  candidateTypes: string[];
  localHasCandidates: boolean;
  remoteHasCandidates: boolean;
  renegotiationAttempted: boolean;
}

export function sanitizeClientIceServers(rawServers: unknown): IceServerConfig[] {
  if (!Array.isArray(rawServers)) return [];
  const valid: IceServerConfig[] = [];

  for (const entry of rawServers) {
    if (!entry || typeof entry !== 'object') continue;
    const rawUrls = Array.isArray((entry as any).urls)
      ? (entry as any).urls
      : typeof (entry as any).urls === 'string'
      ? [(entry as any).urls]
      : [];

    const validUrls = rawUrls
      .filter((u: unknown): u is string => typeof u === 'string')
      .map((u: string) => u.trim())
      .filter((u: string) => /^(stun|turn|turns):/i.test(u));

    if (validUrls.length === 0) continue;

    const hasTurnUrl = validUrls.some((u: string) => /^turns?:/i.test(u));
    const username =
      typeof (entry as any).username === 'string' && (entry as any).username.trim()
        ? (entry as any).username.trim()
        : undefined;
    const credential =
      typeof (entry as any).credential === 'string' && (entry as any).credential.trim()
        ? (entry as any).credential.trim()
        : undefined;

    if (hasTurnUrl && (!username || !credential)) {
      const stunOnly = validUrls.filter((u: string) => /^stun:/i.test(u));
      if (stunOnly.length === 0) continue;
      valid.push({ urls: stunOnly.length === 1 ? stunOnly[0] : stunOnly });
      continue;
    }

    const sanitized: IceServerConfig = {
      urls: validUrls.length === 1 ? validUrls[0] : validUrls,
    };
    if (username) sanitized.username = username;
    if (credential) sanitized.credential = credential;
    valid.push(sanitized);
  }

  return valid;
}

function extractCandidateTypeFromEvent(ev: any): string | null {
  const directType = ev?.candidate?.type;
  if (typeof directType === 'string' && directType.trim()) {
    return directType.trim().toLowerCase();
  }
  const candStr = ev?.candidate?.candidate;
  if (typeof candStr === 'string') {
    const match = candStr.match(/\btyp\s+(host|srflx|prflx|relay)\b/i);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return null;
}

function sdpContainsCandidates(sdp: string | undefined): boolean {
  if (typeof sdp !== 'string' || !sdp) return false;
  return /(?:^|\r?\n)a=candidate:/i.test(sdp);
}

export async function waitForIceGatheringComplete(
  pc: RTCPeerConnection,
  timeoutMs: number = 4000
): Promise<void> {
  if (pc.iceGatheringState === 'complete' || pc.connectionState === 'closed') return;

  const boundedTimeoutMs = Math.max(10, timeoutMs);

  await new Promise<void>((resolve) => {
    let settled = false;
    let settleAfterServerCandidateTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onIceCandidate);
      pc.removeEventListener('connectionstatechange', onConnectionChange);
      clearTimeout(hardTimer);
      if (settleAfterServerCandidateTimer) {
        clearTimeout(settleAfterServerCandidateTimer);
        settleAfterServerCandidateTimer = null;
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    };

    const onConnectionChange = () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
        finish();
      }
    };

    const onIceCandidate = (ev: any) => {
      if (!ev || ev.candidate === null) {
        finish();
        return;
      }
      const candType = extractCandidateTypeFromEvent(ev);
      if (
        (candType === 'srflx' || candType === 'relay') &&
        !settleAfterServerCandidateTimer &&
        boundedTimeoutMs > 1200
      ) {
        settleAfterServerCandidateTimer = setTimeout(finish, Math.min(boundedTimeoutMs, 1200));
      }
    };

    const hardTimer = setTimeout(finish, boundedTimeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onIceCandidate);
    pc.addEventListener('connectionstatechange', onConnectionChange);

    // Re-check immediately in case state transitioned before listeners attached
    if (pc.iceGatheringState === 'complete' || pc.connectionState === 'closed') {
      finish();
    }
  });
}

export async function waitForPeerConnectionConnected(
  pc: RTCPeerConnection,
  timeoutMs: number = 12000,
  diagnostics?: SanitizedIceDiagnostics
): Promise<{ connected: boolean; error?: string; diagnostics?: SanitizedIceDiagnostics }> {
  const snapshotDiagnostics = (): SanitizedIceDiagnostics | undefined => {
    if (!diagnostics) return undefined;
    return {
      ...diagnostics,
      iceGatheringState: pc.iceGatheringState || diagnostics.iceGatheringState,
      iceConnectionState: pc.iceConnectionState || diagnostics.iceConnectionState,
      connectionState: pc.connectionState || diagnostics.connectionState,
      signalingState: (pc as any).signalingState || diagnostics.signalingState,
    };
  };

  const buildFailureMessage = (baseMsg: string): string => {
    const snap = snapshotDiagnostics();
    if (!snap) return baseMsg;
    console.warn('[BroadcastService] Publisher ICE negotiation failure', JSON.stringify(snap));
    if (!snap.localHasCandidates && snap.candidateTypes.length === 0) {
      return 'WebRTC peer connection failed during ICE negotiation (no local ICE candidates gathered).';
    }
    return baseMsg;
  };

  const isConnectedNow = () =>
    pc.connectionState === 'connected' ||
    pc.iceConnectionState === 'connected' ||
    pc.iceConnectionState === 'completed';

  const isFailedNow = () =>
    pc.connectionState === 'failed' ||
    pc.connectionState === 'closed' ||
    pc.iceConnectionState === 'failed';

  if (isConnectedNow()) return { connected: true, diagnostics: snapshotDiagnostics() };
  if (isFailedNow()) {
    return {
      connected: false,
      error: buildFailureMessage('WebRTC peer connection failed during ICE negotiation.'),
      diagnostics: snapshotDiagnostics(),
    };
  }

  return await new Promise<{ connected: boolean; error?: string; diagnostics?: SanitizedIceDiagnostics }>((resolve) => {
    let settled = false;
    const cleanup = () => {
      pc.removeEventListener('connectionstatechange', onChange);
      pc.removeEventListener('iceconnectionstatechange', onChange);
      clearTimeout(timer);
    };
    const finish = (result: { connected: boolean; error?: string; diagnostics?: SanitizedIceDiagnostics }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onChange = () => {
      if (isConnectedNow()) {
        finish({ connected: true, diagnostics: snapshotDiagnostics() });
      } else if (isFailedNow()) {
        finish({
          connected: false,
          error: buildFailureMessage('WebRTC connection to Cloudflare SFU failed.'),
          diagnostics: snapshotDiagnostics(),
        });
      }
    };
    const timer = setTimeout(() => {
      if (isConnectedNow()) {
        finish({ connected: true, diagnostics: snapshotDiagnostics() });
      } else {
        finish({
          connected: false,
          error: buildFailureMessage('Timed out establishing WebRTC media transport to Cloudflare Calls SFU.'),
          diagnostics: snapshotDiagnostics(),
        });
      }
    }, Math.max(10, timeoutMs));

    pc.addEventListener('connectionstatechange', onChange);
    pc.addEventListener('iceconnectionstatechange', onChange);
  });
}

export function buildLocalTrackDescriptors(
  pc: RTCPeerConnection,
  broadcastId: string
): {
  sfuTracks: Array<{ location: 'local'; mid: string; trackName: string }>;
  trackMeta: BroadcastPublishedTrack[];
} {
  const sfuTracks: Array<{ location: 'local'; mid: string; trackName: string }> = [];
  const trackMeta: BroadcastPublishedTrack[] = [];

  const transceivers = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
  let audioIdx = 0;
  let videoIdx = 0;

  for (const transceiver of transceivers) {
    const track = transceiver?.sender?.track;
    const mid = transceiver?.mid;
    if (!track || !mid || track.readyState === 'ended') continue;

    const kind: 'audio' | 'video' = track.kind === 'audio' ? 'audio' : 'video';
    const seq = kind === 'audio' ? audioIdx++ : videoIdx++;
    const trackName = `${broadcastId}_${kind}_${seq}`;

    sfuTracks.push({
      location: 'local',
      mid,
      trackName,
    });
    trackMeta.push({
      trackName,
      mid,
      kind,
    });
  }

  return { sfuTracks, trackMeta };
}

class BroadcastService {
  private async getHeaders(requiresRegisteredMember: boolean = false): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = await getAuthToken(requiresRegisteredMember ? { isGuest: false } : { allowPublicFallback: true });
    if (requiresRegisteredMember && !token) {
      throw new Error('REGISTERED_MEMBER_AUTH_REQUIRED');
    }
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  }

  public async fetchBroadcastIceServers(): Promise<IceServerConfig[]> {
    try {
      const headers = await this.getHeaders();
      const res = await fetch('/api/webrtc/ice-servers', { headers });
      const data: any = await res.json().catch(() => null);
      if (res.ok && data?.success && Array.isArray(data.iceServers)) {
        const sanitized = sanitizeClientIceServers(data.iceServers);
        if (sanitized.length > 0) {
          const alreadyHasCfStun = sanitized.some((entry) => {
            const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
            return urls.some((u) => u.toLowerCase().includes('stun.cloudflare.com'));
          });
          return alreadyHasCfStun
            ? sanitized
            : [{ urls: ['stun:stun.cloudflare.com:3478'] }, ...sanitized];
        }
      }
    } catch {
      // Use Cloudflare & Google STUN defaults
    }
    return DEFAULT_BROADCAST_ICE_SERVERS;
  }

  public async getBroadcastStatus(): Promise<BroadcastStatusResponse> {
    try {
      const headers = await this.getHeaders();
      const res = await fetch('/api/broadcast/status', { headers });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        return data as BroadcastStatusResponse;
      }
    } catch (err) {
      console.warn('[BroadcastService] Failed to fetch status:', err);
    }
    return {
      success: false,
      sfuConfigured: false,
      missingBindings: ['CALLS_APP_ID', 'CALLS_APP_SECRET'],
    };
  }

  public async fetchRoomBroadcasts(roomId: string, signal?: AbortSignal): Promise<RoomBroadcastsResponse> {
    if (!roomId) return { success: true, sfuConfigured: false, broadcasts: [] };
    try {
      const headers = await this.getHeaders();
      const res = await fetch(`/api/broadcast/room/${encodeURIComponent(roomId)}`, { headers, signal });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object' && Array.isArray(data.broadcasts)) {
        return {
          statusCode: res.status,
          ...(data as RoomBroadcastsResponse),
        };
      }
      if (data && typeof data === 'object') {
        return {
          statusCode: res.status,
          success: Boolean(data.success),
          sfuConfigured: Boolean(data.sfuConfigured),
          broadcasts: [],
          code: data.code,
          error: data.error,
        };
      }
      return { success: false, statusCode: res.status, sfuConfigured: false, broadcasts: [] };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return { success: false, sfuConfigured: false, broadcasts: [] };
      }
      console.warn('[BroadcastService] Failed to fetch room broadcasts:', err);
    }
    return { success: false, sfuConfigured: false, broadcasts: [] };
  }

  public formatBroadcastError(
    res: {
      error?: string;
      code?: string;
      correlationId?: string;
      upstreamStatus?: number;
      statusCode?: number;
    } | null | undefined,
    fallback: string = 'Failed to start broadcast.'
  ): string {
    if (!res) return fallback;
    const base =
      (typeof res.error === 'string' && res.error.trim()) ||
      (res.code ? `Broadcast error (${res.code})` : fallback);
    const metaParts: string[] = [];
    if (res.code && !base.includes(res.code)) metaParts.push(res.code);
    if (res.correlationId) metaParts.push(`Ref: ${res.correlationId}`);
    return metaParts.length > 0 ? `${base} [${metaParts.join(' · ')}]` : base;
  }

  public async startBroadcast(
    roomId: string,
    options?: { sourceType?: 'camera' | 'local_video'; videoFileName?: string }
  ): Promise<StartBroadcastResponse> {
    try {
      const headers = await this.getHeaders(true);
      const res = await fetch('/api/broadcast/start', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          roomId,
          sourceType: options?.sourceType || 'camera',
          videoFileName: options?.videoFileName,
        }),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        const structured = data as StartBroadcastResponse;
        return {
          statusCode: res.status,
          ...structured,
          error:
            structured.error ||
            (structured.success === false
              ? structured.code
                ? `Broadcast failed (${structured.code}).`
                : `Failed to initiate broadcast (HTTP ${res.status}).`
              : undefined),
        };
      }
      return {
        success: false,
        statusCode: res.status,
        code: `HTTP_${res.status}`,
        error: `Broadcast endpoint returned HTTP ${res.status} without a structured JSON response.`,
      };
    } catch (err: any) {
      if (err?.message === 'REGISTERED_MEMBER_AUTH_REQUIRED') {
        return {
          success: false,
          code: 'REGISTERED_MEMBER_AUTH_REQUIRED',
          error: 'Registered member authentication is required to start a broadcast.',
        };
      }
      return {
        success: false,
        code: 'CLIENT_NETWORK_ERROR',
        error: err?.message || 'Network request failed while starting broadcast.',
      };
    }
  }

  public async publishTracks(params: {
    broadcastId: string;
    sessionId: string;
    sessionDescription: RTCSessionDescriptionInit;
    tracks: Array<{ location: 'local'; mid: string; trackName: string }>;
    trackMeta?: BroadcastPublishedTrack[];
    waitForIceConnected?: boolean;
  }): Promise<PublishTracksResponse> {
    try {
      const headers = await this.getHeaders(true);
      const res = await fetch('/api/broadcast/tracks/new', {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        return {
          statusCode: res.status,
          ...(data as PublishTracksResponse),
        };
      }
      return {
        success: false,
        statusCode: res.status,
        code: `HTTP_${res.status}`,
        error: `Failed to publish media tracks to SFU (HTTP ${res.status}).`,
      };
    } catch (err: any) {
      if (err?.message === 'REGISTERED_MEMBER_AUTH_REQUIRED') {
        return {
          success: false,
          code: 'REGISTERED_MEMBER_AUTH_REQUIRED',
          error: 'Registered member authentication is required to publish tracks.',
        };
      }
      return { success: false, code: 'CLIENT_NETWORK_ERROR', error: err?.message || 'Failed to publish media tracks to SFU.' };
    }
  }

  public async renegotiateSession(params: {
    sessionId: string;
    sessionDescription: RTCSessionDescriptionInit;
    broadcastId: string;
    subscriberToken?: string;
  }): Promise<RenegotiateResponse> {
    try {
      const isPublisher = !params.subscriberToken;
      const headers = await this.getHeaders(isPublisher);
      const res = await fetch('/api/broadcast/renegotiate', {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        return {
          statusCode: res.status,
          ...(data as RenegotiateResponse),
        };
      }
      return {
        success: false,
        statusCode: res.status,
        code: `HTTP_${res.status}`,
        error: `SFU renegotiation failed (HTTP ${res.status}).`,
      };
    } catch (err: any) {
      if (err?.message === 'REGISTERED_MEMBER_AUTH_REQUIRED') {
        return {
          success: false,
          code: 'REGISTERED_MEMBER_AUTH_REQUIRED',
          error: 'Registered member authentication is required for publisher session renegotiation.',
        };
      }
      return { success: false, code: 'CLIENT_NETWORK_ERROR', error: err?.message || 'SFU renegotiation request failed.' };
    }
  }

  public async heartbeatBroadcast(
    broadcastId: string,
    status?: BroadcastLifecycleStatus
  ): Promise<HeartbeatResponse> {
    try {
      const headers = await this.getHeaders(true);
      const res = await fetch('/api/broadcast/heartbeat', {
        method: 'POST',
        headers,
        body: JSON.stringify({ broadcastId, status }),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        return {
          statusCode: res.status,
          ...(data as HeartbeatResponse),
        };
      }
      return { success: false, statusCode: res.status, error: 'Heartbeat failed.' };
    } catch (err: any) {
      if (err?.message === 'REGISTERED_MEMBER_AUTH_REQUIRED') {
        return {
          success: false,
          code: 'REGISTERED_MEMBER_AUTH_REQUIRED',
          error: 'Registered member authentication is required for broadcast heartbeat.',
        };
      }
      return { success: false, error: err?.message || 'Heartbeat failed.' };
    }
  }

  public async endBroadcast(
    broadcastId: string,
    options?: { keepalive?: boolean; reason?: string }
  ): Promise<{ success: boolean; statusCode?: number; error?: string }> {
    try {
      const headers = await this.getHeaders(true);
      const res = await fetch('/api/broadcast/end', {
        method: 'POST',
        headers,
        keepalive: Boolean(options?.keepalive),
        body: JSON.stringify({ broadcastId, reason: options?.reason }),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object' && data.success) {
        return { success: true, statusCode: res.status };
      }
      return { success: false, statusCode: res.status, error: data?.error || 'Failed to end broadcast' };
    } catch (err: any) {
      if (err?.message === 'REGISTERED_MEMBER_AUTH_REQUIRED') {
        return { success: false, error: 'Registered member authentication is required to end broadcast.' };
      }
      return { success: false, error: err?.message || 'Network error' };
    }
  }

  public async subscribeToBroadcast(broadcastId: string): Promise<SubscribeBroadcastResponse> {
    try {
      const headers = await this.getHeaders();
      const res = await fetch('/api/broadcast/subscribe', {
        method: 'POST',
        headers,
        body: JSON.stringify({ broadcastId }),
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        return {
          statusCode: res.status,
          ...(data as SubscribeBroadcastResponse),
        };
      }
      return {
        success: false,
        statusCode: res.status,
        code: `HTTP_${res.status}`,
        error: `Subscription endpoint returned HTTP ${res.status}.`,
      };
    } catch (err: any) {
      return { success: false, code: 'CLIENT_NETWORK_ERROR', error: err?.message || 'Subscription request failed' };
    }
  }

  public async sendViewerHeartbeat(
    broadcastId: string,
    viewerInstanceId?: string
  ): Promise<ViewerHeartbeatResponse> {
    if (!broadcastId) {
      return { success: false, viewerCountAvailable: false, error: 'broadcastId is required.' };
    }
    const instanceId = viewerInstanceId || getOrCreateViewerInstanceId();
    try {
      const headers = await this.getHeaders();
      const res = await fetch('/api/broadcast/viewer/heartbeat', {
        method: 'POST',
        headers,
        body: JSON.stringify({ broadcastId, viewerInstanceId: instanceId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && typeof data === 'object' && data.success) {
        return {
          statusCode: res.status,
          success: true,
          broadcastId: data.broadcastId || broadcastId,
          viewerCount:
            typeof data.viewerCount === 'number' && data.viewerCountAvailable === true
              ? data.viewerCount
              : undefined,
          viewerCountAvailable: Boolean(data.viewerCountAvailable),
        };
      }
      return {
        success: false,
        statusCode: res.status,
        viewerCountAvailable: false,
        code: data?.code,
        error: data?.error || 'Viewer heartbeat failed.',
      };
    } catch (err: any) {
      return {
        success: false,
        viewerCountAvailable: false,
        code: 'CLIENT_NETWORK_ERROR',
        error: err?.message || 'Viewer heartbeat network request failed.',
      };
    }
  }

  public async leaveViewer(
    broadcastId?: string,
    options?: { roomId?: string; keepalive?: boolean; viewerInstanceId?: string }
  ): Promise<ViewerHeartbeatResponse> {
    const instanceId = options?.viewerInstanceId || getOrCreateViewerInstanceId();
    try {
      const headers = await this.getHeaders();
      const res = await fetch('/api/broadcast/viewer/leave', {
        method: 'POST',
        headers,
        keepalive: Boolean(options?.keepalive),
        body: JSON.stringify({
          viewerInstanceId: instanceId,
          ...(broadcastId ? { broadcastId } : {}),
          ...(options?.roomId ? { roomId: options.roomId } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && typeof data === 'object' && data.success) {
        return {
          statusCode: res.status,
          success: true,
          broadcastId: data.broadcastId,
          viewerCount:
            typeof data.viewerCount === 'number' && data.viewerCountAvailable === true
              ? data.viewerCount
              : undefined,
          viewerCountAvailable: Boolean(data.viewerCountAvailable),
        };
      }
      return {
        success: false,
        statusCode: res.status,
        viewerCountAvailable: false,
        code: data?.code,
        error: data?.error || 'Viewer leave failed.',
      };
    } catch (err: any) {
      return {
        success: false,
        viewerCountAvailable: false,
        code: 'CLIENT_NETWORK_ERROR',
        error: err?.message || 'Viewer leave network request failed.',
      };
    }
  }

  /**
   * Publish local MediaStream tracks to a Cloudflare Calls SFU publisher session
   * and confirm live registry promotion only after SDP + ICE succeed.
   */
  public async publishStreamToSfu(params: {
    broadcast: RoomBroadcast;
    stream: MediaStream;
    createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  }): Promise<{
    success: boolean;
    peerConnection?: RTCPeerConnection;
    broadcast?: RoomBroadcast;
    diagnostics?: SanitizedIceDiagnostics;
    error?: string;
  }> {
    const { broadcast, stream } = params;
    if (!broadcast.sessionId) {
      return { success: false, error: 'Broadcast is missing SFU publisher sessionId.' };
    }

    const liveTracks = stream.getTracks().filter((t) => t.readyState !== 'ended');
    if (liveTracks.length === 0) {
      return { success: false, error: 'No active audio or video tracks captured from media source.' };
    }

    const fetchedIceServers = await this.fetchBroadcastIceServers();
    const iceServers =
      sanitizeClientIceServers(fetchedIceServers).length > 0
        ? sanitizeClientIceServers(fetchedIceServers)
        : DEFAULT_BROADCAST_ICE_SERVERS;

    const hasTurnServer = iceServers.some((s) => {
      const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      return urls.some((u) => /^turns?:/i.test(u)) && Boolean(s.username && s.credential);
    });

    const pc = params.createPeerConnection
      ? params.createPeerConnection({ iceServers })
      : new RTCPeerConnection({ iceServers });

    const candidateTypeSet = new Set<string>();
    const diagnostics: SanitizedIceDiagnostics = {
      iceServerCount: iceServers.length,
      hasTurnServer,
      iceGatheringState: pc.iceGatheringState || 'new',
      iceConnectionState: pc.iceConnectionState || 'new',
      connectionState: pc.connectionState || 'new',
      signalingState: (pc as any).signalingState || 'stable',
      candidateTypes: [],
      localHasCandidates: false,
      remoteHasCandidates: false,
      renegotiationAttempted: false,
    };

    const onTrackDiagCandidate = (ev: any) => {
      const candType = extractCandidateTypeFromEvent(ev);
      if (candType && !candidateTypeSet.has(candType)) {
        candidateTypeSet.add(candType);
        diagnostics.candidateTypes = Array.from(candidateTypeSet);
      }
    };
    const onTrackDiagState = () => {
      diagnostics.iceGatheringState = pc.iceGatheringState || diagnostics.iceGatheringState;
      diagnostics.iceConnectionState = pc.iceConnectionState || diagnostics.iceConnectionState;
      diagnostics.connectionState = pc.connectionState || diagnostics.connectionState;
      diagnostics.signalingState = (pc as any).signalingState || diagnostics.signalingState;
    };
    const detachDiagListeners = () => {
      pc.removeEventListener('icecandidate', onTrackDiagCandidate);
      pc.removeEventListener('icegatheringstatechange', onTrackDiagState);
      pc.removeEventListener('iceconnectionstatechange', onTrackDiagState);
      pc.removeEventListener('connectionstatechange', onTrackDiagState);
    };

    pc.addEventListener('icecandidate', onTrackDiagCandidate);
    pc.addEventListener('icegatheringstatechange', onTrackDiagState);
    pc.addEventListener('iceconnectionstatechange', onTrackDiagState);
    pc.addEventListener('connectionstatechange', onTrackDiagState);

    try {
      for (const track of liveTracks) {
        if (typeof pc.addTransceiver === 'function') {
          pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
        } else {
          pc.addTrack(track, stream);
        }
      }

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGatheringComplete(pc, 4000);

      const localDesc = pc.localDescription || offer;
      if (!localDesc?.sdp || !localDesc.sdp.trim()) {
        throw new Error('Failed to generate valid local WebRTC offer SDP.');
      }
      diagnostics.localHasCandidates =
        sdpContainsCandidates(localDesc.sdp) || candidateTypeSet.size > 0;
      onTrackDiagState();

      const { sfuTracks, trackMeta } = buildLocalTrackDescriptors(pc, broadcast.id);

      if (sfuTracks.length === 0) {
        throw new Error('Failed to map WebRTC transceiver MIDs for media publication.');
      }

      const pubRes = await this.publishTracks({
        broadcastId: broadcast.id,
        sessionId: broadcast.sessionId,
        sessionDescription: { type: localDesc.type, sdp: localDesc.sdp },
        tracks: sfuTracks,
        trackMeta,
        waitForIceConnected: true,
      });

      if (!pubRes.success || !pubRes.data) {
        throw new Error(pubRes.error || 'SFU track publication failed.');
      }

      if (pubRes.data.sessionDescription) {
        const remoteDesc = pubRes.data.sessionDescription;
        if (!remoteDesc.sdp || !remoteDesc.sdp.trim()) {
          throw new Error('SFU returned an empty remote SDP session description.');
        }
        diagnostics.remoteHasCandidates = sdpContainsCandidates(remoteDesc.sdp);
        await pc.setRemoteDescription(new RTCSessionDescription(remoteDesc));

        if (pubRes.data.requiresImmediateRenegotiation && remoteDesc.type === 'offer') {
          diagnostics.renegotiationAttempted = true;
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          await waitForIceGatheringComplete(pc, 4000);
          const ansDesc = pc.localDescription || answer;
          const renegRes = await this.renegotiateSession({
            sessionId: broadcast.sessionId,
            broadcastId: broadcast.id,
            sessionDescription: { type: ansDesc.type, sdp: ansDesc.sdp },
          });
          if (!renegRes.success) {
            throw new Error(renegRes.error || 'SFU publisher renegotiation failed.');
          }
          if (
            renegRes.data?.sessionDescription?.sdp &&
            (pc as any).signalingState === 'have-local-offer'
          ) {
            await pc.setRemoteDescription(
              new RTCSessionDescription(renegRes.data.sessionDescription)
            );
          }
        }
      }

      const iceStatus = await waitForPeerConnectionConnected(pc, 12000, diagnostics);
      if (!iceStatus.connected) {
        throw new Error(iceStatus.error || 'WebRTC connection to Cloudflare SFU could not be established.');
      }

      const liveRes = await this.heartbeatBroadcast(broadcast.id, 'live');
      if (!liveRes.success || !liveRes.broadcast) {
        throw new Error(liveRes.error || 'Failed to activate live broadcast state in durable registry.');
      }

      detachDiagListeners();
      return {
        success: true,
        peerConnection: pc,
        broadcast: liveRes.broadcast,
        diagnostics: iceStatus.diagnostics || diagnostics,
      };
    } catch (err: any) {
      detachDiagListeners();
      onTrackDiagState();
      try {
        pc.close();
      } catch {}
      return {
        success: false,
        diagnostics,
        error: err?.message || 'Failed to publish stream to Cloudflare Calls SFU.',
      };
    }
  }

  /**
   * Subscribe a viewer to an active room broadcast via Cloudflare Calls SFU
   * and complete the remote-offer -> local-answer renegotiation handshake.
   */
  public async subscribeViewerToSfu(params: {
    broadcastId: string;
    onRemoteStream?: (stream: MediaStream) => void;
    createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  }): Promise<{
    success: boolean;
    peerConnection?: RTCPeerConnection;
    remoteStream?: MediaStream;
    subscriberSessionId?: string;
    unavailable?: boolean;
    error?: string;
  }> {
    let subRes = await this.subscribeToBroadcast(params.broadcastId);

    // Retry once cleanly if broadcaster's ICE connection is finishing its handshake
    if (!subRes.success && (subRes.code === 'not_found_track_error' || subRes.statusCode === 409)) {
      await new Promise((r) => setTimeout(r, 900));
      subRes = await this.subscribeToBroadcast(params.broadcastId);
    }

    if (!subRes.success) {
      return {
        success: false,
        unavailable: subRes.unavailable,
        error: subRes.error || 'Failed to subscribe to broadcast.',
      };
    }

    if (!subRes.sessionId || !subRes.sfuOffer || !subRes.sfuOffer.sdp) {
      return {
        success: false,
        error: 'SFU did not return a valid subscriber session offer.',
      };
    }

    const iceServers = await this.fetchBroadcastIceServers();
    const pc = params.createPeerConnection
      ? params.createPeerConnection({ iceServers })
      : new RTCPeerConnection({ iceServers });
    const remoteStream = new MediaStream();

    pc.ontrack = (event: RTCTrackEvent) => {
      if (event.track && !remoteStream.getTracks().some((t) => t.id === event.track.id)) {
        remoteStream.addTrack(event.track);
      }
      if (Array.isArray(event.streams)) {
        for (const s of event.streams) {
          for (const t of s.getTracks()) {
            if (!remoteStream.getTracks().some((existing) => existing.id === t.id)) {
              remoteStream.addTrack(t);
            }
          }
        }
      }
      params.onRemoteStream?.(remoteStream);
    };

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(subRes.sfuOffer));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGatheringComplete(pc, 4000);

      const finalAnswer = pc.localDescription || answer;
      if (subRes.requiresImmediateRenegotiation !== false) {
        const renegRes = await this.renegotiateSession({
          sessionId: subRes.sessionId,
          broadcastId: params.broadcastId,
          subscriberToken: subRes.subscriberToken,
          sessionDescription: { type: finalAnswer.type, sdp: finalAnswer.sdp },
        });
        if (!renegRes.success) {
          throw new Error(renegRes.error || 'Failed to complete viewer SFU renegotiation.');
        }
      }

      return {
        success: true,
        peerConnection: pc,
        remoteStream,
        subscriberSessionId: subRes.sessionId,
      };
    } catch (err: any) {
      try {
        pc.close();
      } catch {}
      return {
        success: false,
        error: err?.message || 'Failed to establish viewer media stream.',
      };
    }
  }
}

export const broadcastService = new BroadcastService();
