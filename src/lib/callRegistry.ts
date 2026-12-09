import { CallMediaKind, CallOutcome, CallSessionData, CallSessionStatus, WebRTCSignal } from '../types';

export const CALL_RING_TIMEOUT_MS = 30_000;
export const CALL_CONNECTING_STALE_TTL_MS = 180_000;
export const CALL_CONNECTING_SIGNAL_GRACE_MS = 90_000;
export const CALL_ACTIVE_STALE_TTL_MS = 2 * 60 * 60 * 1000;

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ALLOWED_SIGNAL_TYPES = ['offer', 'answer', 'ice_candidate', 'mute_state', 'hangup'] as const;
export type AllowedSignalType = (typeof ALLOWED_SIGNAL_TYPES)[number];

export interface CallDbEnv {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
}

export interface CallRegistryResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  code?: string;
  outcome?: CallOutcome;
  error?: string;
  timedOutCalls?: CallSessionData[];
  alreadyTerminal?: boolean;
}

interface ProfileSummary {
  nickname: string;
  avatar: string;
  isGuest?: boolean;
}

export interface ParticipantCallCapabilities {
  id: string;
  exists: boolean;
  isGuest: boolean;
  activeGuestSession: boolean;
  nickname: string;
  avatar: string;
  audioCallEnabled: boolean;
  videoCallEnabled: boolean;
}

function validateDbEnv(
  dbEnv: CallDbEnv
): { ok: true; url: string; key: string } | { ok: false; res: CallRegistryResult<never> } {
  const url = (dbEnv.supabaseUrl || '').trim().replace(/\/+$/, '');
  const key = (dbEnv.supabaseServiceKey || '').trim();
  if (!url || !key) {
    return {
      ok: false,
      res: {
        ok: false,
        status: 503,
        code: 'CALL_REGISTRY_UNAVAILABLE',
        error: 'Service Unavailable: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for cross-isolate calling.',
      },
    };
  }
  return { ok: true, url, key };
}

function getDbHeaders(serviceKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

export function isMissingOutcomeColumnError(httpStatus: number, bodyText: string): boolean {
  if (httpStatus !== 400 && httpStatus !== 404) return false;
  const lower = (bodyText || '').toLowerCase();
  return (
    lower.includes('outcome') &&
    (lower.includes('42703') ||
      lower.includes('pgrst204') ||
      lower.includes('does not exist') ||
      lower.includes('schema cache') ||
      lower.includes('could not find'))
  );
}

export function classifyCallDbError(httpStatus: number, bodyText: string): {
  status: number;
  code: string;
  error: string;
} {
  const lower = (bodyText || '').toLowerCase();
  const referencesCoreCallTable =
    lower.includes('call_sessions') ||
    lower.includes('webrtc_signals') ||
    lower.includes('call_active_reservations') ||
    lower.includes('profiles') ||
    lower.includes('guest_sessions');

  // 1. Missing required table / relation (Postgres 42P01 or missing core call table)
  if (
    lower.includes('42p01') ||
    (lower.includes('relation') && lower.includes('does not exist')) ||
    (lower.includes('pgrst205') && (referencesCoreCallTable || lower.includes('table'))) ||
    (referencesCoreCallTable && lower.includes('does not exist') && !lower.includes('column'))
  ) {
    return {
      status: 503,
      code: 'CALL_REGISTRY_SCHEMA_MISSING',
      error: 'Durable calling tables or reservation schema are not provisioned.',
    };
  }

  // 2. PostgREST schema cache mismatch (PGRST204 / PGRST205 / stale schema cache)
  if (
    lower.includes('pgrst204') ||
    lower.includes('pgrst205') ||
    lower.includes('schema cache') ||
    lower.includes('could not find the')
  ) {
    return {
      status: 503,
      code: 'CALL_REGISTRY_SCHEMA_CACHE_ERROR',
      error: 'Call database schema cache is out of sync with PostgreSQL. Reload PostgREST schema cache or apply pending migrations.',
    };
  }

  // 3. Column mismatch (Postgres 42703 or explicit missing column error)
  if (lower.includes('42703') || (lower.includes('column') && lower.includes('does not exist'))) {
    return {
      status: 503,
      code: 'CALL_REGISTRY_COLUMN_MISMATCH',
      error: 'Call database column mismatch detected.',
    };
  }

  // 4. Permission / RLS / Auth error
  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    lower.includes('42501') ||
    lower.includes('permission denied') ||
    lower.includes('row-level security') ||
    lower.includes('insufficient_privilege') ||
    lower.includes('invalid api key') ||
    lower.includes('jwt')
  ) {
    return {
      status: httpStatus === 401 ? 401 : 403,
      code: 'CALL_REGISTRY_PERMISSION_DENIED',
      error: 'Call database permission or row-level security check failed.',
    };
  }

  // 5. Constraints, triggers, foreign key integrity & terminal signaling state guards
  if (
    lower.includes('23514') ||
    lower.includes('cannot add signaling data to a terminal call') ||
    lower.includes('terminal call')
  ) {
    return {
      status: 409,
      code: 'CALL_ALREADY_TERMINAL',
      error: 'Cannot signal on a call that has already ended.',
    };
  }

  if (
    lower.includes('23503') ||
    lower.includes('foreign key') ||
    lower.includes('invalid initiator_id') ||
    lower.includes('invalid callee_id') ||
    lower.includes('p0001')
  ) {
    return {
      status: 400,
      code: 'CALL_PARTICIPANT_INTEGRITY_ERROR',
      error: 'Call participant integrity check failed in database.',
    };
  }

  if (lower.includes('23505') || lower.includes('duplicate key') || lower.includes('unique constraint')) {
    return {
      status: 409,
      code: 'CALL_STATE_CONFLICT',
      error: 'Call state conflict detected.',
    };
  }

  if (lower.includes('22p02') || lower.includes('invalid input syntax')) {
    return {
      status: 400,
      code: 'CALL_INVALID_INPUT',
      error: 'Invalid identifier or field value in call database request.',
    };
  }

  return {
    status: httpStatus >= 400 && httpStatus < 500 ? httpStatus : 502,
    code: 'CALL_REGISTRY_ERROR',
    error: `Call registry operation failed (HTTP ${httpStatus}).`,
  };
}

async function patchCallSessionWithOutcomeFallback(
  url: string,
  serviceKey: string,
  payload: Record<string, unknown>,
  prefer: 'return=representation' | 'return=minimal' = 'return=representation'
): Promise<Response> {
  const res = await fetch(url, {
    method: 'PATCH',
    headers: getDbHeaders(serviceKey, { Prefer: prefer }),
    body: JSON.stringify(payload),
  });
  if (res.ok || !('outcome' in payload)) {
    return res;
  }

  const errText = await res.clone().text().catch(() => '');
  if (!isMissingOutcomeColumnError(res.status, errText)) {
    return res;
  }

  const { outcome: _omitOutcome, ...fallbackPayload } = payload;
  return fetch(url, {
    method: 'PATCH',
    headers: getDbHeaders(serviceKey, { Prefer: prefer }),
    body: JSON.stringify(fallbackPayload),
  });
}

function mapRowStatus(row: any): CallSessionStatus {
  const sigState = typeof row?.signaling_state === 'string' ? row.signaling_state.trim().toLowerCase() : '';
  const dbStatus = typeof row?.status === 'string' ? row.status.trim().toLowerCase() : '';

  if (sigState === 'rejected') return 'rejected';
  if (sigState === 'missed' || sigState === 'timed_out') return 'missed';
  if (sigState === 'failed' || dbStatus === 'failed') return 'failed';
  if (sigState === 'ended' || dbStatus === 'ended') return 'ended';
  if (sigState === 'active') return 'active';
  if (sigState === 'connecting' || sigState === 'accepted') return 'connecting';
  if (sigState === 'ringing' || sigState === 'initiated') return 'ringing';
  return dbStatus === 'active' ? 'ringing' : 'ended';
}

export function rowToCallSessionData(
  row: any,
  profilesMap?: Map<string, ProfileSummary>
): CallSessionData {
  const startedAtMs = row?.started_at ? new Date(row.started_at).getTime() : Date.now();
  const endedAtMs = row?.ended_at ? new Date(row.ended_at).getTime() : undefined;
  const initiatorId = String(row?.initiator_id || '');
  const calleeId = String(row?.callee_id || '');

  const initProfile = profilesMap?.get(initiatorId) || { nickname: 'User', avatar: '👤' };
  const calleeProfile = profilesMap?.get(calleeId) || { nickname: 'User', avatar: '👤' };

  const mediaKind: CallMediaKind =
    row?.media_kind === 'audio' || row?.mode === 'voice' ? 'audio' : 'video';

  let outcome: CallOutcome | undefined = undefined;
  if (row?.outcome && typeof row.outcome === 'string') {
    outcome = row.outcome as CallOutcome;
  } else if (
    row?.signaling_state === 'rejected' ||
    (typeof row?.ended_reason === 'string' && row.ended_reason.toLowerCase().includes('decline'))
  ) {
    outcome = 'declined';
  } else if (
    row?.signaling_state === 'missed' ||
    (typeof row?.ended_reason === 'string' &&
      (row.ended_reason.toLowerCase().includes('timed out') ||
        row.ended_reason.toLowerCase().includes('no answer')))
  ) {
    outcome = 'no_answer';
  } else if (typeof row?.ended_reason === 'string' && row.ended_reason.toLowerCase().includes('cancel')) {
    outcome = 'cancelled';
  } else if (row?.status === 'failed') {
    outcome = 'failed';
  } else if (
    row?.status === 'active' &&
    (row?.signaling_state === 'active' || row?.signaling_state === 'connecting' || row?.signaling_state === 'accepted')
  ) {
    outcome = 'accepted';
  }

  return {
    callId: String(row.id),
    conversationId: typeof row.conversation_id === 'string' ? row.conversation_id : undefined,
    initiator: {
      id: initiatorId,
      nickname: initProfile.nickname,
      avatar: initProfile.avatar,
      ...(initProfile.isGuest !== undefined ? { isGuest: initProfile.isGuest } : {}),
    },
    callee: {
      id: calleeId,
      nickname: calleeProfile.nickname,
      avatar: calleeProfile.avatar,
      ...(calleeProfile.isGuest !== undefined ? { isGuest: calleeProfile.isGuest } : {}),
    },
    mediaKind,
    status: mapRowStatus(row),
    startedAt: Number.isFinite(startedAtMs) ? startedAtMs : Date.now(),
    ...(endedAtMs && Number.isFinite(endedAtMs) ? { endedAt: endedAtMs } : {}),
    ...(typeof row.duration_seconds === 'number' ? { durationSeconds: row.duration_seconds } : {}),
    ...(typeof row.ended_reason === 'string' && row.ended_reason ? { endedReason: row.ended_reason } : {}),
    ...(outcome ? { outcome } : {}),
  };
}

function isMissingCallPrefColumnError(status: number, bodyText: string): boolean {
  if (status !== 400 && status !== 404) return false;
  const lower = (bodyText || '').toLowerCase();
  return (
    (lower.includes('audio_call_enabled') || lower.includes('video_call_enabled')) &&
    (lower.includes('does not exist') ||
      lower.includes('42703') ||
      lower.includes('pgrst204') ||
      lower.includes('schema cache') ||
      lower.includes('could not find'))
  );
}

async function fetchProfilesMap(
  db: { url: string; key: string },
  userIds: string[]
): Promise<Map<string, ProfileSummary>> {
  const map = new Map<string, ProfileSummary>();
  const cleanIds = Array.from(new Set(userIds.filter((id) => UUID_REGEX.test(id))));
  if (cleanIds.length === 0) return map;

  try {
    const res = await fetch(
      `${db.url}/rest/v1/profiles?id=in.(${cleanIds.join(',')})&select=id,nickname,avatar_url`,
      { headers: getDbHeaders(db.key) }
    );
    if (res.ok) {
      const rows: any = await res.json().catch(() => []);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (r && typeof r.id === 'string') {
            map.set(r.id, {
              nickname: r.nickname || 'User',
              avatar: r.avatar_url || '👤',
              isGuest: false,
            });
          }
        }
      }
    }

    const missingIds = cleanIds.filter((id) => !map.has(id));
    if (missingIds.length > 0) {
      const guestRes = await fetch(
        `${db.url}/rest/v1/guest_sessions?id=in.(${missingIds.join(',')})&select=id,nickname,avatar`,
        { headers: getDbHeaders(db.key) }
      );
      if (guestRes.ok) {
        const guestRows: any = await guestRes.json().catch(() => []);
        if (Array.isArray(guestRows)) {
          for (const g of guestRows) {
            if (g && typeof g.id === 'string' && !map.has(g.id)) {
              map.set(g.id, {
                nickname: g.nickname || 'Guest',
                avatar: g.avatar || '⚡',
                isGuest: true,
              });
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal; fallback summaries used
  }
  return map;
}

export async function fetchCallParticipantSummaries(
  dbEnv: CallDbEnv,
  userIds: string[]
): Promise<Map<string, ProfileSummary>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return new Map();
  return fetchProfilesMap({ url: envCheck.url, key: envCheck.key }, userIds);
}

export async function fetchParticipantCallCapabilities(
  dbEnv: CallDbEnv,
  userId: string,
  options: { hintIsGuest?: boolean; nowMs?: number } = {}
): Promise<CallRegistryResult<ParticipantCallCapabilities>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const cleanId = (userId || '').trim();
  if (!cleanId || !UUID_REGEX.test(cleanId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PARTICIPANT_ID',
      error: 'Invalid participant identifier.',
    };
  }

  const nowMs = options.nowMs ?? Date.now();

  try {
    if (options.hintIsGuest !== true) {
      let profileRes = await fetch(
        `${db.url}/rest/v1/profiles?id=eq.${encodeURIComponent(cleanId)}&select=id,nickname,avatar_url,audio_call_enabled,video_call_enabled`,
        { headers: getDbHeaders(db.key) }
      );

      if (!profileRes.ok) {
        const errText = await profileRes.text().catch(() => '');
        if (isMissingCallPrefColumnError(profileRes.status, errText)) {
          return {
            ok: false,
            status: 503,
            code: 'CALL_PREFERENCES_SCHEMA_MISSING',
            error: 'Calling preference columns (audio_call_enabled, video_call_enabled) are missing from public.profiles schema.',
          };
        }
        return { ok: false, ...classifyCallDbError(profileRes.status, errText) };
      }

      if (!profileRes.ok) {
        const errText = await profileRes.text().catch(() => '');
        return { ok: false, ...classifyCallDbError(profileRes.status, errText) };
      }

      const rows: any = await profileRes.json().catch(() => []);
      if (Array.isArray(rows) && rows.length > 0 && rows[0]) {
        const r = rows[0];
        return {
          ok: true,
          status: 200,
          data: {
            id: String(r.id || cleanId),
            exists: true,
            isGuest: false,
            activeGuestSession: false,
            nickname: r.nickname || 'User',
            avatar: r.avatar_url || '👤',
            audioCallEnabled: r.audio_call_enabled !== false,
            videoCallEnabled: r.video_call_enabled === true,
          },
        };
      }
    }

    const guestRes = await fetch(
      `${db.url}/rest/v1/guest_sessions?id=eq.${encodeURIComponent(cleanId)}&select=id,nickname,avatar,is_revoked,expires_at`,
      { headers: getDbHeaders(db.key) }
    );
    if (!guestRes.ok) {
      const errText = await guestRes.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(guestRes.status, errText) };
    }

    const guestRows: any = await guestRes.json().catch(() => []);
    if (Array.isArray(guestRows) && guestRows.length > 0 && guestRows[0]) {
      const g = guestRows[0];
      const expiresMs = g.expires_at ? new Date(g.expires_at).getTime() : NaN;
      const isActive = g.is_revoked === false && Number.isFinite(expiresMs) && nowMs < expiresMs;
      return {
        ok: true,
        status: 200,
        data: {
          id: String(g.id || cleanId),
          exists: true,
          isGuest: true,
          activeGuestSession: isActive,
          nickname: g.nickname || 'Guest',
          avatar: g.avatar || '⚡',
          audioCallEnabled: isActive,
          videoCallEnabled: false,
        },
      };
    }

    return {
      ok: true,
      status: 200,
      data: {
        id: cleanId,
        exists: false,
        isGuest: Boolean(options.hintIsGuest),
        activeGuestSession: false,
        nickname: 'User',
        avatar: '👤',
        audioCallEnabled: false,
        videoCallEnabled: false,
      },
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to inspect participant calling capabilities.',
    };
  }
}

export async function validateCallParticipantsAuthorization(
  dbEnv: CallDbEnv,
  params: {
    actingUserId: string;
    initiatorId: string;
    calleeId: string;
    mediaKind: CallMediaKind;
    initiatorIsGuestHint?: boolean;
    calleeIsGuestHint?: boolean;
    action: 'initiate' | 'accept' | 'signal';
  },
  nowMs: number = Date.now()
): Promise<
  CallRegistryResult<{
    initiator: ParticipantCallCapabilities;
    callee: ParticipantCallCapabilities;
  }>
> {
  const [initRes, calleeRes] = await Promise.all([
    fetchParticipantCallCapabilities(dbEnv, params.initiatorId, {
      hintIsGuest: params.initiatorIsGuestHint,
      nowMs,
    }),
    fetchParticipantCallCapabilities(dbEnv, params.calleeId, {
      hintIsGuest: params.calleeIsGuestHint,
      nowMs,
    }),
  ]);

  if (!initRes.ok || !initRes.data) {
    return {
      ok: false,
      status: initRes.status,
      code: initRes.code,
      error: initRes.error,
    };
  }
  if (!calleeRes.ok || !calleeRes.data) {
    return {
      ok: false,
      status: calleeRes.status,
      code: calleeRes.code,
      error: calleeRes.error,
    };
  }

  const initiator = initRes.data;
  const callee = calleeRes.data;

  if (!initiator.exists || (initiator.isGuest && !initiator.activeGuestSession)) {
    return {
      ok: false,
      status: 403,
      code: 'CALL_PARTICIPANT_UNAVAILABLE',
      error: 'Caller session is inactive, expired, or revoked.',
    };
  }

  if (!callee.exists || (callee.isGuest && !callee.activeGuestSession)) {
    return {
      ok: false,
      status: 403,
      code: 'CALL_PARTICIPANT_UNAVAILABLE',
      error: 'Recipient session is unavailable, expired, or revoked.',
    };
  }

  const actingIsGuest =
    params.actingUserId === initiator.id ? initiator.isGuest : callee.isGuest;

  if (params.mediaKind !== 'audio' && (initiator.isGuest || callee.isGuest)) {
    return {
      ok: false,
      status: 403,
      code: actingIsGuest ? 'GUEST_VIDEO_CALL_FORBIDDEN' : 'GUEST_PARTNER_VIDEO_FORBIDDEN',
      error: actingIsGuest
        ? 'Forbidden: Guest users can only participate in audio calls. Register for video calling.'
        : 'Forbidden: Video calls are not supported with guest participants. Use audio calling instead.',
    };
  }

  if (!initiator.isGuest) {
    if (params.mediaKind === 'audio' && !initiator.audioCallEnabled) {
      return {
        ok: false,
        status: 403,
        code: 'CALLER_AUDIO_CALL_DISABLED',
        error: 'Audio calling is disabled in your Calling Preferences.',
      };
    }
    if (params.mediaKind === 'video' && !initiator.videoCallEnabled) {
      return {
        ok: false,
        status: 403,
        code: 'CALLER_VIDEO_CALL_DISABLED',
        error: 'Video calling is disabled in your Calling Preferences.',
      };
    }
  }

  if (!callee.isGuest) {
    if (params.mediaKind === 'audio' && !callee.audioCallEnabled) {
      return {
        ok: false,
        status: 403,
        code: 'CALLEE_AUDIO_CALL_DISABLED',
        error: 'This member has disabled incoming audio calls.',
      };
    }
    if (params.mediaKind === 'video' && !callee.videoCallEnabled) {
      return {
        ok: false,
        status: 403,
        code: 'CALLEE_VIDEO_CALL_DISABLED',
        error: 'This member has disabled incoming video calls.',
      };
    }
  }

  return {
    ok: true,
    status: 200,
    data: { initiator, callee },
  };
}

export type SignalActivityStatus = 'active' | 'inactive' | 'unverified';

const MAX_SIGNAL_VERIFICATION_BATCH = 25;

export async function checkRecentSignalActivityBatch(
  db: { url: string; key: string },
  callIds: string[],
  nowMs: number,
  graceMs: number = CALL_CONNECTING_SIGNAL_GRACE_MS
): Promise<Map<string, SignalActivityStatus>> {
  const statusMap = new Map<string, SignalActivityStatus>();
  const cleanIds = Array.from(
    new Set(callIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean))
  ).slice(0, MAX_SIGNAL_VERIFICATION_BATCH);

  if (cleanIds.length === 0) return statusMap;

  for (const cid of cleanIds) {
    statusMap.set(cid, 'unverified');
  }

  try {
    const cutoffIso = new Date(nowMs - graceMs).toISOString();
    const queryUrl =
      cleanIds.length === 1
        ? `${db.url}/rest/v1/webrtc_signals?call_id=eq.${encodeURIComponent(cleanIds[0])}&created_at=gt.${encodeURIComponent(cutoffIso)}&select=id,call_id&limit=1`
        : `${db.url}/rest/v1/webrtc_signals?call_id=in.(${cleanIds.map((id) => encodeURIComponent(id)).join(',')})&created_at=gt.${encodeURIComponent(cutoffIso)}&select=id,call_id`;

    const res = await fetch(queryUrl, { headers: getDbHeaders(db.key) });
    if (!res || !res.ok) {
      return statusMap;
    }

    let rows: unknown;
    try {
      rows = await res.json();
    } catch {
      return statusMap;
    }

    if (!Array.isArray(rows)) {
      return statusMap;
    }

    if (cleanIds.length === 1) {
      statusMap.set(cleanIds[0], rows.length > 0 ? 'active' : 'inactive');
      return statusMap;
    }

    const activeCallIds = new Set<string>();
    let hasUnidentifiableRows = false;
    for (const row of rows) {
      const cid = typeof (row as any)?.call_id === 'string' ? (row as any).call_id.trim() : '';
      if (cid) {
        activeCallIds.add(cid);
      } else {
        hasUnidentifiableRows = true;
      }
    }

    for (const cid of cleanIds) {
      if (activeCallIds.has(cid)) {
        statusMap.set(cid, 'active');
      } else if (!hasUnidentifiableRows) {
        statusMap.set(cid, 'inactive');
      }
    }

    return statusMap;
  } catch {
    return statusMap;
  }
}

export async function checkRecentSignalActivity(
  db: { url: string; key: string },
  callId: string,
  nowMs: number,
  graceMs: number = CALL_CONNECTING_SIGNAL_GRACE_MS
): Promise<SignalActivityStatus> {
  const cleanId = typeof callId === 'string' ? callId.trim() : '';
  if (!cleanId) return 'unverified';
  const batch = await checkRecentSignalActivityBatch(db, [cleanId], nowMs, graceMs);
  return batch.get(cleanId) ?? 'unverified';
}

/**
 * Reap any expired ringing calls (> 30s), stale connecting calls without recent signaling (> 180s),
 * or zombie active calls (> 2h) in PostgreSQL across Worker isolates, returning newly timed-out ringing calls
 * so callers and callees can receive call_timeout.
 */
export async function reapStaleCalls(
  dbEnv: CallDbEnv,
  userIds: string[] = [],
  nowMs: number = Date.now()
): Promise<CallSessionData[]> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return [];
  const db = { url: envCheck.url, key: envCheck.key };

  const cleanUsers = Array.from(new Set(userIds.filter((id) => UUID_REGEX.test(id))));
  const nowIso = new Date(nowMs).toISOString();
  const ringCutoffIso = new Date(nowMs - CALL_RING_TIMEOUT_MS).toISOString();
  const connectingCutoffIso = new Date(nowMs - CALL_CONNECTING_STALE_TTL_MS).toISOString();
  const activeCutoffIso = new Date(nowMs - CALL_ACTIVE_STALE_TTL_MS).toISOString();

  const userFilter =
    cleanUsers.length > 0
      ? `&or=(${cleanUsers.map((id) => `initiator_id.eq.${id},callee_id.eq.${id}`).join(',')})`
      : '';

  const timedOutCalls: CallSessionData[] = [];

  try {
    // 0. Transition any sessions in terminal signaling state to status: ended so triggers clean reservations
    const terminalPatchUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?status=eq.active&signaling_state=in.(ended,rejected,missed,timed_out,failed,cancelled,declined)` +
      userFilter;

    await fetch(terminalPatchUrl, {
      method: 'PATCH',
      headers: getDbHeaders(db.key, { Prefer: 'return=minimal' }),
      body: JSON.stringify({
        status: 'ended',
        ended_at: nowIso,
        ended_reason: 'Terminal signaling state synchronization',
      }),
    }).catch(() => {});

    // 1. Transition expired ringing calls to missed
    const ringPatchUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?status=eq.active&signaling_state=in.(initiated,ringing)&started_at=lte.${encodeURIComponent(ringCutoffIso)}` +
      userFilter;

    const ringRes = await patchCallSessionWithOutcomeFallback(
      ringPatchUrl,
      db.key,
      {
        status: 'ended',
        signaling_state: 'missed',
        ended_at: nowIso,
        ended_reason: 'No answer (timed out)',
        outcome: 'no_answer',
        duration_seconds: 0,
      },
      'return=representation'
    );

    if (ringRes.ok) {
      const updatedRows: any = await ringRes.json().catch(() => []);
      if (Array.isArray(updatedRows) && updatedRows.length > 0) {
        const allIds = updatedRows.flatMap((r: any) => [r.initiator_id, r.callee_id]).filter(Boolean);
        const profilesMap = await fetchProfilesMap(db, allIds);
        for (const r of updatedRows) {
          timedOutCalls.push(rowToCallSessionData(r, profilesMap));
        }
      }
    }

    // 2. Clean up half-accepted/connecting calls stuck beyond connecting TTL (180s)
    // ONLY when signal verification succeeds and confirms no recent signaling activity.
    const connectingCandidateUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?status=eq.active&signaling_state=in.(connecting,accepted)&started_at=lte.${encodeURIComponent(connectingCutoffIso)}` +
      userFilter +
      `&select=id&limit=${MAX_SIGNAL_VERIFICATION_BATCH}`;

    const connCandRes = await fetch(connectingCandidateUrl, { headers: getDbHeaders(db.key) }).catch(() => null);
    if (connCandRes && connCandRes.ok) {
      const candidates: any = await connCandRes.json().catch(() => null);
      if (Array.isArray(candidates) && candidates.length > 0) {
        const candidateIds = candidates
          .map((cand: any) => (typeof cand?.id === 'string' ? cand.id.trim() : ''))
          .filter(Boolean);
        const signalStatusMap = await checkRecentSignalActivityBatch(db, candidateIds, nowMs);
        const staleConnectingIds = candidateIds.filter(
          (cid) => signalStatusMap.get(cid) === 'inactive'
        );
        if (staleConnectingIds.length > 0) {
          const connectingPatchUrl =
            `${db.url}/rest/v1/call_sessions` +
            `?id=in.(${staleConnectingIds.map((id) => encodeURIComponent(id)).join(',')})&status=eq.active&signaling_state=in.(connecting,accepted)`;

          await fetch(connectingPatchUrl, {
            method: 'PATCH',
            headers: getDbHeaders(db.key, { Prefer: 'return=minimal' }),
            body: JSON.stringify({
              status: 'ended',
              signaling_state: 'ended',
              ended_at: nowIso,
              ended_reason: 'Session expired (stale connecting)',
            }),
          }).catch(() => {});
        }
      }
    }

    // 3. Clean up zombie active calls older than active TTL (2 hours)
    const activePatchUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?status=eq.active&signaling_state=eq.active&started_at=lte.${encodeURIComponent(activeCutoffIso)}` +
      userFilter;

    await fetch(activePatchUrl, {
      method: 'PATCH',
      headers: getDbHeaders(db.key, { Prefer: 'return=minimal' }),
      body: JSON.stringify({
        status: 'ended',
        signaling_state: 'ended',
        ended_at: nowIso,
        ended_reason: 'Session expired (stale active)',
      }),
    }).catch(() => {});
  } catch {
    // Best-effort cleanup
  }

  return timedOutCalls;
}

async function checkBlocksAndRestrictions(
  db: { url: string; key: string },
  initiatorId: string,
  calleeId: string,
  nowMs: number
): Promise<{ allowed: boolean; error?: string }> {
  // Check bilateral blocks in public.blocks
  try {
    const blockUrl =
      `${db.url}/rest/v1/blocks` +
      `?or=(and(blocker_id.eq.${encodeURIComponent(initiatorId)},blocked_id.eq.${encodeURIComponent(calleeId)}),and(blocker_id.eq.${encodeURIComponent(calleeId)},blocked_id.eq.${encodeURIComponent(initiatorId)}))` +
      `&select=id&limit=1`;
    const blockRes = await fetch(blockUrl, { headers: getDbHeaders(db.key) });
    if (blockRes.ok) {
      const rows: any = await blockRes.json().catch(() => []);
      if (Array.isArray(rows) && rows.length > 0) {
        return { allowed: false, error: 'Cannot initiate call: User communication blocked.' };
      }
    }
  } catch {
    // Non-fatal if blocks table unavailable in stripped test env
  }

  // Check active restrictions on initiator or callee in public.user_restrictions
  try {
    const restrUrl =
      `${db.url}/rest/v1/user_restrictions` +
      `?user_id=in.(${encodeURIComponent(initiatorId)},${encodeURIComponent(calleeId)})` +
      `&active=eq.true&select=user_id,restriction_type,scope,expires_at`;
    const restrRes = await fetch(restrUrl, { headers: getDbHeaders(db.key) });
    if (restrRes.ok) {
      const rows: any = await restrRes.json().catch(() => []);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (!r) continue;
          if (r.expires_at && new Date(r.expires_at).getTime() <= nowMs) continue;
          const scope = String(r.scope || 'all').toLowerCase();
          if (scope !== 'all' && scope !== 'calls' && scope !== 'calling') continue;
          const rType = String(r.restriction_type || '').toLowerCase();
          if (rType === 'banned_permanent' || rType === 'muted' || rType.startsWith('suspended')) {
            if (r.user_id === initiatorId) {
              return { allowed: false, error: `Account restricted (${rType}): Cannot initiate calls.` };
            }
            return { allowed: false, error: 'Participant is unavailable to receive calls (account restricted).' };
          }
        }
      }
    }
  } catch {
    // Non-fatal if restrictions table unavailable
  }

  // Check account standing (soft-deactivated / banned) in public.profiles
  try {
    const profileStandingUrl =
      `${db.url}/rest/v1/profiles` +
      `?id=in.(${encodeURIComponent(initiatorId)},${encodeURIComponent(calleeId)})` +
      `&select=id,deleted_at,account_status`;
    let profileStandingRes = await fetch(profileStandingUrl, { headers: getDbHeaders(db.key) });
    if (!profileStandingRes.ok) {
      // Pre-migration fallback without account_status
      const fallbackUrl =
        `${db.url}/rest/v1/profiles` +
        `?id=in.(${encodeURIComponent(initiatorId)},${encodeURIComponent(calleeId)})` +
        `&select=id,deleted_at`;
      profileStandingRes = await fetch(fallbackUrl, { headers: getDbHeaders(db.key) });
    }
    if (profileStandingRes.ok) {
      const pRows: any = await profileStandingRes.json().catch(() => []);
      if (Array.isArray(pRows)) {
        for (const p of pRows) {
          if (!p) continue;
          const status = String(p.account_status || 'active').toLowerCase();
          const isDeactivated = Boolean(p.deleted_at) || status === 'deactivated';
          const isBanned = status === 'banned';
          if (isDeactivated || isBanned) {
            if (p.id === initiatorId) {
              return {
                allowed: false,
                error: isBanned
                  ? 'Account suspended: Cannot initiate calls.'
                  : 'Account deactivated: Reactivation required before calling.',
              };
            }
            return {
              allowed: false,
              error: 'Participant is unavailable to receive calls.',
            };
          }
        }
      }
    }
  } catch {
    // Non-fatal if profiles table unavailable in stripped test env
  }

  return { allowed: true };
}

/**
 * Detect and delete orphaned rows in public.call_active_reservations that point to ended/missing
 * call_sessions (or expired ringing/stale sessions) so disconnected or dropped calls never create
 * permanent false CALLEE_BUSY locks. Never deletes reservations belonging to genuine live calls.
 */
async function reconcileOrphanedReservationsOnConflict(
  dbEnv: CallDbEnv,
  db: { url: string; key: string },
  participantIds: string[],
  nowMs: number
): Promise<number> {
  const cleanIds = Array.from(new Set(participantIds.filter((id) => Boolean(id))));
  if (cleanIds.length === 0) return 0;

  let cleared = 0;
  try {
    const resUrl =
      `${db.url}/rest/v1/call_active_reservations` +
      `?participant_id=in.(${cleanIds.map((id) => encodeURIComponent(id)).join(',')})` +
      `&select=participant_id,call_id,role,reserved_at`;

    const res = await fetch(resUrl, { headers: getDbHeaders(db.key) });
    if (!res.ok) return 0;
    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return 0;

    const callIds = Array.from(
      new Set(rows.map((r: any) => (typeof r?.call_id === 'string' ? r.call_id.trim() : '')).filter(Boolean))
    );
    if (callIds.length === 0) return 0;

    const sessUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?id=in.(${callIds.map((id) => encodeURIComponent(id)).join(',')})` +
      `&select=id,status,signaling_state,started_at,initiator_id,callee_id`;

    const sessRes = await fetch(sessUrl, { headers: getDbHeaders(db.key) });
    if (!sessRes.ok) return 0;
    const sessRows: any = await sessRes.json().catch(() => []);
    const sessionById = new Map<string, any>();
    if (Array.isArray(sessRows)) {
      for (const s of sessRows) {
        if (s?.id) sessionById.set(String(s.id), s);
      }
    }

    const connectingCandidatesForSignalCheck: string[] = [];
    for (const cid of callIds) {
      const sess = sessionById.get(cid);
      if (!sess || sess.status !== 'active') continue;
      const startedMs = sess.started_at ? Date.parse(sess.started_at) : NaN;
      const state = String(sess.signaling_state || '').trim().toLowerCase();
      if (
        (state === 'connecting' || state === 'accepted') &&
        Number.isFinite(startedMs) &&
        nowMs - startedMs >= CALL_CONNECTING_STALE_TTL_MS
      ) {
        connectingCandidatesForSignalCheck.push(cid);
      }
    }

    const signalStatusMap =
      connectingCandidatesForSignalCheck.length > 0
        ? await checkRecentSignalActivityBatch(db, connectingCandidatesForSignalCheck, nowMs)
        : new Map<string, SignalActivityStatus>();

    const orphanCallIds: string[] = [];
    const staleParticipantIds: string[] = [];

    for (const cid of callIds) {
      const sess = sessionById.get(cid);
      if (!sess || sess.status !== 'active') {
        orphanCallIds.push(cid);
        continue;
      }
      const startedMs = sess.started_at ? Date.parse(sess.started_at) : NaN;
      const state = String(sess.signaling_state || '').trim().toLowerCase();
      const isTerminalState = ['ended', 'rejected', 'missed', 'timed_out', 'failed', 'cancelled', 'declined'].includes(state);
      const isExpiredRing =
        (state === 'initiated' || state === 'ringing') &&
        Number.isFinite(startedMs) &&
        nowMs - startedMs >= CALL_RING_TIMEOUT_MS;
      const isStaleConnecting =
        (state === 'connecting' || state === 'accepted') &&
        Number.isFinite(startedMs) &&
        nowMs - startedMs >= CALL_CONNECTING_STALE_TTL_MS &&
        signalStatusMap.get(cid) === 'inactive';
      const isStaleActive =
        state === 'active' &&
        Number.isFinite(startedMs) &&
        nowMs - startedMs >= CALL_ACTIVE_STALE_TTL_MS;

      if (isTerminalState || isExpiredRing || isStaleConnecting || isStaleActive) {
        orphanCallIds.push(cid);
        if (sess.initiator_id) staleParticipantIds.push(String(sess.initiator_id));
        if (sess.callee_id) staleParticipantIds.push(String(sess.callee_id));
      }
    }

    if (staleParticipantIds.length > 0) {
      await reapStaleCalls(dbEnv, staleParticipantIds, nowMs);
      cleared += staleParticipantIds.length;
    }

    for (const orphanId of orphanCallIds) {
      const delRes = await fetch(
        `${db.url}/rest/v1/call_active_reservations?call_id=eq.${encodeURIComponent(orphanId)}`,
        {
          method: 'DELETE',
          headers: getDbHeaders(db.key, { Prefer: 'return=minimal' }),
        }
      ).catch(() => null);
      if (delRes && delRes.ok) {
        cleared += 1;
      }
    }
  } catch {
    return cleared;
  }

  return cleared;
}

export async function createDurableCallSession(
  dbEnv: CallDbEnv,
  params: {
    initiatorId: string;
    initiatorNickname: string;
    initiatorAvatar: string;
    calleeId: string;
    calleeNickname: string;
    calleeAvatar: string;
    mediaKind: CallMediaKind;
    conversationId: string;
    initiatorIsGuest?: boolean;
    calleeIsGuest?: boolean;
  },
  nowMs: number = Date.now()
): Promise<CallRegistryResult<CallSessionData>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const timedOutCalls = await reapStaleCalls(dbEnv, [params.initiatorId, params.calleeId], nowMs);

  const authzCheck = await validateCallParticipantsAuthorization(
    dbEnv,
    {
      actingUserId: params.initiatorId,
      initiatorId: params.initiatorId,
      calleeId: params.calleeId,
      mediaKind: params.mediaKind,
      initiatorIsGuestHint: params.initiatorIsGuest,
      calleeIsGuestHint: params.calleeIsGuest,
      action: 'initiate',
    },
    nowMs
  );
  if (!authzCheck.ok || !authzCheck.data) {
    return {
      ok: false,
      status: authzCheck.status,
      code: authzCheck.code,
      error: authzCheck.error,
      timedOutCalls,
    };
  }

  const resolvedInitiator = authzCheck.data.initiator;
  const resolvedCallee = authzCheck.data.callee;

  const policyCheck = await checkBlocksAndRestrictions(db, params.initiatorId, params.calleeId, nowMs);
  if (!policyCheck.allowed) {
    return {
      ok: false,
      status: 403,
      code: 'CALL_POLICY_BLOCKED',
      error: policyCheck.error,
      timedOutCalls,
    };
  }

  const evaluateBusyRows = async (activeRows: any[]): Promise<CallRegistryResult<CallSessionData> | null> => {
    if (!Array.isArray(activeRows) || activeRows.length === 0) return null;

    const connectingIdsToCheck: string[] = [];
    for (const r of activeRows) {
      if (!r || r.status !== 'active') continue;
      const state = String(r.signaling_state || '').trim().toLowerCase();
      const startedMs = r.started_at ? Date.parse(r.started_at) : NaN;
      if (
        (state === 'connecting' || state === 'accepted') &&
        Number.isFinite(startedMs) &&
        nowMs - startedMs >= CALL_CONNECTING_STALE_TTL_MS &&
        typeof r.id === 'string' &&
        r.id.trim()
      ) {
        connectingIdsToCheck.push(r.id.trim());
      }
    }

    const signalStatusMap =
      connectingIdsToCheck.length > 0
        ? await checkRecentSignalActivityBatch(db, connectingIdsToCheck, nowMs)
        : new Map<string, SignalActivityStatus>();

    const isGenuinelyActiveRow = (r: any): boolean => {
      if (!r || r.status !== 'active') return false;
      const state = String(r.signaling_state || '').trim().toLowerCase();
      if (['ended', 'rejected', 'missed', 'timed_out', 'failed', 'cancelled', 'declined'].includes(state)) {
        return false;
      }
      const startedMs = r.started_at ? Date.parse(r.started_at) : NaN;
      if (!Number.isFinite(startedMs)) return true;
      const ageMs = nowMs - startedMs;
      if ((state === 'initiated' || state === 'ringing') && ageMs >= CALL_RING_TIMEOUT_MS) {
        return false;
      }
      if ((state === 'connecting' || state === 'accepted') && ageMs >= CALL_CONNECTING_STALE_TTL_MS) {
        const cid = typeof r.id === 'string' ? r.id.trim() : '';
        return signalStatusMap.get(cid) !== 'inactive';
      }
      if (state === 'active' && ageMs >= CALL_ACTIVE_STALE_TTL_MS) {
        return false;
      }
      return true;
    };

    const genuineRows = activeRows.filter(isGenuinelyActiveRow);
    if (genuineRows.length === 0) return null;

    const initBusy = genuineRows.some(
      (r: any) => r.initiator_id === params.initiatorId || r.callee_id === params.initiatorId
    );
    if (initBusy) {
      return {
        ok: false,
        status: 409,
        code: 'INITIATOR_BUSY',
        outcome: 'busy',
        error: 'You are already in an active or pending call.',
        timedOutCalls,
      };
    }

    const calleeRow = genuineRows.find(
      (r: any) => r.initiator_id === params.calleeId || r.callee_id === params.calleeId
    );
    if (calleeRow) {
      const calleeName = resolvedCallee.nickname || params.calleeNickname || 'User';
      const isConnected =
        calleeRow.signaling_state === 'connecting' ||
        calleeRow.signaling_state === 'accepted' ||
        calleeRow.signaling_state === 'active';

      if (isConnected) {
        return {
          ok: false,
          status: 409,
          code: 'CALLEE_CONNECTED_ELSEWHERE',
          outcome: 'connected_elsewhere',
          error: `${calleeName} is connected to another call.`,
          timedOutCalls,
        };
      }

      return {
        ok: false,
        status: 409,
        code: 'CALLEE_BUSY',
        outcome: 'busy',
        error: `${calleeName} is busy now.`,
        timedOutCalls,
      };
    }

    return null;
  };

  // Enforce no duplicate active/ringing calls for either initiator or callee across all isolates
  try {
    const busyUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?status=eq.active` +
      `&or=(initiator_id.eq.${encodeURIComponent(params.initiatorId)},callee_id.eq.${encodeURIComponent(params.initiatorId)},initiator_id.eq.${encodeURIComponent(params.calleeId)},callee_id.eq.${encodeURIComponent(params.calleeId)})` +
      `&select=id,initiator_id,callee_id,signaling_state,media_kind,started_at,status`;

    const busyRes = await fetch(busyUrl, { headers: getDbHeaders(db.key) });
    if (!busyRes.ok) {
      const errText = await busyRes.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(busyRes.status, errText), timedOutCalls };
    }

    const activeRows: any = await busyRes.json().catch(() => []);
    const preConflict = await evaluateBusyRows(activeRows);
    if (preConflict) return preConflict;

    const callId = crypto.randomUUID();
    const nowIso = new Date(nowMs).toISOString();

    // Single authoritative reservation creation: PostgreSQL trigger trg_sync_call_active_reservation_insert
    // atomically inserts both initiator & callee into public.call_active_reservations inside this transaction.
    const insertBody = JSON.stringify({
      id: callId,
      conversation_id: params.conversationId,
      initiator_id: params.initiatorId,
      callee_id: params.calleeId,
      mode: params.mediaKind === 'audio' ? 'voice' : 'video',
      media_kind: params.mediaKind,
      status: 'active',
      signaling_state: 'ringing',
      started_at: nowIso,
    });

    let insertRes = await fetch(`${db.url}/rest/v1/call_sessions`, {
      method: 'POST',
      headers: getDbHeaders(db.key, { Prefer: 'return=representation' }),
      body: insertBody,
    });

    if (!insertRes.ok) {
      let errText = await insertRes.text().catch(() => '');
      let classified = classifyCallDbError(insertRes.status, errText);
      if (
        classified.code === 'CALL_REGISTRY_SCHEMA_MISSING' ||
        classified.code === 'CALL_REGISTRY_SCHEMA_CACHE_ERROR' ||
        classified.code === 'CALL_REGISTRY_COLUMN_MISMATCH' ||
        classified.code === 'CALL_REGISTRY_PERMISSION_DENIED' ||
        classified.code === 'CALL_PARTICIPANT_INTEGRITY_ERROR' ||
        classified.code === 'CALL_INVALID_INPUT'
      ) {
        return { ok: false, ...classified, timedOutCalls };
      }

      let lowerErr = errText.toLowerCase();
      let isConflict =
        insertRes.status === 409 ||
        lowerErr.includes('23505') ||
        lowerErr.includes('uq_call_sessions_active') ||
        lowerErr.includes('call_active_reservations_pkey') ||
        lowerErr.includes('unique constraint') ||
        lowerErr.includes('duplicate key');

      if (isConflict) {
        // Re-query active rows to accurately classify whether initiator is busy or callee is busy/connected elsewhere
        const postBusyRes = await fetch(busyUrl, { headers: getDbHeaders(db.key) }).catch(() => null);
        if (postBusyRes && postBusyRes.ok) {
          const postRows: any = await postBusyRes.json().catch(() => []);
          const exactConflict = await evaluateBusyRows(postRows);
          if (exactConflict) return exactConflict;
        }

        // No genuinely active call row matched, yet reservation/unique key conflicted.
        // Reconcile orphaned call_active_reservations and retry insert once.
        const orphansCleared = await reconcileOrphanedReservationsOnConflict(
          dbEnv,
          db,
          [params.initiatorId, params.calleeId],
          nowMs
        );
        if (orphansCleared > 0) {
          insertRes = await fetch(`${db.url}/rest/v1/call_sessions`, {
            method: 'POST',
            headers: getDbHeaders(db.key, { Prefer: 'return=representation' }),
            body: insertBody,
          });
          if (insertRes.ok) {
            errText = '';
            isConflict = false;
          } else {
            errText = await insertRes.text().catch(() => '');
            classified = classifyCallDbError(insertRes.status, errText);
            lowerErr = errText.toLowerCase();
            isConflict =
              insertRes.status === 409 ||
              lowerErr.includes('23505') ||
              lowerErr.includes('uq_call_sessions_active') ||
              lowerErr.includes('call_active_reservations_pkey') ||
              lowerErr.includes('unique constraint') ||
              lowerErr.includes('duplicate key');
            if (isConflict) {
              const retryBusyRes = await fetch(busyUrl, { headers: getDbHeaders(db.key) }).catch(() => null);
              if (retryBusyRes && retryBusyRes.ok) {
                const retryRows: any = await retryBusyRes.json().catch(() => []);
                const exactRetryConflict = await evaluateBusyRows(retryRows);
                if (exactRetryConflict) return exactRetryConflict;
              }
            }
          }
        }

        if (isConflict) {
          const initLower = params.initiatorId.toLowerCase();
          const calleeLower = params.calleeId.toLowerCase();

          const isInitiatorCollision =
            lowerErr.includes('uq_call_sessions_active_initiator') ||
            lowerErr.includes(initLower);

          const isCalleeCollision =
            lowerErr.includes('uq_call_sessions_active_callee') ||
            lowerErr.includes(calleeLower);

          if (isInitiatorCollision && !isCalleeCollision) {
            return {
              ok: false,
              status: 409,
              code: 'INITIATOR_BUSY',
              outcome: 'busy',
              error: 'You are already in an active or pending call.',
              timedOutCalls,
            };
          }

          if (isCalleeCollision && !isInitiatorCollision) {
            const calleeName = resolvedCallee.nickname || params.calleeNickname || 'User';
            return {
              ok: false,
              status: 409,
              code: 'CALLEE_BUSY',
              outcome: 'busy',
              error: `${calleeName} is busy now.`,
              timedOutCalls,
            };
          }

          // If the DB error did not mention either UUID explicitly, inspect call_active_reservations
          // to determine which participant actually holds the reservation
          try {
            const checkResUrl =
              `${db.url}/rest/v1/call_active_reservations` +
              `?participant_id=in.(${encodeURIComponent(params.initiatorId)},${encodeURIComponent(params.calleeId)})` +
              `&select=participant_id,role`;
            const checkRes = await fetch(checkResUrl, { headers: getDbHeaders(db.key) }).catch(() => null);
            if (checkRes && checkRes.ok) {
              const resRows: any = await checkRes.json().catch(() => []);
              if (Array.isArray(resRows)) {
                const hasInit = resRows.some((r: any) => r?.participant_id === params.initiatorId);
                const hasCallee = resRows.some((r: any) => r?.participant_id === params.calleeId);

                if (hasInit) {
                  return {
                    ok: false,
                    status: 409,
                    code: 'INITIATOR_BUSY',
                    outcome: 'busy',
                    error: 'You are already in an active or pending call.',
                    timedOutCalls,
                  };
                }
                if (hasCallee) {
                  const calleeName = resolvedCallee.nickname || params.calleeNickname || 'User';
                  return {
                    ok: false,
                    status: 409,
                    code: 'CALLEE_BUSY',
                    outcome: 'busy',
                    error: `${calleeName} is busy now.`,
                    timedOutCalls,
                  };
                }
              }
            }
          } catch {
            // fallback below
          }

          if (isInitiatorCollision) {
            return {
              ok: false,
              status: 409,
              code: 'INITIATOR_BUSY',
              outcome: 'busy',
              error: 'You are already in an active or pending call.',
              timedOutCalls,
            };
          }

          const calleeName = resolvedCallee.nickname || params.calleeNickname || 'User';
          return {
            ok: false,
            status: 409,
            code: 'CALLEE_BUSY',
            outcome: 'busy',
            error: `${calleeName} is busy now.`,
            timedOutCalls,
          };
        }
      }

      if (!insertRes.ok) {
        return { ok: false, ...classified, timedOutCalls };
      }
    }

    const rows: any = await insertRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return {
        ok: false,
        status: 502,
        code: 'CALL_EMPTY_INSERT',
        error: 'Failed to create durable call session.',
        timedOutCalls,
      };
    }

    const profilesMap = new Map<string, ProfileSummary>([
      [
        params.initiatorId,
        {
          nickname: resolvedInitiator.nickname || params.initiatorNickname,
          avatar: resolvedInitiator.avatar || params.initiatorAvatar,
          isGuest: resolvedInitiator.isGuest,
        },
      ],
      [
        params.calleeId,
        {
          nickname: resolvedCallee.nickname || params.calleeNickname,
          avatar: resolvedCallee.avatar || params.calleeAvatar,
          isGuest: resolvedCallee.isGuest,
        },
      ],
    ]);

    return {
      ok: true,
      status: 200,
      data: rowToCallSessionData(rows[0], profilesMap),
      timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to persist call session to durable registry.',
      timedOutCalls,
    };
  }
}

export async function getDurableCallById(
  dbEnv: CallDbEnv,
  callId: string,
  nowMs: number = Date.now()
): Promise<CallRegistryResult<CallSessionData>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const cleanId = (callId || '').trim();
  if (!cleanId || !UUID_REGEX.test(cleanId)) {
    return { ok: false, status: 404, code: 'CALL_NOT_FOUND', error: 'Call session not found.' };
  }

  try {
    const res = await fetch(
      `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(cleanId)}&select=*`,
      { headers: getDbHeaders(db.key) }
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(res.status, errText) };
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: false, status: 404, code: 'CALL_NOT_FOUND', error: 'Call session not found.' };
    }

    let row = rows[0];
    const timedOutCalls: CallSessionData[] = [];

    // Reap if ringing expired (> 30s)
    const startedMs = row.started_at ? new Date(row.started_at).getTime() : nowMs;
    const isRinging =
      row.status === 'active' &&
      (row.signaling_state === 'ringing' || row.signaling_state === 'initiated');
    if (isRinging && nowMs - startedMs >= CALL_RING_TIMEOUT_MS) {
      const nowIso = new Date(nowMs).toISOString();
      const patchRes = await patchCallSessionWithOutcomeFallback(
        `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(cleanId)}&status=eq.active&signaling_state=in.(initiated,ringing)`,
        db.key,
        {
          status: 'ended',
          signaling_state: 'missed',
          ended_at: nowIso,
          ended_reason: 'No answer (timed out)',
          outcome: 'no_answer',
          duration_seconds: 0,
        },
        'return=representation'
      );
      if (patchRes.ok) {
        const patched: any = await patchRes.json().catch(() => []);
        if (Array.isArray(patched) && patched.length > 0) {
          row = patched[0];
          const pMap = await fetchProfilesMap(db, [row.initiator_id, row.callee_id]);
          timedOutCalls.push(rowToCallSessionData(row, pMap));
        }
      }
    }

    const profilesMap = await fetchProfilesMap(db, [row.initiator_id, row.callee_id]);
    return {
      ok: true,
      status: 200,
      data: rowToCallSessionData(row, profilesMap),
      timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to look up call session.',
    };
  }
}

export async function acceptDurableCall(
  dbEnv: CallDbEnv,
  callId: string,
  calleeId: string,
  nowMs: number = Date.now()
): Promise<CallRegistryResult<CallSessionData>> {
  const existing = await getDurableCallById(dbEnv, callId, nowMs);
  if (!existing.ok || !existing.data) return existing;

  const call = existing.data;
  if (call.callee.id !== calleeId) {
    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED_CALLEE',
      error: 'Unauthorized: You are not the recipient of this call.',
      timedOutCalls: existing.timedOutCalls,
    };
  }

  if (call.status !== 'ringing') {
    return {
      ok: false,
      status: 409,
      code: 'INVALID_CALL_STATE',
      error: `Cannot accept call in '${call.status}' state.`,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const authzCheck = await validateCallParticipantsAuthorization(
    dbEnv,
    {
      actingUserId: calleeId,
      initiatorId: call.initiator.id,
      calleeId: call.callee.id,
      mediaKind: call.mediaKind,
      initiatorIsGuestHint: call.initiator.isGuest,
      calleeIsGuestHint: call.callee.isGuest,
      action: 'accept',
    },
    nowMs
  );
  if (!authzCheck.ok) {
    return {
      ok: false,
      status: authzCheck.status,
      code: authzCheck.code,
      error: authzCheck.error,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const nowIso = new Date(nowMs).toISOString();
  const ringCutoffIso = new Date(nowMs - CALL_RING_TIMEOUT_MS).toISOString();
  try {
    const res = await patchCallSessionWithOutcomeFallback(
      `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(callId)}&callee_id=eq.${encodeURIComponent(calleeId)}&status=eq.active&signaling_state=in.(initiated,ringing)&started_at=gt.${encodeURIComponent(ringCutoffIso)}`,
      db.key,
      {
        signaling_state: 'connecting',
        started_at: nowIso,
        outcome: 'accepted',
      },
      'return=representation'
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(res.status, errText), timedOutCalls: existing.timedOutCalls };
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      const latest = await getDurableCallById(dbEnv, callId, nowMs);
      const mergedTimedOut = [...(existing.timedOutCalls || []), ...(latest.timedOutCalls || [])];
      return {
        ok: false,
        status: 409,
        code: 'INVALID_CALL_STATE',
        error: `Cannot accept call in '${latest.data?.status || 'ended'}' state.`,
        timedOutCalls: mergedTimedOut,
      };
    }

    const profilesMap = await fetchProfilesMap(db, [rows[0].initiator_id, rows[0].callee_id]);
    return {
      ok: true,
      status: 200,
      data: rowToCallSessionData(rows[0], profilesMap),
      timedOutCalls: existing.timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to accept call session.',
      timedOutCalls: existing.timedOutCalls,
    };
  }
}

export async function rejectDurableCall(
  dbEnv: CallDbEnv,
  callId: string,
  userId: string,
  reason: string = 'Call declined',
  nowMs: number = Date.now()
): Promise<CallRegistryResult<CallSessionData>> {
  const existing = await getDurableCallById(dbEnv, callId, nowMs);
  if (!existing.ok || !existing.data) return existing;

  const call = existing.data;
  if (call.initiator.id !== userId && call.callee.id !== userId) {
    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED_PARTICIPANT',
      error: 'Unauthorized: You are not a participant in this call.',
      timedOutCalls: existing.timedOutCalls,
    };
  }

  // Idempotent terminal check
  if (call.status === 'ended' || call.status === 'rejected' || call.status === 'missed' || call.status === 'failed') {
    const envCheck = validateDbEnv(dbEnv);
    if (envCheck.ok) {
      await fetch(
        `${envCheck.url}/rest/v1/call_active_reservations?call_id=eq.${encodeURIComponent(callId)}`,
        { method: 'DELETE', headers: getDbHeaders(envCheck.key, { Prefer: 'return=minimal' }) }
      ).catch(() => null);
    }
    return {
      ok: true,
      status: 200,
      data: call,
      alreadyTerminal: true,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  // Prevent accepted calls from being overwritten by late decline or cancellation
  if (call.status === 'connecting' || call.status === 'active') {
    return {
      ok: false,
      status: 409,
      code: 'INVALID_CALL_STATE',
      error: `Cannot decline call in '${call.status}' state. Use end call instead.`,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const isCallee = call.callee.id === userId;
  const outcome: CallOutcome = isCallee ? 'declined' : 'cancelled';
  const cleanReason = isCallee ? 'Call declined' : 'Call cancelled';

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const nowIso = new Date(nowMs).toISOString();

  try {
    // Authoritative reservation cleanup is performed atomically by PostgreSQL trigger
    // trg_sync_call_active_reservation_update ONLY when status transitions from 'active' -> 'ended'.
    const res = await patchCallSessionWithOutcomeFallback(
      `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(callId)}&status=eq.active&signaling_state=in.(initiated,ringing)`,
      db.key,
      {
        status: 'ended',
        signaling_state: isCallee ? 'rejected' : 'ended',
        ended_at: nowIso,
        ended_reason: cleanReason,
        outcome,
        duration_seconds: 0,
      },
      'return=representation'
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(res.status, errText), timedOutCalls: existing.timedOutCalls };
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      const latest = await getDurableCallById(dbEnv, callId, nowMs);
      if (!latest.ok || !latest.data) {
        return {
          ok: false,
          status: latest.status || 503,
          code: latest.code || 'CALL_REGISTRY_ERROR',
          error: latest.error || 'Failed to verify call state after reject.',
          timedOutCalls: existing.timedOutCalls,
        };
      }

      const latestStatus = latest.data.status;
      if (latestStatus === 'connecting' || latestStatus === 'active' || latestStatus === 'ringing') {
        return {
          ok: false,
          status: 409,
          code: 'INVALID_CALL_STATE',
          error: `Cannot decline call in '${latestStatus}' state. Use end call instead.`,
          timedOutCalls: existing.timedOutCalls,
        };
      }

      return {
        ok: true,
        status: 200,
        data: latest.data,
        alreadyTerminal: true,
        timedOutCalls: existing.timedOutCalls,
      };
    }

    const profilesMap = await fetchProfilesMap(db, [rows[0].initiator_id, rows[0].callee_id]);
    return {
      ok: true,
      status: 200,
      data: rowToCallSessionData(rows[0], profilesMap),
      timedOutCalls: existing.timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to reject call session.',
      timedOutCalls: existing.timedOutCalls,
    };
  }
}

export async function endDurableCall(
  dbEnv: CallDbEnv,
  callId: string,
  userId: string,
  reason: string = 'Call ended',
  nowMs: number = Date.now(),
  options?: { connectedAtMs?: number; connectedDurationSeconds?: number }
): Promise<CallRegistryResult<CallSessionData>> {
  const existing = await getDurableCallById(dbEnv, callId, nowMs);
  if (!existing.ok || !existing.data) return existing;

  const call = existing.data;
  if (call.initiator.id !== userId && call.callee.id !== userId) {
    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED_PARTICIPANT',
      error: 'Unauthorized: You are not a participant in this call.',
      timedOutCalls: existing.timedOutCalls,
    };
  }

  if (call.status === 'ended' || call.status === 'rejected' || call.status === 'missed' || call.status === 'failed') {
    return {
      ok: true,
      status: 200,
      data: call,
      alreadyTerminal: true,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const wasRinging = call.status === 'ringing';
  let outcome: CallOutcome = 'accepted';
  let cleanReason = (typeof reason === 'string' && reason.trim() ? reason.trim() : 'Call ended').slice(0, 64);
  let signalingState = 'ended';

  if (wasRinging) {
    if (call.initiator.id === userId) {
      outcome = 'cancelled';
      cleanReason = 'Call cancelled';
      signalingState = 'ended';
    } else {
      outcome = 'declined';
      cleanReason = 'Call declined';
      signalingState = 'rejected';
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  let durationSeconds = 0;
  if (!wasRinging) {
    if (typeof options?.connectedDurationSeconds === 'number' && Number.isFinite(options.connectedDurationSeconds)) {
      durationSeconds = Math.max(0, Math.floor(options.connectedDurationSeconds));
    } else if (typeof options?.connectedAtMs === 'number' && Number.isFinite(options.connectedAtMs)) {
      durationSeconds = Math.max(0, Math.floor((nowMs - options.connectedAtMs) / 1000));
    } else if (call.startedAt) {
      durationSeconds = Math.max(0, Math.floor((nowMs - call.startedAt) / 1000));
    }
  }

  try {
    // Authoritative reservation cleanup is performed atomically by PostgreSQL trigger
    // trg_sync_call_active_reservation_update ONLY when status transitions from 'active' -> 'ended'.
    // When ending a ringing call, guard on signaling_state so a concurrent accept cannot be overwritten with 'cancelled'.
    const stateGuard = wasRinging ? '&signaling_state=in.(initiated,ringing)' : '';
    const res = await patchCallSessionWithOutcomeFallback(
      `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(callId)}&status=eq.active${stateGuard}`,
      db.key,
      {
        status: 'ended',
        signaling_state: signalingState,
        ended_at: nowIso,
        ended_reason: cleanReason,
        outcome,
        duration_seconds: durationSeconds,
      },
      'return=representation'
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(res.status, errText), timedOutCalls: existing.timedOutCalls };
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      const latest = await getDurableCallById(dbEnv, callId, nowMs);
      const mergedTimedOut = [...(existing.timedOutCalls || []), ...(latest.timedOutCalls || [])];
      if (!latest.ok || !latest.data) {
        return {
          ok: false,
          status: latest.status || 503,
          code: latest.code || 'CALL_REGISTRY_ERROR',
          error: latest.error || 'Failed to verify call state after end.',
          timedOutCalls: mergedTimedOut,
        };
      }

      const latestStatus = latest.data.status;
      if (latestStatus === 'ended' || latestStatus === 'rejected' || latestStatus === 'missed' || latestStatus === 'failed') {
        return {
          ok: true,
          status: 200,
          data: latest.data,
          alreadyTerminal: true,
          timedOutCalls: mergedTimedOut,
        };
      }

      // If caller cancelled while callee concurrently accepted, hang up the accepted call cleanly with outcome='accepted'
      if (wasRinging && (latestStatus === 'connecting' || latestStatus === 'active')) {
        const activeDuration = latest.data.startedAt
          ? Math.max(0, Math.floor((nowMs - latest.data.startedAt) / 1000))
          : 0;
        const hangupRes = await patchCallSessionWithOutcomeFallback(
          `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(callId)}&status=eq.active&signaling_state=in.(connecting,accepted,active)`,
          db.key,
          {
            status: 'ended',
            signaling_state: 'ended',
            ended_at: nowIso,
            ended_reason: 'Call ended',
            outcome: 'accepted',
            duration_seconds: activeDuration,
          },
          'return=representation'
        );
        if (hangupRes.ok) {
          const hangupRows: any = await hangupRes.json().catch(() => []);
          if (Array.isArray(hangupRows) && hangupRows.length > 0) {
            const profilesMap = await fetchProfilesMap(db, [hangupRows[0].initiator_id, hangupRows[0].callee_id]);
            return {
              ok: true,
              status: 200,
              data: rowToCallSessionData(hangupRows[0], profilesMap),
              timedOutCalls: mergedTimedOut,
            };
          }
        }
      }

      return {
        ok: false,
        status: 409,
        code: 'INVALID_CALL_STATE',
        error: `Cannot end call in '${latestStatus}' state.`,
        timedOutCalls: mergedTimedOut,
      };
    }

    const profilesMap = await fetchProfilesMap(db, [rows[0].initiator_id, rows[0].callee_id]);
    return {
      ok: true,
      status: 200,
      data: rowToCallSessionData(rows[0], profilesMap),
      timedOutCalls: existing.timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to end call session.',
      timedOutCalls: existing.timedOutCalls,
    };
  }
}

export async function postDurableCallSignal(
  dbEnv: CallDbEnv,
  params: {
    callId: string;
    senderId: string;
    type: AllowedSignalType;
    payload: any;
  },
  nowMs: number = Date.now()
): Promise<CallRegistryResult<{ signal: WebRTCSignal; call: CallSessionData }>> {
  const existing = await getDurableCallById(dbEnv, params.callId, nowMs);
  if (!existing.ok || !existing.data) {
    return {
      ok: false,
      status: existing.status,
      code: existing.code,
      error: existing.error,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const call = existing.data;
  if (call.initiator.id !== params.senderId && call.callee.id !== params.senderId) {
    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED_SIGNAL_SENDER',
      error: 'Unauthorized: You are not a participant in this call.',
      timedOutCalls: existing.timedOutCalls,
    };
  }

  if (call.status === 'ended' || call.status === 'rejected' || call.status === 'missed' || call.status === 'failed') {
    return {
      ok: false,
      status: 409,
      code: 'CALL_ALREADY_TERMINAL',
      error: `Cannot signal on a call that is ${call.status}.`,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const authzCheck = await validateCallParticipantsAuthorization(
    dbEnv,
    {
      actingUserId: params.senderId,
      initiatorId: call.initiator.id,
      calleeId: call.callee.id,
      mediaKind: call.mediaKind,
      initiatorIsGuestHint: call.initiator.isGuest,
      calleeIsGuestHint: call.callee.isGuest,
      action: 'signal',
    },
    nowMs
  );
  if (!authzCheck.ok || !authzCheck.data) {
    return {
      ok: false,
      status: authzCheck.status,
      code: authzCheck.code,
      error: authzCheck.error,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  if (
    (authzCheck.data.initiator.isGuest || authzCheck.data.callee.isGuest) &&
    (params.type === 'offer' || params.type === 'answer') &&
    typeof params.payload?.sdp === 'string' &&
    /^m=video\b/im.test(params.payload.sdp)
  ) {
    return {
      ok: false,
      status: 403,
      code: 'GUEST_VIDEO_CALL_FORBIDDEN',
      error: 'Forbidden: Video media sections are not permitted in guest audio call signaling.',
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  const receiverId = call.initiator.id === params.senderId ? call.callee.id : call.initiator.id;
  const signalId = crypto.randomUUID();
  const nowIso = new Date(nowMs).toISOString();

  try {
    const insertRes = await fetch(`${db.url}/rest/v1/webrtc_signals`, {
      method: 'POST',
      headers: getDbHeaders(db.key, { Prefer: 'return=representation' }),
      body: JSON.stringify({
        id: signalId,
        call_id: call.callId,
        sender_id: params.senderId,
        receiver_id: receiverId,
        signal_type: params.type,
        payload: params.payload,
        created_at: nowIso,
      }),
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      return {
        ok: false,
        ...classifyCallDbError(insertRes.status, errText),
        timedOutCalls: existing.timedOutCalls,
      };
    }

    const rows: any = await insertRes.json().catch(() => []);
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;

    if (params.type === 'answer' && call.status !== 'active') {
      await fetch(
        `${db.url}/rest/v1/call_sessions?id=eq.${encodeURIComponent(call.callId)}&status=eq.active`,
        {
          method: 'PATCH',
          headers: getDbHeaders(db.key, { Prefer: 'return=minimal' }),
          body: JSON.stringify({ signaling_state: 'active' }),
        }
      ).catch(() => {});
      call.status = 'active';
    }

    const signal: WebRTCSignal = {
      id: row?.id || signalId,
      callId: row?.call_id || call.callId,
      senderId: row?.sender_id || params.senderId,
      receiverId: row?.receiver_id || receiverId,
      type: (row?.signal_type || params.type) as AllowedSignalType,
      payload: row?.payload ?? params.payload,
      timestamp: row?.created_at || nowIso,
    };

    return {
      ok: true,
      status: 200,
      data: { signal, call },
      timedOutCalls: existing.timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to persist WebRTC signal.',
      timedOutCalls: existing.timedOutCalls,
    };
  }
}

export async function getActiveCallForUserDurable(
  dbEnv: CallDbEnv,
  userId: string,
  nowMs: number = Date.now()
): Promise<CallRegistryResult<CallSessionData | null>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  if (!UUID_REGEX.test(userId)) {
    return { ok: true, status: 200, data: null, timedOutCalls: [] };
  }

  const timedOutCalls = await reapStaleCalls(dbEnv, [userId], nowMs);

  try {
    const queryUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?or=(initiator_id.eq.${encodeURIComponent(userId)},callee_id.eq.${encodeURIComponent(userId)})` +
      `&status=eq.active` +
      `&order=started_at.desc&limit=1&select=*`;

    const res = await fetch(queryUrl, { headers: getDbHeaders(db.key) });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(res.status, errText), timedOutCalls };
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: true, status: 200, data: null, timedOutCalls };
    }

    const profilesMap = await fetchProfilesMap(db, [rows[0].initiator_id, rows[0].callee_id]);
    return {
      ok: true,
      status: 200,
      data: rowToCallSessionData(rows[0], profilesMap),
      timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to query active call session.',
      timedOutCalls,
    };
  }
}

export async function getCallSignalsDurable(
  dbEnv: CallDbEnv,
  callId: string,
  userId: string,
  afterTimestamp?: string,
  nowMs: number = Date.now()
): Promise<CallRegistryResult<WebRTCSignal[]>> {
  const existing = await getDurableCallById(dbEnv, callId, nowMs);
  if (!existing.ok || !existing.data) {
    return {
      ok: false,
      status: existing.status,
      code: existing.code,
      error: existing.error,
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const call = existing.data;
  if (call.initiator.id !== userId && call.callee.id !== userId) {
    return {
      ok: false,
      status: 403,
      code: 'UNAUTHORIZED_PARTICIPANT',
      error: 'Unauthorized: You are not a participant in this call.',
      timedOutCalls: existing.timedOutCalls,
    };
  }

  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  try {
    let queryUrl =
      `${db.url}/rest/v1/webrtc_signals` +
      `?call_id=eq.${encodeURIComponent(callId)}` +
      `&receiver_id=eq.${encodeURIComponent(userId)}` +
      `&order=created_at.asc&select=*`;

    if (afterTimestamp && !Number.isNaN(Date.parse(afterTimestamp))) {
      const afterIso = new Date(Date.parse(afterTimestamp)).toISOString();
      queryUrl += `&created_at=gt.${encodeURIComponent(afterIso)}`;
    }

    const res = await fetch(queryUrl, { headers: getDbHeaders(db.key) });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { ok: false, ...classifyCallDbError(res.status, errText), timedOutCalls: existing.timedOutCalls };
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows)) {
      return { ok: true, status: 200, data: [], timedOutCalls: existing.timedOutCalls };
    }

    const signals: WebRTCSignal[] = rows.map((r: any) => ({
      id: String(r.id),
      callId: String(r.call_id),
      senderId: String(r.sender_id),
      receiverId: String(r.receiver_id),
      type: r.signal_type as AllowedSignalType,
      payload: r.payload,
      timestamp: String(r.created_at),
    }));

    return {
      ok: true,
      status: 200,
      data: signals,
      timedOutCalls: existing.timedOutCalls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to fetch call signals.',
      timedOutCalls: existing.timedOutCalls,
    };
  }
}

export async function getMissedCallsForUserDurable(
  dbEnv: CallDbEnv,
  userId: string,
  sinceMs?: number,
  limit: number = 10,
  nowMs: number = Date.now()
): Promise<CallRegistryResult<CallSessionData[]>> {
  const envCheck = validateDbEnv(dbEnv);
  if (!envCheck.ok) return envCheck.res;
  const db = { url: envCheck.url, key: envCheck.key };

  if (!UUID_REGEX.test(userId)) {
    return { ok: true, status: 200, data: [] };
  }

  const effectiveSinceMs =
    typeof sinceMs === 'number' && Number.isFinite(sinceMs) && sinceMs > 0
      ? sinceMs
      : nowMs - 24 * 60 * 60 * 1000;
  const sinceIso = new Date(effectiveSinceMs).toISOString();
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 10, 1), 25);

  try {
    const queryUrl =
      `${db.url}/rest/v1/call_sessions` +
      `?callee_id=eq.${encodeURIComponent(userId)}` +
      `&status=eq.ended` +
      `&or=(signaling_state.eq.missed,outcome.eq.no_answer)` +
      `&ended_at=gt.${encodeURIComponent(sinceIso)}` +
      `&order=ended_at.desc&limit=${safeLimit}&select=*`;

    let res = await fetch(queryUrl, { headers: getDbHeaders(db.key) });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (isMissingOutcomeColumnError(res.status, errText)) {
        const fallbackQueryUrl =
          `${db.url}/rest/v1/call_sessions` +
          `?callee_id=eq.${encodeURIComponent(userId)}` +
          `&status=eq.ended` +
          `&signaling_state=eq.missed` +
          `&ended_at=gt.${encodeURIComponent(sinceIso)}` +
          `&order=ended_at.desc&limit=${safeLimit}&select=*`;
        res = await fetch(fallbackQueryUrl, { headers: getDbHeaders(db.key) });
        if (!res.ok) {
          const fallbackErrText = await res.text().catch(() => '');
          return { ok: false, ...classifyCallDbError(res.status, fallbackErrText) };
        }
      } else {
        return { ok: false, ...classifyCallDbError(res.status, errText) };
      }
    }

    const rows: any = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return { ok: true, status: 200, data: [] };
    }

    const allIds = rows.flatMap((r: any) => [r.initiator_id, r.callee_id]).filter(Boolean);
    const profilesMap = await fetchProfilesMap(db, allIds);
    const calls = rows.map((r: any) => rowToCallSessionData(r, profilesMap));

    return {
      ok: true,
      status: 200,
      data: calls,
    };
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'CALL_REGISTRY_NETWORK_ERROR',
      error: 'Failed to query missed calls.',
    };
  }
}
