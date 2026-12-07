import React, { useCallback, useEffect, useState } from 'react';
import { Check, UserPlus, X } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useRouter } from '../../context/RouterContext';
import { messagingService } from '../../services/messagingService';
import { safetyService } from '../../services/safetyService';
import { UserConnection } from '../../types';
import { AvatarView } from '../common/AvatarView';

export function filterIncomingFriendRequests(
  connections: UserConnection[],
  currentUserId: string,
  dismissedIds: Set<string>,
  blockedUserIds?: Set<string>
): UserConnection[] {
  if (!currentUserId) return [];
  const seenIds = new Set<string>();
  const seenRequesters = new Set<string>();
  const result: UserConnection[] = [];

  for (const conn of connections) {
    if (!conn || !conn.id) continue;
    if (conn.status !== 'pending') continue;
    if (conn.recipientId !== currentUserId) continue;
    if (!conn.requesterId || conn.requesterId === currentUserId) continue;
    if (dismissedIds.has(conn.id)) continue;
    if (blockedUserIds?.has(conn.requesterId)) continue;
    if (seenIds.has(conn.id) || seenRequesters.has(conn.requesterId)) continue;

    seenIds.add(conn.id);
    seenRequesters.add(conn.requesterId);
    result.push(conn);
  }

  return result;
}

export function mergeIncomingFriendRequest(
  existing: UserConnection[],
  incoming: UserConnection | null | undefined,
  currentUserId: string,
  dismissedIds: Set<string>,
  blockedUserIds?: Set<string>
): UserConnection[] {
  if (!incoming || !incoming.id || !currentUserId) return existing;
  if (incoming.status !== 'pending') return existing;
  if (incoming.recipientId !== currentUserId) return existing;
  if (!incoming.requesterId || incoming.requesterId === currentUserId) return existing;
  if (dismissedIds.has(incoming.id)) return existing;
  if (blockedUserIds?.has(incoming.requesterId)) return existing;

  const alreadyExists = existing.some(
    (item) => item.id === incoming.id || item.requesterId === incoming.requesterId
  );
  if (alreadyExists) {
    return existing.map((item) =>
      item.id === incoming.id || item.requesterId === incoming.requesterId ? incoming : item
    );
  }

  return [incoming, ...existing];
}

export function removeFriendRequestNotification(
  existing: UserConnection[],
  target: { connectionId?: string; removedId?: string }
): UserConnection[] {
  const idToRemove = target.connectionId || target.removedId;
  if (!idToRemove) return existing;
  return existing.filter((item) => item.id !== idToRemove);
}

export const FriendRequestNotifications: React.FC = () => {
  const { user, hasActiveSession } = useAuth();
  const { navigate } = useRouter();

  const [requests, setRequests] = useState<UserConnection[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [blockedUserIds, setBlockedUserIds] = useState<Set<string>>(() => new Set());
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});

  const isEligibleMember = Boolean(hasActiveSession && user?.id && !user.isGuest);
  const currentUserId = isEligibleMember ? user.id : '';

  const hydrateIncomingRequests = useCallback(async () => {
    if (!currentUserId) {
      setRequests([]);
      setBlockedUserIds(new Set());
      return;
    }

    const [connRes, blockedList] = await Promise.all([
      safetyService.getConnectionsDetailed(),
      safetyService.getBlockedUsers(currentUserId),
    ]);

    const blockedSet = new Set(blockedList.map((b) => b.targetId).filter(Boolean));
    setBlockedUserIds(blockedSet);

    if (!connRes.success) return;
    const sourceList = connRes.incoming ?? connRes.connections ?? [];
    setRequests((prev) => {
      void prev;
      return filterIncomingFriendRequests(sourceList, currentUserId, dismissedIds, blockedSet);
    });
  }, [currentUserId, dismissedIds]);

  useEffect(() => {
    if (!isEligibleMember || !currentUserId) {
      setRequests([]);
      setActionErrors({});
      setActionLoadingId(null);
      return;
    }

    let cancelled = false;
    void hydrateIncomingRequests();

    const unsubscribe = messagingService.subscribeToUserEvents(
      currentUserId,
      {
        onFriendRequestReceived: (payload) => {
          if (cancelled) return;
          const incoming = payload?.connection as UserConnection | undefined;
          if (!incoming) {
            void hydrateIncomingRequests();
            return;
          }
          setRequests((prev) =>
            mergeIncomingFriendRequest(prev, incoming, currentUserId, dismissedIds, blockedUserIds)
          );
        },
        onFriendRequestUpdated: (payload) => {
          if (cancelled) return;
          const conn = payload?.connection as UserConnection | undefined;
          const removedId = payload?.removedId;
          if (conn && conn.status !== 'pending') {
            setRequests((prev) =>
              removeFriendRequestNotification(prev, { connectionId: conn.id })
            );
            return;
          }
          if (removedId) {
            setRequests((prev) => removeFriendRequestNotification(prev, { removedId }));
            return;
          }
          void hydrateIncomingRequests();
        },
      },
      { isGuest: false, userId: currentUserId }
    );

    const handleConnectionsUpdated = () => {
      if (!cancelled) {
        void hydrateIncomingRequests();
      }
    };

    window.addEventListener('vx:connections-updated', handleConnectionsUpdated);

    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener('vx:connections-updated', handleConnectionsUpdated);
    };
  }, [isEligibleMember, currentUserId, hydrateIncomingRequests, dismissedIds, blockedUserIds]);

  if (!isEligibleMember || requests.length === 0) {
    return null;
  }

  const handleDismiss = (e: React.MouseEvent, connectionId: string) => {
    e.stopPropagation();
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(connectionId);
      return next;
    });
    setRequests((prev) => removeFriendRequestNotification(prev, { connectionId }));
  };

  const handleRespond = async (e: React.MouseEvent, req: UserConnection, accept: boolean) => {
    e.stopPropagation();
    if (actionLoadingId) return;

    setActionLoadingId(req.id);
    setActionErrors((prev) => {
      const next = { ...prev };
      delete next[req.id];
      return next;
    });

    try {
      const res = await safetyService.respondConnectionDetailed(req.id, accept);
      if (!res.success) {
        setActionErrors((prev) => ({
          ...prev,
          [req.id]: res.error || 'Could not update friend request.',
        }));
        return;
      }

      setRequests((prev) => removeFriendRequestNotification(prev, { connectionId: req.id }));
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleNavigateToConnections = () => {
    navigate('/user/dashboard', { tab: 'connections' });
  };

  return (
    <div
      data-testid="friend-request-notifications"
      className="fixed bottom-4 left-4 z-[70] flex flex-col gap-2.5 w-[min(360px,calc(100vw-2rem))] pointer-events-none"
      aria-live="polite"
    >
      {requests.slice(0, 3).map((req) => {
        const senderName = (req.requesterNickname || 'Member').trim() || 'Member';
        const isBusy = actionLoadingId === req.id;
        const errorMsg = actionErrors[req.id];

        return (
          <div
            key={req.id}
            role="button"
            tabIndex={0}
            onClick={handleNavigateToConnections}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleNavigateToConnections();
              }
            }}
            className="pointer-events-auto rounded-2xl bg-[#0d1424]/95 backdrop-blur-md border border-violet-500/45 shadow-2xl p-3.5 text-white cursor-pointer hover:border-violet-400/75 transition-all animate-in slide-in-from-bottom-4 duration-200 focus:outline-none focus:ring-2 focus:ring-violet-500"
          >
            <div className="flex items-start gap-3">
              <AvatarView
                avatar={req.requesterAvatar}
                nickname={senderName}
                className="w-10 h-10 rounded-full text-base shrink-0 ring-2 ring-violet-500/40"
              />

              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-violet-300 truncate">
                    <UserPlus className="w-3.5 h-3.5 shrink-0" />
                    Friend Request
                  </span>
                  <button
                    type="button"
                    onClick={(e) => handleDismiss(e, req.id)}
                    aria-label={`Dismiss friend request from ${senderName}`}
                    className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <p className="text-xs font-semibold text-white mt-0.5 truncate">{senderName}</p>
                <p className="text-xs text-slate-300 mt-0.5 leading-snug">
                  You received a friend request from {senderName}.
                </p>

                {errorMsg && (
                  <p className="text-[11px] text-rose-400 font-medium mt-1.5">{errorMsg}</p>
                )}

                <div className="flex items-center gap-2 mt-2.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={(e) => void handleRespond(e, req, true)}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl bg-violet-600 hover:bg-violet-500 disabled:opacity-60 text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Accept
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={(e) => void handleRespond(e, req, false)}
                    className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-60 text-slate-200 text-xs font-semibold border border-slate-700 transition-colors cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    Decline
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
