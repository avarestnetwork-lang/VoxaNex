import { RoomBroadcast } from '../types';

export interface LiveViewerBadgeState {
  isAvailable: boolean;
  count: number | null;
  badgeText: string;
  watchingText: string | null;
}

/**
 * Formats server-authoritative viewer count cleanly.
 * Never fabricates or estimates a count when durable viewer tracking is unavailable.
 */
export function formatLiveViewerBadge(
  broadcast: Pick<RoomBroadcast, 'viewerCount' | 'viewerCountAvailable'> | null | undefined
): LiveViewerBadgeState {
  if (
    broadcast &&
    broadcast.viewerCountAvailable === true &&
    typeof broadcast.viewerCount === 'number' &&
    Number.isFinite(broadcast.viewerCount) &&
    broadcast.viewerCount >= 0
  ) {
    const safeCount = Math.floor(broadcast.viewerCount);
    return {
      isAvailable: true,
      count: safeCount,
      badgeText: `LIVE · ${safeCount} Watching`,
      watchingText: `${safeCount} Watching`,
    };
  }

  return {
    isAvailable: false,
    count: null,
    badgeText: 'LIVE',
    watchingText: 'Viewers —',
  };
}
