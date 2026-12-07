import {
  ConnectionRelationshipState,
  ParticipantProfilePreview,
  UserConnection,
} from '../types';
import { sanitizeParticipantPreview } from './profilePrivacy';

export interface ConnectionsDbEnv {
  supabaseUrl?: string;
  supabaseServiceKey?: string;
}

export interface ConnectionApiResult<T = unknown> {
  status: number;
  body: {
    success: boolean;
    error?: string;
    connections?: UserConnection[];
    accepted?: UserConnection[];
    incoming?: UserConnection[];
    sent?: UserConnection[];
    connection?: UserConnection;
    removedId?: string;
    requesterId?: string;
    recipientId?: string;
    previousStatus?: string;
    profile?: ParticipantProfilePreview;
  } & T;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function serviceHeaders(serviceKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    ...extra,
  };
}

function normalizeStatus(status: string | undefined): UserConnection['status'] {
  if (status === 'accepted' || status === 'pending' || status === 'declined' || status === 'rejected') {
    return status;
  }
  return 'pending';
}

async function fetchProfilesMap(
  userIds: string[],
  dbEnv: ConnectionsDbEnv
): Promise<Map<string, { id: string; nickname: string; avatar_url: string; deleted_at?: string | null; account_status?: string | null }>> {
  const map = new Map<string, any>();
  const uniqueIds = Array.from(new Set(userIds.filter((id) => isValidUuid(id))));
  if (uniqueIds.length === 0 || !dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return map;
  }

  const inFilter = uniqueIds.map((id) => encodeURIComponent(id)).join(',');
  let res = await fetch(
    `${dbEnv.supabaseUrl}/rest/v1/profiles?id=in.(${inFilter})&select=id,nickname,avatar_url,deleted_at,account_status`,
    { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
  );

  if (!res.ok) {
    res = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/profiles?id=in.(${inFilter})&select=id,nickname,avatar_url`,
      { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
    );
  }

  if (res.ok) {
    const rows: any = await res.json().catch(() => []);
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (row?.id) {
          map.set(row.id, row);
        }
      }
    }
  }

  return map;
}

async function hasBilateralBlock(
  userA: string,
  userB: string,
  dbEnv: ConnectionsDbEnv
): Promise<{ blocked: boolean; error?: string }> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return { blocked: false, error: 'Database configuration missing.' };
  }
  const url = `${dbEnv.supabaseUrl}/rest/v1/blocks?or=(and(blocker_id.eq.${encodeURIComponent(
    userA
  )},blocked_id.eq.${encodeURIComponent(userB)}),and(blocker_id.eq.${encodeURIComponent(
    userB
  )},blocked_id.eq.${encodeURIComponent(userA)}))&select=id`;

  const res = await fetch(url, { headers: serviceHeaders(dbEnv.supabaseServiceKey) });
  if (!res.ok) {
    return { blocked: false, error: `Failed to verify block status (HTTP ${res.status}).` };
  }
  const rows: any = await res.json().catch(() => []);
  return { blocked: Array.isArray(rows) && rows.length > 0 };
}

async function fetchBlockedPartnerIds(
  userId: string,
  dbEnv: ConnectionsDbEnv
): Promise<Set<string>> {
  const blockedIds = new Set<string>();
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey || !isValidUuid(userId)) {
    return blockedIds;
  }

  const res = await fetch(
    `${dbEnv.supabaseUrl}/rest/v1/blocks?or=(blocker_id.eq.${encodeURIComponent(
      userId
    )},blocked_id.eq.${encodeURIComponent(userId)})&select=blocker_id,blocked_id`,
    { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
  );
  if (res.ok) {
    const rows: any = await res.json().catch(() => []);
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (r?.blocker_id === userId && r?.blocked_id) blockedIds.add(r.blocked_id);
        if (r?.blocked_id === userId && r?.blocker_id) blockedIds.add(r.blocker_id);
      }
    }
  }
  return blockedIds;
}

function mapFriendshipRow(
  row: any,
  profilesMap: Map<string, any>
): UserConnection {
  const reqProf = profilesMap.get(row.user_id);
  const recProf = profilesMap.get(row.friend_id);
  return {
    id: String(row.id),
    requesterId: String(row.user_id),
    requesterNickname: reqProf?.nickname || 'Member',
    requesterAvatar: reqProf?.avatar_url || '👤',
    recipientId: String(row.friend_id),
    recipientNickname: recProf?.nickname || 'Member',
    recipientAvatar: recProf?.avatar_url || '👤',
    status: normalizeStatus(row.status),
    createdAt: row.created_at || new Date().toISOString(),
    updatedAt: row.updated_at || row.created_at || new Date().toISOString(),
  };
}

/**
 * GET /api/connections
 * Lists accepted friends, incoming pending requests, and sent pending requests
 * strictly scoped to the verified authenticated registered member.
 */
export async function listDurableConnections(
  verifiedUserId: string,
  dbEnv: ConnectionsDbEnv
): Promise<ConnectionApiResult> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      status: 503,
      body: { success: false, error: 'Database configuration missing for connections.' },
    };
  }

  if (!isValidUuid(verifiedUserId)) {
    return {
      status: 403,
      body: { success: false, error: 'Connections are restricted to registered members.' },
    };
  }

  try {
    const [friendRes, blockedPartnerIds] = await Promise.all([
      fetch(
        `${dbEnv.supabaseUrl}/rest/v1/friendships?or=(user_id.eq.${encodeURIComponent(
          verifiedUserId
        )},friend_id.eq.${encodeURIComponent(
          verifiedUserId
        )})&status=in.(pending,accepted)&order=updated_at.desc`,
        { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
      ),
      fetchBlockedPartnerIds(verifiedUserId, dbEnv),
    ]);

    if (!friendRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to fetch connections (HTTP ${friendRes.status}).` },
      };
    }

    const rawRows: any = await friendRes.json().catch(() => []);
    const activeRows = (Array.isArray(rawRows) ? rawRows : []).filter((row) => {
      const partnerId = row.user_id === verifiedUserId ? row.friend_id : row.user_id;
      return partnerId && !blockedPartnerIds.has(partnerId);
    });

    const userIdsToLoad: string[] = [verifiedUserId];
    for (const row of activeRows) {
      if (row.user_id) userIdsToLoad.push(row.user_id);
      if (row.friend_id) userIdsToLoad.push(row.friend_id);
    }

    const profilesMap = await fetchProfilesMap(userIdsToLoad, dbEnv);
    const connections = activeRows.map((row) => mapFriendshipRow(row, profilesMap));

    const accepted = connections.filter((c) => c.status === 'accepted');
    const incoming = connections.filter((c) => c.status === 'pending' && c.recipientId === verifiedUserId);
    const sent = connections.filter((c) => c.status === 'pending' && c.requesterId === verifiedUserId);

    return {
      status: 200,
      body: {
        success: true,
        connections,
        accepted,
        incoming,
        sent,
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { success: false, error: err?.message || 'Unexpected error fetching connections.' },
    };
  }
}

/**
 * POST /api/connections/request
 * Derives requester strictly from verifiedUserId, validates target registered member,
 * enforces bilateral blocks and duplicate/reverse-pair checks, and persists to public.friendships.
 */
export async function createDurableConnectionRequest(
  verifiedUserId: string,
  recipientIdRaw: unknown,
  dbEnv: ConnectionsDbEnv
): Promise<ConnectionApiResult> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      status: 503,
      body: { success: false, error: 'Database configuration missing for connections.' },
    };
  }

  if (!isValidUuid(verifiedUserId)) {
    return {
      status: 403,
      body: { success: false, error: 'Only registered members can send friend requests.' },
    };
  }

  if (typeof recipientIdRaw !== 'string' || !recipientIdRaw.trim()) {
    return {
      status: 400,
      body: { success: false, error: 'Recipient user ID is required.' },
    };
  }

  const recipientId = recipientIdRaw.trim();
  if (recipientId.startsWith('guest_') || !isValidUuid(recipientId)) {
    return {
      status: 400,
      body: {
        success: false,
        error: 'Friend requests can only be sent to registered members.',
      },
    };
  }

  if (recipientId === verifiedUserId) {
    return {
      status: 400,
      body: { success: false, error: 'You cannot send a friend request to yourself.' },
    };
  }

  try {
    // 1. Verify recipient exists and is active in public.profiles
    const profilesMap = await fetchProfilesMap([verifiedUserId, recipientId], dbEnv);
    const recipientProfile = profilesMap.get(recipientId);
    if (
      !recipientProfile ||
      recipientProfile.deleted_at ||
      recipientProfile.account_status === 'deactivated' ||
      recipientProfile.account_status === 'banned'
    ) {
      return {
        status: 404,
        body: { success: false, error: 'Target member profile could not be found or is unavailable.' },
      };
    }

    // 2. Enforce bilateral block rules
    const blockCheck = await hasBilateralBlock(verifiedUserId, recipientId, dbEnv);
    if (blockCheck.error) {
      return {
        status: 502,
        body: { success: false, error: blockCheck.error },
      };
    }
    if (blockCheck.blocked) {
      return {
        status: 403,
        body: { success: false, error: 'Cannot send a friend request because one of you has blocked the other.' },
      };
    }

    // 3. Check existing friendship in BOTH directions
    const pairUrl = `${dbEnv.supabaseUrl}/rest/v1/friendships?or=(and(user_id.eq.${encodeURIComponent(
      verifiedUserId
    )},friend_id.eq.${encodeURIComponent(recipientId)}),and(user_id.eq.${encodeURIComponent(
      recipientId
    )},friend_id.eq.${encodeURIComponent(verifiedUserId)}))&select=id,user_id,friend_id,status,created_at,updated_at`;

    const existingRes = await fetch(pairUrl, {
      headers: serviceHeaders(dbEnv.supabaseServiceKey),
    });
    if (!existingRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to verify existing relationship (HTTP ${existingRes.status}).` },
      };
    }

    const existingRows: any = await existingRes.json().catch(() => []);
    if (Array.isArray(existingRows) && existingRows.length > 0) {
      const acceptedRow = existingRows.find((r) => r.status === 'accepted');
      if (acceptedRow) {
        return {
          status: 409,
          body: { success: false, error: 'You are already friends with this member.' },
        };
      }

      const pendingRow = existingRows.find((r) => r.status === 'pending');
      if (pendingRow) {
        if (pendingRow.user_id === verifiedUserId) {
          return {
            status: 409,
            body: { success: false, error: 'Friend request has already been sent.' },
          };
        }
        return {
          status: 409,
          body: {
            success: false,
            error: 'This member already sent you a friend request. Accept their request instead.',
          },
        };
      }

      // Previous rejected/declined row exists: reuse or replace cleanly so uq_friendship_pair never collides
      const sameDirRow = existingRows.find((r) => r.user_id === verifiedUserId && r.friend_id === recipientId);
      const revDirRow = existingRows.find((r) => r.user_id === recipientId && r.friend_id === verifiedUserId);

      if (revDirRow && !sameDirRow) {
        await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/friendships?id=eq.${encodeURIComponent(revDirRow.id)}`,
          {
            method: 'DELETE',
            headers: serviceHeaders(dbEnv.supabaseServiceKey),
          }
        );
      }

      if (sameDirRow) {
        const nowIso = new Date().toISOString();
        const patchRes = await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/friendships?id=eq.${encodeURIComponent(sameDirRow.id)}`,
          {
            method: 'PATCH',
            headers: serviceHeaders(dbEnv.supabaseServiceKey, {
              'Content-Type': 'application/json',
              Prefer: 'return=representation',
            }),
            body: JSON.stringify({ status: 'pending', updated_at: nowIso }),
          }
        );
        if (!patchRes.ok) {
          return {
            status: 502,
            body: { success: false, error: `Failed to send friend request (HTTP ${patchRes.status}).` },
          };
        }
        const patched: any = await patchRes.json().catch(() => []);
        const row = Array.isArray(patched) && patched[0] ? patched[0] : { ...sameDirRow, status: 'pending', updated_at: nowIso };
        return {
          status: 200,
          body: {
            success: true,
            connection: mapFriendshipRow(row, profilesMap),
          },
        };
      }
    }

    // 4. Insert new durable pending friendship row
    const insertRes = await fetch(`${dbEnv.supabaseUrl}/rest/v1/friendships`, {
      method: 'POST',
      headers: serviceHeaders(dbEnv.supabaseServiceKey, {
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      }),
      body: JSON.stringify({
        user_id: verifiedUserId,
        friend_id: recipientId,
        status: 'pending',
      }),
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      const status = insertRes.status === 409 ? 409 : 502;
      return {
        status,
        body: {
          success: false,
          error: status === 409 ? 'Friend request already exists.' : `Failed to create friend request (${errText || insertRes.status}).`,
        },
      };
    }

    const insertedRows: any = await insertRes.json().catch(() => []);
    if (!Array.isArray(insertedRows) || insertedRows.length === 0) {
      return {
        status: 502,
        body: { success: false, error: 'Database did not return the created friend request.' },
      };
    }

    return {
      status: 200,
      body: {
        success: true,
        connection: mapFriendshipRow(insertedRows[0], profilesMap),
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { success: false, error: err?.message || 'Unexpected error creating friend request.' },
    };
  }
}

/**
 * POST /api/connections/:id/respond
 * Strictly allows ONLY the recipient (friend_id === verifiedUserId) to accept or reject a pending request.
 */
export async function respondDurableConnectionRequest(
  verifiedUserId: string,
  connectionId: string,
  accept: boolean,
  dbEnv: ConnectionsDbEnv
): Promise<ConnectionApiResult> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      status: 503,
      body: { success: false, error: 'Database configuration missing for connections.' },
    };
  }

  if (!isValidUuid(verifiedUserId)) {
    return {
      status: 403,
      body: { success: false, error: 'Only registered members can respond to friend requests.' },
    };
  }

  if (!isValidUuid(connectionId)) {
    return {
      status: 400,
      body: { success: false, error: 'Invalid connection request identifier.' },
    };
  }

  try {
    const fetchRes = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/friendships?id=eq.${encodeURIComponent(
        connectionId
      )}&select=id,user_id,friend_id,status,created_at,updated_at`,
      { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
    );
    if (!fetchRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to locate connection request (HTTP ${fetchRes.status}).` },
      };
    }

    const rows: any = await fetchRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return {
        status: 404,
        body: { success: false, error: 'Connection request not found.' },
      };
    }

    const row = rows[0];
    if (row.friend_id !== verifiedUserId) {
      return {
        status: 403,
        body: { success: false, error: 'Forbidden: Only the recipient can respond to this friend request.' },
      };
    }

    if (row.status !== 'pending') {
      return {
        status: 409,
        body: { success: false, error: 'This friend request has already been processed.' },
      };
    }

    if (accept) {
      const blockCheck = await hasBilateralBlock(row.user_id, row.friend_id, dbEnv);
      if (blockCheck.error) {
        return { status: 502, body: { success: false, error: blockCheck.error } };
      }
      if (blockCheck.blocked) {
        return {
          status: 403,
          body: { success: false, error: 'Cannot accept request because a block is active between users.' },
        };
      }
    }

    const nextStatus = accept ? 'accepted' : 'rejected';
    const nowIso = new Date().toISOString();

    const updateRes = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/friendships?id=eq.${encodeURIComponent(
        connectionId
      )}&friend_id=eq.${encodeURIComponent(verifiedUserId)}&status=eq.pending`,
      {
        method: 'PATCH',
        headers: serviceHeaders(dbEnv.supabaseServiceKey, {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        }),
        body: JSON.stringify({
          status: nextStatus,
          updated_at: nowIso,
        }),
      }
    );

    if (!updateRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to update connection request (HTTP ${updateRes.status}).` },
      };
    }

    const updatedRows: any = await updateRes.json().catch(() => []);
    if (!Array.isArray(updatedRows) || updatedRows.length !== 1) {
      return {
        status: 409,
        body: { success: false, error: 'Connection request state changed concurrently.' },
      };
    }

    const profilesMap = await fetchProfilesMap([row.user_id, row.friend_id], dbEnv);
    return {
      status: 200,
      body: {
        success: true,
        connection: mapFriendshipRow(updatedRows[0], profilesMap),
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { success: false, error: err?.message || 'Unexpected error responding to friend request.' },
    };
  }
}

/**
 * DELETE /api/connections/:id
 * - If pending: strictly allows ONLY original requester (user_id === verifiedUserId) to cancel.
 * - If accepted: allows either participant (user_id or friend_id === verifiedUserId) to remove connection.
 */
export async function deleteDurableConnection(
  verifiedUserId: string,
  connectionId: string,
  dbEnv: ConnectionsDbEnv
): Promise<ConnectionApiResult> {
  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      status: 503,
      body: { success: false, error: 'Database configuration missing for connections.' },
    };
  }

  if (!isValidUuid(verifiedUserId)) {
    return {
      status: 403,
      body: { success: false, error: 'Only registered members can modify connections.' },
    };
  }

  if (!isValidUuid(connectionId)) {
    return {
      status: 400,
      body: { success: false, error: 'Invalid connection identifier.' },
    };
  }

  try {
    const fetchRes = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/friendships?id=eq.${encodeURIComponent(
        connectionId
      )}&select=id,user_id,friend_id,status`,
      { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
    );
    if (!fetchRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to locate connection (HTTP ${fetchRes.status}).` },
      };
    }

    const rows: any = await fetchRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return {
        status: 404,
        body: { success: false, error: 'Connection not found.' },
      };
    }

    const row = rows[0];
    const isRequester = row.user_id === verifiedUserId;
    const isRecipient = row.friend_id === verifiedUserId;

    if (!isRequester && !isRecipient) {
      return {
        status: 403,
        body: { success: false, error: 'Forbidden: You are not a participant in this connection.' },
      };
    }

    if (row.status === 'pending' && !isRequester) {
      return {
        status: 403,
        body: {
          success: false,
          error: 'Forbidden: Only the sender can cancel a pending request. Recipients can reject it.',
        },
      };
    }

    if (row.status !== 'pending' && row.status !== 'accepted') {
      return {
        status: 404,
        body: { success: false, error: 'Connection is no longer active.' },
      };
    }

    const delRes = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/friendships?id=eq.${encodeURIComponent(connectionId)}`,
      {
        method: 'DELETE',
        headers: serviceHeaders(dbEnv.supabaseServiceKey, {
          Prefer: 'return=representation',
        }),
      }
    );

    if (!delRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to remove connection (HTTP ${delRes.status}).` },
      };
    }

    return {
      status: 200,
      body: {
        success: true,
        removedId: connectionId,
        requesterId: row.user_id,
        recipientId: row.friend_id,
        previousStatus: row.status,
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { success: false, error: err?.message || 'Unexpected error removing connection.' },
    };
  }
}

/**
 * GET /api/profiles/:userId/preview
 * Returns privacy-sanitized participant profile preview + connection relationship status.
 * Strictly omits hidden age, gender, or country, and respects stealth_invisible visibility.
 */
export async function getSanitizedProfilePreview(
  viewerUserId: string,
  viewerIsGuest: boolean,
  targetUserId: string,
  dbEnv: ConnectionsDbEnv
): Promise<ConnectionApiResult> {
  if (!targetUserId || targetUserId.startsWith('guest_') || !isValidUuid(targetUserId)) {
    return {
      status: 404,
      body: { success: false, error: 'Member profile preview unavailable for this participant.' },
    };
  }

  if (!dbEnv.supabaseUrl || !dbEnv.supabaseServiceKey) {
    return {
      status: 503,
      body: { success: false, error: 'Database configuration missing.' },
    };
  }

  try {
    let profRes = await fetch(
      `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(
        targetUserId
      )}&select=id,nickname,avatar_url,bio,is_18_verified,online_visibility,deleted_at,account_status`,
      { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
    );
    if (!profRes.ok) {
      profRes = await fetch(
        `${dbEnv.supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(
          targetUserId
        )}&select=id,nickname,avatar_url,bio,is_18_verified,online_visibility`,
        { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
      );
    }

    if (!profRes.ok) {
      return {
        status: 502,
        body: { success: false, error: `Failed to fetch profile (HTTP ${profRes.status}).` },
      };
    }

    const rows: any = await profRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) {
      return {
        status: 404,
        body: { success: false, error: 'Member profile not found.' },
      };
    }

    const row = rows[0];
    if (row.deleted_at || row.account_status === 'deactivated' || row.account_status === 'banned') {
      return {
        status: 404,
        body: { success: false, error: 'Member profile is unavailable.' },
      };
    }

    // Best-effort lookup of Auth user_metadata for optional gender/age/country & privacy flags
    let metadata: Record<string, any> = {};
    try {
      const authRes = await fetch(
        `${dbEnv.supabaseUrl}/auth/v1/admin/users/${encodeURIComponent(targetUserId)}`,
        { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
      );
      if (authRes.ok) {
        const authUser: any = await authRes.json().catch(() => null);
        if (authUser?.user_metadata && typeof authUser.user_metadata === 'object') {
          metadata = authUser.user_metadata;
        }
      }
    } catch {
      // Non-fatal: proceed with profiles row only
    }

    let relationshipState: ConnectionRelationshipState = 'none';
    let connectionId: string | undefined;

    if (!viewerIsGuest && isValidUuid(viewerUserId) && viewerUserId !== targetUserId) {
      const blockCheck = await hasBilateralBlock(viewerUserId, targetUserId, dbEnv);
      if (blockCheck.blocked) {
        relationshipState = 'blocked';
      } else {
        const relRes = await fetch(
          `${dbEnv.supabaseUrl}/rest/v1/friendships?or=(and(user_id.eq.${encodeURIComponent(
            viewerUserId
          )},friend_id.eq.${encodeURIComponent(targetUserId)}),and(user_id.eq.${encodeURIComponent(
            targetUserId
          )},friend_id.eq.${encodeURIComponent(viewerUserId)}))&status=in.(pending,accepted)&select=id,user_id,friend_id,status`,
          { headers: serviceHeaders(dbEnv.supabaseServiceKey) }
        );
        if (relRes.ok) {
          const relRows: any = await relRes.json().catch(() => []);
          const rel = Array.isArray(relRows) ? relRows[0] : null;
          if (rel) {
            connectionId = rel.id;
            if (rel.status === 'accepted') {
              relationshipState = 'accepted';
            } else if (rel.status === 'pending') {
              relationshipState =
                rel.user_id === viewerUserId ? 'outgoing_pending' : 'incoming_pending';
            }
          }
        }
      }
    }

    const rawAge = metadata.age ?? row.age;
    const parsedAge = typeof rawAge === 'number' ? rawAge : typeof rawAge === 'string' && /^\d+$/.test(rawAge) ? parseInt(rawAge, 10) : undefined;

    const preview = sanitizeParticipantPreview({
      id: row.id,
      nickname: row.nickname || metadata.nickname || 'Member',
      avatar: row.avatar_url || metadata.avatar_url || '🛡️',
      isGuest: false,
      gender: metadata.gender ?? row.gender,
      age: parsedAge,
      country: metadata.country ?? row.country,
      showAge: metadata.showAge ?? metadata.show_age ?? row.show_age,
      showGender: metadata.showGender ?? metadata.show_gender ?? row.show_gender,
      showCountry: metadata.showCountry ?? metadata.show_country ?? row.show_country,
      bio: row.bio || undefined,
      is18Verified: Boolean(row.is_18_verified),
      onlineVisibility:
        row.online_visibility ?? metadata.online_visibility ?? metadata.onlineVisibility,
      relationshipState,
      connectionId,
    });

    return {
      status: 200,
      body: {
        success: true,
        profile: preview,
      },
    };
  } catch (err: any) {
    return {
      status: 500,
      body: { success: false, error: err?.message || 'Unexpected error fetching profile preview.' },
    };
  }
}
