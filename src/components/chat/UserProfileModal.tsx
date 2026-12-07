import React from 'react';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { getGenderInfo } from '../../pages/PublicChatPage';
import { AvatarView } from '../common/AvatarView';
import { getCountryDisplay } from '../../utils/profilePrivacy';
import { ConnectionRelationshipState } from '../../types';
import {
  MessageSquare,
  AtSign,
  UserX,
  UserPlus,
  UserCheck,
  Clock,
  Check,
  X,
  ShieldCheck,
} from 'lucide-react';

export interface UserProfileModalMember {
  id: string;
  nickname: string;
  avatar: string;
  isGuest?: boolean;
  gender?: string;
  age?: number;
  country?: string;
  showAge?: boolean;
  showGender?: boolean;
  showCountry?: boolean;
  bio?: string;
  is18Verified?: boolean;
  isOnline?: boolean;
  onlineVisibility?: 'online' | 'away' | 'stealth_invisible';
}

interface UserProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  member: UserProfileModalMember | null;
  onOpenPrivateChat: (member: { id: string; nickname: string; avatar: string }) => void;
  onMention: (nickname: string) => void;
  onBlockUser: (targetId: string, targetNickname: string) => void;
  isCurrentUser?: boolean;
  connectionState?: ConnectionRelationshipState;
  connectionId?: string;
  connectionLoading?: boolean;
  connectionError?: string | null;
  isViewerGuest?: boolean;
  onAddFriend?: (member: UserProfileModalMember) => void | Promise<void>;
  onCancelFriendRequest?: (connectionId: string, member: UserProfileModalMember) => void | Promise<void>;
  onRespondFriendRequest?: (
    connectionId: string,
    accept: boolean,
    member: UserProfileModalMember
  ) => void | Promise<void>;
  onRemoveFriend?: (connectionId: string, member: UserProfileModalMember) => void | Promise<void>;
  onPromptGuestAuth?: () => void;
}

function getConnectionStatusLabel(state: ConnectionRelationshipState, isCurrentUser: boolean): string {
  if (isCurrentUser || state === 'self') return 'Your Profile';
  switch (state) {
    case 'accepted':
      return 'Friends';
    case 'outgoing_pending':
      return 'Request Sent';
    case 'incoming_pending':
      return 'Incoming Request';
    case 'blocked':
      return 'Blocked';
    case 'guest_unavailable':
      return 'Members Only';
    default:
      return 'Not Connected';
  }
}

export const UserProfileModal: React.FC<UserProfileModalProps> = ({
  isOpen,
  onClose,
  member,
  onOpenPrivateChat,
  onMention,
  onBlockUser,
  isCurrentUser = false,
  connectionState = 'none',
  connectionId,
  connectionLoading = false,
  connectionError = null,
  isViewerGuest = false,
  onAddFriend,
  onCancelFriendRequest,
  onRespondFriendRequest,
  onRemoveFriend,
  onPromptGuestAuth,
}) => {
  if (!member) return null;

  const allowGender = member.showGender !== false;
  const genderInfo = getGenderInfo(allowGender ? member.gender : undefined);
  const showDisclosedGender = allowGender && genderInfo.isDisclosed && Boolean(genderInfo.icon);

  const validAge =
    member.showAge !== false &&
    typeof member.age === 'number' &&
    Number.isFinite(member.age) &&
    Number.isInteger(member.age) &&
    member.age >= 18 &&
    member.age <= 120
      ? member.age
      : null;

  const countryDisplay =
    member.showCountry !== false ? getCountryDisplay(member.country) : null;

  const isStealth = member.onlineVisibility === 'stealth_invisible';
  const effectiveOnline: boolean | undefined = isStealth ? false : member.isOnline;

  const hasFriendActions = Boolean(
    onAddFriend || onCancelFriendRequest || onRespondFriendRequest || onRemoveFriend || onPromptGuestAuth
  );

  const connectionLabel = getConnectionStatusLabel(connectionState, isCurrentUser);

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Participant Profile">
      <div className="space-y-4">
        {/* Profile Card Header */}
        <div className="p-4 rounded-xl bg-gradient-to-br from-slate-900 to-[#121b30] border border-slate-700/80 flex items-center gap-3.5">
          <AvatarView avatar={member.avatar} nickname={member.nickname} className="w-14 h-14 rounded-2xl text-2xl shrink-0" />
          <div className="min-w-0 flex-1">
            <h3 className={`text-lg font-bold truncate ${genderInfo.textColor}`}>
              {member.nickname}
            </h3>
            <div className="flex flex-wrap items-center gap-2 mt-1">
              {showDisclosedGender && (
                <span
                  className="text-xs px-2 py-0.5 rounded-md border font-medium inline-flex items-center gap-1"
                  style={{
                    color: genderInfo.colorHex,
                    borderColor: `${genderInfo.colorHex}50`,
                    backgroundColor: `${genderInfo.colorHex}20`,
                  }}
                >
                  <span>{genderInfo.icon}</span>
                  <span>{genderInfo.label}</span>
                </span>
              )}
              {validAge !== null && (
                <span className="text-xs text-slate-200 border border-slate-700 px-2 py-0.5 rounded-md bg-slate-800/80 font-medium tabular-nums">
                  {validAge} yrs
                </span>
              )}
              {countryDisplay && (
                <span
                  className="text-xs text-slate-200 border border-slate-700 px-2 py-0.5 rounded-md bg-slate-800/80 inline-flex items-center gap-1"
                  title={countryDisplay.name}
                >
                  <span aria-hidden="true">{countryDisplay.flag}</span>
                  <span>{countryDisplay.name}</span>
                </span>
              )}
              <span className="text-xs text-slate-400 border border-slate-700 px-2 py-0.5 rounded-md bg-slate-800/60">
                {member.isGuest ? 'Guest Session' : 'Registered Member'}
              </span>
              {member.is18Verified === true && (
                <span className="text-xs text-emerald-300 border border-emerald-800/70 px-2 py-0.5 rounded-md bg-emerald-950/40 inline-flex items-center gap-1">
                  <ShieldCheck className="w-3 h-3 text-emerald-400" />
                  <span>18+ Verified</span>
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Optional Bio */}
        {member.bio && member.bio.trim().length > 0 && (
          <div className="p-3 rounded-lg bg-[#0c1220] border border-slate-800 text-xs text-slate-300 leading-relaxed">
            {member.bio}
          </div>
        )}

        {/* Info Grid: Real Status & Connection Status */}
        <div className="grid grid-cols-2 gap-2 text-xs">
          <div className="p-3 rounded-lg bg-[#0c1220] border border-slate-800">
            <span className="text-[10px] text-slate-400 block font-mono">Status</span>
            {effectiveOnline === true ? (
              <span className="text-emerald-400 font-semibold inline-flex items-center gap-1.5 mt-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                <span>Online</span>
              </span>
            ) : effectiveOnline === false ? (
              <span className="text-slate-400 font-semibold inline-flex items-center gap-1.5 mt-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-slate-500" />
                <span>Offline</span>
              </span>
            ) : (
              <span className="text-slate-400 font-semibold inline-flex items-center gap-1.5 mt-0.5">
                <span className="w-1.5 h-1.5 rounded-full bg-slate-600" />
                <span>Status Unavailable</span>
              </span>
            )}
          </div>

          <div className="p-3 rounded-lg bg-[#0c1220] border border-slate-800">
            <span className="text-[10px] text-slate-400 block font-mono">Connection</span>
            <span
              className={`font-semibold inline-flex items-center gap-1 mt-0.5 ${
                connectionState === 'accepted'
                  ? 'text-emerald-400'
                  : connectionState === 'outgoing_pending' || connectionState === 'incoming_pending'
                  ? 'text-amber-300'
                  : connectionState === 'blocked'
                  ? 'text-rose-400'
                  : 'text-slate-300'
              }`}
            >
              {connectionState === 'accepted' && <UserCheck className="w-3.5 h-3.5 text-emerald-400" />}
              {(connectionState === 'outgoing_pending' || connectionState === 'incoming_pending') && (
                <Clock className="w-3.5 h-3.5 text-amber-300" />
              )}
              <span>{connectionLabel}</span>
            </span>
          </div>
        </div>

        {connectionError && (
          <div className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-800/70 text-xs text-rose-300">
            {connectionError}
          </div>
        )}

        {/* Friend Connection Action Bar */}
        {!isCurrentUser && hasFriendActions && connectionState !== 'blocked' && (
          <div className="flex flex-wrap items-center gap-2">
            {isViewerGuest ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="w-full"
                onClick={() => {
                  onPromptGuestAuth?.();
                }}
              >
                <UserPlus className="w-3.5 h-3.5 mr-1.5 text-rose-400" />
                <span>Login or Register to Add Friend</span>
              </Button>
            ) : member.isGuest || connectionState === 'guest_unavailable' ? (
              <div className="w-full px-3 py-2 rounded-lg bg-slate-900/70 border border-slate-800 text-[11px] text-slate-400 text-center">
                Friend connections are available for registered members only.
              </div>
            ) : connectionState === 'accepted' ? (
              <div className="w-full flex items-center justify-between gap-2 p-2.5 rounded-lg bg-emerald-950/25 border border-emerald-800/50">
                <span className="text-xs font-semibold text-emerald-300 inline-flex items-center gap-1.5">
                  <UserCheck className="w-4 h-4 text-emerald-400" />
                  <span>Connected Friends</span>
                </span>
                {connectionId && onRemoveFriend && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={connectionLoading}
                    onClick={() => onRemoveFriend(connectionId, member)}
                    className="text-rose-300 border-rose-900/60 hover:bg-rose-950/30"
                  >
                    {connectionLoading ? 'Updating...' : 'Remove Friend'}
                  </Button>
                )}
              </div>
            ) : connectionState === 'outgoing_pending' ? (
              <div className="w-full flex items-center justify-between gap-2 p-2.5 rounded-lg bg-amber-950/25 border border-amber-800/50">
                <span className="text-xs font-semibold text-amber-300 inline-flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-amber-400" />
                  <span>Friend Request Sent</span>
                </span>
                {connectionId && onCancelFriendRequest && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={connectionLoading}
                    onClick={() => onCancelFriendRequest(connectionId, member)}
                  >
                    {connectionLoading ? 'Cancelling...' : 'Cancel Request'}
                  </Button>
                )}
              </div>
            ) : connectionState === 'incoming_pending' && connectionId && onRespondFriendRequest ? (
              <div className="w-full flex items-center justify-between gap-2 p-2.5 rounded-lg bg-cyan-950/25 border border-cyan-800/50">
                <span className="text-xs font-semibold text-cyan-200">Sent you a friend request</span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    disabled={connectionLoading}
                    onClick={() => onRespondFriendRequest(connectionId, true, member)}
                  >
                    <Check className="w-3.5 h-3.5 mr-1" />
                    <span>Accept</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={connectionLoading}
                    onClick={() => onRespondFriendRequest(connectionId, false, member)}
                  >
                    <X className="w-3.5 h-3.5 mr-1" />
                    <span>Reject</span>
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="w-full"
                disabled={connectionLoading}
                onClick={() => onAddFriend?.(member)}
              >
                <UserPlus className="w-3.5 h-3.5 mr-1.5 text-rose-400" />
                <span>{connectionLoading ? 'Sending Request...' : 'Add Friend'}</span>
              </Button>
            )}
          </div>
        )}

        {/* Action Buttons */}
        {!isCurrentUser && (
          <div className="pt-2 flex flex-col sm:flex-row gap-2">
            <Button
              variant="primary"
              size="md"
              className="flex-1"
              onClick={() => {
                onOpenPrivateChat(member);
                onClose();
              }}
            >
              <MessageSquare className="w-4 h-4 mr-1.5" />
              <span>Private Chat</span>
            </Button>

            <Button
              variant="secondary"
              size="md"
              className="flex-1"
              onClick={() => {
                onMention(member.nickname);
                onClose();
              }}
            >
              <AtSign className="w-4 h-4 mr-1.5 text-cyan-400" />
              <span>Mention in Group</span>
            </Button>

            <Button
              variant="outline"
              size="md"
              className="text-amber-400 border-amber-900/60 hover:bg-amber-950/30"
              onClick={() => {
                onBlockUser(member.id, member.nickname);
                onClose();
              }}
            >
              <UserX className="w-4 h-4 mr-1.5" />
              <span>Block</span>
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
};
