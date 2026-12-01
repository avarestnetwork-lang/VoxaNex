import { ROOMS_CONFIG } from '../config/voxanexConfig';
import {
  BroadcastLifecycleStatus,
  BroadcastPublishedTrack,
  RoomBroadcast,
} from '../types';

export const BROADCAST_LEASE_TTL_MS = 60_000;
export const BROADCAST_HEARTBEAT_INTERVAL_MS = 15_000;
export const VIEWER_LEASE_TTL_MS = 45_000;
export const VIEWER_HEARTBEAT_INTERVAL_MS = 15_000;

export interface ViewerIdentity {
  viewerKey: string;
  viewerType: 'member' | 'guest';
  userId: string | null;
  guestSessionId: string | null;
}

export interface BroadcastDbEnv {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
}

export interface BroadcastRegistryResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  code?: string;
  error?: string;
}

const VALID_TRACK_KINDS = new Set(['audio', 'video']);
const VALID_ACTIVE_STATUSES = new Set<BroadcastLifecycleStatus>(['connecting', 'live', 'reconnecting']);

/**
 * Canonicalize room identifiers across slug, room-slug, or UUID-like forms
 * so all Worker isolates read and write the exact same room key.
 */
export function normalizeBroadcastRoomId(rawRoomId: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent((rawRoomId || '').trim());
    } catch {
      return (rawRoomId || '').trim();
    }
  })();
  const clean = decoded.trim();
  if (!clean) return '';

  const lower = clean.toLowerCase();
  const matched = ROOMS_CONFIG.find(
    (r) =>
      r.id.toLowerCase() === lower ||
      r.slug.toLowerCase() === lower ||
      `room-${r.slug.toLowerCase()}` === lower
  );
  return matched ? matched.id : clean;
}

export function sanitizePublishedTracks(rawTracks: unknown): BroadcastPublishedTrack[] {
  if (!Array.isArray(rawTracks)) return [];
  const clean: BroadcastPublishedTrack[] = [];
  const seen = new Set<string>();

  for (const item of rawTracks) {
    if (!item || typeof item !== 'object') continue;
    const rawName = typeof (item as any).trackName === 'string' ? (item as any).trackName.trim() : '';
    const rawMid = typeof (item as any).mid === 'string' ? (item as any).mid.trim() : undefined;
    const rawKind = typeof (item as any).kind === 'string' ? (item as any).kind.trim().toLowerCase() : '';
    const kind: 'audio' | 'video' = VALID_TRACK_KINDS.has(rawKind)
      ? (rawKind as 'audio' | 'video')
      : rawName.toLowerCase().includes('audio')
      ? 'audio'
      : 'video';

    if (!rawName || seen.has(rawName)) continue;
    seen.add(rawName);
    clean.push({
      trackName: rawName.slice(0, 128),
      ...(rawMid ? { mid: rawMid.slice(0, 64) } : {}),
      kind,
    });
  }

  return clean;
}

export function rowToRoomBroadcast(row: any): RoomBroadcast {
  const startedAtMs = row.started_at ? new Date(row.started_at).getTime() : Date.now();
  const heartbeatAtMs = row.last_heartbeat_at ? new Date(row.last_heartbeat_at).getTime() : startedAtMs;
  const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : heartbeatAtMs + BROADCAST_LEASE_TTL_MS;

  return {
    id: String(row.id),
    roomId: String(row.room_id),
    broadcasterId: String(row.broadcaster_id),
    broadcasterNickname: String(row.broadcaster_nickname || 'Broadcaster'),
    broadcasterAvatar: String(row.broadcaster_avatar || '👤'),
    sessionId: typeof row.sfu_session_id === 'string' ? row.sfu_session_id : undefined,
    tracks: sanitizePublishedTracks(row.published_tracks),
    status: (row.status as BroadcastLifecycleStatus) || 'connecting',
    startedAt: Number.isFinite(startedAtMs) ? startedAtMs : Date.now(),
    lastHeartbeatAt: Number.isFinite(heartbeatAtMs) ? heartbeatAtMs : undefined,
    expiresAt: Number.isFinite(expiresAtMs) ? expiresAtMs : undefined,
    viewerCount: typeof row.viewer_count === 'number' ? row.viewer_count : 0,
    viewerCountAvailable: Boolean(row.viewer_count_available),
    sourceType: row.source_type === 'local_video' ? 'local_video' : 'camera',
    videoFileName: typeof row.video_file_name === 'string' ? row.video_file_name : undefined,
    isLooping: Boolean(row.is_looping),
  };
}

function classifySupabaseRegistryError(httpStatus: number, bodyText: string): {
  status: number;
  code: string;
  error: string;
} {
  const lower = (bodyText || '').toLowerCase();
  if (
    lower.includes('42p01') ||
    lower.includes('pgrst205') ||
    lower.includes('room_broadcasts') && (lower.includes('does not exist') || lower.includes('schema cache') || lower.includes('could not find'))
  ) {
    return {
      status: 503,
      code: 'BROADCAST_REGISTRY_SCHEMA_MISSING',
      error: 'Durable broadcast registry table (public.room_broadcasts) is not provisioned. Apply migration 20261129000001_room_broadcasts_registry.sql.',
    };
  }
  return {
    status: httpStatus >= 400 && httpStatus < 500 ? httpStatus : 502,
    code: 'BROADCAST_REGISTRY_ERROR',
    error: `Broadcast registry operation failed (HTTP ${httpStatus}).`,
  };
}

function getDbHeaders(serviceKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function validateDbEnv(dbEnv: BroadcastDbEnv): { ok: true; url: string; key: string } | { ok: false; res: BroadcastRegistryResult<never> } {
  const url = (dbEnv.supabaseUrl || '').trim().replace(/\/+$/, '');
  const key = (dbEnv.supabaseServiceKey || '').trim();
  if (!url || !key) {
    return {
      ok: false,
      res: {
        ok: false,
        status: 503,
        code: 'BROADCAST_REGISTRY_UNAVAILABLE',
        error: 'Service Unavailable: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for cross-session broadcast persistence.',
      },
    };
  }
  return { ok: true, url, key };
}

/**
 * Derive a tamper-proof server-side viewer identity exclusively from verified auth output.
 */
export function deriveViewerIdentity(params: {
  verifiedUserId: string;
  isGuestCaller: boolean;
  guestSession?: { id: string } | null;
}): ViewerIdentity | null {
  const uid = typeof params.verifiedUserId === 'string' ? params.verifiedUserId.trim() : '';
  if (params.isGuestCaller) {
    const guestId =
      (params.guestSession?.id && String(params.guestSession.id).trim()) || uid;
    if (!guestId) return null;
    return {
      viewerKey: `guest:${guestId}`,
      viewerType: 'guest',
      userId: null,
      guestSessionId: guestId,
    };
  }
  if (!uid) return null;
  return {
    viewerKey: `member:${uid}`,
    viewerType: 'member',
    userId: uid,
    guestSessionId: null,
  };
}

const VIEWER_INSTANCE_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidViewerInstanceId(raw: unknown): raw is string {
  return typeof raw === 'string' && VIEWER_INSTANCE_UUID_REGEX.test(raw.trim());
}

/**
 * Expire any stale leases for a room/broadcaster cleanly without affecting live heartbeating broadcasts.
 */
export async function reapExpiredBroadcasts(
  dbEnv: BroadcastDbEnv,
  roomId?: string,
  nowMs: number = Date.now()
): Promise<void> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return;

  const nowIso = new Date(nowMs).toISOString();
  const filters = [
    `status=in.(connecting,live,reconnecting)`,
    `expires_at=lte.${encodeURIComponent(nowIso)}`,
  ];
  if (roomId) {
    filters.push(`room_id=eq.${encodeURIComponent(normalizeBroadcastRoomId(roomId))}`);
  }

  try {
    const res = await fetch(`${envCheck.url}/rest/v1/room_broadcasts?${filters.join('&')}`, {
      method: 'PATCH',
      headers: getDbHeaders(envCheck.key, { Prefer: 'return=representation' }),
      body: JSON.stringify({
        status: 'ended',
        viewer_count: 0,
        ended_at: nowIso,
        ended_reason: 'heartbeat_expired',
        updated_at: nowIso,
      }),
    });
    if (res.ok) {
      const reapedRows: any[] = await res.json().catch(() => []);
      if (Array.isArray(reapedRows) && reapedRows.length > 0) {
        await Promise.all(
          reapedRows
            .map((r) => (r?.id ? String(r.id) : ''))
            .filter(Boolean)
            .map((id) => closeBroadcastViewersForBroadcast(dbEnv, id, nowMs))
        );
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

export async function reapExpiredBroadcastViewers(
  dbEnv: BroadcastDbEnv,
  options?: { broadcastId?: string; roomId?: string },
  nowMs: number = Date.now()
): Promise<void> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return;

  const nowIso = new Date(nowMs).toISOString();
  const filters = [
    `left_at=is.null`,
    `expires_at=lte.${encodeURIComponent(nowIso)}`,
  ];
  if (options?.broadcastId) {
    filters.push(`broadcast_id=eq.${encodeURIComponent(options.broadcastId.trim())}`);
  }
  if (options?.roomId) {
    filters.push(`room_id=eq.${encodeURIComponent(normalizeBroadcastRoomId(options.roomId))}`);
  }

  try {
    await fetch(`${envCheck.url}/rest/v1/room_broadcast_viewers?${filters.join('&')}`, {
      method: 'PATCH',
      headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
      body: JSON.stringify({
        left_at: nowIso,
        updated_at: nowIso,
      }),
    });
  } catch {
    // Non-fatal cleanup
  }
}

export async function closeBroadcastViewersForBroadcast(
  dbEnv: BroadcastDbEnv,
  broadcastId: string,
  nowMs: number = Date.now()
): Promise<void> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok || !broadcastId) return;

  const nowIso = new Date(nowMs).toISOString();
  try {
    await fetch(
      `${envCheck.url}/rest/v1/room_broadcast_viewers?broadcast_id=eq.${encodeURIComponent(broadcastId)}&left_at=is.null`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          left_at: nowIso,
          updated_at: nowIso,
        }),
      }
    );
  } catch {
    // Non-fatal cleanup
  }
}

export async function countActiveBroadcastViewers(
  dbEnv: BroadcastDbEnv,
  params: {
    broadcastIds: string[];
    roomId?: string;
    broadcasterIdByBroadcastId?: Map<string, string>;
  },
  nowMs: number = Date.now()
): Promise<{ available: boolean; counts: Map<string, number> }> {
  const counts = new Map<string, number>();
  const cleanIds = Array.from(
    new Set(params.broadcastIds.map((id) => id.trim()).filter(Boolean))
  );
  if (cleanIds.length === 0) {
    return { available: true, counts };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) {
    return { available: false, counts };
  }

  const canonicalRoomId = params.roomId ? normalizeBroadcastRoomId(params.roomId) : '';
  const nowIso = new Date(nowMs).toISOString();

  await reapExpiredBroadcastViewers(
    dbEnv,
    {
      ...(cleanIds.length === 1 ? { broadcastId: cleanIds[0] } : {}),
      ...(canonicalRoomId ? { roomId: canonicalRoomId } : {}),
    },
    nowMs
  );

  try {
    const filters = [
      `broadcast_id=in.(${cleanIds.map((id) => encodeURIComponent(id)).join(',')})`,
      `left_at=is.null`,
      `expires_at=gt.${encodeURIComponent(nowIso)}`,
      `select=broadcast_id,room_id,viewer_key,user_id`,
    ];
    if (canonicalRoomId) {
      filters.push(`room_id=eq.${encodeURIComponent(canonicalRoomId)}`);
    }

    const res = await fetch(`${envCheck.url}/rest/v1/room_broadcast_viewers?${filters.join('&')}`, {
      headers: getDbHeaders(envCheck.key),
    });
    if (!res.ok) {
      return { available: false, counts };
    }

    const rows: any[] = await res.json().catch(() => null as any);
    if (!Array.isArray(rows)) {
      return { available: false, counts };
    }

    const setsByBroadcast = new Map<string, Set<string>>();
    for (const id of cleanIds) {
      setsByBroadcast.set(id, new Set<string>());
    }

    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const bid = typeof row.broadcast_id === 'string' ? row.broadcast_id : '';
      const vKey = typeof row.viewer_key === 'string' ? row.viewer_key : '';
      if (!bid || !vKey || !setsByBroadcast.has(bid)) continue;
      if (canonicalRoomId && row.room_id && normalizeBroadcastRoomId(String(row.room_id)) !== canonicalRoomId) {
        continue;
      }
      const broadcasterId = params.broadcasterIdByBroadcastId?.get(bid);
      if (broadcasterId && (row.user_id === broadcasterId || vKey === `member:${broadcasterId}`)) {
        continue;
      }
      setsByBroadcast.get(bid)!.add(vKey);
    }

    for (const [bid, set] of setsByBroadcast.entries()) {
      counts.set(bid, set.size);
    }
    return { available: true, counts };
  } catch {
    return { available: false, counts };
  }
}

async function syncBroadcastViewerCountColumn(
  dbEnv: BroadcastDbEnv,
  broadcastId: string,
  viewerCount: number
): Promise<void> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return;
  try {
    await fetch(
      `${envCheck.url}/rest/v1/room_broadcasts?id=eq.${encodeURIComponent(broadcastId)}`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          viewer_count: Math.max(0, Math.floor(viewerCount)),
        }),
      }
    );
  } catch {
    // Non-fatal denormalized cache sync
  }
}

export async function createBroadcastRecord(
  dbEnv: BroadcastDbEnv,
  params: {
    id: string;
    roomId: string;
    broadcasterId: string;
    broadcasterNickname: string;
    broadcasterAvatar: string;
    sessionId: string;
    sourceType: 'camera' | 'local_video';
    videoFileName?: string;
    isLooping: boolean;
  },
  nowMs: number = Date.now()
): Promise<BroadcastRegistryResult<RoomBroadcast>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const canonicalRoomId = normalizeBroadcastRoomId(params.roomId);
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + BROADCAST_LEASE_TTL_MS).toISOString();

  // Supersede any stale/previous unclosed broadcast from this same broadcaster in this room
  // so duplicate ghost entries never accumulate across reconnects/refreshes.
  try {
    const supersedeRes = await fetch(
      `${envCheck.url}/rest/v1/room_broadcasts?broadcaster_id=eq.${encodeURIComponent(params.broadcasterId)}&room_id=eq.${encodeURIComponent(canonicalRoomId)}&status=in.(connecting,live,reconnecting)`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          status: 'ended',
          ended_at: nowIso,
          ended_reason: 'superseded_by_new_broadcast',
          updated_at: nowIso,
        }),
      }
    );
    if (!supersedeRes.ok) {
      const errText = await supersedeRes.text().catch(() => '');
      const classified = classifySupabaseRegistryError(supersedeRes.status, errText);
      return { ok: false, ...classified };
    }

    const insertRes = await fetch(`${envCheck.url}/rest/v1/room_broadcasts`, {
      method: 'POST',
      headers: getDbHeaders(envCheck.key, { Prefer: 'return=representation' }),
      body: JSON.stringify({
        id: params.id,
        room_id: canonicalRoomId,
        broadcaster_id: params.broadcasterId,
        broadcaster_nickname: params.broadcasterNickname,
        broadcaster_avatar: params.broadcasterAvatar || '👤',
        sfu_session_id: params.sessionId,
        status: 'connecting',
        published_tracks: [],
        source_type: params.sourceType,
        video_file_name: params.videoFileName ?? null,
        is_looping: params.isLooping,
        viewer_count: 0,
        started_at: nowIso,
        last_heartbeat_at: nowIso,
        expires_at: expiresIso,
        created_at: nowIso,
        updated_at: nowIso,
      }),
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      const classified = classifySupabaseRegistryError(insertRes.status, errText);
      return { ok: false, ...classified };
    }

    const rows: any[] = await insertRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return {
        ok: false,
        status: 502,
        code: 'BROADCAST_REGISTRY_EMPTY_INSERT',
        error: 'Durable broadcast record was not returned after creation.',
      };
    }

    return {
      ok: true,
      status: 200,
      data: rowToRoomBroadcast(rows[0]),
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'BROADCAST_REGISTRY_NETWORK_ERROR',
      error: 'Failed to persist broadcast session to durable registry.',
    };
  }
}

export async function listActiveRoomBroadcasts(
  dbEnv: BroadcastDbEnv,
  rawRoomId: string,
  nowMs: number = Date.now()
): Promise<BroadcastRegistryResult<RoomBroadcast[]>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const canonicalRoomId = normalizeBroadcastRoomId(rawRoomId);
  if (!canonicalRoomId) {
    return { ok: true, status: 200, data: [] };
  }

  const nowIso = new Date(nowMs).toISOString();

  // Best-effort expire stale entries for this room before querying
  await reapExpiredBroadcasts(dbEnv, canonicalRoomId, nowMs);

  try {
    const queryUrl =
      `${envCheck.url}/rest/v1/room_broadcasts` +
      `?room_id=eq.${encodeURIComponent(canonicalRoomId)}` +
      `&status=eq.live` +
      `&expires_at=gt.${encodeURIComponent(nowIso)}` +
      `&order=started_at.desc` +
      `&select=*`;

    const res = await fetch(queryUrl, {
      headers: getDbHeaders(envCheck.key),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const classified = classifySupabaseRegistryError(res.status, errText);
      return { ok: false, ...classified };
    }

    const rows: any[] = await res.json().catch(() => []);
    if (!Array.isArray(rows)) {
      return {
        ok: false,
        status: 502,
        code: 'BROADCAST_REGISTRY_MALFORMED',
        error: 'Unexpected response from broadcast registry.',
      };
    }

    // Only expose broadcasts that actually have published SFU tracks and are within lease
    const broadcasts = rows
      .map(rowToRoomBroadcast)
      .filter(
        (b) =>
          b.status === 'live' &&
          Boolean(b.sessionId) &&
          Array.isArray(b.tracks) &&
          b.tracks.length > 0 &&
          (!b.expiresAt || b.expiresAt > nowMs)
      );

    if (broadcasts.length > 0) {
      const broadcasterIdByBroadcastId = new Map<string, string>();
      for (const b of broadcasts) {
        broadcasterIdByBroadcastId.set(b.id, b.broadcasterId);
      }
      const viewerCountsRes = await countActiveBroadcastViewers(
        dbEnv,
        {
          broadcastIds: broadcasts.map((b) => b.id),
          roomId: canonicalRoomId,
          broadcasterIdByBroadcastId,
        },
        nowMs
      );
      if (viewerCountsRes.available) {
        for (const b of broadcasts) {
          b.viewerCount = viewerCountsRes.counts.get(b.id) ?? 0;
          b.viewerCountAvailable = true;
        }
      } else {
        for (const b of broadcasts) {
          b.viewerCount = 0;
          b.viewerCountAvailable = false;
        }
      }
    }

    return { ok: true, status: 200, data: broadcasts };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'BROADCAST_REGISTRY_NETWORK_ERROR',
      error: 'Failed to query durable broadcast registry.',
    };
  }
}

export async function getBroadcastById(
  dbEnv: BroadcastDbEnv,
  broadcastId: string,
  nowMs: number = Date.now()
): Promise<BroadcastRegistryResult<RoomBroadcast>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const cleanId = (broadcastId || '').trim();
  if (!cleanId) {
    return { ok: false, status: 400, code: 'INVALID_BROADCAST_ID', error: 'broadcastId is required.' };
  }

  try {
    const res = await fetch(
      `${envCheck.url}/rest/v1/room_broadcasts?id=eq.${encodeURIComponent(cleanId)}&select=*`,
      { headers: getDbHeaders(envCheck.key) }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const classified = classifySupabaseRegistryError(res.status, errText);
      return { ok: false, ...classified };
    }

    const rows: any[] = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: false, status: 404, code: 'BROADCAST_NOT_FOUND', error: 'Broadcast session not found.' };
    }

    const broadcast = rowToRoomBroadcast(rows[0]);
    if (
      VALID_ACTIVE_STATUSES.has(broadcast.status) &&
      broadcast.expiresAt !== undefined &&
      broadcast.expiresAt <= nowMs
    ) {
      // Mark expired lease as ended durably
      const nowIso = new Date(nowMs).toISOString();
      await fetch(`${envCheck.url}/rest/v1/room_broadcasts?id=eq.${encodeURIComponent(cleanId)}`, {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          status: 'ended',
          viewer_count: 0,
          ended_at: nowIso,
          ended_reason: 'heartbeat_expired',
          updated_at: nowIso,
        }),
      }).catch(() => {});
      await closeBroadcastViewersForBroadcast(dbEnv, cleanId, nowMs);
      broadcast.status = 'ended';
      broadcast.viewerCount = 0;
    }

    return { ok: true, status: 200, data: broadcast };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'BROADCAST_REGISTRY_NETWORK_ERROR',
      error: 'Failed to look up broadcast session.',
    };
  }
}

export async function markBroadcastPublished(
  dbEnv: BroadcastDbEnv,
  params: {
    broadcastId: string;
    broadcasterId: string;
    sessionId: string;
    tracks: BroadcastPublishedTrack[];
    promoteToLive: boolean;
  },
  nowMs: number = Date.now()
): Promise<BroadcastRegistryResult<RoomBroadcast>> {
  const existing = await getBroadcastById(dbEnv, params.broadcastId, nowMs);
  if (!existing.ok || !existing.data) return existing;

  const b = existing.data;
  if (b.broadcasterId !== params.broadcasterId) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_BROADCAST_OWNER',
      error: 'Unauthorized: Only the broadcaster can publish tracks to this broadcast.',
    };
  }
  if (b.sessionId !== params.sessionId) {
    return {
      ok: false,
      status: 403,
      code: 'SFU_SESSION_MISMATCH',
      error: 'SFU session mismatch for this broadcast.',
    };
  }
  if (b.status === 'ended') {
    return {
      ok: false,
      status: 409,
      code: 'BROADCAST_ALREADY_ENDED',
      error: 'Broadcast session has already ended or expired.',
    };
  }

  const cleanTracks = sanitizePublishedTracks(params.tracks);
  if (cleanTracks.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'NO_PUBLISHED_TRACKS',
      error: 'At least one valid published audio or video track is required.',
    };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + BROADCAST_LEASE_TTL_MS).toISOString();
  const mergedTracks = sanitizePublishedTracks([...(b.tracks || []), ...cleanTracks]);
  const nextStatus: BroadcastLifecycleStatus = params.promoteToLive ? 'live' : 'connecting';

  try {
    const res = await fetch(
      `${envCheck.url}/rest/v1/room_broadcasts?id=eq.${encodeURIComponent(params.broadcastId)}&broadcaster_id=eq.${encodeURIComponent(params.broadcasterId)}`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=representation' }),
        body: JSON.stringify({
          published_tracks: mergedTracks,
          status: nextStatus,
          last_heartbeat_at: nowIso,
          expires_at: expiresIso,
          updated_at: nowIso,
        }),
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const classified = classifySupabaseRegistryError(res.status, errText);
      return { ok: false, ...classified };
    }

    const rows: any[] = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: false, status: 404, code: 'BROADCAST_NOT_FOUND', error: 'Broadcast session not found.' };
    }

    return { ok: true, status: 200, data: rowToRoomBroadcast(rows[0]) };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'BROADCAST_REGISTRY_NETWORK_ERROR',
      error: 'Failed to update published tracks in durable registry.',
    };
  }
}

export async function renewBroadcastHeartbeat(
  dbEnv: BroadcastDbEnv,
  params: {
    broadcastId: string;
    broadcasterId: string;
    requestedStatus?: BroadcastLifecycleStatus;
  },
  nowMs: number = Date.now()
): Promise<BroadcastRegistryResult<RoomBroadcast>> {
  const existing = await getBroadcastById(dbEnv, params.broadcastId, nowMs);
  if (!existing.ok || !existing.data) return existing;

  const b = existing.data;
  if (b.broadcasterId !== params.broadcasterId) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_BROADCAST_OWNER',
      error: 'Unauthorized: Only the broadcaster can send heartbeats for this broadcast.',
    };
  }
  if (b.status === 'ended') {
    return {
      ok: false,
      status: 409,
      code: 'BROADCAST_ENDED',
      error: 'Cannot renew heartbeat for an ended or expired broadcast.',
    };
  }

  let nextStatus: BroadcastLifecycleStatus = b.status;
  if (params.requestedStatus && VALID_ACTIVE_STATUSES.has(params.requestedStatus)) {
    if (params.requestedStatus === 'live' && (!b.tracks || b.tracks.length === 0)) {
      return {
        ok: false,
        status: 409,
        code: 'NO_PUBLISHED_TRACKS',
        error: 'Cannot transition broadcast to LIVE before SFU tracks are published.',
      };
    }
    nextStatus = params.requestedStatus;
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + BROADCAST_LEASE_TTL_MS).toISOString();

  try {
    const res = await fetch(
      `${envCheck.url}/rest/v1/room_broadcasts?id=eq.${encodeURIComponent(params.broadcastId)}&broadcaster_id=eq.${encodeURIComponent(params.broadcasterId)}`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=representation' }),
        body: JSON.stringify({
          status: nextStatus,
          last_heartbeat_at: nowIso,
          expires_at: expiresIso,
          updated_at: nowIso,
        }),
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const classified = classifySupabaseRegistryError(res.status, errText);
      return { ok: false, ...classified };
    }

    const rows: any[] = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: false, status: 404, code: 'BROADCAST_NOT_FOUND', error: 'Broadcast session not found.' };
    }

    const updatedBroadcast = rowToRoomBroadcast(rows[0]);
    const viewerCountsRes = await countActiveBroadcastViewers(
      dbEnv,
      {
        broadcastIds: [updatedBroadcast.id],
        roomId: updatedBroadcast.roomId,
        broadcasterIdByBroadcastId: new Map([[updatedBroadcast.id, updatedBroadcast.broadcasterId]]),
      },
      nowMs
    );
    if (viewerCountsRes.available) {
      const count = viewerCountsRes.counts.get(updatedBroadcast.id) ?? 0;
      updatedBroadcast.viewerCount = count;
      updatedBroadcast.viewerCountAvailable = true;
      await syncBroadcastViewerCountColumn(dbEnv, updatedBroadcast.id, count);
    } else {
      updatedBroadcast.viewerCount = 0;
      updatedBroadcast.viewerCountAvailable = false;
    }

    return { ok: true, status: 200, data: updatedBroadcast };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'BROADCAST_REGISTRY_NETWORK_ERROR',
      error: 'Failed to renew broadcast heartbeat.',
    };
  }
}

export async function endBroadcastRecord(
  dbEnv: BroadcastDbEnv,
  params: {
    broadcastId: string;
    broadcasterId: string;
    reason?: string;
  },
  nowMs: number = Date.now()
): Promise<BroadcastRegistryResult<RoomBroadcast>> {
  const existing = await getBroadcastById(dbEnv, params.broadcastId, nowMs);
  if (!existing.ok || !existing.data) return existing;

  const b = existing.data;
  if (b.broadcasterId !== params.broadcasterId) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_BROADCAST_OWNER',
      error: 'Unauthorized: Only the broadcaster can end this stream.',
    };
  }

  if (b.status === 'ended') {
    return { ok: true, status: 200, data: b };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const nowIso = new Date(nowMs).toISOString();
  const cleanReason =
    typeof params.reason === 'string' && params.reason.trim().length > 0
      ? params.reason.trim().slice(0, 64)
      : 'ended_by_broadcaster';

  try {
    const res = await fetch(
      `${envCheck.url}/rest/v1/room_broadcasts?id=eq.${encodeURIComponent(params.broadcastId)}&broadcaster_id=eq.${encodeURIComponent(params.broadcasterId)}`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=representation' }),
        body: JSON.stringify({
          status: 'ended',
          viewer_count: 0,
          ended_at: nowIso,
          ended_reason: cleanReason,
          updated_at: nowIso,
        }),
      }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const classified = classifySupabaseRegistryError(res.status, errText);
      return { ok: false, ...classified };
    }

    await closeBroadcastViewersForBroadcast(dbEnv, params.broadcastId, nowMs);

    const rows: any[] = await res.json().catch(() => []);
    return {
      ok: true,
      status: 200,
      data: rows[0] ? rowToRoomBroadcast(rows[0]) : { ...b, status: 'ended', viewerCount: 0 },
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'BROADCAST_REGISTRY_NETWORK_ERROR',
      error: 'Failed to end broadcast in durable registry.',
    };
  }
}

export async function upsertBroadcastViewerLease(
  dbEnv: BroadcastDbEnv,
  params: {
    broadcastId: string;
    viewer: ViewerIdentity;
    viewerInstanceId: string;
  },
  nowMs: number = Date.now()
): Promise<
  BroadcastRegistryResult<{
    broadcastId: string;
    viewerCount: number;
    viewerCountAvailable: boolean;
  }>
> {
  if (!isValidViewerInstanceId(params.viewerInstanceId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_VIEWER_INSTANCE_ID',
      error: 'Valid viewerInstanceId UUID is required.',
    };
  }
  const cleanInstanceId = params.viewerInstanceId.trim().toLowerCase();

  const existing = await getBroadcastById(dbEnv, params.broadcastId, nowMs);
  if (!existing.ok || !existing.data) return existing as BroadcastRegistryResult<any>;

  const b = existing.data;
  if (b.status !== 'live' || !Array.isArray(b.tracks) || b.tracks.length === 0) {
    return {
      ok: false,
      status: 409,
      code: 'BROADCAST_NOT_LIVE',
      error: 'Broadcast session is not currently live.',
    };
  }

  if (
    (params.viewer.userId && params.viewer.userId === b.broadcasterId) ||
    params.viewer.viewerKey === `member:${b.broadcasterId}`
  ) {
    return {
      ok: false,
      status: 400,
      code: 'BROADCASTER_CANNOT_BE_VIEWER',
      error: 'Broadcasters cannot be counted as viewers of their own broadcast.',
    };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + VIEWER_LEASE_TTL_MS).toISOString();

  try {
    // Ensure THIS tab instance moving into a broadcast never remains active on a previous broadcast/room,
    // without closing other open tabs belonging to the same authenticated viewer or guest session.
    await fetch(
      `${envCheck.url}/rest/v1/room_broadcast_viewers?viewer_key=eq.${encodeURIComponent(params.viewer.viewerKey)}&viewer_instance_id=eq.${encodeURIComponent(cleanInstanceId)}&broadcast_id=neq.${encodeURIComponent(b.id)}&left_at=is.null`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          left_at: nowIso,
          updated_at: nowIso,
        }),
      }
    ).catch(() => {});

    const upsertRes = await fetch(
      `${envCheck.url}/rest/v1/room_broadcast_viewers?on_conflict=broadcast_id,viewer_key,viewer_instance_id`,
      {
        method: 'POST',
        headers: getDbHeaders(envCheck.key, {
          Prefer: 'resolution=merge-duplicates,return=representation',
        }),
        body: JSON.stringify({
          broadcast_id: b.id,
          room_id: b.roomId,
          viewer_key: params.viewer.viewerKey,
          viewer_instance_id: cleanInstanceId,
          viewer_type: params.viewer.viewerType,
          user_id: params.viewer.userId,
          guest_session_id: params.viewer.guestSessionId,
          joined_at: nowIso,
          last_heartbeat_at: nowIso,
          expires_at: expiresIso,
          left_at: null,
          updated_at: nowIso,
        }),
      }
    );

    if (!upsertRes.ok) {
      // Fail safe to unavailable count if migration has not yet been provisioned
      return {
        ok: true,
        status: 200,
        data: {
          broadcastId: b.id,
          viewerCount: 0,
          viewerCountAvailable: false,
        },
      };
    }

    const countsRes = await countActiveBroadcastViewers(
      dbEnv,
      {
        broadcastIds: [b.id],
        roomId: b.roomId,
        broadcasterIdByBroadcastId: new Map([[b.id, b.broadcasterId]]),
      },
      nowMs
    );

    if (!countsRes.available) {
      return {
        ok: true,
        status: 200,
        data: {
          broadcastId: b.id,
          viewerCount: 0,
          viewerCountAvailable: false,
        },
      };
    }

    const count = countsRes.counts.get(b.id) ?? 0;
    await syncBroadcastViewerCountColumn(dbEnv, b.id, count);

    return {
      ok: true,
      status: 200,
      data: {
        broadcastId: b.id,
        viewerCount: count,
        viewerCountAvailable: true,
      },
    };
  } catch {
    return {
      ok: true,
      status: 200,
      data: {
        broadcastId: b.id,
        viewerCount: 0,
        viewerCountAvailable: false,
      },
    };
  }
}

export async function leaveBroadcastViewerLease(
  dbEnv: BroadcastDbEnv,
  params: {
    broadcastId?: string;
    roomId?: string;
    viewer: ViewerIdentity;
    viewerInstanceId: string;
  },
  nowMs: number = Date.now()
): Promise<
  BroadcastRegistryResult<{
    broadcastId?: string;
    viewerCount: number;
    viewerCountAvailable: boolean;
  }>
> {
  if (!isValidViewerInstanceId(params.viewerInstanceId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_VIEWER_INSTANCE_ID',
      error: 'Valid viewerInstanceId UUID is required.',
    };
  }
  const cleanInstanceId = params.viewerInstanceId.trim().toLowerCase();

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;

  const cleanBroadcastId = typeof params.broadcastId === 'string' ? params.broadcastId.trim() : '';
  const canonicalRoomId = params.roomId ? normalizeBroadcastRoomId(params.roomId) : '';
  const nowIso = new Date(nowMs).toISOString();

  const filters = [
    `viewer_key=eq.${encodeURIComponent(params.viewer.viewerKey)}`,
    `viewer_instance_id=eq.${encodeURIComponent(cleanInstanceId)}`,
    `left_at=is.null`,
  ];
  if (cleanBroadcastId) {
    filters.push(`broadcast_id=eq.${encodeURIComponent(cleanBroadcastId)}`);
  } else if (canonicalRoomId) {
    filters.push(`room_id=eq.${encodeURIComponent(canonicalRoomId)}`);
  }

  try {
    const patchRes = await fetch(
      `${envCheck.url}/rest/v1/room_broadcast_viewers?${filters.join('&')}`,
      {
        method: 'PATCH',
        headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }),
        body: JSON.stringify({
          left_at: nowIso,
          updated_at: nowIso,
        }),
      }
    );

    if (!patchRes.ok) {
      return {
        ok: true,
        status: 200,
        data: {
          ...(cleanBroadcastId ? { broadcastId: cleanBroadcastId } : {}),
          viewerCount: 0,
          viewerCountAvailable: false,
        },
      };
    }

    if (cleanBroadcastId) {
      const existing = await getBroadcastById(dbEnv, cleanBroadcastId, nowMs);
      const broadcasterId = existing.ok && existing.data ? existing.data.broadcasterId : undefined;
      const roomId = existing.ok && existing.data ? existing.data.roomId : canonicalRoomId || undefined;
      const countsRes = await countActiveBroadcastViewers(
        dbEnv,
        {
          broadcastIds: [cleanBroadcastId],
          ...(roomId ? { roomId } : {}),
          ...(broadcasterId
            ? { broadcasterIdByBroadcastId: new Map([[cleanBroadcastId, broadcasterId]]) }
            : {}),
        },
        nowMs
      );
      if (countsRes.available) {
        const count = countsRes.counts.get(cleanBroadcastId) ?? 0;
        await syncBroadcastViewerCountColumn(dbEnv, cleanBroadcastId, count);
        return {
          ok: true,
          status: 200,
          data: {
            broadcastId: cleanBroadcastId,
            viewerCount: count,
            viewerCountAvailable: true,
          },
        };
      }
    }

    return {
      ok: true,
      status: 200,
      data: {
        ...(cleanBroadcastId ? { broadcastId: cleanBroadcastId } : {}),
        viewerCount: 0,
        viewerCountAvailable: false,
      },
    };
  } catch {
    return {
      ok: true,
      status: 200,
      data: {
        ...(cleanBroadcastId ? { broadcastId: cleanBroadcastId } : {}),
        viewerCount: 0,
        viewerCountAvailable: false,
      },
    };
  }
}
