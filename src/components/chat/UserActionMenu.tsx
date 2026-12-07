import React, { useEffect, useRef } from 'react';
import {
  MessageSquare,
  AtSign,
  User,
  Copy,
  UserX,
  AlertTriangle,
  Check,
  Camera,
  UserPlus,
  UserCheck,
  Clock,
  X,
} from 'lucide-react';
import { ConnectionRelationshipState } from '../../types';
import { getGenderInfo } from '../../pages/PublicChatPage';
import { AvatarView } from '../common/AvatarView';

export interface UserActionMenuMember {
  id: string;
  nickname: string;
  avatar: string;
  isGuest?: boolean;
  gender?: string;
}

export interface UserActionMenuProps {
  member: UserActionMenuMember;
  position: { x: number; y: number };
  onClose: () => void;
  onOpenPrivateChat: (member: { id: string; nickname: string; avatar: string }) => void;
  onMention: (nickname: string) => void;
  onViewProfile: (member: any) => void;
  onBlockUser: (targetId: string, targetNickname: string) => void;
  onReportUser: (targetId: string, targetNickname: string) => void;
  onWatchBroadcast?: () => void;
  isBroadcasting?: boolean;
  isCurrentUser?: boolean;
  connectionState?: ConnectionRelationshipState;
  connectionId?: string;
  connectionLoading?: boolean;
  connectionError?: string | null;
  isViewerGuest?: boolean;
  onAddFriend?: (member: UserActionMenuMember) => void | Promise<void>;
  onCancelFriendRequest?: (connectionId: string, member: UserActionMenuMember) => void | Promise<void>;
  onRespondFriendRequest?: (
    connectionId: string,
    accept: boolean,
    member: UserActionMenuMember
  ) => void | Promise<void>;
  onPromptGuestAuth?: () => void;
}

export const UserActionMenu: React.FC<UserActionMenuProps> = ({
  member,
  position,
  onClose,
  onOpenPrivateChat,
  onMention,
  onViewProfile,
  onBlockUser,
  onReportUser,
  onWatchBroadcast,
  isBroadcasting = false,
  isCurrentUser = false,
  connectionState = 'none',
  connectionId,
  connectionLoading = false,
  connectionError = null,
  isViewerGuest = false,
  onAddFriend,
  onCancelFriendRequest,
  onRespondFriendRequest,
  onPromptGuestAuth,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = React.useState(false);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  const genderInfo = getGenderInfo(member.gender);

  // Position adjustments to ensure menu stays within viewport
  const winWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const winHeight = typeof window !== 'undefined' ? window.innerHeight : 768;
  const adjustedX = Math.min(position.x, winWidth - 248);
  const adjustedY = Math.min(position.y, winHeight - 380);

  const handleCopyUsername = () => {
    navigator.clipboard?.writeText?.(`@${member.nickname}`);
    setCopied(true);
    setTimeout(() => {
      setCopied(false);
      onClose();
    }, 1000);
  };

  const hasFriendCallbacks = Boolean(
    onAddFriend || onCancelFriendRequest || onRespondFriendRequest || onPromptGuestAuth
  );
  const showFriendSection =
    !isCurrentUser &&
    hasFriendCallbacks &&
    connectionState !== 'blocked' &&
    connectionState !== 'self';

  return (
    <div
      ref={menuRef}
      style={{ left: `${Math.max(12, adjustedX)}px`, top: `${Math.max(12, adjustedY)}px` }}
      className="fixed z-50 w-56 rounded-xl border border-slate-700/80 bg-[#0d1424] shadow-2xl backdrop-blur-md overflow-hidden text-xs animate-in fade-in zoom-in-95 duration-100"
    >
      {/* Header with avatar, nickname & gender */}
      <div className="p-3 bg-gradient-to-r from-slate-900 to-[#10192e] border-b border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <AvatarView avatar={member.avatar} nickname={member.nickname} className="w-8 h-8 rounded-full text-base shrink-0" />
          <div className="min-w-0">
            <div className={`font-bold truncate text-sm ${genderInfo.textColor}`}>
              {member.nickname}
            </div>
            <div className="text-[10px] text-slate-400 flex items-center gap-1">
              <span>{member.isGuest ? 'Guest' : 'Member'}</span>
              {genderInfo.isDisclosed && genderInfo.icon && (
                <>
                  <span>·</span>
                  <span className="inline-flex items-center gap-0.5" style={{ color: genderInfo.colorHex }}>
                    <span>{genderInfo.icon}</span>
                    <span>{genderInfo.label}</span>
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Action items */}
      <div className="p-1.5 space-y-0.5">
        {!isCurrentUser && (
          <>
            {isBroadcasting && onWatchBroadcast && (
              <button
                type="button"
                onClick={() => {
                  onWatchBroadcast();
                  onClose();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-emerald-300 hover:text-white hover:bg-emerald-600/25 border border-emerald-500/40 transition-colors text-left cursor-pointer group mb-1 shadow-sm"
              >
                <Camera className="w-4 h-4 text-emerald-400 group-hover:text-emerald-300 animate-pulse" />
                <div>
                  <div className="font-semibold text-white flex items-center gap-1.5">
                    <span>Watch Live Stream</span>
                    <span className="text-[9px] bg-rose-600 text-white font-bold px-1 rounded">LIVE</span>
                  </div>
                  <div className="text-[10px] text-emerald-400">Open floating room stream</div>
                </div>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onOpenPrivateChat(member);
                onClose();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:text-white hover:bg-violet-600/20 hover:border-violet-500/30 border border-transparent transition-colors text-left cursor-pointer group"
            >
              <MessageSquare className="w-4 h-4 text-violet-400 group-hover:text-violet-300" />
              <div>
                <div className="font-semibold text-white">Private Message</div>
                <div className="text-[10px] text-slate-400">Open 1-on-1 private chat</div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                onMention(member.nickname);
                onClose();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:text-white hover:bg-cyan-600/20 hover:border-cyan-500/30 border border-transparent transition-colors text-left cursor-pointer group"
            >
              <AtSign className="w-4 h-4 text-cyan-400 group-hover:text-cyan-300" />
              <div>
                <div className="font-semibold text-white">Mention in Group</div>
                <div className="text-[10px] text-slate-400">Insert @{member.nickname}</div>
              </div>
            </button>

            {showFriendSection && (
              <div className="pt-0.5">
                {isViewerGuest ? (
                  <button
                    type="button"
                    onClick={() => {
                      onPromptGuestAuth?.();
                      onClose();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:text-white hover:bg-rose-600/20 hover:border-rose-500/30 border border-transparent transition-colors text-left cursor-pointer group"
                  >
                    <UserPlus className="w-4 h-4 text-rose-400 group-hover:text-rose-300" />
                    <div>
                      <div className="font-semibold text-white">Add Friend</div>
                      <div className="text-[10px] text-slate-400">Login or register to connect</div>
                    </div>
                  </button>
                ) : member.isGuest || connectionState === 'guest_unavailable' ? (
                  <div className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-slate-500 cursor-not-allowed select-none">
                    <UserPlus className="w-4 h-4 text-slate-600" />
                    <div>
                      <div className="font-medium text-slate-400">Add Friend Unavailable</div>
                      <div className="text-[10px] text-slate-500">Registered members only</div>
                    </div>
                  </div>
                ) : connectionState === 'accepted' ? (
                  <div className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg bg-emerald-950/30 border border-emerald-800/50 text-emerald-300">
                    <UserCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="font-semibold">Friends</span>
                  </div>
                ) : connectionState === 'outgoing_pending' ? (
                  <div className="w-full flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-amber-950/25 border border-amber-800/40 text-amber-200">
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <span>Request Sent</span>
                    </span>
                    {connectionId && onCancelFriendRequest && (
                      <button
                        type="button"
                        disabled={connectionLoading}
                        onClick={() => onCancelFriendRequest(connectionId, member)}
                        className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-semibold text-slate-200 disabled:opacity-50 cursor-pointer"
                      >
                        {connectionLoading ? '...' : 'Cancel'}
                      </button>
                    )}
                  </div>
                ) : connectionState === 'incoming_pending' && connectionId && onRespondFriendRequest ? (
                  <div className="p-2 rounded-lg bg-cyan-950/30 border border-cyan-800/50 space-y-1.5">
                    <div className="text-[10px] font-semibold text-cyan-300">Incoming Friend Request</div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={connectionLoading}
                        onClick={() => onRespondFriendRequest(connectionId, true, member)}
                        className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-50 cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        <span>Accept</span>
                      </button>
                      <button
                        type="button"
                        disabled={connectionLoading}
                        onClick={() => onRespondFriendRequest(connectionId, false, member)}
                        className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold disabled:opacity-50 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                        <span>Reject</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={connectionLoading}
                    onClick={() => onAddFriend?.(member)}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:text-white hover:bg-rose-600/20 hover:border-rose-500/30 border border-transparent transition-colors text-left cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed group"
                  >
                    <UserPlus className="w-4 h-4 text-rose-400 group-hover:text-rose-300" />
                    <div>
                      <div className="font-semibold text-white">
                        {connectionLoading ? 'Sending...' : 'Add Friend'}
                      </div>
                      <div className="text-[10px] text-slate-400">Send friend connection request</div>
                    </div>
                  </button>
                )}

                {connectionError && (
                  <div className="mt-1 px-2.5 py-1.5 rounded-lg bg-rose-950/40 border border-rose-800/60 text-[10px] text-rose-300 leading-snug">
                    {connectionError}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        <button
          type="button"
          onClick={() => {
            onViewProfile(member);
            onClose();
          }}
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:text-white hover:bg-slate-800 transition-colors text-left cursor-pointer"
        >
          <User className="w-4 h-4 text-slate-400" />
          <span>View Profile</span>
        </button>

        <button
          type="button"
          onClick={handleCopyUsername}
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-slate-200 hover:text-white hover:bg-slate-800 transition-colors text-left cursor-pointer"
        >
          {copied ? (
            <>
              <Check className="w-4 h-4 text-emerald-400" />
              <span className="text-emerald-400 font-semibold">Copied!</span>
            </>
          ) : (
            <>
              <Copy className="w-4 h-4 text-slate-400" />
              <span>Copy Username</span>
            </>
          )}
        </button>

        {!isCurrentUser && (
          <>
            <div className="my-1 border-t border-slate-800/80" />

            <button
              type="button"
              onClick={() => {
                onBlockUser(member.id, member.nickname);
                onClose();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-amber-400 hover:text-amber-300 hover:bg-amber-950/30 transition-colors text-left cursor-pointer"
            >
              <UserX className="w-4 h-4 text-amber-400" />
              <span>Block / Mute</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onReportUser(member.id, member.nickname);
                onClose();
              }}
              className="w-full flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-rose-400 hover:text-rose-300 hover:bg-rose-950/30 transition-colors text-left cursor-pointer"
            >
              <AlertTriangle className="w-4 h-4 text-rose-400" />
              <span>Report User</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
};
