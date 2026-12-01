import { AppLanguage, RoomBroadcast } from '../types';

export const BROADCAST_ANNOUNCEMENT_REMINDER_MS = 5 * 60 * 1000;

export interface RoomBroadcastAnnouncement {
  id: string;
  roomId: string;
  broadcastId: string;
  broadcasterId: string;
  broadcasterNickname: string;
  broadcasterAvatar: string;
  content: string;
  timestamp: string;
  reminderCycle: number;
  isSystem: true;
}

export interface AnnouncementTrackerEntry {
  roomId: string;
  broadcastId: string;
  firstAnnouncedAt: number;
  lastAnnouncedAt: number;
  reminderCount: number;
}

/**
 * Confirms a broadcast is genuinely active in the target room
 * (never announces connecting/preview/trackless/expired/ended sessions).
 */
export function isBroadcastConfirmableActive(
  broadcast: RoomBroadcast | null | undefined,
  roomId: string,
  nowMs: number = Date.now()
): broadcast is RoomBroadcast {
  if (!broadcast || !roomId) return false;
  if (broadcast.roomId !== roomId) return false;
  if (broadcast.status !== 'live') return false;
  if (!broadcast.sessionId) return false;
  if (!Array.isArray(broadcast.tracks) || broadcast.tracks.length === 0) return false;
  if (typeof broadcast.expiresAt === 'number' && broadcast.expiresAt <= nowMs) return false;
  return true;
}

export function buildAnnouncementText(
  broadcasterNickname: string,
  language: AppLanguage,
  isReminder: boolean
): string {
  const safeName = (broadcasterNickname || 'A member').trim();
  if (language === 'bn') {
    return isReminder
      ? `${safeName} এখনো লাইভ সম্প্রচার করছেন!`
      : `${safeName} এখন লাইভ সম্প্রচার করছেন!`;
  }
  return isReminder
    ? `${safeName} is still broadcasting live now!`
    : `${safeName} is broadcasting live now!`;
}

/**
 * Pure room-scoped broadcast announcement reconciler:
 * - Emits initial system notice once a broadcast is confirmed LIVE with tracks.
 * - Prevents duplicate notices across polling, rerenders, or reconnects.
 * - Emits controlled reminders every ~5 minutes while active.
 * - Immediately stops reminders and removes ended/stale/other-room notices.
 */
export function reconcileBroadcastAnnouncements(params: {
  activeRoomId: string;
  broadcasts: RoomBroadcast[];
  trackerMap: Map<string, AnnouncementTrackerEntry>;
  existingAnnouncements: RoomBroadcastAnnouncement[];
  nowMs?: number;
  language?: AppLanguage;
}): RoomBroadcastAnnouncement[] {
  const {
    activeRoomId,
    broadcasts,
    trackerMap,
    existingAnnouncements,
    nowMs = Date.now(),
    language = 'en',
  } = params;

  if (!activeRoomId) {
    trackerMap.clear();
    return [];
  }

  const activeBroadcasts = broadcasts.filter((b) =>
    isBroadcastConfirmableActive(b, activeRoomId, nowMs)
  );
  const activeKeySet = new Set(activeBroadcasts.map((b) => `${activeRoomId}:${b.id}`));

  // Immediately clear trackers for ended/expired broadcasts or other rooms
  for (const key of Array.from(trackerMap.keys())) {
    if (!activeKeySet.has(key)) {
      trackerMap.delete(key);
    }
  }

  // Keep only announcements belonging to active broadcasts in the current room
  let nextAnnouncements = existingAnnouncements.filter(
    (ann) => ann.roomId === activeRoomId && activeKeySet.has(`${ann.roomId}:${ann.broadcastId}`)
  );

  for (const bcast of activeBroadcasts) {
    const key = `${activeRoomId}:${bcast.id}`;
    const existingTracker = trackerMap.get(key);

    if (!existingTracker) {
      const cycle = 0;
      const announcementId = `bcast_announce_${bcast.id}_${cycle}`;
      trackerMap.set(key, {
        roomId: activeRoomId,
        broadcastId: bcast.id,
        firstAnnouncedAt: nowMs,
        lastAnnouncedAt: nowMs,
        reminderCount: 0,
      });

      if (!nextAnnouncements.some((a) => a.id === announcementId)) {
        nextAnnouncements = [
          ...nextAnnouncements,
          {
            id: announcementId,
            roomId: activeRoomId,
            broadcastId: bcast.id,
            broadcasterId: bcast.broadcasterId,
            broadcasterNickname: bcast.broadcasterNickname,
            broadcasterAvatar: bcast.broadcasterAvatar || '📡',
            content: buildAnnouncementText(bcast.broadcasterNickname, language, false),
            timestamp: new Date(nowMs).toISOString(),
            reminderCycle: cycle,
            isSystem: true,
          },
        ];
      }
      continue;
    }

    if (nowMs - existingTracker.lastAnnouncedAt >= BROADCAST_ANNOUNCEMENT_REMINDER_MS) {
      const nextCycle = existingTracker.reminderCount + 1;
      const announcementId = `bcast_announce_${bcast.id}_${nextCycle}`;
      existingTracker.lastAnnouncedAt = nowMs;
      existingTracker.reminderCount = nextCycle;
      trackerMap.set(key, existingTracker);

      if (!nextAnnouncements.some((a) => a.id === announcementId)) {
        nextAnnouncements = [
          ...nextAnnouncements,
          {
            id: announcementId,
            roomId: activeRoomId,
            broadcastId: bcast.id,
            broadcasterId: bcast.broadcasterId,
            broadcasterNickname: bcast.broadcasterNickname,
            broadcasterAvatar: bcast.broadcasterAvatar || '📡',
            content: buildAnnouncementText(bcast.broadcasterNickname, language, true),
            timestamp: new Date(nowMs).toISOString(),
            reminderCycle: nextCycle,
            isSystem: true,
          },
        ];
      }
    }
  }

  return nextAnnouncements;
}

export type WatchLiveValidationResult =
  | { ok: true; action: 'open'; broadcast: RoomBroadcast }
  | { ok: true; action: 'already_open'; broadcast: RoomBroadcast }
  | { ok: false; reason: string };

/**
 * Validates clicking "Watch Live" from a room announcement or broadcast list:
 * - Broadcast must still be confirmably active in the current room.
 * - Prevents duplicate viewer subscriptions if that broadcast is already open.
 */
export function validateWatchLiveAction(params: {
  broadcastId: string;
  activeRoomId: string;
  broadcasts: RoomBroadcast[];
  activeViewerBroadcast: RoomBroadcast | null;
  isViewerEnded: boolean;
  nowMs?: number;
}): WatchLiveValidationResult {
  const {
    broadcastId,
    activeRoomId,
    broadcasts,
    activeViewerBroadcast,
    isViewerEnded,
    nowMs = Date.now(),
  } = params;

  const target = broadcasts.find((b) => b.id === broadcastId);
  if (!isBroadcastConfirmableActive(target, activeRoomId, nowMs)) {
    return {
      ok: false,
      reason: 'This broadcast is no longer active in this room.',
    };
  }

  if (
    activeViewerBroadcast &&
    activeViewerBroadcast.id === target.id &&
    !isViewerEnded
  ) {
    return {
      ok: true,
      action: 'already_open',
      broadcast: target,
    };
  }

  return {
    ok: true,
    action: 'open',
    broadcast: target,
  };
}
