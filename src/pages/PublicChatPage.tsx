import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from '../context/RouterContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth } from '../context/AuthContext';
import { usePrivateChat } from '../context/PrivateChatContext';
import { ROOMS_CONFIG } from '../config/voxanexConfig';
import { ChatMessage, Room, RoomBroadcast, UserConnection } from '../types';
import { formatDhakaTime } from '../utils/date';
import { databaseService, isCanonicalRoomId } from '../services/databaseService';
import { guestSessionService } from '../services/guestSessionService';
import { getSupabaseClient, isSupabaseConfigured } from '../lib/supabaseClient';
import { EmojiPicker } from '../components/chat/EmojiPicker';
import { GifPicker } from '../components/chat/GifPicker';
import { LinkPreviewCard } from '../components/chat/LinkPreviewCard';
import { TypingIndicator } from '../components/chat/TypingIndicator';
import { ReportModal } from '../components/chat/ReportModal';
import { UserActionMenu, UserActionMenuMember } from '../components/chat/UserActionMenu';
import { MentionAutocomplete } from '../components/chat/MentionAutocomplete';
import { UserProfileModal, UserProfileModalMember } from '../components/chat/UserProfileModal';
import { Modal } from '../components/ui/Modal';
import { resolveConnectionState } from '../utils/profilePrivacy';
import { SecureMediaRenderer } from '../components/chat/SecureMediaRenderer';
import { ComposerAttachmentPreview } from '../components/chat/ComposerAttachmentPreview';
import { useChatMediaAttachment } from '../hooks/useChatMediaAttachment';
import {
  ChatMediaType,
  IMAGE_ACCEPT_ATTRIBUTE,
  ATTACHMENT_ACCEPT_ATTRIBUTE,
  SUPPORTED_IMAGE_FORMATS_TEXT,
  SUPPORTED_ALL_FORMATS_TEXT,
} from '../lib/mediaValidation';
import { safetyService } from '../services/safetyService';
import { Button } from '../components/ui/Button';
import { SEOHead } from '../components/common/SEOHead';
import { AvatarView } from '../components/common/AvatarView';
import { PrivateChatPane } from '../components/chat/PrivateChatPane';
import { AdPlacementBox } from '../components/ads/AdPlacementBox';
import { broadcastService } from '../services/broadcastService';
import { FloatingBroadcastViewer } from '../components/chat/FloatingBroadcastViewer';
import {
  BROADCAST_ANNOUNCEMENT_REMINDER_MS,
  isBroadcastConfirmableActive,
  reconcileBroadcastAnnouncements,
  RoomBroadcastAnnouncement,
  AnnouncementTrackerEntry,
  validateWatchLiveAction,
} from '../utils/broadcastAnnouncements';
import { formatLiveViewerBadge } from '../utils/viewerCount';
import {
  messagingService,
  RealtimePresenceMember,
  LinkPreviewData,
  GifItem,
} from '../../src/services/messagingService';
import {
  Send,
  Users,
  Compass,
  Smile,
  Image as ImageIcon,
  Paperclip,
  Upload,
  AlertTriangle,
  RotateCcw,
  LogOut,
  Wifi,
  WifiOff,
  ShieldCheck,
  Lock,
  ArrowUp,
  ArrowRight,
  Clock,
  Sparkles,
  MessageSquare,
  Search,
  X,
  Menu,
  ChevronRight,
  Hash,
  Minimize2,
  Video,
  Shuffle,
  Globe2,
  Camera,
  Radio,
  Film,
} from 'lucide-react';

export const BROADCAST_POLL_INTERVAL_EMPTY_MS = 15000;
export const BROADCAST_POLL_INTERVAL_ACTIVE_MS = 6000;

interface ExtendedChatMessage extends ChatMessage {
  status?: 'sending' | 'delivered' | 'failed';
  mediaUrl?: string;
  mediaType?: ChatMediaType;
  linkPreview?: LinkPreviewData;
  errorReason?: string;
  clientNonce?: string;
}

export type BFCacheValidationResult =
  | { status: 'valid' }
  | { status: 'invalid'; reason?: string }
  | { status: 'denied'; reason?: string }
  | { status: 'network_error'; reason?: string };

export interface RevalidateSessionAccessParams {
  roomId: string;
  roomIs18Plus: boolean;
  expectedUserId: string;
  isGuest: boolean;
  hasLocalAgeAccess: boolean;
  isSupabaseConfiguredFn?: () => boolean;
  getSupabaseClientFn?: () => any;
  validateGuestTokenFn?: (token?: string) => Promise<{
    valid: boolean;
    session?: {
      id?: string;
      expiresAt?: number;
      is18Verified?: boolean;
      ageDeclarationAccepted?: boolean;
    };
    status?: 'valid' | 'invalid' | 'network_error';
    error?: string;
  }>;
  getStoredGuestTokenFn?: () => string | null;
  getStoredProfileFn?: () => string | null;
  isStillCurrent?: () => boolean;
}

function isAuthNetworkFailure(err: any): boolean {
  if (!err) return false;
  const name = typeof err.name === 'string' ? err.name : '';
  const message = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  const status = typeof err.status === 'number' ? err.status : undefined;
  if (status === 401 || status === 403 || status === 400 || status === 404) {
    return false;
  }
  if (typeof status === 'number' && status >= 500) {
    return true;
  }
  if (name === 'AuthRetryableFetchError') {
    return true;
  }
  return (
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('fetch') ||
    message.includes('timeout') ||
    message.includes('offline')
  );
}

/**
 * Revalidates the underlying guest token or Supabase member session AND room access
 * before restarting Presence after BFCache restoration.
 */
export async function revalidateRoomSessionAndAccess(
  params: RevalidateSessionAccessParams
): Promise<BFCacheValidationResult> {
  if (!isCanonicalRoomId(params.roomId)) {
    return { status: 'denied', reason: 'Non-canonical chatroom.' };
  }
  if (!params.expectedUserId) {
    return { status: 'invalid', reason: 'Missing active user session.' };
  }

  if (params.isGuest) {
    const getToken = params.getStoredGuestTokenFn ?? (() => guestSessionService.getStoredToken());
    const token = getToken();
    if (!token) {
      return { status: 'invalid', reason: 'Guest session token missing.' };
    }

    const validateFn =
      params.validateGuestTokenFn ?? ((t?: string) => guestSessionService.validateSession(t));

    let check: Awaited<ReturnType<typeof validateFn>>;
    try {
      check = await validateFn(token);
    } catch {
      return { status: 'network_error', reason: 'Network error validating guest session.' };
    }

    if (params.isStillCurrent && !params.isStillCurrent()) {
      return { status: 'invalid', reason: 'Lifecycle no longer current.' };
    }

    if (check.status === 'network_error') {
      return {
        status: 'network_error',
        reason: check.error || 'Network error validating guest session.',
      };
    }

    if (!check.valid || !check.session) {
      return {
        status: 'invalid',
        reason: check.error || 'Guest session is invalid, expired, or revoked.',
      };
    }

    if (
      typeof check.session.expiresAt === 'number' &&
      Number.isFinite(check.session.expiresAt) &&
      Date.now() >= check.session.expiresAt
    ) {
      return { status: 'invalid', reason: 'Guest session has expired.' };
    }

    if (check.session.id && check.session.id !== params.expectedUserId) {
      return { status: 'invalid', reason: 'Guest identity changed.' };
    }

    // Enforce adult-room eligibility strictly from server-validated token claims (never trust localStorage override)
    const hasVerifiedAdultAccess = Boolean(
      check.session.is18Verified || check.session.ageDeclarationAccepted
    );
    if (params.roomIs18Plus && !hasVerifiedAdultAccess) {
      return { status: 'denied', reason: 'Adult room access verification required.' };
    }

    return { status: 'valid' };
  }

  // Authenticated member revalidation
  const supabaseConfigured = (params.isSupabaseConfiguredFn ?? isSupabaseConfigured)();
  if (!supabaseConfigured) {
    // Offline / local simulation mode: verify stored local profile consistency without bypassing room gates
    const getProfileRaw =
      params.getStoredProfileFn ??
      (() => (typeof localStorage !== 'undefined' ? localStorage.getItem('voxanex_user_profile') : null));
    const raw = getProfileRaw();
    if (!raw) {
      return { status: 'invalid', reason: 'Member session no longer present.' };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.id !== params.expectedUserId || parsed.isGuest === true) {
        return { status: 'invalid', reason: 'Member identity mismatch.' };
      }
    } catch {
      return { status: 'invalid', reason: 'Corrupted local session state.' };
    }
    if (params.roomIs18Plus && !params.hasLocalAgeAccess) {
      return { status: 'denied', reason: 'Adult room access verification required.' };
    }
    return { status: 'valid' };
  }

  const supabase = (params.getSupabaseClientFn ?? getSupabaseClient)();
  if (!supabase || !supabase.auth) {
    return { status: 'network_error', reason: 'Authentication client unavailable.' };
  }

  try {
    const sessionRes = await supabase.auth.getSession();
    if (params.isStillCurrent && !params.isStillCurrent()) {
      return { status: 'invalid', reason: 'Lifecycle no longer current.' };
    }
    if (sessionRes?.error) {
      return isAuthNetworkFailure(sessionRes.error)
        ? { status: 'network_error', reason: 'Network error reading member session.' }
        : { status: 'invalid', reason: 'Member session error.' };
    }
    const activeSession = sessionRes?.data?.session;
    if (!activeSession?.user?.id || activeSession.user.id !== params.expectedUserId) {
      return { status: 'invalid', reason: 'Member session is missing or mismatched.' };
    }

    if (typeof supabase.auth.getUser === 'function') {
      const userRes = await supabase.auth.getUser();
      if (params.isStillCurrent && !params.isStillCurrent()) {
        return { status: 'invalid', reason: 'Lifecycle no longer current.' };
      }
      if (userRes?.error) {
        return isAuthNetworkFailure(userRes.error)
          ? { status: 'network_error', reason: 'Network error validating member session.' }
          : { status: 'invalid', reason: 'Member session is invalid or expired.' };
      }
      if (!userRes?.data?.user?.id || userRes.data.user.id !== params.expectedUserId) {
        return { status: 'invalid', reason: 'Authenticated user mismatch.' };
      }
    }

    if (params.roomIs18Plus && !params.hasLocalAgeAccess) {
      return { status: 'denied', reason: 'Adult room access verification required.' };
    }

    return { status: 'valid' };
  } catch (err) {
    return isAuthNetworkFailure(err)
      ? { status: 'network_error', reason: 'Network error verifying member session.' }
      : { status: 'invalid', reason: 'Unable to validate member session.' };
  }
}

export interface RoomPresenceLifecycleOptions {
  isStealth: boolean;
  canTrack: () => boolean;
  startRealtimePresence: () => () => void;
  sendHeartbeat: () => Promise<void> | void;
  sendLeave: () => Promise<void> | void;
  validateSessionAndAccess?: () => Promise<BFCacheValidationResult> | BFCacheValidationResult;
  onValidationFailed?: (result: Exclude<BFCacheValidationResult, { status: 'valid' }>) => void;
  heartbeatIntervalMs?: number;
  eventTarget?: {
    addEventListener: (event: string, listener: (e: any) => void) => void;
    removeEventListener: (event: string, listener: (e: any) => void) => void;
  } | null;
}

export interface RoomPresenceLifecycleHandle {
  dispose: () => void;
  handlePageHide: () => void;
  handlePageShow: (event?: { persisted?: boolean }) => Promise<void>;
  isActive: () => boolean;
  isValidating: () => boolean;
}

/**
 * Manages room presence tracking across browser BFCache transitions (`pagehide` / `pageshow`)
 * and React mount/unmount with fresh session + room-access revalidation on BFCache restore.
 */
export function createRoomPresenceLifecycle(
  options: RoomPresenceLifecycleOptions
): RoomPresenceLifecycleHandle {
  let disposed = false;
  let active = false;
  let validating = false;
  let needsOnlineRetry = false;
  let validationSeq = 0;
  let untrackRealtime: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const start = () => {
    if (disposed || active || !options.canTrack()) return;
    active = true;
    needsOnlineRetry = false;
    untrackRealtime = options.startRealtimePresence();

    if (!options.isStealth) {
      Promise.resolve(options.sendHeartbeat()).catch(() => {});
      heartbeatTimer = setInterval(() => {
        if (!disposed && active && options.canTrack()) {
          Promise.resolve(options.sendHeartbeat()).catch(() => {});
        }
      }, options.heartbeatIntervalMs ?? 25000);
    }
  };

  const stop = () => {
    validationSeq++;
    validating = false;
    needsOnlineRetry = false;
    if (!active) return;
    active = false;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (untrackRealtime) {
      const cleanupFn = untrackRealtime;
      untrackRealtime = null;
      cleanupFn();
    }
    if (!options.isStealth) {
      Promise.resolve(options.sendLeave()).catch(() => {});
    }
  };

  const runRestoreValidation = async () => {
    if (disposed || active || validating || !options.canTrack()) return;

    if (!options.validateSessionAndAccess) {
      start();
      return;
    }

    const seq = ++validationSeq;
    validating = true;

    let result: BFCacheValidationResult;
    try {
      result = await options.validateSessionAndAccess();
    } catch {
      result = { status: 'network_error', reason: 'Validation failed unexpectedly.' };
    }

    if (disposed || validationSeq !== seq) {
      return;
    }

    validating = false;

    if (!options.canTrack()) {
      return;
    }

    if (result.status !== 'valid') {
      if (result.status === 'network_error') {
        needsOnlineRetry = true;
      } else {
        needsOnlineRetry = false;
      }
      options.onValidationFailed?.(result);
      return;
    }

    start();
  };

  const handlePageHide = () => {
    stop();
  };

  const handlePageShow = async (event?: { persisted?: boolean }) => {
    if (disposed || !event?.persisted) return;
    if (active || validating) return;
    if (!options.canTrack()) return;
    await runRestoreValidation();
  };

  const handleOnline = () => {
    if (disposed || active || validating || !needsOnlineRetry) return;
    if (!options.canTrack()) return;
    void runRestoreValidation();
  };

  const target =
    options.eventTarget !== undefined
      ? options.eventTarget
      : typeof window !== 'undefined' &&
          typeof window.addEventListener === 'function' &&
          typeof window.removeEventListener === 'function'
        ? window
        : null;

  if (target) {
    target.addEventListener('pagehide', handlePageHide);
    target.addEventListener('pageshow', handlePageShow);
    target.addEventListener('online', handleOnline);
  }

  start();

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      validationSeq++;
      validating = false;
      needsOnlineRetry = false;
      if (target) {
        target.removeEventListener('pagehide', handlePageHide);
        target.removeEventListener('pageshow', handlePageShow);
        target.removeEventListener('online', handleOnline);
      }
      stop();
    },
    handlePageHide,
    handlePageShow,
    isActive: () => active,
    isValidating: () => validating,
  };
}

export const getGenderInfo = (gender?: string) => {
  const norm = typeof gender === 'string' ? gender.trim().toLowerCase() : '';
  switch (norm) {
    case 'female':
      return {
        label: 'Female',
        icon: '♀',
        textColor: 'text-[#FF69B4]',
        colorHex: '#FF69B4',
        badgeBg: 'bg-[#FF69B4]/15 border-[#FF69B4]/30',
        isDisclosed: true,
      };
    case 'male':
      return {
        label: 'Male',
        icon: '♂',
        textColor: 'text-[#3498DB]',
        colorHex: '#3498DB',
        badgeBg: 'bg-[#3498DB]/15 border-[#3498DB]/30',
        isDisclosed: true,
      };
    case 'couple':
      return {
        label: 'Couple',
        icon: '♡',
        textColor: 'text-[#9B59B6]',
        colorHex: '#9B59B6',
        badgeBg: 'bg-[#9B59B6]/15 border-[#9B59B6]/30',
        isDisclosed: true,
      };
    case 'other':
    case 'non_binary':
      return {
        label: 'Other',
        icon: '⚧',
        textColor: 'text-[#20B2AA]',
        colorHex: '#20B2AA',
        badgeBg: 'bg-[#20B2AA]/15 border-[#20B2AA]/30',
        isDisclosed: true,
      };
    case 'prefer_not_to_say':
      return {
        label: 'Prefer not to say',
        icon: '',
        textColor: 'text-slate-200',
        colorHex: '#94A3B8',
        badgeBg: 'bg-slate-800/60 border-slate-700',
        isDisclosed: false,
      };
    default:
      return {
        label: '',
        icon: '',
        textColor: 'text-slate-200',
        colorHex: '#94A3B8',
        badgeBg: 'bg-slate-800/60 border-slate-700',
        isDisclosed: false,
      };
  }
};

export const getGenderColor = (gender?: string): string => {
  return getGenderInfo(gender).textColor;
};

export const GenderBadge = ({ gender }: { gender?: string }) => {
  const g = getGenderInfo(gender);
  if (!g.isDisclosed || !g.icon) return null;
  return (
    <span
      className={`text-xs font-bold ${g.textColor} ${g.badgeBg} border px-1.5 py-0.5 rounded ml-1.5 inline-flex items-center gap-1 select-none`}
      title={`Gender: ${g.label}`}
    >
      <span className="text-sm font-extrabold leading-none">{g.icon}</span>
      <span className="text-[10px] tracking-wider uppercase font-semibold">{g.label}</span>
    </span>
  );
};

export function getExploreRoomsForSlug(activeSlug: string): Room[] {
  return ROOMS_CONFIG.filter((r) => r.slug !== activeSlug);
}

export function measureStickyHeaderHeight(
  doc?: Pick<Document, 'querySelector'> | null
): number {
  const headerEl = doc?.querySelector('header.sticky, header') as
    | { getBoundingClientRect?: () => { height?: number } }
    | null
    | undefined;
  const measured = headerEl?.getBoundingClientRect?.().height;
  if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
    return measured;
  }
  return 64;
}

export function computeJoinRoomScrollTop(params: {
  containerTop: number;
  currentScrollY: number;
  stickyHeaderHeight: number;
  extraGap?: number;
}): number {
  const extraGap = params.extraGap ?? 12;
  const documentContainerTop = params.currentScrollY + params.containerTop;
  return Math.max(0, Math.round(documentContainerTop - params.stickyHeaderHeight - extraGap));
}

export function scrollMessageListToBottom(
  container:
    | (Pick<HTMLElement, 'scrollHeight' | 'clientHeight' | 'scrollTop'> & {
        scrollTo?: (options: ScrollToOptions) => void;
      })
    | null,
  smooth = true
): boolean {
  if (!container) return false;
  const targetTop = Math.max(0, container.scrollHeight - container.clientHeight);
  if (typeof container.scrollTo === 'function') {
    try {
      container.scrollTo({
        top: targetTop,
        behavior: smooth ? 'smooth' : 'auto',
      });
      return true;
    } catch {
      // Fallback to direct scrollTop assignment when scrollTo options are unsupported
    }
  }
  container.scrollTop = container.scrollHeight;
  return true;
}

/**
 * Pure room-scoped message state reconciler ensuring delayed fetches or previous-room
 * messages never leak across room boundaries and duplicate IDs/nonces are deduplicated.
 */
export function reconcileRoomMessages(params: {
  prevMessages: any[];
  incomingMessages: any[];
  capturedRoomId: string;
  activeRoomId: string;
  mode: 'history_initial' | 'history_older' | 'realtime_append';
}): any[] | null {
  const { prevMessages, incomingMessages, capturedRoomId, activeRoomId, mode } = params;
  if (!capturedRoomId || capturedRoomId !== activeRoomId) {
    return null;
  }

  const belongsToCapturedRoom = (m: any) =>
    !m?.roomId || m.roomId === capturedRoomId || !String(m.roomId).startsWith('room-');

  if (mode === 'realtime_append') {
    let next = prevMessages.filter(belongsToCapturedRoom);
    for (const rawMsg of incomingMessages) {
      if (!rawMsg || (rawMsg.roomId && String(rawMsg.roomId).startsWith('room-') && rawMsg.roomId !== capturedRoomId)) {
        continue;
      }
      const normalizedIncoming = {
        ...rawMsg,
        roomId: rawMsg.roomId || capturedRoomId,
        status: rawMsg.status || ('delivered' as const),
      };
      if (next.some((m) => m.id === normalizedIncoming.id)) {
        continue;
      }
      if (normalizedIncoming.clientNonce && next.some((m) => m.clientNonce === normalizedIncoming.clientNonce)) {
        next = next.map((m) =>
          m.clientNonce === normalizedIncoming.clientNonce
            ? {
                ...normalizedIncoming,
                linkPreview: m.linkPreview || normalizedIncoming.linkPreview,
                mediaUrl: m.mediaUrl || normalizedIncoming.mediaUrl,
                mediaType: m.mediaType || normalizedIncoming.mediaType,
              }
            : m
        );
        continue;
      }
      const pendingMatch = next.find(
        (m) =>
          m.status === 'sending' &&
          m.senderId === normalizedIncoming.senderId &&
          m.content === normalizedIncoming.content
      );
      if (pendingMatch) {
        next = next.map((m) =>
          m.id === pendingMatch.id
            ? {
                ...normalizedIncoming,
                linkPreview: m.linkPreview || normalizedIncoming.linkPreview,
                mediaUrl: m.mediaUrl || normalizedIncoming.mediaUrl,
                mediaType: m.mediaType || normalizedIncoming.mediaType,
              }
            : m
        );
        continue;
      }
      next = [...next, normalizedIncoming];
    }
    return next;
  }

  const cleanIncoming = incomingMessages
    .filter((m) => m && belongsToCapturedRoom(m))
    .map((m) => ({
      ...m,
      roomId: m.roomId || capturedRoomId,
      status: 'delivered' as const,
    }));

  const currentRoomMsgs = prevMessages.filter(
    (m) => (mode === 'history_initial' ? m.id !== 'sys-welcome' : true) && belongsToCapturedRoom(m)
  );
  const combined = [...cleanIncoming, ...currentRoomMsgs];
  const unique = Array.from(new Map(combined.map((m) => [m.id, m])).values());
  return unique.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

/**
 * Pure presence roster authority resolver:
 * - Rejects updates from inactive/previous rooms
 * - Makes Supabase Realtime Presence authoritative (including empty `[]` syncs)
 * - Prevents isolate-local Worker SSE/HTTP presence responses from overwriting or resurrecting members
 */
export function resolvePresenceRosterUpdate(params: {
  source: 'realtime' | 'worker_sse' | 'worker_http';
  isRealtimeAuthoritative: boolean;
  capturedRoomId: string;
  activeRoomId: string;
  members: RealtimePresenceMember[] | null | undefined;
}): RealtimePresenceMember[] | null {
  const { source, isRealtimeAuthoritative, capturedRoomId, activeRoomId, members } = params;
  if (!capturedRoomId || capturedRoomId !== activeRoomId || !Array.isArray(members)) {
    return null;
  }
  if (isRealtimeAuthoritative && source !== 'realtime') {
    return null;
  }
  const deduped = new Map<string, RealtimePresenceMember>();
  for (const member of members) {
    if (!member?.id) continue;
    deduped.set(member.id, member);
  }
  return Array.from(deduped.values());
}

export const PublicChatPage: React.FC = () => {
  const { params, navigate, navigationType, navigationSeq } = useRouter();
  const { language, t } = useLanguage();
  const { user, hasActiveSession, isLoading, is18Verified, ageDeclarationAccepted } = useAuth();
  const { openChat, openWindows, minimizeChat, closeChat } = usePrivateChat();

  const currentRoomSlug = params.roomId || 'bangla';
  const activeRoom = ROOMS_CONFIG.find((r) => r.slug === currentRoomSlug) || ROOMS_CONFIG[0];
  const hasAgeAccess = Boolean(
    is18Verified || user.is18Verified || ageDeclarationAccepted || user.ageDeclarationAccepted
  );
  const canAccessRoom = !isLoading && hasActiveSession && (!activeRoom.is18Plus || hasAgeAccess);

  const liveAccessRef = useRef({
    canAccessRoom,
    hasActiveSession,
    userId: user.id,
    isGuest: Boolean(user.isGuest),
    hasAgeAccess,
    roomId: activeRoom.id,
    roomSlug: activeRoom.slug,
    roomIs18Plus: activeRoom.is18Plus,
  });
  liveAccessRef.current = {
    canAccessRoom,
    hasActiveSession,
    userId: user.id,
    isGuest: Boolean(user.isGuest),
    hasAgeAccess,
    roomId: activeRoom.id,
    roomSlug: activeRoom.slug,
    roomIs18Plus: activeRoom.is18Plus,
  };

  const liveProfileRef = useRef({
    nickname: user.nickname || 'You',
    avatar: user.avatar || '👤',
    gender: user.gender,
    onlineVisibility: user.onlineVisibility,
  });
  liveProfileRef.current = {
    nickname: user.nickname || 'You',
    avatar: user.avatar || '👤',
    gender: user.gender,
    onlineVisibility: user.onlineVisibility,
  };

  // Authoritative main view tab: 'room' for public group chat, or conversationId for maximized private chat
  const [activeMainTab, setActiveMainTab] = useState<'room' | string>('room');
  const [exploreAdFailed, setExploreAdFailed] = useState(false);
  const [exploreBottomAdFailed, setExploreBottomAdFailed] = useState(false);

  // Rule 6 & 7: The expanded/tab-style renderer must render ONLY conversations whose mode is 'maximized'
  const maximizedWindows = openWindows.filter(
    (win) => win.isOpen && win.displayMode === 'maximized'
  );
  const activeMaximizedWindow = maximizedWindows.find((w) => w.conversationId === activeMainTab);

  // If a window is newly maximized, switch active tab to it
  const prevMaximizedCountRef = useRef(maximizedWindows.length);
  useEffect(() => {
    if (maximizedWindows.length > prevMaximizedCountRef.current) {
      const latestMaximized = maximizedWindows[maximizedWindows.length - 1];
      if (latestMaximized) {
        setActiveMainTab(latestMaximized.conversationId);
      }
    }
    prevMaximizedCountRef.current = maximizedWindows.length;
  }, [maximizedWindows]);

  // If active tab was a maximized private chat that is closed/minimized, fallback cleanly to 'room'
  useEffect(() => {
    if (activeMainTab !== 'room' && !maximizedWindows.some((w) => w.conversationId === activeMainTab)) {
      setActiveMainTab('room');
    }
  }, [activeMainTab, maximizedWindows]);

  // Mandatory Sign-In Gateway & 18+ Access Gate enforcement
  useEffect(() => {
    if (isLoading) return;
    if (!hasActiveSession) {
      navigate('/user/guest-entry', { targetRoom: activeRoom.slug });
      return;
    }
    if (activeRoom.is18Plus && !hasAgeAccess) {
      navigate('/age-gate', { targetRoom: activeRoom.slug });
    }
  }, [isLoading, hasActiveSession, activeRoom.slug, activeRoom.is18Plus, hasAgeAccess, navigate]);

  const [messages, setMessages] = useState<ExtendedChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [connectionStatus, setConnectionStatus] = useState<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('connecting');
  const [onlineMembers, setOnlineMembers] = useState<RealtimePresenceMember[]>(() => {
    if (!isSupabaseConfigured() && user?.id && user?.onlineVisibility !== 'stealth_invisible') {
      return [
        {
          id: user.id,
          nickname: user.nickname || 'You',
          avatar: user.avatar || '👤',
          isGuest: Boolean(user.isGuest),
          gender: user.gender,
          lastSeen: Date.now(),
        },
      ];
    }
    return [];
  });
  const [typers, setTypers] = useState<string[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [hasMoreHistory, setHasMoreHistory] = useState(true);
  const activeRoomIdRef = useRef<string>(activeRoom.id);
  activeRoomIdRef.current = activeRoom.id;
  const historyReqSeqRef = useRef<number>(0);

  // Chatroom View State & Sidebar Tabs
  const [sidebarTab, setSidebarTab] = useState<'users' | 'private' | 'rooms' | 'broadcast'>('users');
  const [userSearchQuery, setUserSearchQuery] = useState('');
  const [showMobileSidebar, setShowMobileSidebar] = useState(false);

  // Room Live Broadcast State
  const [roomBroadcasts, setRoomBroadcasts] = useState<RoomBroadcast[]>([]);
  const [broadcastAnnouncements, setBroadcastAnnouncements] = useState<RoomBroadcastAnnouncement[]>([]);
  const [sfuConfigured, setSfuConfigured] = useState(false);
  const [activeViewerBroadcast, setActiveViewerBroadcast] = useState<RoomBroadcast | null>(null);
  const [viewerBroadcastEnded, setViewerBroadcastEnded] = useState(false);
  const [isMyBroadcastActive, setIsMyBroadcastActive] = useState(false);
  const [isStartingBroadcast, setIsStartingBroadcast] = useState(false);
  const [broadcastActionMsg, setBroadcastActionMsg] = useState<string | null>(null);
  const [previewVideoFile, setPreviewVideoFile] = useState<File | null>(null);
  const [isPreviewingBroadcast, setIsPreviewingBroadcast] = useState(false);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);
  const myActiveBroadcastRef = useRef<RoomBroadcast | null>(null);
  const activeViewerBroadcastRef = useRef<RoomBroadcast | null>(null);
  activeViewerBroadcastRef.current = activeViewerBroadcast;
  const roomBroadcastsRef = useRef<RoomBroadcast[]>([]);
  roomBroadcastsRef.current = roomBroadcasts;
  const announcementTrackerRef = useRef<Map<string, AnnouncementTrackerEntry>>(new Map());

  const openBroadcastViewer = (targetBroadcast: RoomBroadcast) => {
    if (targetBroadcast.roomId !== activeRoom.id) {
      return;
    }
    if (
      targetBroadcast.broadcasterId !== user.id &&
      !isBroadcastConfirmableActive(targetBroadcast, activeRoom.id)
    ) {
      setNotificationMsg('This broadcast is no longer active in this room.');
      setTimeout(() => setNotificationMsg(null), 2500);
      return;
    }
    if (
      activeViewerBroadcastRef.current &&
      activeViewerBroadcastRef.current.id === targetBroadcast.id &&
      !viewerBroadcastEnded
    ) {
      // Already open in active viewer — keep existing media/subscription intact
      setBroadcastActionMsg(null);
      return;
    }
    setViewerBroadcastEnded(false);
    setBroadcastActionMsg(null);
    setActiveViewerBroadcast(targetBroadcast);
  };

  const handleWatchLiveFromAnnouncement = (broadcastId: string) => {
    const validation = validateWatchLiveAction({
      broadcastId,
      activeRoomId: activeRoom.id,
      broadcasts: roomBroadcastsRef.current,
      activeViewerBroadcast: activeViewerBroadcastRef.current,
      isViewerEnded: viewerBroadcastEnded,
    });

    if (!validation.ok) {
      setBroadcastAnnouncements((prev) => prev.filter((ann) => ann.broadcastId !== broadcastId));
      setNotificationMsg(validation.reason);
      setTimeout(() => setNotificationMsg(null), 2500);
      return;
    }

    if (validation.action === 'already_open') {
      return;
    }

    openBroadcastViewer(validation.broadcast);
  };

  // Reconcile transient, room-scoped live announcements without mutating persisted history or scrolling
  useEffect(() => {
    setBroadcastAnnouncements((prev) =>
      reconcileBroadcastAnnouncements({
        activeRoomId: activeRoom.id,
        broadcasts: roomBroadcasts,
        trackerMap: announcementTrackerRef.current,
        existingAnnouncements: prev,
        language,
      })
    );
  }, [activeRoom.id, roomBroadcasts, language]);

  // Controlled ~5 minute reminder cadence while broadcasts remain active in this room
  useEffect(() => {
    const hasConfirmedLive = roomBroadcasts.some((b) =>
      isBroadcastConfirmableActive(b, activeRoom.id)
    );
    if (!hasConfirmedLive) return;

    const timer = setInterval(() => {
      setBroadcastAnnouncements((prev) =>
        reconcileBroadcastAnnouncements({
          activeRoomId: activeRoom.id,
          broadcasts: roomBroadcastsRef.current,
          trackerMap: announcementTrackerRef.current,
          existingAnnouncements: prev,
          language,
        })
      );
    }, Math.min(30_000, BROADCAST_ANNOUNCEMENT_REMINDER_MS));

    return () => clearInterval(timer);
  }, [activeRoom.id, roomBroadcasts, language]);

  // Poll / fetch live broadcasts in current room with adaptive polling, in-flight deduplication, and AbortController cancellation
  useEffect(() => {
    let cancel = false;
    let abortController: AbortController | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;

    setViewerBroadcastEnded(false);
    announcementTrackerRef.current.clear();
    setBroadcastAnnouncements([]);

    const capturedRoomId = activeRoom.id;

    async function loadBroadcasts() {
      if (cancel || activeRoomIdRef.current !== capturedRoomId || inFlight) return;
      inFlight = true;
      if (abortController) {
        abortController.abort();
      }
      abortController = new AbortController();

      const res = await broadcastService.fetchRoomBroadcasts(capturedRoomId, abortController.signal);
      inFlight = false;

      if (cancel || activeRoomIdRef.current !== capturedRoomId) return;

      setSfuConfigured(res.sfuConfigured);
      let hasActive = false;

      if (res.success) {
        const list = res.broadcasts || [];
        setRoomBroadcasts(list);
        hasActive = list.some((b) => b.status === 'live');

        const myActive = list.find((b) => b.broadcasterId === user.id && b.status === 'live') || null;
        if (myActive) {
          myActiveBroadcastRef.current = myActive;
          setIsMyBroadcastActive(true);
        } else if (
          !activeViewerBroadcastRef.current ||
          activeViewerBroadcastRef.current.broadcasterId !== user.id ||
          activeViewerBroadcastRef.current.status === 'live'
        ) {
          if (myActiveBroadcastRef.current?.status === 'live') {
            myActiveBroadcastRef.current = null;
          }
          setIsMyBroadcastActive(false);
        }

        const currentlyWatching = activeViewerBroadcastRef.current;
        if (currentlyWatching) {
          const matched = list.find((b) => b.id === currentlyWatching.id);
          if (currentlyWatching.broadcasterId !== user.id) {
            if (!matched || matched.status !== 'live') {
              setViewerBroadcastEnded(true);
            } else if (
              matched.viewerCount !== currentlyWatching.viewerCount ||
              matched.viewerCountAvailable !== currentlyWatching.viewerCountAvailable
            ) {
              setActiveViewerBroadcast((prev) =>
                prev && prev.id === matched.id
                  ? {
                      ...prev,
                      viewerCount: matched.viewerCount,
                      viewerCountAvailable: matched.viewerCountAvailable,
                    }
                  : prev
              );
            }
          } else if (
            matched &&
            (matched.viewerCount !== currentlyWatching.viewerCount ||
              matched.viewerCountAvailable !== currentlyWatching.viewerCountAvailable)
          ) {
            setActiveViewerBroadcast((prev) =>
              prev && prev.id === matched.id
                ? {
                    ...prev,
                    viewerCount: matched.viewerCount,
                    viewerCountAvailable: matched.viewerCountAvailable,
                  }
                : prev
            );
          }
        }
      }

      const nextInterval = hasActive ? BROADCAST_POLL_INTERVAL_ACTIVE_MS : BROADCAST_POLL_INTERVAL_EMPTY_MS;
      if (!cancel && activeRoomIdRef.current === capturedRoomId) {
        timerId = setTimeout(loadBroadcasts, nextInterval);
      }
    }

    loadBroadcasts();

    return () => {
      cancel = true;
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      announcementTrackerRef.current.clear();
      setBroadcastAnnouncements([]);

      const activeOwn = myActiveBroadcastRef.current;
      if (activeOwn && activeOwn.broadcasterId === user.id) {
        myActiveBroadcastRef.current = null;
        broadcastService.endBroadcast(activeOwn.id, {
          keepalive: true,
          reason: 'broadcaster_left_room',
        });
        setIsMyBroadcastActive(false);
        setActiveViewerBroadcast(null);
      } else if (activeViewerBroadcastRef.current && activeViewerBroadcastRef.current.broadcasterId !== user.id) {
        const watched = activeViewerBroadcastRef.current;
        setActiveViewerBroadcast(null);
        setViewerBroadcastEnded(false);
        broadcastService
          .leaveViewer(watched.id, { roomId: watched.roomId, keepalive: true })
          .catch(() => {});
      }
    };
  }, [activeRoom.id, user.id]);

  // Best-effort cleanup if broadcaster closes tab or reloads browser while live
  useEffect(() => {
    const handlePageHide = () => {
      const activeOwn = myActiveBroadcastRef.current;
      if (activeOwn && activeOwn.broadcasterId === user.id) {
        broadcastService.endBroadcast(activeOwn.id, {
          keepalive: true,
          reason: 'page_unload',
        });
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [user.id]);

  const handleSelectLocalVideoClick = () => {
    if (user.isGuest) {
      setBroadcastActionMsg('Guests cannot start broadcasts. Please log in with a registered account.');
      return;
    }
    setBroadcastActionMsg(null);
    videoFileInputRef.current?.click();
  };

  const handleVideoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    const lower = file.name.toLowerCase();
    const isMp4OrWebm =
      file.type === 'video/mp4' ||
      file.type === 'video/webm' ||
      lower.endsWith('.mp4') ||
      lower.endsWith('.webm');

    if (!isMp4OrWebm) {
      setBroadcastActionMsg('Please select a valid local MP4 or WebM video file.');
      return;
    }

    setPreviewVideoFile(file);
    setIsPreviewingBroadcast(true);
    setBroadcastActionMsg(null);
  };

  const handleGoLiveWithVideo = async () => {
    if (!previewVideoFile) return;
    if (user.isGuest) {
      setBroadcastActionMsg('Guests cannot start broadcasts. Please log in with a registered account.');
      return;
    }
    setIsStartingBroadcast(true);
    setBroadcastActionMsg(null);
    const res = await broadcastService.startBroadcast(activeRoom.id, {
      sourceType: 'local_video',
    });
    setIsStartingBroadcast(false);
    if (res.success && res.broadcast) {
      myActiveBroadcastRef.current = res.broadcast;
      setViewerBroadcastEnded(false);
      setActiveViewerBroadcast(res.broadcast);
      setIsPreviewingBroadcast(false);
    } else if (res.unavailable) {
      setBroadcastActionMsg(
        broadcastService.formatBroadcastError(
          res,
          'Live video broadcasting is temporarily unavailable.'
        )
      );
    } else {
      setBroadcastActionMsg(broadcastService.formatBroadcastError(res, 'Failed to start broadcast.'));
    }
  };

  const handleStartCameraBroadcast = async () => {
    if (user.isGuest) {
      setBroadcastActionMsg('Guests cannot start broadcasts. Please log in with a registered account.');
      return;
    }
    setIsStartingBroadcast(true);
    setBroadcastActionMsg(null);
    const res = await broadcastService.startBroadcast(activeRoom.id, {
      sourceType: 'camera',
    });
    setIsStartingBroadcast(false);
    if (res.success && res.broadcast) {
      myActiveBroadcastRef.current = res.broadcast;
      setPreviewVideoFile(null);
      setIsPreviewingBroadcast(false);
      setViewerBroadcastEnded(false);
      setActiveViewerBroadcast(res.broadcast);
    } else if (res.unavailable) {
      setBroadcastActionMsg(
        broadcastService.formatBroadcastError(
          res,
          'Live video broadcasting is temporarily unavailable.'
        )
      );
    } else {
      setBroadcastActionMsg(broadcastService.formatBroadcastError(res, 'Failed to start broadcast.'));
    }
  };

  const handleViewerCountUpdate = (
    broadcastId: string,
    viewerCount: number,
    viewerCountAvailable: boolean
  ) => {
    setRoomBroadcasts((prev) =>
      prev.map((b) =>
        b.id === broadcastId ? { ...b, viewerCount, viewerCountAvailable } : b
      )
    );
    setActiveViewerBroadcast((prev) =>
      prev && prev.id === broadcastId
        ? { ...prev, viewerCount, viewerCountAvailable }
        : prev
    );
  };

  const handleBroadcastLive = (liveBroadcast: RoomBroadcast) => {
    myActiveBroadcastRef.current = liveBroadcast;
    setRoomBroadcasts((prev) => [liveBroadcast, ...prev.filter((b) => b.id !== liveBroadcast.id)]);
    setIsMyBroadcastActive(true);
    setActiveViewerBroadcast(liveBroadcast);
  };

  const handleBroadcastFailed = (errorMsg: string, failedId?: string) => {
    const targetId = failedId || myActiveBroadcastRef.current?.id;
    if (targetId) {
      broadcastService.endBroadcast(targetId, { reason: 'publish_failed' });
      setRoomBroadcasts((prev) => prev.filter((b) => b.id !== targetId));
    }
    myActiveBroadcastRef.current = null;
    setIsMyBroadcastActive(false);
    setBroadcastActionMsg(errorMsg);
  };

  const handleEndMyBroadcast = async () => {
    const myBroadcast =
      myActiveBroadcastRef.current ||
      roomBroadcasts.find((b) => b.broadcasterId === user.id && b.status === 'live') ||
      (activeViewerBroadcast?.broadcasterId === user.id ? activeViewerBroadcast : null);

    myActiveBroadcastRef.current = null;
    if (myBroadcast) {
      await broadcastService.endBroadcast(myBroadcast.id);
      setRoomBroadcasts((prev) => prev.filter((b) => b.id !== myBroadcast.id));
      setIsMyBroadcastActive(false);
      if (activeViewerBroadcast?.id === myBroadcast.id) {
        setActiveViewerBroadcast(null);
      }
    }
    setPreviewVideoFile(null);
    setIsPreviewingBroadcast(false);
  };

  // Direct conversations list for the Private tab
  const [directConversations, setDirectConversations] = useState<
    Array<{
      id: string;
      partnerId: string;
      partnerNickname: string;
      partnerAvatar: string;
      partnerGender?: string;
      lastMessage: string;
      timestamp: string;
      unreadCount: number;
    }>
  >([]);

  const loadDirectConversations = useCallback(async () => {
    if (!user?.id || user.isGuest) return;
    const res = await messagingService.fetchUserConversationsDetailed(user.id, {
      isGuest: user.isGuest,
      userId: user.id,
    });
    if (!res.success || res.conversations.length === 0) return;

    setDirectConversations((prev) => {
      const merged = new Map<string, typeof prev[number]>();
      for (const c of res.conversations) {
        const key = c.partnerId || c.id;
        merged.set(key, {
          id: c.id,
          partnerId: c.partnerId,
          partnerNickname: c.partnerNickname,
          partnerAvatar: c.partnerAvatar,
          partnerGender: c.partnerGender,
          lastMessage: c.lastMessage || 'Private conversation',
          timestamp: c.lastMessageTimestamp || new Date().toISOString(),
          unreadCount: c.unreadCount || 0,
        });
      }
      for (const existing of prev) {
        const key = existing.partnerId || existing.id;
        if (!merged.has(key)) {
          merged.set(key, existing);
        }
      }
      return Array.from(merged.values());
    });
  }, [user?.id, user?.isGuest]);

  const initialDirectConvsUserIdRef = useRef<string | null>(null);
  const lastDirectConvsLoadAtRef = useRef<number>(0);

  // Hydrate Participants -> Private tab with persisted conversations on mount / identity change / explicit Private tab focus
  useEffect(() => {
    if (!user?.id || user.isGuest) return;
    const isFirstForUser = initialDirectConvsUserIdRef.current !== user.id;
    const isPrivateTabFocus = sidebarTab === 'private' && Date.now() - lastDirectConvsLoadAtRef.current >= 8000;
    if (!isFirstForUser && !isPrivateTabFocus) return;
    initialDirectConvsUserIdRef.current = user.id;
    lastDirectConvsLoadAtRef.current = Date.now();
    void loadDirectConversations();
  }, [loadDirectConversations, sidebarTab, user?.id, user?.isGuest]);

  // Contextual Menus & Modals
  const [userActionMenu, setUserActionMenu] = useState<{
    member: UserActionMenuMember;
    position: { x: number; y: number };
  } | null>(null);
  const [profileModalMember, setProfileModalMember] = useState<UserProfileModalMember | null>(null);
  const [connections, setConnections] = useState<UserConnection[]>([]);
  const [blockedTargetIds, setBlockedTargetIds] = useState<string[]>([]);
  const [connectionActionInFlight, setConnectionActionInFlight] = useState(false);
  const [connectionActionError, setConnectionActionError] = useState<string | null>(null);
  const [guestFriendPromptOpen, setGuestFriendPromptOpen] = useState(false);
  const profilePreviewSeqRef = useRef(0);

  const loadMemberConnectionsAndBlocks = useCallback(async () => {
    if (!user?.id || !hasActiveSession) return;
    try {
      const blocks = await safetyService.getBlockedUsers(user.id);
      if (Array.isArray(blocks)) {
        setBlockedTargetIds(blocks.map((b) => b.targetId));
      }
    } catch {
      // non-fatal
    }
    if (user.isGuest) {
      setConnections([]);
      return;
    }
    const res = await safetyService.getConnectionsDetailed();
    if (res.success) {
      setConnections(res.connections);
    }
  }, [user?.id, user?.isGuest, hasActiveSession]);

  useEffect(() => {
    void loadMemberConnectionsAndBlocks();
    const handleConnectionsUpdated = () => {
      void loadMemberConnectionsAndBlocks();
    };
    window.addEventListener('vx:connections-updated', handleConnectionsUpdated);
    return () => {
      window.removeEventListener('vx:connections-updated', handleConnectionsUpdated);
    };
  }, [loadMemberConnectionsAndBlocks]);

  // Mention Autocomplete
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionSelectedIndex, setMentionSelectedIndex] = useState(0);

  // Pickers & Modals
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showGifPicker, setShowGifPicker] = useState(false);
  const [showImageMenu, setShowImageMenu] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [reportTargetUser, setReportTargetUser] = useState<{ targetId: string; nickname: string; snippet?: string } | null>(null);
  const [notificationMsg, setNotificationMsg] = useState<string | null>(null);

  const chatroomContainerRef = useRef<HTMLDivElement | null>(null);
  const lastAutoScrolledJoinKeyRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastTypingSentAtRef = useRef<number>(0);
  const typingActiveRef = useRef<boolean>(false);
  const lastSyncedPresenceMetaRef = useRef<{ contextKey: string; snapshot: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const isNearBottomRef = useRef(true);

  const {
    attachment,
    stagedMedia,
    isBusy: isAttachmentBusy,
    canSendMessage,
    selectFile,
    selectGif,
    cancelUpload,
    retryUpload,
    removeAttachment,
    markSent,
  } = useChatMediaAttachment({
    contextType: 'room',
    contextId: activeRoom.id,
    isGuest: user.isGuest,
    userId: user.id,
  });

  const scrollToBottom = useCallback((smooth = true) => {
    scrollMessageListToBottom(messagesContainerRef.current, smooth);
  }, []);

  // Align the active chatroom cleanly below the sticky navbar once per explicit Join Room / room-switch push navigation
  useEffect(() => {
    if (!canAccessRoom || navigationType !== 'push' || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const joinKey = `${navigationSeq}:${activeRoom.id}`;
    if (lastAutoScrolledJoinKeyRef.current === joinKey) {
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let attempts = 0;

    const cancelOnManualScroll = () => {
      cancelled = true;
      lastAutoScrolledJoinKeyRef.current = joinKey;
      if (rafId) cancelAnimationFrame(rafId);
    };

    const handleKeyScroll = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
        cancelOnManualScroll();
      }
    };

    window.addEventListener('wheel', cancelOnManualScroll, { passive: true, once: true });
    window.addEventListener('touchmove', cancelOnManualScroll, { passive: true, once: true });
    window.addEventListener('keydown', handleKeyScroll, { passive: true });

    const attemptScrollToChatroom = () => {
      if (cancelled) return;
      const container = chatroomContainerRef.current;
      const rect = container?.getBoundingClientRect();

      if (!container || !rect || rect.height <= 0) {
        if (attempts < 6) {
          attempts += 1;
          rafId = requestAnimationFrame(attemptScrollToChatroom);
        }
        return;
      }

      lastAutoScrolledJoinKeyRef.current = joinKey;
      const stickyHeaderHeight = measureStickyHeaderHeight(document);
      const currentScrollY = window.scrollY ?? window.pageYOffset ?? 0;
      const targetScrollY = computeJoinRoomScrollTop({
        containerTop: rect.top,
        currentScrollY,
        stickyHeaderHeight,
        extraGap: 12,
      });

      if (Math.abs(targetScrollY - currentScrollY) > 2) {
        const prefersReducedMotion =
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({
          top: targetScrollY,
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
        });
      }
    };

    rafId = requestAnimationFrame(attemptScrollToChatroom);

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('wheel', cancelOnManualScroll);
      window.removeEventListener('touchmove', cancelOnManualScroll);
      window.removeEventListener('keydown', handleKeyScroll);
    };
  }, [canAccessRoom, navigationType, navigationSeq, activeRoom.id]);

  // Monitor user scroll position to avoid forcing auto-scroll when user is reviewing history
  const handleScrollMessages = () => {
    if (!messagesContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = messagesContainerRef.current;
    isNearBottomRef.current = scrollHeight - scrollTop - clientHeight < 120;
  };

  // 1. Initial message history load with strict room isolation & deduplication
  useEffect(() => {
    if (!canAccessRoom) return;
    let cancel = false;
    const capturedRoomId = activeRoom.id;
    const capturedRoomNameEn = activeRoom.name.en;
    const capturedRoomNameBn = activeRoom.name.bn;
    const reqSeq = ++historyReqSeqRef.current;

    // Immediately clear previous room messages, typers, and pagination cursor on room change
    setMessages([]);
    setTypers([]);
    setHistoryError(null);
    setHasMoreHistory(true);
    setLoadingHistory(true);

    async function loadHistory() {
      try {
        const res = await messagingService.fetchRoomHistory(capturedRoomId, 50);
        if (cancel || activeRoomIdRef.current !== capturedRoomId || historyReqSeqRef.current !== reqSeq) {
          return;
        }
        if (res.success && res.messages.length > 0) {
          setHistoryError(null);
          setMessages((prev) => {
            const next = reconcileRoomMessages({
              prevMessages: prev,
              incomingMessages: res.messages,
              capturedRoomId,
              activeRoomId: activeRoomIdRef.current,
              mode: 'history_initial',
            });
            return next ?? prev;
          });
          setHasMoreHistory(res.messages.length >= 50);
        } else if (res.success) {
          setHistoryError(null);
          setHasMoreHistory(false);
          setMessages((prev) => {
            const currentRoomLiveMsgs = prev.filter(
              (m) => m.id !== 'sys-welcome' && (!m.roomId || m.roomId === capturedRoomId || !m.roomId.startsWith('room-'))
            );
            if (currentRoomLiveMsgs.length > 0) {
              return currentRoomLiveMsgs;
            }
            return [
              {
                id: 'sys-welcome',
                roomId: capturedRoomId,
                senderId: 'system',
                senderNickname: 'ChatLustora Guard',
                senderAvatar: '🛡️',
                content:
                  language === 'bn'
                    ? `স্বাগতম "${capturedRoomNameBn}" চ্যাটরুমে! সবাইকে পারস্পরিক শ্রদ্ধা প্রদর্শন করুন। ক্লিক করে যেকোনো ইউজারের সাথে প্রাইভেট চ্যাট শুরু করুন।`
                    : `Welcome to "${capturedRoomNameEn}". Follow community guidelines. Click any user to open a private 1-on-1 chat.`,
                timestamp: new Date().toISOString(),
                isSystem: true,
                status: 'delivered',
              },
            ];
          });
        } else {
          setHasMoreHistory(false);
          setHistoryError(res.error || 'Could not load room message history');
        }
      } catch {
        if (!cancel && activeRoomIdRef.current === capturedRoomId && historyReqSeqRef.current === reqSeq) {
          setHasMoreHistory(false);
          setHistoryError('Could not load room message history');
        }
      } finally {
        if (!cancel && activeRoomIdRef.current === capturedRoomId && historyReqSeqRef.current === reqSeq) {
          setLoadingHistory(false);
          setTimeout(() => {
            if (!cancel && activeRoomIdRef.current === capturedRoomId) {
              scrollToBottom(false);
            }
          }, 50);
        }
      }
    }
    loadHistory();
    return () => {
      cancel = true;
    };
  }, [canAccessRoom, activeRoom.id, activeRoom.name.en, activeRoom.name.bn, language, scrollToBottom]);

  // 2. Realtime SSE & Supabase Realtime stream subscription
  useEffect(() => {
    if (!canAccessRoom) return;
    const capturedRoomId = activeRoom.id;
    const realtimeAuthoritative = isSupabaseConfigured();

    const unsubscribe = messagingService.subscribeToRoom(capturedRoomId, {
      onMessage: (newMsg) => {
        if (activeRoomIdRef.current !== capturedRoomId) return;
        setMessages((prev) => {
          const next = reconcileRoomMessages({
            prevMessages: prev,
            incomingMessages: [newMsg],
            capturedRoomId,
            activeRoomId: activeRoomIdRef.current,
            mode: 'realtime_append',
          });
          return next ?? prev;
        });

        // Only auto-scroll if near bottom
        if (isNearBottomRef.current) {
          setTimeout(() => scrollToBottom(true), 50);
        }
      },
      onPresence: (members) => {
        const nextMembers = resolvePresenceRosterUpdate({
          source: 'worker_sse',
          isRealtimeAuthoritative: realtimeAuthoritative,
          capturedRoomId,
          activeRoomId: activeRoomIdRef.current,
          members,
        });
        if (nextMembers !== null) {
          setOnlineMembers(nextMembers);
        }
      },
      onTyping: (activeTypers) => {
        if (activeRoomIdRef.current !== capturedRoomId) return;
        setTypers(activeTypers.filter((name) => name !== liveProfileRef.current.nickname));
      },
      onStatusChange: (status) => {
        if (activeRoomIdRef.current !== capturedRoomId) return;
        setConnectionStatus(status);
      },
    });

    return () => {
      unsubscribe();
    };
  }, [canAccessRoom, activeRoom.id, scrollToBottom]);

  // 3. Presence Tracking via Supabase Realtime Presence & HTTP fallback (BFCache-safe)
  useEffect(() => {
    if (!canAccessRoom || !user.id) return;
    let isMounted = true;
    const isStealth = liveProfileRef.current.onlineVisibility === 'stealth_invisible';
    const capturedUserId = user.id;
    const capturedIsGuest = Boolean(user.isGuest);
    const capturedRoomId = activeRoom.id;
    const capturedRoomSlug = activeRoom.slug;
    const capturedRoomIs18Plus = activeRoom.is18Plus;
    const realtimeAuthoritative = isSupabaseConfigured();

    // Clear previous room roster on room switch so stale participants never linger
    setOnlineMembers(
      !realtimeAuthoritative && !isStealth
        ? [
            {
              id: capturedUserId,
              nickname: liveProfileRef.current.nickname,
              avatar: liveProfileRef.current.avatar,
              isGuest: capturedIsGuest,
              gender: liveProfileRef.current.gender,
              lastSeen: Date.now(),
            },
          ]
        : []
    );

    const isStillCurrentContext = () =>
      isMounted &&
      liveAccessRef.current.canAccessRoom &&
      liveAccessRef.current.roomId === capturedRoomId &&
      liveAccessRef.current.userId === capturedUserId;

    const lifecycle = createRoomPresenceLifecycle({
      isStealth,
      canTrack: isStillCurrentContext,
      validateSessionAndAccess: () =>
        revalidateRoomSessionAndAccess({
          roomId: capturedRoomId,
          roomIs18Plus: capturedRoomIs18Plus,
          expectedUserId: capturedUserId,
          isGuest: capturedIsGuest,
          hasLocalAgeAccess: liveAccessRef.current.hasAgeAccess,
          isStillCurrent: isStillCurrentContext,
        }),
      onValidationFailed: (result) => {
        if (!isMounted || liveAccessRef.current.roomId !== capturedRoomId) return;
        if (result.status === 'invalid') {
          navigate('/user/guest-entry', { targetRoom: capturedRoomSlug });
        } else if (result.status === 'denied') {
          navigate('/age-gate', { targetRoom: capturedRoomSlug });
        }
        // On 'network_error': keep session unverified and Presence inactive without falsely reporting logout
      },
      startRealtimePresence: () =>
        databaseService.trackPresence(
          capturedRoomId,
          {
            id: capturedUserId,
            nickname: liveProfileRef.current.nickname,
            avatar: liveProfileRef.current.avatar,
            isGuest: capturedIsGuest,
            gender: liveProfileRef.current.gender,
            onlineVisibility: liveProfileRef.current.onlineVisibility,
          },
          (members) => {
            if (!isMounted) return;
            const nextMembers = resolvePresenceRosterUpdate({
              source: 'realtime',
              isRealtimeAuthoritative: realtimeAuthoritative,
              capturedRoomId,
              activeRoomId: activeRoomIdRef.current,
              members,
            });
            if (nextMembers !== null) {
              setOnlineMembers(nextMembers);
            }
          }
        ),
      sendHeartbeat: async () => {
        if (liveProfileRef.current.onlineVisibility === 'stealth_invisible') return;
        try {
          const members = await messagingService.sendPresence(capturedRoomId, {
            id: capturedUserId,
            nickname: liveProfileRef.current.nickname,
            avatar: liveProfileRef.current.avatar,
            isGuest: capturedIsGuest,
            gender: liveProfileRef.current.gender,
          });
          if (!isMounted) return;
          const nextMembers = resolvePresenceRosterUpdate({
            source: 'worker_http',
            isRealtimeAuthoritative: realtimeAuthoritative,
            capturedRoomId,
            activeRoomId: activeRoomIdRef.current,
            members,
          });
          if (nextMembers !== null) {
            setOnlineMembers(nextMembers);
          }
        } catch (err) {
          console.warn('Presence heartbeat non-fatal error:', err);
        }
      },
      sendLeave: () => {
        if (capturedUserId && liveProfileRef.current.onlineVisibility !== 'stealth_invisible') {
          messagingService.leaveRoom(capturedRoomId, capturedUserId);
        }
      },
    });

    return () => {
      isMounted = false;
      lifecycle.dispose();
    };
  }, [
    canAccessRoom,
    activeRoom.id,
    activeRoom.slug,
    activeRoom.is18Plus,
    user.id,
    user.isGuest,
    navigate,
  ]);

  // 3b. Live avatar / profile metadata sync inside the active room without disconnecting/rejoining
  useEffect(() => {
    if (!canAccessRoom || !user.id) return;
    const isStealth = user.onlineVisibility === 'stealth_invisible';
    const nextAvatar = user.avatar || '👤';
    const nextNickname = user.nickname || 'You';
    const contextKey = `${activeRoom.id}:${user.id}`;
    const snapshot = `${nextNickname}|${nextAvatar}|${Boolean(user.isGuest)}|${user.gender || ''}|${user.onlineVisibility || ''}`;

    const prevSync = lastSyncedPresenceMetaRef.current;
    lastSyncedPresenceMetaRef.current = { contextKey, snapshot };

    // On initial mount/room join Effect 3 already issues the initial heartbeat & trackPresence
    if (!prevSync || prevSync.contextKey !== contextKey || prevSync.snapshot === snapshot) {
      return;
    }

    setOnlineMembers((prev) =>
      prev.map((m) =>
        m.id === user.id
          ? { ...m, nickname: nextNickname, avatar: nextAvatar, gender: user.gender ?? m.gender }
          : m
      )
    );
    setMessages((prev) =>
      prev.map((m) =>
        m.senderId === user.id && (m.senderAvatar !== nextAvatar || m.senderNickname !== nextNickname)
          ? { ...m, senderAvatar: nextAvatar, senderNickname: nextNickname }
          : m
      )
    );

    databaseService.updateTrackedPresence(activeRoom.id, {
      id: user.id,
      nickname: nextNickname,
      avatar: nextAvatar,
      isGuest: Boolean(user.isGuest),
      gender: user.gender,
      onlineVisibility: user.onlineVisibility,
    });

    if (isStealth) {
      messagingService.leaveRoom(activeRoom.id, user.id);
    } else {
      void messagingService
        .sendPresence(activeRoom.id, {
          id: user.id,
          nickname: nextNickname,
          avatar: nextAvatar,
          isGuest: Boolean(user.isGuest),
          gender: user.gender,
        })
        .catch(() => {});
    }
  }, [
    canAccessRoom,
    activeRoom.id,
    user.id,
    user.nickname,
    user.avatar,
    user.isGuest,
    user.gender,
    user.onlineVisibility,
  ]);

  // Clear typing timer and reset typing indicator when room changes or component unmounts
  useEffect(() => {
    return () => {
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (typingActiveRef.current && user?.id) {
        typingActiveRef.current = false;
        lastTypingSentAtRef.current = 0;
        void messagingService.sendTyping(activeRoom.id, user.id, user.nickname, false);
      }
    };
  }, [activeRoom.id, user?.id, user?.nickname]);

  // Handle typing input with mention autocomplete detection and throttled typing indicators
  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setInputText(val);

    // Detect mention trigger (@word)
    const cursorPos = e.target.selectionStart || val.length;
    const textBeforeCursor = val.slice(0, cursorPos);
    const mentionMatch = textBeforeCursor.match(/@([a-zA-Z0-9_]*)$/);

    if (mentionMatch) {
      setMentionQuery(mentionMatch[1]);
      setMentionSelectedIndex(0);
    } else {
      setMentionQuery(null);
    }

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);

    if (!val.trim()) {
      if (typingActiveRef.current) {
        typingActiveRef.current = false;
        lastTypingSentAtRef.current = 0;
        void messagingService.sendTyping(activeRoom.id, user.id, user.nickname, false);
      }
      return;
    }

    const now = Date.now();
    if (!typingActiveRef.current || now - lastTypingSentAtRef.current >= 2000) {
      typingActiveRef.current = true;
      lastTypingSentAtRef.current = now;
      void messagingService.sendTyping(activeRoom.id, user.id, user.nickname, true);
    }

    typingTimeoutRef.current = setTimeout(() => {
      typingTimeoutRef.current = null;
      if (typingActiveRef.current) {
        typingActiveRef.current = false;
        lastTypingSentAtRef.current = 0;
        void messagingService.sendTyping(activeRoom.id, user.id, user.nickname, false);
      }
    }, 2500);
  };

  // Keyboard navigation for mention autocomplete
  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (mentionQuery !== null) {
      const eligible = onlineMembers.filter(
        (m) =>
          m.id !== user.id &&
          m.nickname.toLowerCase().includes(mentionQuery.toLowerCase())
      );

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionSelectedIndex((prev) => (prev + 1) % Math.max(1, eligible.length));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionSelectedIndex((prev) =>
          prev === 0 ? eligible.length - 1 : prev - 1
        );
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && eligible.length > 0) {
        e.preventDefault();
        handleSelectMention(eligible[mentionSelectedIndex]?.nickname || eligible[0].nickname);
        return;
      }
      if (e.key === 'Escape') {
        setMentionQuery(null);
        return;
      }
    }
  };

  // Insert selected mention
  const handleSelectMention = (nickname: string) => {
    if (!inputRef.current) return;
    const val = inputText;
    const cursorPos = inputRef.current.selectionStart || val.length;
    const textBeforeCursor = val.slice(0, cursorPos);
    const textAfterCursor = val.slice(cursorPos);

    const updatedBefore = textBeforeCursor.replace(/@([a-zA-Z0-9_]*)$/, `@${nickname} `);
    setInputText(updatedBefore + textAfterCursor);
    setMentionQuery(null);
    inputRef.current.focus();
  };

  // 4. Send Message Handler
  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const clean = inputText.trim();
    if (!canSendMessage(clean)) return;

    const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const nonce = `nonce_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mediaToSend = stagedMedia;

    const optimisticMsg: ExtendedChatMessage = {
      id: tempId,
      roomId: activeRoom.id,
      senderId: user.id,
      senderNickname: user.nickname,
      senderAvatar: user.avatar,
      content: clean,
      mediaUrl: mediaToSend?.url,
      mediaType: mediaToSend?.type,
      timestamp: new Date().toISOString(),
      status: 'sending',
      clientNonce: nonce,
    };

    setMessages((prev) => [...prev, optimisticMsg]);
    setInputText('');
    setMentionQuery(null);
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (typingActiveRef.current) {
      typingActiveRef.current = false;
      lastTypingSentAtRef.current = 0;
      void messagingService.sendTyping(activeRoom.id, user.id, user.nickname, false);
    }
    markSent();
    setShowEmojiPicker(false);
    setShowGifPicker(false);
    setShowImageMenu(false);
    setTimeout(() => scrollToBottom(true), 50);

    let linkPreview: LinkPreviewData | undefined;
    const urlMatch = clean.match(/(https?:\/\/[^\s]+)/i);
    if (urlMatch && !mediaToSend) {
      const previewRes = await messagingService.fetchLinkPreview(urlMatch[0]);
      if (previewRes) linkPreview = previewRes;
    }

    const result = await messagingService.sendRoomMessage(activeRoom.id, {
      senderId: user.id,
      senderNickname: user.nickname,
      senderAvatar: user.avatar,
      senderType: user.isGuest ? 'guest' : 'registered',
      content: clean,
      mediaUrl: mediaToSend?.url,
      mediaType: mediaToSend?.type,
      linkPreview,
      clientNonce: nonce,
    });

    if (result.success && result.message) {
      const confirmed = result.message;
      setMessages((prev) => {
        const alreadyDelivered = prev.some((m) => m.id === confirmed.id);
        if (alreadyDelivered) {
          return prev.filter((m) => m.id !== tempId);
        }
        return prev.map((m) =>
          m.id === tempId || (nonce && m.clientNonce === nonce)
            ? { ...confirmed, status: 'delivered', linkPreview }
            : m
        );
      });
    } else {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempId
            ? { ...m, status: 'failed', errorReason: result.error || 'Delivery failed' }
            : m
        )
      );
    }
  };

  const handleRetry = async (failedMsg: ExtendedChatMessage) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === failedMsg.id ? { ...m, status: 'sending', errorReason: undefined } : m))
    );

    const result = await messagingService.sendRoomMessage(activeRoom.id, {
      senderId: user.id,
      senderNickname: user.nickname,
      senderAvatar: user.avatar,
      senderType: user.isGuest ? 'guest' : 'registered',
      content: failedMsg.content,
      mediaUrl: failedMsg.mediaUrl,
      mediaType: failedMsg.mediaType,
    });

    if (result.success && result.message) {
      setMessages((prev) =>
        prev.map((m) => (m.id === failedMsg.id ? { ...result.message!, status: 'delivered' } : m))
      );
    } else {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === failedMsg.id
            ? { ...m, status: 'failed', errorReason: result.error || 'Retry failed' }
            : m
        )
      );
    }
  };

  // 5. Scroll-Preserving History Pagination
  const handleLoadOlder = async () => {
    if (messages.length === 0 || loadingHistory) return;
    const container = messagesContainerRef.current;
    const prevScrollHeight = container?.scrollHeight || 0;
    const prevScrollTop = container?.scrollTop || 0;

    const capturedRoomId = activeRoom.id;
    const reqSeq = historyReqSeqRef.current;
    const oldestTimestamp = messages[0].timestamp;
    setLoadingHistory(true);
    setHistoryError(null);

    try {
      const res = await messagingService.fetchRoomHistory(capturedRoomId, 30, oldestTimestamp);
      if (activeRoomIdRef.current !== capturedRoomId || historyReqSeqRef.current !== reqSeq) {
        return;
      }

      if (res.success && res.messages.length > 0) {
        setMessages((prev) => {
          const next = reconcileRoomMessages({
            prevMessages: prev,
            incomingMessages: res.messages,
            capturedRoomId,
            activeRoomId: activeRoomIdRef.current,
            mode: 'history_older',
          });
          return next ?? prev;
        });
        if (res.messages.length < 30) {
          setHasMoreHistory(false);
        }

        // Restore exact scroll offset
        requestAnimationFrame(() => {
          if (container) {
            const newScrollHeight = container.scrollHeight;
            container.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight);
          }
        });
      } else if (res.success) {
        setHasMoreHistory(false);
      } else {
        setHistoryError(res.error || 'Could not load earlier messages');
      }
    } catch {
      if (activeRoomIdRef.current === capturedRoomId && historyReqSeqRef.current === reqSeq) {
        setHistoryError('Could not load earlier messages');
      }
    } finally {
      if (activeRoomIdRef.current === capturedRoomId && historyReqSeqRef.current === reqSeq) {
        setLoadingHistory(false);
      }
    }
  };

  // Click on any participant to open UserActionMenu
  const handleUserClick = (
    e: React.MouseEvent,
    member: { id: string; nickname: string; avatar: string; gender?: string; isGuest?: boolean }
  ) => {
    e.stopPropagation();
    setConnectionActionError(null);
    setUserActionMenu({
      member,
      position: { x: e.clientX, y: e.clientY },
    });
  };

  const handleOpenProfilePreview = async (member: UserProfileModalMember) => {
    setConnectionActionError(null);
    const isSelf = member.id === user.id;
    const isPresenceOnline = isSelf
      ? user.onlineVisibility !== 'stealth_invisible'
      : onlineMembers.some((m) => m.id === member.id);

    setProfileModalMember({
      ...member,
      age: isSelf ? user.age : member.age,
      country: isSelf ? user.country : member.country,
      showAge: isSelf ? user.showAge : member.showAge,
      showGender: isSelf ? user.showGender : member.showGender,
      showCountry: isSelf ? user.showCountry : member.showCountry,
      bio: isSelf ? user.bio : member.bio,
      is18Verified: isSelf ? hasAgeAccess : member.is18Verified,
      onlineVisibility: isSelf ? user.onlineVisibility : member.onlineVisibility,
      isOnline: isPresenceOnline,
    });

    if (!isSelf && !member.isGuest) {
      const seq = ++profilePreviewSeqRef.current;
      const previewRes = await safetyService.getParticipantProfilePreview(member.id);
      if (seq !== profilePreviewSeqRef.current || !previewRes.success || !previewRes.profile) {
        return;
      }
      const preview = previewRes.profile;
      setProfileModalMember((prev) => {
        if (!prev || prev.id !== member.id) return prev;
        return {
          ...prev,
          nickname: preview.nickname || prev.nickname,
          avatar: preview.avatar || prev.avatar,
          isGuest: preview.isGuest,
          gender: preview.gender,
          age: preview.age,
          country: preview.country,
          showAge: preview.showAge,
          showGender: preview.showGender,
          showCountry: preview.showCountry,
          bio: preview.bio,
          is18Verified: preview.is18Verified,
          onlineVisibility: preview.onlineVisibility,
          isOnline:
            preview.onlineVisibility === 'stealth_invisible' ? false : isPresenceOnline,
        };
      });
    }
  };

  const handleAddFriend = async (targetMember: { id: string; nickname: string }) => {
    if (user.isGuest) {
      setGuestFriendPromptOpen(true);
      return;
    }
    if (connectionActionInFlight) return;
    setConnectionActionInFlight(true);
    setConnectionActionError(null);
    try {
      const res = await safetyService.sendConnectionRequest({
        recipientId: targetMember.id,
      });
      if (!res.success) {
        setConnectionActionError(res.error || 'Could not send friend request.');
        return;
      }
      await loadMemberConnectionsAndBlocks();
      setUserActionMenu(null);
      setNotificationMsg(`Friend request sent to ${targetMember.nickname}`);
      setTimeout(() => setNotificationMsg(null), 2500);
    } finally {
      setConnectionActionInFlight(false);
    }
  };

  const handleCancelFriendRequest = async (
    connectionId: string,
    targetMember: { id: string; nickname: string }
  ) => {
    if (connectionActionInFlight) return;
    setConnectionActionInFlight(true);
    setConnectionActionError(null);
    try {
      const res = await safetyService.cancelOrRemoveConnection(connectionId);
      if (!res.success) {
        setConnectionActionError(res.error || 'Could not cancel friend request.');
        return;
      }
      setConnections((prev) => prev.filter((c) => c.id !== connectionId));
      await loadMemberConnectionsAndBlocks();
      setUserActionMenu(null);
      setNotificationMsg(`Cancelled friend request to ${targetMember.nickname}`);
      setTimeout(() => setNotificationMsg(null), 2500);
    } finally {
      setConnectionActionInFlight(false);
    }
  };

  const handleRespondFriendRequest = async (
    connectionId: string,
    accept: boolean,
    targetMember: { id: string; nickname: string }
  ) => {
    if (connectionActionInFlight) return;
    setConnectionActionInFlight(true);
    setConnectionActionError(null);
    try {
      const res = await safetyService.respondConnectionDetailed(connectionId, accept);
      if (!res.success) {
        setConnectionActionError(res.error || 'Could not update friend request.');
        return;
      }
      await loadMemberConnectionsAndBlocks();
      setUserActionMenu(null);
      setNotificationMsg(
        accept
          ? `You are now friends with ${targetMember.nickname}`
          : `Declined friend request from ${targetMember.nickname}`
      );
      setTimeout(() => setNotificationMsg(null), 2500);
    } finally {
      setConnectionActionInFlight(false);
    }
  };

  const handleRemoveFriend = async (
    connectionId: string,
    targetMember: { id: string; nickname: string }
  ) => {
    if (connectionActionInFlight) return;
    setConnectionActionInFlight(true);
    setConnectionActionError(null);
    try {
      const res = await safetyService.cancelOrRemoveConnection(connectionId);
      if (!res.success) {
        setConnectionActionError(res.error || 'Could not remove friend connection.');
        return;
      }
      setConnections((prev) => prev.filter((c) => c.id !== connectionId));
      await loadMemberConnectionsAndBlocks();
      setNotificationMsg(`Removed ${targetMember.nickname} from friends`);
      setTimeout(() => setNotificationMsg(null), 2500);
    } finally {
      setConnectionActionInFlight(false);
    }
  };

  // Open Direct 1-on-1 Chat with Partner (Rule 1 & 8: exactly ONE compact floating window, main view stays on room tab)
  const handleOpenPrivateChat = async (partner: {
    id: string;
    nickname: string;
    avatar: string;
    gender?: string;
    isGuest?: boolean;
  }) => {
    openChat(partner);
    setShowMobileSidebar(false);
    setActiveMainTab('room');

    const canonicalId = user?.id
      ? await databaseService.getDeterministicConvId(user.id, partner.id)
      : `conv_${[user.id, partner.id].sort().join('_')}`;

    // Ensure conversation exists in direct list with freshest partner metadata
    setDirectConversations((prev) => {
      const existingIndex = prev.findIndex((c) => c.partnerId === partner.id || c.id === canonicalId);
      if (existingIndex >= 0) {
        return prev.map((c, idx) =>
          idx === existingIndex
            ? {
                ...c,
                partnerNickname: partner.nickname || c.partnerNickname,
                partnerAvatar: partner.avatar || c.partnerAvatar,
                partnerGender: partner.gender ?? c.partnerGender,
              }
            : c
        );
      }
      return [
        {
          id: canonicalId,
          partnerId: partner.id,
          partnerNickname: partner.nickname,
          partnerAvatar: partner.avatar,
          partnerGender: partner.gender,
          lastMessage: 'Started new direct chat',
          timestamp: new Date().toISOString(),
          unreadCount: 0,
        },
        ...prev,
      ];
    });
  };

  // Insert mention from UserActionMenu
  const handleMentionFromMenu = (nickname: string) => {
    setInputText((prev) => (prev ? `${prev} @${nickname} ` : `@${nickname} `));
    inputRef.current?.focus();
  };

  // Render mentions highlighted in chat messages
  const renderMessageContent = (content: string) => {
    const parts = content.split(/(@[a-zA-Z0-9_]+)/g);
    return parts.map((part, i) => {
      if (part.startsWith('@')) {
        const mentionedName = part.slice(1);
        const isMentioningMe =
          user.nickname && mentionedName.toLowerCase() === user.nickname.toLowerCase();
        return (
          <span
            key={i}
            onClick={(e) => {
              e.stopPropagation();
              const matchedMember = onlineMembers.find(
                (m) => m.nickname.toLowerCase() === mentionedName.toLowerCase()
              );
              if (matchedMember) {
                handleUserClick(e, matchedMember);
              }
            }}
            className={`font-semibold px-1 py-0.5 rounded text-[11px] font-mono inline-block cursor-pointer transition-colors ${
              isMentioningMe
                ? 'bg-amber-500/25 text-amber-300 border border-amber-500/50 shadow-sm'
                : 'bg-cyan-950/70 text-cyan-300 border border-cyan-800/60 hover:bg-cyan-900/60'
            }`}
            title="Click to view user profile"
          >
            {part}
          </span>
        );
      }
      return part;
    });
  };

  const handleLeaveRoom = () => {
    const activeOwn = myActiveBroadcastRef.current;
    if (activeOwn && activeOwn.broadcasterId === user.id) {
      myActiveBroadcastRef.current = null;
      broadcastService.endBroadcast(activeOwn.id, {
        keepalive: true,
        reason: 'broadcaster_left_room',
      });
    } else if (activeViewerBroadcastRef.current && activeViewerBroadcastRef.current.broadcasterId !== user.id) {
      const watched = activeViewerBroadcastRef.current;
      setActiveViewerBroadcast(null);
      setViewerBroadcastEnded(false);
      broadcastService
        .leaveViewer(watched.id, { roomId: watched.roomId, keepalive: true })
        .catch(() => {});
    }
    if (user.onlineVisibility !== 'stealth_invisible') {
      messagingService.leaveRoom(activeRoom.id, user.id);
    }
    databaseService.broadcastPresence(activeRoom.id, {
      type: 'presence',
      payload: { id: user.id, status: 'offline' },
    });
    navigate('/rooms');
  };

  // Filtered members for sidebar search
  const filteredMembers = onlineMembers.filter((m) =>
    m.nickname.toLowerCase().includes(userSearchQuery.toLowerCase())
  );

  if (!canAccessRoom) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center px-4">
        <div className="text-sm text-slate-400 font-medium">
          {isLoading
            ? 'Validating session...'
            : !hasActiveSession
            ? 'Redirecting to room entry...'
            : 'Redirecting to 18+ age confirmation...'}
        </div>
      </div>
    );
  }

  return (
    <div className="relative w-full overflow-x-clip flex flex-col gap-4 py-4">
      <SEOHead
        title={`${activeRoom.name[language] || activeRoom.name.en} – ChatLustora`}
        description={`Real-time adult public group chat and live conversations in ${activeRoom.name[language] || activeRoom.name.en} on ChatLustora.`}
        canonicalPath="/chat"
        noindex={true}
      />

      {/* Ad 1 — Header Horizontal Ad (Immediately below header, equal 16px vertical spacing) */}
      <div className="w-full max-w-7xl mx-auto px-0 sm:px-4 lg:px-6 shrink-0 flex justify-center">
        <AdPlacementBox
          slotId="public-chatroom-top"
          position="top"
          className="!my-0"
        />
      </div>

      {/* Main Responsive Workspace containing Full-Width Central Chatroom Container (no empty side rails without verified vertical units) */}
      <div className="w-full max-w-7xl mx-auto px-2 sm:px-4 lg:px-6 grid grid-cols-1 grid-rows-[minmax(0,1fr)] h-[clamp(520px,calc(100svh-11.125rem),780px)] md:h-[clamp(600px,calc(100svh-13.625rem),980px)] overflow-hidden">
        {/* Central Chatroom Container */}
        <div
          ref={chatroomContainerRef}
          data-testid="central-chatroom-container"
          className="h-full w-full flex flex-col overflow-hidden border border-slate-800 rounded-2xl bg-[#090d18] relative shadow-2xl min-w-0 min-h-0 ring-1 ring-slate-800/50"
        >
          <div className="p-3 border-b border-slate-800 bg-[#0c1324] flex items-center justify-between gap-3 shrink-0">
            {/* ... tab buttons ... */}
            <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1 overflow-x-auto no-scrollbar">
          <button
            onClick={() => navigate('/rooms')}
            className="p-2 text-slate-400 hover:text-white hover:bg-slate-800/80 rounded-xl transition-colors cursor-pointer shrink-0"
            title="Browse room directory"
          >
            <Compass className="w-5 h-5 text-cyan-400" />
          </button>

          {/* Public Room Tab */}
          <button
            type="button"
            data-testid="public-room-tab"
            onClick={() => setActiveMainTab('room')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer shrink-0 ${
              activeMainTab === 'room'
                ? 'bg-[#080d19] border-cyan-500/80 text-white shadow-sm ring-1 ring-cyan-500/30'
                : 'bg-[#080d19]/60 border-slate-800/90 text-slate-400 hover:text-white hover:border-slate-700'
            }`}
          >
            <Hash className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span className="truncate">{activeRoom.name[language]}</span>
            {activeRoom.is18Plus && (
              <span className="text-[9px] bg-rose-950/80 text-rose-300 border border-rose-800 px-1 py-0.2 rounded shrink-0">
                18+
              </span>
            )}
          </button>

          {/* Maximized Private Conversation Tabs */}
          {maximizedWindows.map((win) => {
            const isTabActive = activeMainTab === win.conversationId;
            return (
              <div
                key={win.conversationId}
                data-testid={`maximized-private-tab-${win.conversationId}`}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all shrink-0 ${
                  isTabActive
                    ? 'bg-violet-950/60 border-violet-500 text-white shadow-sm ring-1 ring-violet-500/30'
                    : 'bg-[#080d19] border-slate-800/90 text-slate-400 hover:text-white hover:border-slate-700'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveMainTab(win.conversationId)}
                  className="flex items-center gap-1.5 min-w-0 cursor-pointer"
                >
                  <AvatarView avatar={win.partnerAvatar} nickname={win.partnerNickname} className="w-5 h-5 rounded-full text-xs shrink-0" />
                  <span className="truncate max-w-[100px] sm:max-w-[140px]">{win.partnerNickname}</span>
                  {win.unreadCount > 0 && (
                    <span className="w-4 h-4 rounded-full bg-rose-600 text-white text-[9px] font-bold flex items-center justify-center shrink-0">
                      {win.unreadCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  data-testid={`minimize-private-tab-${win.conversationId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    minimizeChat(win.conversationId);
                    setActiveMainTab('room');
                  }}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-white shrink-0 cursor-pointer"
                  title="Restore to compact floating window"
                >
                  <Minimize2 className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  data-testid={`close-private-tab-${win.conversationId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeChat(win.conversationId);
                    setActiveMainTab('room');
                  }}
                  className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 shrink-0 cursor-pointer"
                  title="Close tab"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Right: Network indicator & Action Controls */}
        <div className="flex items-center gap-2 shrink-0">
          {/* Connection status badge */}
          <div
            className={`hidden md:flex items-center gap-1.5 text-xs font-mono px-2.5 py-1 rounded-lg border ${
              connectionStatus === 'connected'
                ? 'border-emerald-800/60 bg-emerald-950/20 text-emerald-300'
                : connectionStatus === 'connecting'
                ? 'border-cyan-800/60 bg-cyan-950/20 text-cyan-300'
                : connectionStatus === 'reconnecting'
                ? 'border-amber-800/60 bg-amber-950/20 text-amber-300'
                : 'border-rose-800/60 bg-rose-950/20 text-rose-300'
            }`}
          >
            {connectionStatus === 'connected' ? (
              <>
                <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                <span>Connected</span>
              </>
            ) : connectionStatus === 'connecting' ? (
              <>
                <Wifi className="w-3.5 h-3.5 text-cyan-400 animate-pulse" />
                <span>Connecting...</span>
              </>
            ) : connectionStatus === 'reconnecting' ? (
              <>
                <WifiOff className="w-3.5 h-3.5 text-amber-400 animate-pulse" />
                <span>Reconnecting...</span>
              </>
            ) : (
              <>
                <WifiOff className="w-3.5 h-3.5 text-rose-400" />
                <span>Disconnected</span>
              </>
            )}
          </div>

          {/* Toggle Sidebar Button */}
          <button
            onClick={() => setShowMobileSidebar(!showMobileSidebar)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-800 bg-[#101729] hover:bg-slate-800 text-slate-300 hover:text-white text-xs transition-colors cursor-pointer"
          >
            <Users className="w-3.5 h-3.5 text-cyan-400" />
            <span className="font-semibold">
              {onlineMembers.length} <span className="hidden sm:inline">Online</span>
            </span>
          </button>

          <button
            onClick={() => setReportModalOpen(true)}
            className="p-2 text-rose-400 hover:text-rose-300 hover:bg-rose-950/40 rounded-xl border border-rose-900/60 bg-rose-950/20 transition-colors cursor-pointer"
            title="Report channel or abuse"
          >
            <AlertTriangle className="w-4 h-4" />
          </button>

          <button
            onClick={handleLeaveRoom}
            className="p-2 text-slate-400 hover:text-white hover:bg-slate-800/80 rounded-xl border border-slate-800 bg-[#101729] transition-colors cursor-pointer"
            title="Leave room"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main Container */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {activeMaximizedWindow ? (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative z-0" data-testid="maximized-private-pane">
            <PrivateChatPane
              conversationId={activeMaximizedWindow.conversationId}
              partner={{
                id: activeMaximizedWindow.partnerId,
                nickname: activeMaximizedWindow.partnerNickname,
                avatar: activeMaximizedWindow.partnerAvatar,
                gender: activeMaximizedWindow.partnerGender,
                isGuest: activeMaximizedWindow.partnerIsGuest,
              }}
              currentUser={{
                id: user.id,
                nickname: user.nickname,
                avatar: user.avatar,
                isGuest: user.isGuest,
                callerTune: user.callerTune,
                ringtone: user.ringtone,
              }}
              onClose={() => {
                minimizeChat(activeMaximizedWindow.conversationId);
                setActiveMainTab('room');
              }}
              language={language}
            />
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col justify-between overflow-hidden relative z-0">
            {/* Placement — Status-strip above advertisement */}
            <div
              aria-label="Sponsored advertisement"
              className="px-0 sm:px-3 py-1 bg-[#0a0f1d] border-b border-slate-800/80 shrink-0 flex justify-center overflow-hidden"
            >
              <AdPlacementBox
                slotId="public-chatroom-status-above"
                position="sidebar-horizontal"
                className="px-0 shrink-0"
              />
            </div>

            {/* Safety & Retention Notification Strip */}
            <div className="px-4 py-2 bg-[#0c1324] border-b border-slate-800 text-[11px] text-slate-400 font-mono flex items-center justify-between shrink-0">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span className="truncate">
                  Live Chatroom Active · Click any user to start Private Chat · Zero-Harassment Rules
                </span>
              </div>
              <span className="text-slate-500 hidden md:inline shrink-0">Asia/Dhaka</span>
            </div>

            {/* Load Older Messages Banner */}
            {hasMoreHistory && (
              <div className="p-2 text-center border-b border-slate-800/50 bg-[#090e1a]/90 shrink-0">
                <button
                  onClick={handleLoadOlder}
                  disabled={loadingHistory}
                  className="text-xs text-cyan-400 hover:text-cyan-300 hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 font-medium"
                >
                  <ArrowUp className="w-3 h-3" />
                  <span>{loadingHistory ? 'Fetching earlier messages...' : 'Load older messages'}</span>
                </button>
              </div>
            )}

            {/* History Retrieval Error Notice */}
            {historyError && (
              <div className="px-4 py-2 bg-rose-950/30 border-b border-rose-900/50 text-xs text-rose-300 flex items-center justify-between gap-2 shrink-0">
                <span className="truncate">{historyError}</span>
                <button
                  type="button"
                  onClick={async () => {
                    const capturedRoomId = activeRoom.id;
                    const reqSeq = ++historyReqSeqRef.current;
                    setLoadingHistory(true);
                    setHistoryError(null);
                    try {
                      const res = await messagingService.fetchRoomHistory(capturedRoomId, 50);
                      if (activeRoomIdRef.current !== capturedRoomId || historyReqSeqRef.current !== reqSeq) return;
                      if (res.success) {
                        if (res.messages.length > 0) {
                          setMessages((prev) => reconcileRoomMessages({
                            prevMessages: prev,
                            incomingMessages: res.messages,
                            capturedRoomId,
                            activeRoomId: activeRoomIdRef.current,
                            mode: 'history_initial',
                          }) ?? prev);
                          setHasMoreHistory(res.messages.length >= 50);
                        } else {
                          setHasMoreHistory(false);
                        }
                      } else {
                        setHistoryError(res.error || 'Could not load room message history');
                      }
                    } finally {
                      if (activeRoomIdRef.current === capturedRoomId && historyReqSeqRef.current === reqSeq) {
                        setLoadingHistory(false);
                      }
                    }
                  }}
                  className="text-cyan-300 hover:text-white underline shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Main Chatroom Messages Stream with Alternating Subtle Row Backgrounds */}
            <div
              ref={messagesContainerRef}
              onScroll={handleScrollMessages}
              className="flex-1 min-h-0 overflow-y-auto px-2 py-3 sm:p-4 space-y-1.5"
            >
              {(() => {
                let nonSystemSeen = 0;
                let splitIndex = messages.length;
                for (let i = 0; i < messages.length; i++) {
                  if (!messages[i].isSystem) {
                    nonSystemSeen += 1;
                    if (nonSystemSeen === 5) {
                      splitIndex = i + 1;
                      break;
                    }
                  }
                }

                const preInlineMessages = messages.slice(0, splitIndex);
                const postInlineMessages = messages.slice(splitIndex);

                const renderChatMessageRow = (msg: ExtendedChatMessage, idx: number) => {
                  const isMe = msg.senderId === user.id;
                  const isMentioned =
                    user.nickname &&
                    msg.content?.toLowerCase().includes(`@${user.nickname.toLowerCase()}`);

                  // System message notice
                  if (msg.isSystem) {
                    return (
                      <div
                        key={msg.id || `sys-${idx}`}
                        className="p-3 my-2 rounded-xl bg-[#111728]/90 border border-slate-800 text-xs text-slate-300 flex items-start gap-2.5 max-w-xl mx-auto shadow-sm"
                      >
                        <AvatarView avatar={msg.senderAvatar} nickname={msg.senderNickname} className="w-6 h-6 text-xs shrink-0" />
                        <div className="flex-1 min-w-0">
                          <div className="font-semibold text-cyan-300 text-[11px] mb-0.5">
                            {msg.senderNickname}
                          </div>
                          <p className="leading-relaxed break-words">{msg.content}</p>
                        </div>
                        <span className="text-[10px] text-slate-500 font-mono shrink-0">
                          {formatDhakaTime(msg.timestamp, language)}
                        </span>
                      </div>
                    );
                  }

                  const senderMember = onlineMembers.find((m) => m.id === msg.senderId);
                  const senderGender = senderMember?.gender ?? (isMe ? user.gender : undefined);
                  const senderIsGuest = senderMember?.isGuest ?? (isMe ? user.isGuest : undefined);
                  const isPlaceholderAvatar = (av?: string) => !av || av === '👤' || av === '⚡' || av === '🛡️';
                  const liveSenderAvatar = isMe
                    ? user.avatar || msg.senderAvatar
                    : senderMember?.avatar && !isPlaceholderAvatar(senderMember.avatar)
                    ? senderMember.avatar
                    : !isPlaceholderAvatar(msg.senderAvatar)
                    ? msg.senderAvatar
                    : senderMember?.avatar || msg.senderAvatar;
                  const liveSenderNickname = isMe
                    ? user.nickname || msg.senderNickname
                    : senderMember?.nickname || msg.senderNickname;

                  // Normal message row with alternating subtle background
                  return (
                    <div
                      key={msg.id || `msg-${idx}`}
                      className={`group flex items-start gap-2.5 p-2 sm:px-3 sm:py-2.5 rounded-xl transition-colors ${
                        idx % 2 === 0 ? 'bg-[#0d1424]/40' : 'bg-transparent'
                      } hover:bg-slate-800/30 ${
                        isMentioned ? 'bg-amber-950/25 border border-amber-800/40 shadow-sm' : ''
                      }`}
                    >
                      {/* Clickable Participant Avatar */}
                      <button
                        type="button"
                        onClick={(e) =>
                          handleUserClick(e, {
                            id: msg.senderId,
                            nickname: liveSenderNickname,
                            avatar: liveSenderAvatar,
                            gender: senderGender,
                            isGuest: senderIsGuest,
                          })
                        }
                        className="w-8 h-8 rounded-xl bg-slate-800 border border-slate-700/80 flex items-center justify-center text-sm shrink-0 select-none hover:scale-105 hover:border-cyan-500 transition-all cursor-pointer shadow-sm overflow-hidden"
                        title="Click user options"
                      >
                        <AvatarView avatar={liveSenderAvatar} nickname={liveSenderNickname} className="w-full h-full rounded-xl text-xs" />
                      </button>

                      {/* Message Details */}
                      <div className="flex-1 min-w-0">
                        {/* Name, Gender, Timestamp Bar */}
                        <div className="flex items-center justify-between gap-2 mb-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                            {/* Clickable Nickname */}
                            <button
                              type="button"
                              onClick={(e) =>
                                handleUserClick(e, {
                                  id: msg.senderId,
                                  nickname: liveSenderNickname,
                                  avatar: liveSenderAvatar,
                                  gender: senderGender,
                                  isGuest: senderIsGuest,
                                })
                              }
                              className={`font-bold text-xs truncate hover:underline cursor-pointer text-left ${getGenderColor(
                                senderGender
                              )}`}
                            >
                              {liveSenderNickname}
                            </button>

                            {/* Gender sign */}
                            <GenderBadge gender={senderGender} />

                            {isMe && (
                              <span className="text-[9px] font-mono px-1 py-0.2 rounded bg-violet-950 text-violet-300 border border-violet-800">
                                You
                              </span>
                            )}
                          </div>

                          {/* Light gray formatted timestamp */}
                          <span className="text-[10px] text-slate-500 font-mono shrink-0 select-none">
                            [{formatDhakaTime(msg.timestamp, language)}]
                          </span>
                        </div>

                        {/* Content with mention parsing */}
                        {msg.content && (
                          <div className="text-xs text-slate-200 leading-relaxed break-words whitespace-pre-wrap">
                            {renderMessageContent(msg.content)}
                          </div>
                        )}

                        {/* Attached Media (GIF / Image / Audio) */}
                        {msg.mediaUrl && (
                          <div className="mt-2 rounded-xl overflow-hidden border border-slate-700/60 max-w-xs shadow-md">
                            <SecureMediaRenderer
                              mediaUrl={msg.mediaUrl}
                              mediaType={msg.mediaType}
                              alt="Shared media"
                              className="w-full max-h-48 object-cover"
                              isGuest={user.isGuest}
                              userId={user.id}
                            />
                          </div>
                        )}

                        {/* Safe link preview card */}
                        {msg.linkPreview && <LinkPreviewCard preview={msg.linkPreview} />}

                        {/* Delivery status or failure retry */}
                        {isMe && (
                          <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px]">
                            {msg.status === 'sending' && (
                              <span className="text-violet-300 font-mono">Sending...</span>
                            )}
                            {msg.status === 'failed' && (
                              <div className="flex items-center gap-1 text-rose-300">
                                <span>{msg.errorReason || 'Failed'}</span>
                                <button
                                  onClick={() => handleRetry(msg)}
                                  className="underline hover:text-white flex items-center gap-0.5 ml-1 cursor-pointer"
                                >
                                  <RotateCcw className="w-2.5 h-2.5" />
                                  <span>Retry</span>
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                };

                return (
                  <>
                    {preInlineMessages.map((msg, idx) => renderChatMessageRow(msg, idx))}
                    <div
                      key="public-chatroom-message-inline-container"
                      data-testid="public-chatroom-message-inline-container"
                      aria-label="Sponsored advertisement"
                      className="my-2 -mx-2 sm:mx-0 py-1.5 px-0 sm:rounded-xl border-y sm:border border-slate-800/70 bg-[#080d19]/90 flex flex-col items-center gap-1 select-none overflow-hidden"
                    >
                      <span className="text-[9px] uppercase tracking-widest text-slate-500 font-mono leading-none">
                        Sponsored
                      </span>
                      <AdPlacementBox
                        slotId="public-chatroom-message-inline"
                        position="sidebar-horizontal"
                        className="px-0 shrink-0"
                      />
                    </div>
                    {postInlineMessages.map((msg, idx) =>
                      renderChatMessageRow(msg, splitIndex + idx)
                    )}
                    {broadcastAnnouncements
                      .filter((ann) => ann.roomId === activeRoom.id)
                      .map((ann) => (
                        <div
                          key={ann.id}
                          data-testid="room-broadcast-announcement"
                          className="p-3 my-2 rounded-xl bg-[#111728]/90 border border-emerald-800/50 text-xs text-slate-200 flex items-center justify-between gap-2.5 max-w-xl mx-auto shadow-sm"
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            <AvatarView
                              avatar={ann.broadcasterAvatar}
                              nickname="ChatLustora Live"
                              fallback="📡"
                              className="w-7 h-7 rounded-lg text-sm shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 mb-0.5">
                                <span className="font-semibold text-emerald-300 text-[11px]">
                                  ChatLustora Live
                                </span>
                                <span className="text-[10px] text-slate-500 font-mono">
                                  {formatDhakaTime(ann.timestamp, language)}
                                </span>
                              </div>
                              <p className="leading-relaxed break-words text-slate-200">{ann.content}</p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleWatchLiveFromAnnouncement(ann.broadcastId)}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold shrink-0 cursor-pointer transition-colors shadow-sm"
                          >
                            Watch Live
                          </button>
                        </div>
                      ))}
                  </>
                );
              })()}
              <div ref={messagesEndRef} />
            </div>

            {/* Typing indicator */}
            <TypingIndicator typers={typers} />

            {/* Attached Media Staging & Upload Progress Preview */}
            <ComposerAttachmentPreview
              attachment={attachment}
              onCancel={cancelUpload}
              onRetry={retryUpload}
              onRemove={removeAttachment}
            />

            {/* Composer Dock */}
            <div className="p-3 border-t border-slate-800 bg-[#0c1222] space-y-2 shrink-0 relative">

              <input
                ref={imageInputRef}
                type="file"
                accept={IMAGE_ACCEPT_ATTRIBUTE}
                className="hidden"
                data-testid="public-image-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) {
                    selectFile(file, 'image');
                  }
                }}
              />
              <input
                ref={attachmentInputRef}
                type="file"
                accept={ATTACHMENT_ACCEPT_ATTRIBUTE}
                className="hidden"
                data-testid="public-attachment-input"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) {
                    selectFile(file, 'attachment');
                  }
                }}
              />

              {/* Mention Autocomplete Dropdown */}
              {mentionQuery !== null && (
                <MentionAutocomplete
                  query={mentionQuery}
                  members={onlineMembers.filter((m) => m.id !== user.id)}
                  onSelect={handleSelectMention}
                  onClose={() => setMentionQuery(null)}
                  selectedIndex={mentionSelectedIndex}
                />
              )}

              {/* Emoji, Image & GIF Popovers */}
              {showEmojiPicker && (
                <EmojiPicker
                  onSelectEmoji={(emoji) => {
                    setInputText((prev) => prev + emoji);
                    setShowEmojiPicker(false);
                  }}
                  onClose={() => setShowEmojiPicker(false)}
                />
              )}
              {showImageMenu && (
                <div
                  data-testid="public-image-menu"
                  className="absolute bottom-full left-3 mb-2 w-64 rounded-xl border border-slate-700/80 bg-[#0e1526] shadow-2xl p-1.5 z-40"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShowImageMenu(false);
                      imageInputRef.current?.click();
                    }}
                    className="w-full flex items-start gap-2.5 p-2.5 rounded-lg hover:bg-slate-800/80 text-left transition-colors cursor-pointer"
                  >
                    <Upload className="w-4 h-4 text-cyan-400 mt-0.5 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white">Upload Image</div>
                      <div className="text-[10px] text-slate-400">{SUPPORTED_IMAGE_FORMATS_TEXT}</div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowImageMenu(false);
                      setShowGifPicker(true);
                    }}
                    className="w-full flex items-start gap-2.5 p-2.5 rounded-lg hover:bg-slate-800/80 text-left transition-colors cursor-pointer"
                  >
                    <ImageIcon className="w-4 h-4 text-fuchsia-400 mt-0.5 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white">Pick Animated GIF</div>
                      <div className="text-[10px] text-slate-400">Search curated GIF library</div>
                    </div>
                  </button>
                </div>
              )}
              {showGifPicker && (
                <GifPicker
                  onSelectGif={(gif) => {
                    selectGif(gif);
                    setShowGifPicker(false);
                  }}
                  onClose={() => setShowGifPicker(false)}
                />
              )}

              <form onSubmit={handleSendMessage} className="flex items-center gap-2">
                <div className="flex items-center gap-1 shrink-0">
                  {/* 1. Emoji */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowEmojiPicker(!showEmojiPicker);
                      setShowImageMenu(false);
                      setShowGifPicker(false);
                    }}
                    className={`p-2 rounded-xl border transition-colors cursor-pointer ${
                      showEmojiPicker
                        ? 'bg-violet-600 text-white border-violet-500'
                        : 'border-slate-800 bg-[#101729] text-slate-400 hover:text-white'
                    }`}
                    title="Emoji picker"
                    aria-label="Emoji picker"
                  >
                    <Smile className="w-4 h-4" />
                  </button>

                  {/* 2. Image (Upload Image or Pick GIF) */}
                  <button
                    type="button"
                    disabled={isAttachmentBusy}
                    onClick={() => {
                      if (showGifPicker) {
                        setShowGifPicker(false);
                      } else {
                        setShowImageMenu(!showImageMenu);
                      }
                      setShowEmojiPicker(false);
                    }}
                    className={`p-2 rounded-xl border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      showImageMenu || showGifPicker
                        ? 'bg-fuchsia-600 text-white border-fuchsia-500'
                        : 'border-slate-800 bg-[#101729] text-slate-400 hover:text-white'
                    }`}
                    title={`Image (${SUPPORTED_IMAGE_FORMATS_TEXT}) or GIF`}
                    aria-label="Image or GIF attachment"
                  >
                    <ImageIcon className="w-4 h-4" />
                  </button>

                  {/* 3. Unified Attachment Picker (Images, Video, Audio, Documents) */}
                  <button
                    type="button"
                    onClick={() => {
                      setShowEmojiPicker(false);
                      setShowImageMenu(false);
                      setShowGifPicker(false);
                      attachmentInputRef.current?.click();
                    }}
                    className="p-2 rounded-xl border border-slate-800 bg-[#101729] text-slate-400 hover:text-cyan-300 transition-colors cursor-pointer"
                    title={`Attach file (${SUPPORTED_ALL_FORMATS_TEXT})`}
                    aria-label="Attach file"
                  >
                    <Paperclip className="w-4 h-4" />
                  </button>
                </div>

                {/* 4. Message Input */}
                <div className="flex-1 min-w-0 relative">
                  <input
                    ref={inputRef}
                    type="text"
                    value={inputText}
                    onChange={handleInputChange}
                    onKeyDown={handleInputKeyDown}
                    maxLength={2000}
                    placeholder={`Type message or @ to mention participant...`}
                    className="w-full bg-[#101729] border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500"
                  />
                  {inputText.length > 50 && (
                    <span className="absolute right-3 top-2.5 text-[10px] text-slate-500 font-mono">
                      {inputText.length}/2000
                    </span>
                  )}
                </div>

                {/* 5. Send */}
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  disabled={!canSendMessage(inputText.trim())}
                  className="shrink-0 rounded-xl"
                >
                  <Send className="w-4 h-4 mr-1.5" />
                  <span>Send</span>
                </Button>
              </form>
            </div>
          </div>
        )}

        {/* Right Sidebar Column: Users | Private Chats | Rooms + External Ad below */}
        <div
          data-testid="public-chat-sidebar"
          className={`${
            showMobileSidebar ? 'translate-x-0' : 'translate-x-full lg:translate-x-0'
          } absolute inset-y-0 right-0 z-30 lg:static lg:inset-auto lg:z-auto max-w-full w-80 sm:w-84 lg:w-[340px] xl:w-[344px] border-l border-slate-800 bg-[#090d18] flex flex-col justify-between shrink-0 transition-transform duration-200 ease-in-out p-2 gap-2`}
        >
          {/* Complete Users/Participants Panel - 100% Ad-Free Internally with its own border */}
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#0c1220]">
            <div className="p-2.5 border-b border-slate-800 bg-[#090d18] flex items-center justify-between gap-1">
              <div className="flex items-center gap-1 bg-[#101729] p-0.5 rounded-xl border border-slate-800 flex-1 min-w-0 overflow-x-auto">
                <button
                  onClick={() => setSidebarTab('users')}
                  className={`px-2 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer shrink-0 ${
                    sidebarTab === 'users'
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Users ({onlineMembers.length})
                </button>
                <button
                  onClick={() => setSidebarTab('private')}
                  className={`px-2 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer relative shrink-0 ${
                    sidebarTab === 'private'
                      ? 'bg-violet-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <span>Private</span>
                  {directConversations.some((c) => c.unreadCount > 0) && (
                    <span className="w-2 h-2 rounded-full bg-rose-500 inline-block ml-1" />
                  )}
                </button>
                <button
                  onClick={() => setSidebarTab('rooms')}
                  className={`px-2 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer shrink-0 ${
                    sidebarTab === 'rooms'
                      ? 'bg-cyan-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Rooms
                </button>
                <button
                  onClick={() => setSidebarTab('broadcast')}
                  className={`px-2 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer relative shrink-0 flex items-center gap-1 ${
                    sidebarTab === 'broadcast'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <span>Broadcast</span>
                  {roomBroadcasts.length > 0 && (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  )}
                </button>
              </div>

              {/* Close sidebar on mobile */}
              <button
                type="button"
                aria-label="Close participants sidebar"
                onClick={() => setShowMobileSidebar(false)}
                className="lg:hidden p-1.5 text-slate-400 hover:text-white cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* TAB CONTENT 1: ONLINE USERS */}
            {sidebarTab === 'users' && (
              <div className="flex-1 min-h-0 flex flex-col p-3 overflow-hidden">
                {/* Search user filter */}
                <div className="relative mb-2 shrink-0">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
                  <input
                    type="text"
                    value={userSearchQuery}
                    onChange={(e) => setUserSearchQuery(e.target.value)}
                    placeholder="Search online users..."
                    className="w-full bg-[#101729] border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                  />
                  {userSearchQuery && (
                    <button
                      onClick={() => setUserSearchQuery('')}
                      className="absolute right-2 top-2 text-slate-400 hover:text-white"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>

                {/* Users List */}
                <div className="flex-1 overflow-y-auto overscroll-contain space-y-1.5 pr-0.5">
                  {/* Current user card */}
                  <div
                    onClick={(e) => handleUserClick(e, user)}
                    className="p-2.5 rounded-xl bg-violet-950/30 border border-violet-900/50 shadow-sm cursor-pointer hover:border-violet-600 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-1.5 mb-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <AvatarView avatar={user?.avatar} nickname={user?.nickname} className="w-6 h-6 text-xs shrink-0" />
                        <span className={`font-bold truncate text-xs ${getGenderColor(user?.gender)}`}>
                          {user?.nickname || 'You'}
                        </span>
                        {isMyBroadcastActive && (
                          <span
                            onClick={(e) => {
                              e.stopPropagation();
                              const myB = roomBroadcasts.find((b) => b.broadcasterId === user.id && b.status === 'live');
                              if (myB) openBroadcastViewer(myB);
                            }}
                            className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-950/80 border border-emerald-500/60 text-emerald-400 text-[10px] font-bold hover:bg-emerald-900/80 transition-colors shadow-sm cursor-pointer shrink-0"
                            title="Your active broadcast"
                          >
                            <Camera className="w-3 h-3 text-emerald-400 animate-pulse" />
                            <span>LIVE</span>
                          </span>
                        )}
                      </div>
                      <GenderBadge gender={user?.gender} />
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-violet-300 pt-1 border-t border-violet-900/30 font-mono">
                      <span className="flex items-center gap-1.5">
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            user?.onlineVisibility === 'stealth_invisible'
                              ? 'bg-slate-400'
                              : 'bg-emerald-400 animate-pulse'
                          }`}
                        />
                        <span>You ({user?.isGuest ? 'Guest' : 'Member'})</span>
                      </span>
                      <span className="text-violet-400 uppercase tracking-wider text-[9px]">
                        {user?.onlineVisibility === 'stealth_invisible' ? 'Stealth' : 'Online'}
                      </span>
                    </div>
                  </div>

                  {/* Active room members */}
                  {filteredMembers
                    .filter((m) => m.id !== user.id)
                    .map((member) => {
                      const memberBroadcast = roomBroadcasts.find(
                        (b) => b.broadcasterId === member.id && b.status === 'live'
                      );
                      return (
                        <div
                          key={member.id}
                          onClick={(e) => handleUserClick(e, member)}
                          className="p-2.5 rounded-xl bg-[#101729] hover:bg-[#151f38] border border-slate-800/80 hover:border-cyan-500/50 transition-all cursor-pointer group shadow-sm"
                        >
                          <div className="flex items-center justify-between gap-1.5 mb-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <AvatarView avatar={member.avatar} nickname={member.nickname} className="w-6 h-6 text-xs shrink-0 group-hover:scale-110 transition-transform" />
                              <span
                                className={`font-semibold truncate text-xs group-hover:underline ${getGenderColor(
                                  member.gender
                                )}`}
                              >
                                {member.nickname}
                              </span>
                              {memberBroadcast && (
                                <span
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openBroadcastViewer(memberBroadcast);
                                  }}
                                  className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-emerald-950/80 border border-emerald-500/60 text-emerald-400 text-[10px] font-bold hover:bg-emerald-900/80 transition-colors shadow-sm cursor-pointer shrink-0"
                                  title="Watch Live Stream"
                                >
                                  <Camera className="w-3 h-3 text-emerald-400 animate-pulse" />
                                  <span>View</span>
                                </span>
                              )}
                            </div>
                            <GenderBadge gender={member.gender} />
                          </div>
                          <div className="flex items-center justify-between text-[10px] text-slate-400 pt-1 border-t border-slate-800/60 font-mono">
                            <span className="flex items-center gap-1.5">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                              <span>{member.isGuest ? 'Guest Session' : 'Member'}</span>
                            </span>
                            <span className="text-cyan-400 opacity-0 group-hover:opacity-100 transition-opacity">
                              Options →
                            </span>
                          </div>
                        </div>
                      );
                    })}

                  {/* Empty state when no other members are in this room */}
                  {filteredMembers.filter((m) => m.id !== user.id).length === 0 && (
                    <div className="py-6 px-3 text-center text-slate-500 text-xs">
                      <Users className="w-6 h-6 mx-auto mb-1.5 opacity-40 text-slate-400" />
                      <p className="font-medium text-slate-400">
                        {userSearchQuery ? 'No matching members found' : 'No other users in this room yet'}
                      </p>
                      <p className="text-[11px] text-slate-500 mt-1">
                        {userSearchQuery ? 'Try another search term' : 'Invite friends or chat as others join!'}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB CONTENT 2: PRIVATE CONVERSATIONS */}
            {sidebarTab === 'private' && (
              <div className="flex-1 min-h-0 flex flex-col p-3 overflow-hidden">
                <div className="flex-1 overflow-y-auto overscroll-contain space-y-1.5">
                  {directConversations.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-400">
                      <MessageSquare className="w-8 h-8 text-slate-600 mx-auto mb-2" />
                      <p>No active private chats.</p>
                      <p className="text-[10px] text-slate-500 mt-1">
                        Click on any online user to start a conversation.
                      </p>
                    </div>
                  ) : (
                    directConversations.map((conv) => {
                      const onlinePartner = onlineMembers.find((m) => m.id === conv.partnerId);
                      const livePartnerAvatar =
                        onlinePartner?.avatar && onlinePartner.avatar !== '👤' && onlinePartner.avatar !== '⚡'
                          ? onlinePartner.avatar
                          : conv.partnerAvatar;
                      const livePartnerNickname = onlinePartner?.nickname || conv.partnerNickname;
                      return (
                        <div
                          key={conv.id}
                          onClick={() =>
                            handleOpenPrivateChat({
                              id: conv.partnerId,
                              nickname: livePartnerNickname,
                              avatar: livePartnerAvatar,
                              gender: onlinePartner?.gender ?? conv.partnerGender,
                              isGuest: onlinePartner?.isGuest,
                            })
                          }
                          className="p-2.5 rounded-xl border transition-all cursor-pointer bg-[#101729] hover:bg-[#141d33] border-slate-800/80 hover:border-violet-500/40"
                        >
                          <div className="flex items-center justify-between gap-1.5 mb-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <AvatarView avatar={livePartnerAvatar} nickname={livePartnerNickname} className="w-6 h-6 text-xs shrink-0" />
                              <span className="font-semibold text-xs text-white truncate">
                                {livePartnerNickname}
                              </span>
                            </div>
                            {conv.unreadCount > 0 && (
                              <span className="bg-rose-500 text-white font-bold text-[9px] px-1.5 py-0.2 rounded-full">
                                {conv.unreadCount}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate mb-1">
                            {conv.lastMessage}
                          </div>
                          <div className="text-[9px] text-slate-500 font-mono text-right">
                            {formatDhakaTime(conv.timestamp, language)}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* TAB CONTENT 3: ROOMS DIRECTORY */}
            {sidebarTab === 'rooms' && (
              <div className="flex-1 min-h-0 flex flex-col p-3 overflow-hidden">
                <div className="flex-1 overflow-y-auto overscroll-contain space-y-1.5">
                  {ROOMS_CONFIG.map((r) => {
                    const isCurrent = r.slug === activeRoom.slug;
                    return (
                      <button
                        key={r.id}
                        onClick={() => {
                          navigate('/chat', { roomId: r.slug });
                          setShowMobileSidebar(false);
                        }}
                        className={`w-full p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                          isCurrent
                            ? 'bg-cyan-950/40 border-cyan-500 text-white shadow-sm'
                            : 'bg-[#101729] hover:bg-[#141d33] border-slate-800 text-slate-300 hover:text-white'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="font-bold text-xs truncate">{r.name[language]}</span>
                          {r.is18Plus && (
                            <span className="text-[9px] font-semibold text-rose-400 border border-rose-800/80 bg-rose-950/40 px-1 py-0.2 rounded shrink-0">
                              18+
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5 truncate">
                          {r.description[language]}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* TAB CONTENT 4: ROOM LIVE BROADCAST */}
            {sidebarTab === 'broadcast' && (
              <div className="flex-1 min-h-0 flex flex-col p-3 overflow-hidden">
                {/* Broadcast Availability Notice */}
                {!sfuConfigured && (
                  <div className="mb-3 p-2.5 rounded-xl bg-amber-950/40 border border-amber-800/60 text-amber-300 text-xs">
                    <div className="flex items-center gap-1.5 font-bold mb-1">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <span>Live Broadcast Unavailable</span>
                    </div>
                    <p className="text-[11px] text-amber-200/80 leading-relaxed">
                      Live video broadcasting is temporarily unavailable in this room.
                    </p>
                  </div>
                )}

                {broadcastActionMsg && (
                  <div className="mb-3 p-2 rounded-lg bg-rose-950/60 border border-rose-800/60 text-rose-300 text-xs flex items-start justify-between gap-2">
                    <span className="break-words">{broadcastActionMsg}</span>
                    <button onClick={() => setBroadcastActionMsg(null)} className="text-rose-400 hover:text-white ml-2 shrink-0">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {/* Broadcaster Action Bar */}
                <div className="mb-3 pb-3 border-b border-slate-800 shrink-0">
                  {/* Hidden file input for selecting local computer video */}
                  <input
                    type="file"
                    ref={videoFileInputRef}
                    onChange={handleVideoFileChange}
                    accept="video/mp4,video/webm"
                    className="hidden"
                    tabIndex={-1}
                    aria-hidden="true"
                  />
                  {user.isGuest ? (
                    <div className="p-2.5 rounded-xl bg-[#101729] border border-slate-800/80 text-[11px] text-slate-400">
                      <p className="font-semibold text-slate-300 mb-0.5">Guest Viewer Mode</p>
                      <p className="text-[10px] text-slate-500">
                        Guests can watch live room broadcasts. Sign in with a registered account to start your own live stream.
                      </p>
                    </div>
                  ) : isMyBroadcastActive ? (
                    <div className="flex items-center justify-between gap-2 p-2 rounded-xl bg-emerald-950/40 border border-emerald-800/60">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-bold text-white">
                          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                          <span>You are broadcasting live</span>
                        </div>
                        <span className="text-[10px] text-emerald-400 font-mono">Stream active in {activeRoom.name[language]}</span>
                      </div>
                      <button
                        onClick={handleEndMyBroadcast}
                        className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer transition-colors shrink-0"
                      >
                        End Broadcast
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="text-[11px] font-semibold text-slate-300">
                        Start Room Broadcast
                      </div>
                      <div className="grid grid-cols-1 gap-2">
                        {/* Option 1: Prerecorded Video (MP4 / WebM) */}
                        <button
                          type="button"
                          onClick={handleSelectLocalVideoClick}
                          disabled={isStartingBroadcast || !sfuConfigured}
                          className={`p-2.5 rounded-xl border text-left transition-all flex items-center justify-between gap-2 ${
                            !sfuConfigured
                              ? 'bg-[#101729]/60 border-slate-800 text-slate-500 cursor-not-allowed'
                              : 'bg-gradient-to-r from-violet-950/60 to-indigo-950/40 border-violet-800/70 hover:border-violet-500 text-slate-200 hover:text-white cursor-pointer shadow-sm hover:shadow-violet-900/20'
                          }`}
                          title={!sfuConfigured ? 'Live broadcasting is temporarily unavailable' : 'Select a prerecorded MP4 or WebM video to broadcast live'}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-8 h-8 rounded-lg bg-violet-900/50 border border-violet-700/60 flex items-center justify-center shrink-0">
                              <Film className="w-4 h-4 text-violet-300" />
                            </div>
                            <div className="min-w-0">
                              <span className="text-xs font-bold block truncate">Prerecorded Video</span>
                              <span className="text-[10px] text-violet-300/80 block leading-tight">
                                Stream an MP4 or WebM video
                              </span>
                            </div>
                          </div>
                          <span className="text-[10px] font-mono text-violet-400 shrink-0">Select</span>
                        </button>

                        {/* Option 2: Live Camera */}
                        <button
                          type="button"
                          onClick={handleStartCameraBroadcast}
                          disabled={isStartingBroadcast || !sfuConfigured}
                          className={`p-2.5 rounded-xl border text-left transition-all flex items-center justify-between gap-2 ${
                            !sfuConfigured
                              ? 'bg-[#101729]/60 border-slate-800 text-slate-500 cursor-not-allowed'
                              : 'bg-[#101729] hover:bg-[#141d33] border-slate-800 hover:border-emerald-600/70 text-slate-200 hover:text-white cursor-pointer shadow-sm'
                          }`}
                          title={!sfuConfigured ? 'Live broadcasting is temporarily unavailable' : 'Broadcast live camera and microphone'}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-8 h-8 rounded-lg bg-slate-800/80 border border-slate-700/60 flex items-center justify-center shrink-0">
                              <Camera className="w-4 h-4 text-emerald-400" />
                            </div>
                            <div className="min-w-0">
                              <span className="text-xs font-bold block truncate">Live Camera</span>
                              <span className="text-[10px] text-slate-400 block leading-tight">
                                Webcam & Microphone Stream
                              </span>
                            </div>
                          </div>
                          <span className="text-[10px] font-mono text-emerald-400 shrink-0">Live</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* List of Active Broadcasts */}
                <div className="flex-1 overflow-y-auto overscroll-contain space-y-2">
                  <div className="text-[10px] font-mono text-slate-400 uppercase tracking-wider mb-1">
                    Active Broadcasters ({roomBroadcasts.length})
                  </div>

                  {roomBroadcasts.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-400">
                      <Radio className="w-8 h-8 text-slate-600 mx-auto mb-2" />
                      <p className="font-medium text-slate-300">No active live broadcasts</p>
                      <p className="text-[10px] text-slate-500 mt-1">
                        Eligible members can start broadcasting video live to everyone in {activeRoom.name[language]}.
                      </p>
                    </div>
                  ) : (
                    roomBroadcasts.map((bcast) => {
                      const isMe = bcast.broadcasterId === user.id;
                      const viewerBadge = formatLiveViewerBadge(bcast);
                      return (
                        <div
                          key={bcast.id}
                          className="p-3 rounded-xl bg-[#101729] border border-slate-800/80 hover:border-violet-500/50 transition-all flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <AvatarView
                              avatar={bcast.broadcasterAvatar}
                              nickname={bcast.broadcasterNickname}
                              className="w-8 h-8 rounded-xl text-base shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-bold text-xs text-white truncate">{bcast.broadcasterNickname}</span>
                                <span className="text-[9px] font-bold px-1.5 py-0.2 rounded bg-rose-600 text-white shrink-0">
                                  {viewerBadge.badgeText}
                                </span>
                              </div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-slate-400 font-mono">
                                <span>Live Video</span>
                                {!viewerBadge.isAvailable && viewerBadge.watchingText && (
                                  <span>· {viewerBadge.watchingText}</span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="shrink-0">
                            {isMe ? (
                              <button
                                onClick={() => openBroadcastViewer(bcast)}
                                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold cursor-pointer transition-colors"
                              >
                                Preview
                              </button>
                            ) : (
                              <button
                                onClick={() => openBroadcastViewer(bcast)}
                                className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer transition-colors shadow-sm flex items-center gap-1"
                              >
                                <span>Watch Live</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* Bottom info strip */}
            <div className="p-3 border-t border-slate-800 bg-[#090d18] text-[10px] text-slate-400 font-mono flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                <span>Multi-Transport Realtime</span>
              </span>
              <span>ChatLustora Edge</span>
            </div>
          </div>

          {/* Ad 4 — External Participant-Side Ad (50px) - OUTSIDE and BELOW the participant panel's border */}
          <AdPlacementBox
            slotId="participant-box-horizontal"
            position="sidebar-horizontal"
            className="px-0 shrink-0"
          />
        </div>
      </div>

      {/* Mobile/Tablet Backdrop (Scoped to Central Chatroom Container) */}
      {showMobileSidebar && (
        <div
          data-testid="public-chat-sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setShowMobileSidebar(false)}
          className="absolute inset-0 bg-black/60 backdrop-blur-xs z-20 lg:hidden"
        />
      )}
    </div>
    </div>

      {/* Ad 5 — Bottom Horizontal Ad (Positioned clearly below the complete chatroom border) */}
      <div
        data-testid="public-chatroom-bottom-wrapper"
        className="w-full max-w-7xl mx-auto px-2 sm:px-4 lg:px-6 mt-2 sm:mt-3 mb-1 shrink-0 flex justify-center"
      >
        <AdPlacementBox
          slotId="public-chatroom-bottom"
          position="bottom"
          className="!my-0"
        />
      </div>

      {/* Explore Other Chatrooms Discovery Section */}
      {(() => {
        const exploreRooms = getExploreRoomsForSlug(activeRoom.slug);
        return (
          <section
            aria-labelledby="explore-chatrooms-heading"
            data-testid="explore-other-chatrooms-section"
            className="w-full max-w-7xl mx-auto px-2 sm:px-4 lg:px-6"
          >
            <div className="bg-[#0c1324] border border-slate-800 rounded-2xl p-4 sm:p-6 shadow-xl">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 pb-5 mb-5 border-b border-slate-800/80">
                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-cyan-400 mb-1">
                    {language === 'bn' ? 'অন্যান্য রুম' : 'Chat Rooms'}
                  </div>
                  <h3
                    id="explore-chatrooms-heading"
                    className="text-xl sm:text-2xl font-extrabold text-white tracking-tight text-balance"
                  >
                    {language === 'bn' ? 'অন্যান্য চ্যাটরুম ঘুরে দেখুন' : 'Explore Other Chatrooms'}
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-400 mt-1 max-w-2xl leading-relaxed">
                    {language === 'bn'
                      ? `আরও ${exploreRooms.length}টি সক্রিয় পাবলিক রুমে ভাষা, অঞ্চল বা বিষয় অনুযায়ী যোগ দিন — কোনো অতিরিক্ত নিবন্ধন ছাড়াই।`
                      : `Switch seamlessly across ${exploreRooms.length} other public rooms by region, language, or interest — no extra registration needed.`}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('/rooms')}
                  className="self-start sm:self-auto px-4 py-2 rounded-xl border border-slate-700 bg-[#101729] hover:bg-slate-800 hover:border-cyan-500/50 text-xs font-semibold text-slate-200 hover:text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
                >
                  <Compass className="w-3.5 h-3.5 text-cyan-400" />
                  <span>{language === 'bn' ? 'সব রুম দেখুন' : 'View All Rooms'}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>

              <div
                data-testid="explore-other-chatrooms-grid"
                className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
              >
                {exploreRooms.map((r) => {
                  const RoomIcon = r.modes.includes('video')
                    ? Video
                    : r.slug === 'roulette'
                    ? Shuffle
                    : r.slug === 'bdsm' || r.slug === 'roleplay'
                    ? Lock
                    : r.category === 'international'
                    ? Globe2
                    : r.category === 'social' || r.slug === 'couples'
                    ? Users
                    : MessageSquare;

                  const modeText = r.modes.includes('video')
                    ? language === 'bn'
                      ? 'ভিডিও ও টেক্সট'
                      : 'Video & Text'
                    : language === 'bn'
                    ? 'লাইভ টেক্সট'
                    : 'Live Text';

                  return (
                    <button
                      key={r.id}
                      type="button"
                      data-testid={`explore-room-card-${r.slug.replace(/\//g, '-')}`}
                      onClick={() => navigate('/chat', { roomId: r.slug })}
                      className="p-4 sm:p-5 rounded-xl bg-[#101729] hover:bg-[#151f38] border border-slate-800 hover:border-cyan-500/50 text-left transition-all cursor-pointer group flex flex-col justify-between shadow-sm h-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500"
                    >
                      <div className="space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="w-10 h-10 rounded-xl bg-[#090d18] border border-slate-800/90 flex items-center justify-center shrink-0">
                            {r.flagUrl ? (
                              <img
                                src={r.flagUrl}
                                alt={r.name[language] || r.name.en}
                                referrerPolicy="no-referrer"
                                className="w-6 h-4 rounded-xs object-cover"
                              />
                            ) : (
                              <RoomIcon
                                className={`w-4.5 h-4.5 ${
                                  r.is18Plus ? 'text-rose-400' : 'text-cyan-400'
                                }`}
                              />
                            )}
                          </div>
                          {r.is18Plus && (
                            <span className="text-[10px] font-bold text-rose-300 bg-rose-950/70 border border-rose-800/80 px-1.5 py-0.5 rounded shrink-0 tabular-nums">
                              18+
                            </span>
                          )}
                        </div>

                        <div>
                          <div className="font-bold text-sm sm:text-base text-white group-hover:text-cyan-300 transition-colors leading-snug">
                            {r.name[language] || r.name.en}
                          </div>
                          <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed mt-1.5">
                            {r.description[language] || r.description.en}
                          </p>
                        </div>
                      </div>

                      <div className="pt-3.5 mt-4 border-t border-slate-800/80 flex items-center justify-between gap-2">
                        <span className="text-[11px] text-slate-400 truncate">
                          {r.categoryLabel[language] || r.categoryLabel.en}
                          <span aria-hidden="true"> · </span>
                          {modeText}
                        </span>
                        <span className="text-xs font-bold text-cyan-400 group-hover:text-cyan-300 inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                          <span>{language === 'bn' ? 'রুমে প্রবেশ করুন' : 'Join Room'}</span>
                          <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>

              {!exploreAdFailed && (
                <div
                  data-testid="explore-chatrooms-sponsored-wrapper"
                  aria-label="Sponsored advertisement"
                  className="mt-6 pt-5 border-t border-slate-800/80 flex flex-col items-center gap-1.5"
                >
                  <span className="text-[10px] uppercase tracking-wider text-slate-500 font-medium">
                    Sponsored
                  </span>
                  <AdPlacementBox
                    slotId="explore-chatrooms-inline"
                    position="content-gap"
                    className="!my-0"
                    onStatusChange={(status) => {
                      if (status === 'unfilled' || status === 'error') {
                        setExploreAdFailed(true);
                      }
                    }}
                  />
                </div>
              )}
            </div>
          </section>
        );
      })()}

      {/* ExoClick 300x250 Advertisement Placement (Below Explore Other Chatrooms, zone 6087300) */}
      {!exploreBottomAdFailed && (
        <section
          aria-label="Sponsored advertisement"
          data-testid="chatroom-explore-bottom-section"
          className="w-full max-w-7xl mx-auto px-1 sm:px-4 lg:px-6 shrink-0"
        >
          <div
            data-testid="chatroom-explore-bottom-container"
            className="bg-[#0c1324] border border-slate-800 rounded-2xl px-1 py-3 sm:p-4 shadow-md flex flex-col items-center gap-1.5"
          >
            <span className="text-[10px] uppercase tracking-wider text-slate-500 font-medium">
              Advertisement
            </span>
            <AdPlacementBox
              slotId="chatroom-explore-bottom"
              provider="exoclick"
              position="bottom"
              className="!my-0"
              onStatusChange={(status) => {
                if (status === 'unfilled' || status === 'error') {
                  setExploreBottomAdFailed(true);
                }
              }}
            />
          </div>
        </section>
      )}

      {/* Contextual User Action Menu */}
      {userActionMenu && (() => {
        const resolved = resolveConnectionState({
          connections,
          currentUserId: user.id,
          targetUserId: userActionMenu.member.id,
          targetIsGuest: Boolean(userActionMenu.member.isGuest),
          blockedIds: blockedTargetIds,
        });
        return (
          <UserActionMenu
            member={userActionMenu.member}
            position={userActionMenu.position}
            onClose={() => {
              setConnectionActionError(null);
              setUserActionMenu(null);
            }}
            onOpenPrivateChat={handleOpenPrivateChat}
            onMention={handleMentionFromMenu}
            onViewProfile={(m) => void handleOpenProfilePreview(m)}
            onBlockUser={async (targetId, targetNickname) => {
              await safetyService.toggleBlockUser({
                blockerId: user.id,
                targetId,
                targetNickname,
                blocked: true,
              });
              setBlockedTargetIds((prev) => (prev.includes(targetId) ? prev : [...prev, targetId]));
              void loadMemberConnectionsAndBlocks();
              setNotificationMsg(`Blocked ${targetNickname}`);
              setTimeout(() => setNotificationMsg(null), 2500);
            }}
            onReportUser={(targetId, targetNickname) => {
              setReportTargetUser({ targetId, nickname: targetNickname });
              setReportModalOpen(true);
            }}
            isBroadcasting={Boolean(
              userActionMenu.member &&
              roomBroadcasts.some((b) => b.broadcasterId === userActionMenu.member.id && b.status === 'live')
            )}
            onWatchBroadcast={() => {
              const b = roomBroadcasts.find(
                (item) => item.broadcasterId === userActionMenu.member.id && item.status === 'live'
              );
              if (b) openBroadcastViewer(b);
            }}
            isCurrentUser={userActionMenu.member.id === user.id}
            connectionState={resolved.state}
            connectionId={resolved.connection?.id}
            connectionLoading={connectionActionInFlight}
            connectionError={connectionActionError}
            isViewerGuest={Boolean(user.isGuest)}
            onAddFriend={handleAddFriend}
            onCancelFriendRequest={handleCancelFriendRequest}
            onRespondFriendRequest={handleRespondFriendRequest}
            onPromptGuestAuth={() => setGuestFriendPromptOpen(true)}
          />
        );
      })()}

      {/* User Profile Inspection Modal */}
      {(() => {
        const resolved = profileModalMember
          ? resolveConnectionState({
              connections,
              currentUserId: user.id,
              targetUserId: profileModalMember.id,
              targetIsGuest: Boolean(profileModalMember.isGuest),
              blockedIds: blockedTargetIds,
            })
          : { state: 'none' as const, connection: undefined };
        return (
          <UserProfileModal
            isOpen={Boolean(profileModalMember)}
            onClose={() => {
              setConnectionActionError(null);
              setProfileModalMember(null);
            }}
            member={profileModalMember}
            onOpenPrivateChat={handleOpenPrivateChat}
            onMention={handleMentionFromMenu}
            onBlockUser={async (targetId, targetNickname) => {
              await safetyService.toggleBlockUser({
                blockerId: user.id,
                targetId,
                targetNickname,
                blocked: true,
              });
              setBlockedTargetIds((prev) => (prev.includes(targetId) ? prev : [...prev, targetId]));
              void loadMemberConnectionsAndBlocks();
              setNotificationMsg(`Blocked ${targetNickname}`);
              setTimeout(() => setNotificationMsg(null), 2500);
            }}
            isCurrentUser={profileModalMember?.id === user.id}
            connectionState={resolved.state}
            connectionId={resolved.connection?.id}
            connectionLoading={connectionActionInFlight}
            connectionError={connectionActionError}
            isViewerGuest={Boolean(user.isGuest)}
            onAddFriend={handleAddFriend}
            onCancelFriendRequest={handleCancelFriendRequest}
            onRespondFriendRequest={handleRespondFriendRequest}
            onRemoveFriend={handleRemoveFriend}
            onPromptGuestAuth={() => {
              setProfileModalMember(null);
              setGuestFriendPromptOpen(true);
            }}
          />
        );
      })()}

      {/* Guest Friend Auth Prompt Modal */}
      {guestFriendPromptOpen && (
        <Modal
          isOpen={guestFriendPromptOpen}
          onClose={() => setGuestFriendPromptOpen(false)}
          title="Member Account Required"
          subtitle="Friend connections are saved for registered members."
        >
          <div className="space-y-4 py-1 text-xs text-slate-300">
            <p className="leading-relaxed">
              Guest sessions are temporary and cannot send or manage friend requests. Sign in or create a free member account to add friends across ChatLustora.
            </p>
            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <Button
                type="button"
                variant="primary"
                size="md"
                className="flex-1"
                onClick={() => {
                  setGuestFriendPromptOpen(false);
                  navigate('/user/login');
                }}
              >
                Login
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                className="flex-1"
                onClick={() => {
                  setGuestFriendPromptOpen(false);
                  navigate('/user/register');
                }}
              >
                Register Free Account
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Toast Notification Banner */}
      {notificationMsg && (
        <div className="fixed bottom-20 right-6 z-50 p-3 rounded-xl bg-slate-900/95 border border-slate-700 text-xs text-white shadow-2xl flex items-center gap-2 animate-in fade-in">
          <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{notificationMsg}</span>
        </div>
      )}

      {/* Report Modal */}
      <ReportModal
        isOpen={reportModalOpen}
        onClose={() => {
          setReportModalOpen(false);
          setReportTargetUser(null);
        }}
        targetType={reportTargetUser ? 'user' : 'room'}
        targetId={reportTargetUser?.targetId || activeRoom.id}
        reportedTargetName={reportTargetUser?.nickname || activeRoom.name.en}
        evidenceSnippet={reportTargetUser?.snippet || ''}
        roomId={activeRoom.id}
      />

      {/* Floating Room Live Broadcast Preview Mode */}
      {isPreviewingBroadcast && previewVideoFile && (
        <FloatingBroadcastViewer
          broadcast={{
            id: 'preview_broadcast',
            roomId: activeRoom.id,
            broadcasterId: user.id,
            broadcasterNickname: user.nickname || 'You',
            broadcasterAvatar: user.avatar || '👤',
            status: 'connecting',
            startedAt: Date.now(),
            viewerCount: 0,
            sourceType: 'local_video',
          }}
          isBroadcaster={true}
          localVideoFile={previewVideoFile}
          isPreview={true}
          isStartingLive={isStartingBroadcast}
          errorMessage={broadcastActionMsg}
          onGoLive={handleGoLiveWithVideo}
          onClose={() => {
            setIsPreviewingBroadcast(false);
            setPreviewVideoFile(null);
          }}
          language={language}
        />
      )}

      {/* Floating Room Live Broadcast Viewer / Active Stream */}
      {activeViewerBroadcast && !isPreviewingBroadcast && (
        <FloatingBroadcastViewer
          broadcast={activeViewerBroadcast}
          isBroadcaster={activeViewerBroadcast.broadcasterId === user.id}
          localVideoFile={activeViewerBroadcast.broadcasterId === user.id ? previewVideoFile : null}
          isEnded={activeViewerBroadcast.broadcasterId !== user.id && viewerBroadcastEnded}
          onClose={() => {
            setActiveViewerBroadcast(null);
            setViewerBroadcastEnded(false);
          }}
          onEndBroadcast={handleEndMyBroadcast}
          onBroadcastLive={handleBroadcastLive}
          onBroadcastFailed={handleBroadcastFailed}
          onViewerCountUpdate={handleViewerCountUpdate}
          language={language}
        />
      )}
    </div>
  );
};
