import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from './AuthContext';
import { useLanguage } from './LanguageContext';
import { useOptionalRouter } from './RouterContext';
import { webrtcService, CALL_RING_TIMEOUT_MS } from '../services/webrtcService';
import {
  evaluateIncomingCallAcceptGate,
  evaluateOutgoingCallGate,
  formatCallOutcomeMessage,
  formatMissedCallForCalleeMessage,
  mapCallServerErrorMessage,
  createMissedCallNotificationState,
  ingestMissedCallsForUser,
  dismissCallNoticeWithQueue,
  resolveTerminalCallStatusNotice,
  MissedCallNotificationState,
  CallNoticePayload,
  MinimalStorageLike,
} from '../lib/callingPreferences';
import { CallSessionData, CallMediaKind, CallSessionStatus, CallerTuneId, RingtoneId } from '../types';
import {
  createCallAudioController,
  normalizeCallerTune,
  normalizeRingtone,
  loadStoredCallAudioPreferences,
  speakIncomingCallAnnouncement,
} from '../lib/callAudio';
import { Button } from '../components/ui/Button';
import { AvatarView } from '../components/common/AvatarView';
import {
  Phone,
  PhoneCall,
  PhoneOff,
  PhoneIncoming,
  Video,
  VideoOff,
  Mic,
  MicOff,
  AlertTriangle,
  UserPlus,
  Volume2,
  Maximize2,
  X,
} from 'lucide-react';

export type CallPresentationMode = 'in_chat' | 'fullscreen';

export interface ChatCallHostRegistration {
  hostId: string;
  conversationId: string;
  resolvedConversationId?: string | null;
  partnerId: string;
}

export interface CallPresentationOwnership {
  incomingOwnerHostId: string | null;
  activeOwnerHostId: string | null;
  shouldRenderGlobalIncoming: boolean;
  shouldRenderGlobalFullscreen: boolean;
  shouldRenderGlobalMinimized: boolean;
}

interface CallContextType {
  activeCall: CallSessionData | null;
  incomingCall: CallSessionData | null;
  callStatus: CallSessionStatus;
  callDuration: number;
  isAcceptingIncoming: boolean;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  cameraActive: boolean;
  micActive: boolean;
  connectionState: RTCPeerConnectionState;
  deviceError: string | null;
  callNotice: CallNoticePayload | null;
  audioAutoplayBlocked: boolean;
  callPresentation: CallPresentationMode;
  setCallPresentation: (mode: CallPresentationMode) => void;
  incomingCallOwnerHostId: string | null;
  activeCallOwnerHostId: string | null;
  registerChatCallHost: (host: ChatCallHostRegistration) => () => void;
  expandCallToFullscreen: () => void;
  dockCallToChat: () => void;
  unlockCallAudio: () => Promise<boolean>;
  showCallNotice: (message: string, requiresRegistration?: boolean) => void;
  clearCallNotice: () => void;
  initiateCall: (params: {
    calleeId: string;
    calleeNickname: string;
    calleeAvatar: string;
    mediaKind: CallMediaKind;
    conversationId?: string;
    presentationMode?: CallPresentationMode;
    partnerIsGuest?: boolean;
    partnerAudioCallEnabled?: boolean;
    partnerVideoCallEnabled?: boolean;
  }) => Promise<{ success: boolean; code?: string; requiresRegistration?: boolean; error?: string }>;
  acceptIncomingCall: (preferredPresentation?: CallPresentationMode) => Promise<void>;
  rejectIncomingCall: () => Promise<void>;
  endCurrentCall: (reason?: string) => Promise<void>;
  toggleCamera: () => void;
  toggleMic: () => void;
  isCallModalOpen: boolean;
  setIsCallModalOpen: (open: boolean) => void;
}

export interface CallNoticeHandlerOptions {
  getUserId: () => string | null | undefined;
  getLanguage: () => 'en' | 'bn';
  onNoticeChange: (notice: CallNoticePayload | null) => void;
  onPendingCountChange: (count: number) => void;
  onDeviceError?: (msg: string | null) => void;
  storage?: MinimalStorageLike | null;
}

/**
 * Shared runtime notice & missed-call queue handler used directly by CallProvider
 * and executable in unit/integration tests without duplicating business logic.
 */
export function createCallNoticeHandler(options: CallNoticeHandlerOptions) {
  let currentNotice: CallNoticePayload | null = null;
  let missedState: MissedCallNotificationState = createMissedCallNotificationState();

  const syncPendingCount = () => {
    options.onPendingCountChange(missedState.pendingQueue.length);
  };

  const setNotice = (nextNotice: CallNoticePayload | null) => {
    currentNotice = nextNotice;
    if (nextNotice === null) {
      if (missedState.activeNotice || missedState.suspendedActiveNotice) {
        missedState = {
          ...missedState,
          activeNotice: null,
          suspendedActiveNotice: null,
        };
      }
    } else {
      const matchesQueueActive =
        Boolean(nextNotice.missedCallId) &&
        missedState.activeNotice?.callId === nextNotice.missedCallId;
      if (!matchesQueueActive && missedState.activeNotice) {
        missedState = {
          ...missedState,
          activeNotice: null,
          suspendedActiveNotice:
            missedState.suspendedActiveNotice ?? missedState.activeNotice,
        };
      }
    }
    options.onNoticeChange(nextNotice);
  };

  const reset = () => {
    missedState = createMissedCallNotificationState();
    currentNotice = null;
    options.onPendingCountChange(0);
    options.onNoticeChange(null);
  };

  const processMissedCalls = (incomingMissed: CallSessionData[]) => {
    const userId = options.getUserId();
    if (!userId || !Array.isArray(incomingMissed) || incomingMissed.length === 0) return;
    const prevActiveCallId = missedState.activeNotice?.callId;
    const nextState = ingestMissedCallsForUser({
      state: missedState,
      calls: incomingMissed,
      userId,
      language: options.getLanguage(),
      hasOtherActiveNotice: Boolean(currentNotice),
      storage: options.storage,
    });
    missedState = nextState;
    syncPendingCount();

    if (
      nextState.activeNotice &&
      nextState.activeNotice.callId !== prevActiveCallId &&
      !currentNotice
    ) {
      setNotice({
        message: nextState.activeNotice.message,
        missedCallId: nextState.activeNotice.callId,
      });
    }
  };

  const handleTerminalCallStatus = (call: CallSessionData) => {
    const userId = options.getUserId();
    if (!userId) return;
    const resolution = resolveTerminalCallStatusNotice({
      call,
      currentUserId: userId,
      language: options.getLanguage(),
      missedState,
      currentNotice,
      storage: options.storage,
    });
    missedState = resolution.nextMissedState;
    syncPendingCount();
    options.onDeviceError?.(resolution.deviceError);
    if (resolution.nextNotice) {
      setNotice(resolution.nextNotice);
    }
  };

  const clearNotice = () => {
    const dismissal = dismissCallNoticeWithQueue({
      currentNotice,
      state: missedState,
      userId: options.getUserId(),
      language: options.getLanguage(),
      storage: options.storage,
    });
    missedState = dismissal.nextState;
    syncPendingCount();
    setNotice(dismissal.nextNotice);
  };

  return {
    setNotice,
    clearNotice,
    processMissedCalls,
    handleTerminalCallStatus,
    reset,
    getState: () => ({
      currentNotice,
      missedState,
    }),
  };
}

/**
 * Coordinates caller tune vs incoming ringtone strictly from live call lifecycle state:
 * - Caller tune plays ONLY for the caller while their outgoing call is in `ringing` state.
 * - Ringtone plays ONLY for the callee while a genuine incoming call is in `ringing` state.
 * - Any accepted (`connecting` / `active`), terminal, or signed-out state stops all call tones immediately.
 */
export function syncCallAudioForSessionState(params: {
  hasActiveSession: boolean;
  userId?: string | null;
  incomingCall: CallSessionData | null;
  activeCall: CallSessionData | null;
  callStatus: CallSessionStatus;
  connectionState?: RTCPeerConnectionState;
  callerTune?: CallerTuneId | null;
  ringtone?: RingtoneId | null;
  controller: Pick<
    ReturnType<typeof createCallAudioController>,
    'startCallerTune' | 'startRingtone' | 'stopAll'
  >;
  nowMs?: number;
}): 'idle' | 'caller_tune' | 'ringtone' {
  const {
    hasActiveSession,
    userId,
    incomingCall,
    activeCall,
    callStatus,
    connectionState,
    callerTune,
    ringtone,
    controller,
    nowMs = Date.now(),
  } = params;

  if (!hasActiveSession || !userId) {
    controller.stopAll();
    return 'idle';
  }

  const hasLiveActiveCall =
    Boolean(activeCall) &&
    (callStatus === 'connecting' ||
      callStatus === 'active' ||
      activeCall?.status === 'connecting' ||
      activeCall?.status === 'active' ||
      connectionState === 'connected');

  if (hasLiveActiveCall) {
    controller.stopAll();
    return 'idle';
  }

  const isCallerOutgoingRinging =
    Boolean(activeCall) &&
    activeCall?.initiator?.id === userId &&
    activeCall?.status === 'ringing' &&
    callStatus === 'ringing';

  if (isCallerOutgoingRinging && activeCall) {
    const cleanCallerTune = normalizeCallerTune(callerTune, 'default');
    if (cleanCallerTune === 'off') {
      controller.stopAll();
      return 'idle';
    }
    controller.startCallerTune(activeCall.callId, cleanCallerTune);
    return 'caller_tune';
  }

  const isIncomingTimedOut =
    typeof incomingCall?.startedAt === 'number' &&
    nowMs - incomingCall.startedAt >= CALL_RING_TIMEOUT_MS;

  const isCalleeIncomingRinging =
    Boolean(incomingCall) &&
    incomingCall?.callee?.id === userId &&
    incomingCall?.status === 'ringing' &&
    !isIncomingTimedOut;

  if (isCalleeIncomingRinging && incomingCall) {
    const cleanRingtone = normalizeRingtone(ringtone, 'default');
    if (cleanRingtone === 'off') {
      controller.stopAll();
      return 'idle';
    }
    controller.startRingtone(incomingCall.callId, cleanRingtone);
    return 'ringtone';
  }

  controller.stopAll();
  return 'idle';
}

/**
 * Resolves the single mounted PrivateChatPane host that owns a call session.
 * Strict association requires matching the remote participant AND exact conversation ID
 * (either initial window conversationId or resolved canonical UUID).
 */
export function resolveMatchingChatHostId(
  hosts: ChatCallHostRegistration[],
  call: CallSessionData | null,
  currentUserId?: string | null
): string | null {
  if (!call || !currentUserId || !Array.isArray(hosts) || hosts.length === 0) {
    return null;
  }

  const isParticipant =
    call.initiator?.id === currentUserId || call.callee?.id === currentUserId;
  if (!isParticipant) {
    return null;
  }

  const otherParticipantId =
    call.initiator?.id === currentUserId ? call.callee?.id : call.initiator?.id;
  if (!otherParticipantId) {
    return null;
  }

  for (const host of hosts) {
    if (!host || host.partnerId !== otherParticipantId) continue;
    if (call.conversationId) {
      if (
        host.conversationId === call.conversationId ||
        (host.resolvedConversationId && host.resolvedConversationId === call.conversationId)
      ) {
        return host.hostId;
      }
    } else {
      return host.hostId;
    }
  }

  return null;
}

/**
 * Computes deterministic presentation ownership across in-chat windows and global fallback UI
 * so the same call is never rendered in two places simultaneously.
 */
export function deriveCallPresentationOwnership(params: {
  hosts: ChatCallHostRegistration[];
  incomingCall: CallSessionData | null;
  activeCall: CallSessionData | null;
  callStatus: CallSessionStatus;
  callPresentation: CallPresentationMode;
  isCallModalOpen: boolean;
  currentUserId?: string | null;
}): CallPresentationOwnership {
  const {
    hosts,
    incomingCall,
    activeCall,
    callStatus,
    callPresentation,
    isCallModalOpen,
    currentUserId,
  } = params;

  const incomingOwnerHostId = resolveMatchingChatHostId(hosts, incomingCall, currentUserId);
  const activeOwnerHostId = resolveMatchingChatHostId(hosts, activeCall, currentUserId);

  const isOngoingActiveCall = Boolean(
    activeCall &&
      (callStatus === 'ringing' || callStatus === 'connecting' || callStatus === 'active')
  );

  const activeOwnedInChat = Boolean(
    activeCall && callPresentation === 'in_chat' && activeOwnerHostId
  );

  const shouldRenderGlobalIncoming = Boolean(incomingCall && !incomingOwnerHostId);
  const shouldRenderGlobalFullscreen = Boolean(
    activeCall && isCallModalOpen && !activeOwnedInChat
  );
  const shouldRenderGlobalMinimized = Boolean(
    isOngoingActiveCall &&
      !incomingCall &&
      !shouldRenderGlobalFullscreen &&
      !activeOwnedInChat
  );

  return {
    incomingOwnerHostId,
    activeOwnerHostId,
    shouldRenderGlobalIncoming,
    shouldRenderGlobalFullscreen,
    shouldRenderGlobalMinimized,
  };
}

const CallContext = createContext<CallContextType | undefined>(undefined);

export const CallProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, hasActiveSession } = useAuth();
  const { language } = useLanguage();
  const router = useOptionalRouter();

  const [activeCall, setActiveCall] = useState<CallSessionData | null>(null);
  const [incomingCall, setIncomingCall] = useState<CallSessionData | null>(null);
  const [callStatus, setCallStatus] = useState<CallSessionStatus>('idle');
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);

  const [cameraActive, setCameraActive] = useState(true);
  const [micActive, setMicActive] = useState(true);
  const [connectionState, setConnectionState] = useState<RTCPeerConnectionState>('new');
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [callNotice, setCallNoticeState] = useState<CallNoticePayload | null>(null);
  const [pendingMissedCount, setPendingMissedCount] = useState(0);
  const [isCallModalOpen, setIsCallModalOpen] = useState(false);
  const [isCallingInProgress, setIsCallingInProgress] = useState(false);
  const [isAcceptingIncoming, setIsAcceptingIncoming] = useState(false);
  const [audioAutoplayBlocked, setAudioAutoplayBlocked] = useState(false);
  const [callPresentation, setCallPresentationState] = useState<CallPresentationMode>('fullscreen');
  const [registeredChatHosts, setRegisteredChatHosts] = useState<ChatCallHostRegistration[]>([]);

  const [callDuration, setCallDuration] = useState(0);
  const durationTimerRef = useRef<NodeJS.Timeout | null>(null);
  const modalCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoOpenedCallIdRef = useRef<string | null>(null);
  const acceptingCallIdRef = useRef<string | null>(null);
  const callPresentationRef = useRef<CallPresentationMode>('fullscreen');
  const chatHostsRef = useRef<ChatCallHostRegistration[]>([]);
  const languageRef = useRef(language);
  const userIdRef = useRef<string | undefined>(user?.id);

  const setCallPresentation = useCallback((mode: CallPresentationMode) => {
    callPresentationRef.current = mode;
    setCallPresentationState(mode);
  }, []);

  const registerChatCallHost = useCallback((host: ChatCallHostRegistration) => {
    setRegisteredChatHosts((prev) => {
      const idx = prev.findIndex((h) => h.hostId === host.hostId);
      if (
        idx >= 0 &&
        prev[idx].conversationId === host.conversationId &&
        prev[idx].resolvedConversationId === host.resolvedConversationId &&
        prev[idx].partnerId === host.partnerId
      ) {
        return prev;
      }
      const next =
        idx >= 0
          ? prev.map((h, i) => (i === idx ? host : h))
          : [...prev, host];
      chatHostsRef.current = next;
      return next;
    });

    return () => {
      setRegisteredChatHosts((prev) => {
        if (!prev.some((h) => h.hostId === host.hostId)) return prev;
        const next = prev.filter((h) => h.hostId !== host.hostId);
        chatHostsRef.current = next;
        return next;
      });
    };
  }, []);

  const expandCallToFullscreen = useCallback(() => {
    setCallPresentation('fullscreen');
    setIsCallModalOpen(true);
  }, [setCallPresentation]);

  const dockCallToChat = useCallback(() => {
    setCallPresentation('in_chat');
    setIsCallModalOpen(false);
  }, [setCallPresentation]);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    userIdRef.current = user?.id;
  }, [user?.id]);

  const audioControllerRef = useRef<ReturnType<typeof createCallAudioController> | null>(null);
  if (!audioControllerRef.current) {
    audioControllerRef.current = createCallAudioController({
      onAutoplayBlockedChange: (blocked) => {
        setAudioAutoplayBlocked(blocked);
      },
    });
  }

  const unlockCallAudio = useCallback(async (): Promise<boolean> => {
    if (!audioControllerRef.current) return false;
    return audioControllerRef.current.unlockAudio();
  }, []);

  const noticeHandlerRef = useRef<ReturnType<typeof createCallNoticeHandler> | null>(null);
  if (!noticeHandlerRef.current) {
    noticeHandlerRef.current = createCallNoticeHandler({
      getUserId: () => userIdRef.current,
      getLanguage: () => languageRef.current,
      onNoticeChange: setCallNoticeState,
      onPendingCountChange: setPendingMissedCount,
      onDeviceError: setDeviceError,
    });
  }

  const setCallNotice = useCallback((nextNotice: CallNoticePayload | null) => {
    noticeHandlerRef.current?.setNotice(nextNotice);
  }, []);

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  const speechCancelRef = useRef<(() => void) | null>(null);
  const announcedIncomingCallIdsRef = useRef<Set<string>>(new Set());

  const notifyCallHistorySync = useCallback((conversationId?: string) => {
    if (typeof window === 'undefined' || !conversationId) return;
    try {
      window.dispatchEvent(
        new CustomEvent('vx:call-history-sync', { detail: { conversationId } })
      );
    } catch {
      // non-fatal
    }
  }, []);

  // Synchronize repeating caller tune & incoming ringtone immediately from live call lifecycle state
  useEffect(() => {
    if (!audioControllerRef.current) return;
    const storedAudioPrefs = loadStoredCallAudioPreferences(user?.id, user?.isGuest);
    const effectiveCallerTune = normalizeCallerTune(user?.callerTune ?? storedAudioPrefs.callerTune, 'default');
    const effectiveRingtone = normalizeRingtone(user?.ringtone ?? storedAudioPrefs.ringtone, 'default');

    syncCallAudioForSessionState({
      hasActiveSession,
      userId: user?.id,
      incomingCall,
      activeCall,
      callStatus,
      connectionState,
      callerTune: effectiveCallerTune,
      ringtone: effectiveRingtone,
      controller: audioControllerRef.current,
    });
  }, [
    hasActiveSession,
    user?.id,
    user?.isGuest,
    user?.callerTune,
    user?.ringtone,
    incomingCall,
    activeCall,
    callStatus,
    connectionState,
  ]);

  // Trigger optional incoming call voice announcement at most once per incoming callId without blocking or cancelling the repeating ringtone loop
  useEffect(() => {
    if (!hasActiveSession || !user?.id) {
      announcedIncomingCallIdsRef.current.clear();
      if (speechCancelRef.current) {
        speechCancelRef.current();
        speechCancelRef.current = null;
      }
      return;
    }

    const storedAudioPrefs = loadStoredCallAudioPreferences(user.id, user.isGuest);
    const effectiveRingtone = normalizeRingtone(user.ringtone ?? storedAudioPrefs.ringtone, 'default');
    const incomingStartedAt = incomingCall?.startedAt;
    const isIncomingTimedOut =
      typeof incomingStartedAt === 'number' &&
      Date.now() - incomingStartedAt >= CALL_RING_TIMEOUT_MS;
    const isCalleeIncomingRinging =
      Boolean(incomingCall) &&
      incomingCall?.callee?.id === user.id &&
      incomingCall?.status === 'ringing' &&
      !isIncomingTimedOut &&
      callStatus !== 'connecting' &&
      callStatus !== 'active' &&
      connectionState !== 'connected';

    if (!isCalleeIncomingRinging || !incomingCall || effectiveRingtone === 'off') {
      if (speechCancelRef.current) {
        speechCancelRef.current();
        speechCancelRef.current = null;
      }
      return;
    }

    if (!announcedIncomingCallIdsRef.current.has(incomingCall.callId)) {
      announcedIncomingCallIdsRef.current.add(incomingCall.callId);
      if (announcedIncomingCallIdsRef.current.size > 50) {
        const oldest = announcedIncomingCallIdsRef.current.values().next().value;
        if (oldest) announcedIncomingCallIdsRef.current.delete(oldest);
      }
      if (speechCancelRef.current) {
        speechCancelRef.current();
        speechCancelRef.current = null;
      }
      speechCancelRef.current = speakIncomingCallAnnouncement({
        callerName: incomingCall.initiator.nickname,
        mediaKind: incomingCall.mediaKind,
        language: languageRef.current,
        onComplete: () => {
          if (audioControllerRef.current) {
            void audioControllerRef.current.unlockAudio();
          }
        },
      });
    }
  }, [
    hasActiveSession,
    user?.id,
    user?.isGuest,
    user?.ringtone,
    incomingCall?.callId,
    incomingCall?.status,
    incomingCall?.startedAt,
    incomingCall?.callee?.id,
    incomingCall?.initiator?.nickname,
    incomingCall?.mediaKind,
    callStatus,
    connectionState,
  ]);

  // Recover seamlessly if browser blocked audio autoplay on first notification render
  useEffect(() => {
    if (!audioAutoplayBlocked || typeof window === 'undefined') return;
    const handleFirstGesture = () => {
      void unlockCallAudio();
    };
    window.addEventListener('pointerdown', handleFirstGesture, { passive: true });
    window.addEventListener('keydown', handleFirstGesture, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', handleFirstGesture);
      window.removeEventListener('keydown', handleFirstGesture);
    };
  }, [audioAutoplayBlocked, unlockCallAudio]);

  // Dispose audio and speech resources on CallProvider unmount
  useEffect(() => {
    return () => {
      if (speechCancelRef.current) {
        speechCancelRef.current();
        speechCancelRef.current = null;
      }
      audioControllerRef.current?.dispose();
    };
  }, []);

  // Subscribe to SSE incoming calls & signals when user has an active registered or guest session
  useEffect(() => {
    if (!user || !user.id || !hasActiveSession) {
      audioControllerRef.current?.stopAll();
      announcedIncomingCallIdsRef.current.clear();
      setActiveCall(null);
      setIncomingCall(null);
      setCallStatus('idle');
      setIsCallModalOpen(false);
      setCallPresentation('fullscreen');
      setIsCallingInProgress(false);
      setIsAcceptingIncoming(false);
      acceptingCallIdRef.current = null;
      noticeHandlerRef.current?.reset();
      autoOpenedCallIdRef.current = null;
      return;
    }

    let cancelled = false;
    userIdRef.current = user.id;
    noticeHandlerRef.current?.reset();

    const processMissedCalls = (incomingMissed: CallSessionData[]) => {
      if (cancelled || !Array.isArray(incomingMissed) || incomingMissed.length === 0) return;
      noticeHandlerRef.current?.processMissedCalls(incomingMissed);
    };

    const unsubIncoming = webrtcService.onIncomingCall((call) => {
      if (
        !call ||
        call.callee?.id !== user.id ||
        call.status !== 'ringing' ||
        (typeof call.startedAt === 'number' && Date.now() - call.startedAt >= CALL_RING_TIMEOUT_MS)
      ) {
        return;
      }
      setIncomingCall(call);
      if (call.initiator && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('vx:open-private-chat-partner', {
            detail: {
              partner: {
                id: call.initiator.id,
                nickname: call.initiator.nickname,
                avatar: call.initiator.avatar,
                isGuest: call.initiator.isGuest,
              },
            },
          })
        );
      }
    });

    const unsubClearIncoming = webrtcService.onClearIncoming(() => {
      setIncomingCall(null);
    });

    const unsubMissedCall = webrtcService.onMissedCall((missedCall) => {
      if (cancelled) return;
      setIncomingCall((prev) => (prev?.callId === missedCall.callId ? null : prev));
      processMissedCalls([missedCall]);
      notifyCallHistorySync(missedCall.conversationId);
    });

    const unsubStatus = webrtcService.onCallStatus((call) => {
      if (cancelled) return;
      const isTerminal =
        call.status === 'ended' ||
        call.status === 'rejected' ||
        call.status === 'missed' ||
        call.status === 'failed';
      setActiveCall(call);
      setCallStatus(call.status);

      if (isTerminal) {
        audioControllerRef.current?.stopAll();
        if (autoOpenedCallIdRef.current === call.callId) {
          autoOpenedCallIdRef.current = null;
        }
        setIncomingCall((prev) => (prev?.callId === call.callId ? null : prev));
        setLocalStream(null);
        setRemoteStream(null);
        setIsCallingInProgress(false);
        if (durationTimerRef.current) {
          clearInterval(durationTimerRef.current);
          durationTimerRef.current = null;
        }

        noticeHandlerRef.current?.handleTerminalCallStatus(call);
        notifyCallHistorySync(call.conversationId);

        if (modalCloseTimerRef.current) {
          clearTimeout(modalCloseTimerRef.current);
        }
        modalCloseTimerRef.current = setTimeout(() => {
          setIsCallModalOpen(false);
          setCallPresentation('fullscreen');
          setActiveCall(null);
          setCallStatus('idle');
          setDeviceError(null);
          modalCloseTimerRef.current = null;
        }, 2200);
      } else {
        if (modalCloseTimerRef.current) {
          clearTimeout(modalCloseTimerRef.current);
          modalCloseTimerRef.current = null;
        }
        if (
          (call.status === 'connecting' || call.status === 'active') &&
          autoOpenedCallIdRef.current !== call.callId
        ) {
          autoOpenedCallIdRef.current = call.callId;
          if (callPresentationRef.current === 'fullscreen') {
            setIsCallModalOpen(true);
          }
        }
      }
    });

    const unsubRemote = webrtcService.onRemoteStream((stream) => {
      setRemoteStream(stream);
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = stream;
      }
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = stream;
      }
    });

    const unsubConnState = webrtcService.onConnectionState((state) => {
      setConnectionState(state);
      if (state === 'connected') {
        if (!durationTimerRef.current) {
          durationTimerRef.current = setInterval(() => {
            setCallDuration((prev) => prev + 1);
          }, 1000);
        }
      } else if (state === 'failed' || state === 'disconnected' || state === 'closed') {
        if (durationTimerRef.current) {
          clearInterval(durationTimerRef.current);
          durationTimerRef.current = null;
        }
      }
    });

    const unsubError = webrtcService.onError((err) => {
      setDeviceError(err);
    });

    const unsubscribe = webrtcService.subscribeToSignaling(user.id, user.isGuest);

    void webrtcService.fetchMissedCalls().then((missedCalls) => {
      if (cancelled || !Array.isArray(missedCalls) || missedCalls.length === 0) return;
      processMissedCalls(missedCalls);
    });

    return () => {
      cancelled = true;
      unsubscribe();
      unsubIncoming();
      unsubClearIncoming();
      unsubMissedCall();
      unsubStatus();
      unsubRemote();
      unsubConnState();
      unsubError();
      if (durationTimerRef.current) {
        clearInterval(durationTimerRef.current);
      }
      if (modalCloseTimerRef.current) {
        clearTimeout(modalCloseTimerRef.current);
        modalCloseTimerRef.current = null;
      }
    };
  }, [user?.id, user?.isGuest, hasActiveSession]);

  // Keep global remoteAudioRef bound across both in-chat and fullscreen presentations
  useEffect(() => {
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream || null;
    }
  }, [remoteStream]);

  // Bind local stream to global fullscreen video ref when visible
  useEffect(() => {
    if (isCallModalOpen && localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [isCallModalOpen, callPresentation, localStream]);

  // Bind remote stream to global fullscreen video ref when modal opens
  useEffect(() => {
    if (isCallModalOpen && remoteStream) {
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = remoteStream;
      }
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = remoteStream;
      }
    }
  }, [isCallModalOpen, callPresentation, remoteStream]);

  // Logout / unmount / beforeunload cleanup
  useEffect(() => {
    const handleUnload = () => {
      const liveCall = activeCall || webrtcService.getCurrentCall();
      if (
        user?.id &&
        liveCall &&
        liveCall.callId &&
        (liveCall.status === 'initiating' ||
          liveCall.status === 'ringing' ||
          liveCall.status === 'connecting' ||
          liveCall.status === 'active')
      ) {
        webrtcService.endCall(liveCall.callId, user.id, 'Page unloaded');
      }
      webrtcService.cleanupPeerConnection();
    };
    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);

    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('pagehide', handleUnload);
      if (!user?.id || !hasActiveSession) {
        webrtcService.cleanupPeerConnection();
      }
    };
  }, [activeCall, user?.id, hasActiveSession]);

  /**
   * Initiate call to recipient
   */
  const handleInitiateCall = useCallback(
    async (params: {
      calleeId: string;
      calleeNickname: string;
      calleeAvatar: string;
      mediaKind: CallMediaKind;
      conversationId?: string;
      presentationMode?: CallPresentationMode;
      partnerIsGuest?: boolean;
      partnerAudioCallEnabled?: boolean;
      partnerVideoCallEnabled?: boolean;
    }): Promise<{ success: boolean; code?: string; requiresRegistration?: boolean; error?: string }> => {
      const gate = evaluateOutgoingCallGate({
        currentUser: user,
        hasActiveSession,
        mediaKind: params.mediaKind,
        partnerIsGuest: params.partnerIsGuest,
        partnerAudioCallEnabled: params.partnerAudioCallEnabled,
        partnerVideoCallEnabled: params.partnerVideoCallEnabled,
        language,
      });

      if (!gate.allowed) {
        setCallNotice({
          message: gate.error || 'Calling is not available.',
          requiresRegistration: gate.requiresRegistration,
        });
        if (gate.requiresRegistration) {
          router?.navigate('/user/register');
        }
        return {
          success: false,
          code: gate.code,
          requiresRegistration: gate.requiresRegistration,
          error: gate.error,
        };
      }

      if (isCallingInProgress) {
        return { success: false, error: 'A call connection attempt is already in progress.' };
      }

      if (modalCloseTimerRef.current) {
        clearTimeout(modalCloseTimerRef.current);
        modalCloseTimerRef.current = null;
      }

      setIsCallingInProgress(true);
      setDeviceError(null);
      setCallNotice(null);
      setCallDuration(0);

      const mediaRes = await webrtcService.acquireLocalMedia({
        video: params.mediaKind === 'video',
        audio: true,
      });

      if (!mediaRes.success) {
        setIsCallingInProgress(false);
        setDeviceError(mediaRes.error || 'Media acquisition failed.');
        return { success: false, error: mediaRes.error };
      }

      setLocalStream(mediaRes.stream || null);
      setCameraActive(params.mediaKind === 'video');
      setMicActive(true);

      const res = await webrtcService.initiateCall({
        initiatorId: user.id,
        initiatorNickname: user.nickname,
        initiatorAvatar: user.avatar,
        calleeId: params.calleeId,
        calleeNickname: params.calleeNickname,
        calleeAvatar: params.calleeAvatar,
        mediaKind: params.mediaKind,
        conversationId: params.conversationId,
      });

      setIsCallingInProgress(false);

      if (res.success && res.call) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('vx:open-private-chat-partner', {
              detail: {
                partner: {
                  id: params.calleeId,
                  nickname: params.calleeNickname,
                  avatar: params.calleeAvatar,
                  isGuest: params.partnerIsGuest,
                },
              },
            })
          );
        }
        const nextPresentation: CallPresentationMode =
          params.presentationMode === 'fullscreen' ? 'fullscreen' : 'in_chat';
        setCallPresentation(nextPresentation);
        autoOpenedCallIdRef.current = res.call.callId;
        setActiveCall(res.call);
        setCallStatus('ringing');
        setIsCallModalOpen(nextPresentation === 'fullscreen');
        await webrtcService.initPeerConnection(res.call.callId, user.id);
        return { success: true };
      } else {
        webrtcService.cleanupPeerConnection();
        setLocalStream(null);
        const mappedError = mapCallServerErrorMessage(
          res.code,
          res.error,
          language,
          params.calleeNickname
        );
        const needsReg = res.code === 'GUEST_VIDEO_CALL_FORBIDDEN';
        setDeviceError(mappedError);
        setCallNotice({ message: mappedError, requiresRegistration: needsReg });
        if (
          params.conversationId &&
          (res.code === 'CALLEE_BUSY' || res.code === 'CALLEE_CONNECTED_ELSEWHERE')
        ) {
          notifyCallHistorySync(params.conversationId);
        }
        if (needsReg) {
          router?.navigate('/user/register');
        }
        return {
          success: false,
          code: res.code,
          requiresRegistration: needsReg,
          error: mappedError,
        };
      }
    },
    [user, hasActiveSession, isCallingInProgress, language, router, notifyCallHistorySync]
  );

  /**
   * Recipient accepts call
   */
  const handleAcceptIncomingCall = useCallback(
    async (preferredPresentation?: CallPresentationMode) => {
      if (!incomingCall) return;
      const targetCall = incomingCall;
      if (acceptingCallIdRef.current === targetCall.callId) return;

    const gate = evaluateIncomingCallAcceptGate({
      currentUser: user,
      hasActiveSession,
      mediaKind: targetCall.mediaKind,
      initiatorIsGuest: targetCall.initiator?.isGuest,
      language,
    });

    if (!gate.allowed) {
      setCallNotice({
        message: gate.error || 'Unable to accept call.',
        requiresRegistration: gate.requiresRegistration,
      });
      if (gate.requiresRegistration) {
        router?.navigate('/user/register');
      }
      return;
    }

    acceptingCallIdRef.current = targetCall.callId;
    setIsAcceptingIncoming(true);
    audioControllerRef.current?.stopAll();

    if (modalCloseTimerRef.current) {
      clearTimeout(modalCloseTimerRef.current);
      modalCloseTimerRef.current = null;
    }

    setDeviceError(null);
    setCallNotice(null);
    setCallDuration(0);

    try {
      const mediaRes = await webrtcService.acquireLocalMedia({
        video: targetCall.mediaKind === 'video',
        audio: true,
      });

      if (!mediaRes.success) {
        setLocalStream(null);
        setDeviceError(mediaRes.error || 'Unable to access microphone/camera.');
        await webrtcService.rejectCall(targetCall.callId, user.id, 'Permission denied');
        setIncomingCall((prev) => (prev?.callId === targetCall.callId ? null : prev));
        return;
      }

      setLocalStream(mediaRes.stream || null);
      setCameraActive(targetCall.mediaKind === 'video');
      setMicActive(true);

      await webrtcService.initPeerConnection(targetCall.callId, user.id);

      const res = await webrtcService.acceptCall(targetCall.callId, user.id);
      if (res.success && res.call) {
        const hasOpenOwner = Boolean(
          resolveMatchingChatHostId(chatHostsRef.current, res.call, user.id)
        );
        const nextPresentation: CallPresentationMode =
          preferredPresentation ?? (hasOpenOwner ? 'in_chat' : 'fullscreen');
        setCallPresentation(nextPresentation);
        autoOpenedCallIdRef.current = res.call.callId;
        setActiveCall(res.call);
        setCallStatus('connecting');
        setIncomingCall((prev) => (prev?.callId === targetCall.callId ? null : prev));
        setIsCallModalOpen(nextPresentation === 'fullscreen');
      } else {
        const mappedError = mapCallServerErrorMessage(res.code, res.error, language);
        const needsReg = res.code === 'GUEST_VIDEO_CALL_FORBIDDEN';
        setDeviceError(mappedError);
        setCallNotice({ message: mappedError, requiresRegistration: needsReg });
        if (needsReg) {
          router?.navigate('/user/register');
        }
        setIncomingCall((prev) => (prev?.callId === targetCall.callId ? null : prev));
        setLocalStream(null);
        setRemoteStream(null);
        webrtcService.cleanupPeerConnection();
      }
    } finally {
      if (acceptingCallIdRef.current === targetCall.callId) {
        acceptingCallIdRef.current = null;
      }
      setIsAcceptingIncoming(false);
    }
  }, [incomingCall, user, hasActiveSession, language, router, setCallNotice, setCallPresentation]);

  /**
   * Recipient rejects call
   */
  const handleRejectIncomingCall = useCallback(async () => {
    if (!incomingCall) return;
    const targetCallId = incomingCall.callId;
    const convId = incomingCall.conversationId;
    audioControllerRef.current?.stopAll();
    setIncomingCall((prev) => (prev?.callId === targetCallId ? null : prev));
    await webrtcService.rejectCall(targetCallId, user.id, 'Call declined');
    notifyCallHistorySync(convId);
  }, [incomingCall, user.id, notifyCallHistorySync]);

  /**
   * End call
   */
  const handleEndCall = useCallback(
    async (reason = 'Call hung up') => {
      audioControllerRef.current?.stopAll();
      const call = activeCall || incomingCall;
      const connectedDur =
        connectionState === 'connected' || callDuration > 0 ? callDuration : undefined;
      if (call) {
        const finalReason =
          call.status === 'ringing' && call.initiator.id === user.id ? 'Call cancelled' : reason;
        await webrtcService.endCall(call.callId, user.id, finalReason, {
          connectedAtMs: call.connectedAt,
          ...(connectedDur !== undefined ? { connectedDurationSeconds: connectedDur } : {}),
        });
        notifyCallHistorySync(call.conversationId);
      }
      webrtcService.cleanupPeerConnection();
      acceptingCallIdRef.current = null;
      setIsAcceptingIncoming(false);
      setActiveCall(null);
      setIncomingCall(null);
      setCallStatus('ended');
      setLocalStream(null);
      setRemoteStream(null);
      setIsCallModalOpen(false);
      setCallPresentation('fullscreen');
      setIsCallingInProgress(false);
      if (durationTimerRef.current) {
        clearInterval(durationTimerRef.current);
        durationTimerRef.current = null;
      }
    },
    [activeCall, incomingCall, user.id, connectionState, callDuration, setCallPresentation, notifyCallHistorySync]
  );

  const toggleCamera = () => {
    const nextState = !cameraActive;
    webrtcService.toggleCamera(nextState);
    setCameraActive(nextState);
  };

  const toggleMic = () => {
    const nextState = !micActive;
    webrtcService.toggleMicrophone(nextState);
    setMicActive(nextState);
  };

  const formatTimer = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const clearCallNotice = useCallback(() => {
    noticeHandlerRef.current?.clearNotice();
  }, []);

  const ownership = deriveCallPresentationOwnership({
    hosts: registeredChatHosts,
    incomingCall,
    activeCall,
    callStatus,
    callPresentation,
    isCallModalOpen,
    currentUserId: user?.id,
  });

  const minimizedPartner =
    activeCall && activeCall.initiator.id === user.id ? activeCall.callee : activeCall?.initiator;

  return (
    <CallContext.Provider
      value={{
        activeCall,
        incomingCall,
        callStatus,
        callDuration,
        isAcceptingIncoming,
        localStream,
        remoteStream,
        cameraActive,
        micActive,
        connectionState,
        deviceError,
        callNotice,
        audioAutoplayBlocked,
        callPresentation,
        setCallPresentation,
        incomingCallOwnerHostId: ownership.incomingOwnerHostId,
        activeCallOwnerHostId: ownership.activeOwnerHostId,
        registerChatCallHost,
        expandCallToFullscreen,
        dockCallToChat,
        unlockCallAudio,
        showCallNotice: (message: string, requiresRegistration?: boolean) =>
          setCallNotice({ message, requiresRegistration }),
        clearCallNotice,
        initiateCall: handleInitiateCall,
        acceptIncomingCall: handleAcceptIncomingCall,
        rejectIncomingCall: handleRejectIncomingCall,
        endCurrentCall: handleEndCall,
        toggleCamera,
        toggleMic,
        isCallModalOpen,
        setIsCallModalOpen,
      }}
    >
      {children}

      {/* Hidden Audio Element for reliable remote audio playback */}
      <audio ref={remoteAudioRef} autoPlay playsInline />

      {/* Calling Restriction / Registration Prompt / Missed-Call Toast */}
      {callNotice && (
        <div
          role="alert"
          data-testid="call-notice-toast"
          className="fixed top-4 left-3 right-3 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 z-[95] sm:w-[420px] max-w-[calc(100vw-24px)] bg-[#0d1424]/95 backdrop-blur-md border border-amber-500/60 rounded-2xl p-4 shadow-2xl text-white"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 space-y-2">
              <p className="text-xs leading-relaxed text-amber-100 break-words">{callNotice.message}</p>
              {pendingMissedCount > 0 && (
                <p className="text-[11px] text-amber-300/80">
                  {language === 'bn'
                    ? `আরও ${pendingMissedCount}টি অদেখা মিসড কল আছে — পরবর্তীটি দেখতে এটি বন্ধ করুন।`
                    : `${pendingMissedCount} more unseen missed ${pendingMissedCount === 1 ? 'call' : 'calls'} — dismiss to view next.`}
                </p>
              )}
              {callNotice.requiresRegistration && (
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      clearCallNotice();
                      router?.navigate('/user/register');
                    }}
                  >
                    <UserPlus className="w-3.5 h-3.5 mr-1.5" />
                    <span>{language === 'bn' ? 'ফ্রি অ্যাকাউন্ট তৈরি করুন' : 'Register Free Account'}</span>
                  </Button>
                </div>
              )}
            </div>
            <button
              onClick={clearCallNotice}
              className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 shrink-0 cursor-pointer"
              aria-label="Dismiss call notice"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Stable Floating Incoming Call Notification (Fallback when no matching chat window owns the call) */}
      {ownership.shouldRenderGlobalIncoming && incomingCall && (
        <div
          key={incomingCall.callId}
          role="dialog"
          aria-label="Incoming call"
          data-testid="incoming-call-banner"
          className={`fixed ${
            callNotice ? 'top-28 sm:top-6' : 'top-4 sm:top-6'
          } left-3 right-3 sm:left-auto sm:right-6 z-[85] sm:w-[360px] max-w-[calc(100vw-24px)] bg-[#0d1424]/95 backdrop-blur-md border-2 border-cyan-500/80 rounded-2xl p-4 sm:p-5 shadow-2xl shadow-cyan-950/70 transition-opacity duration-200`}
        >
          <div className="flex items-center gap-3 mb-3">
            <AvatarView
              avatar={incomingCall.initiator.avatar}
              nickname={incomingCall.initiator.nickname}
              className="w-12 h-12 rounded-2xl bg-cyan-950 border border-cyan-500/70 text-2xl shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-mono text-cyan-400 uppercase tracking-wider">
                <PhoneIncoming className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {language === 'bn'
                    ? incomingCall.mediaKind === 'video'
                      ? 'ইনকামিং ভিডিও কল'
                      : 'ইনকামিং অডিও কল'
                    : `Incoming ${incomingCall.mediaKind === 'video' ? 'Video' : 'Audio'} Call`}
                </span>
              </div>
              <h3 className="text-base font-bold text-white truncate">
                {incomingCall.initiator.nickname}
              </h3>
            </div>
          </div>

          {audioAutoplayBlocked && normalizeRingtone(user.ringtone, 'default') !== 'off' && (
            <button
              type="button"
              onClick={() => void unlockCallAudio()}
              className="w-full mb-3 px-3 py-1.5 rounded-lg bg-cyan-950/70 border border-cyan-500/40 text-[11px] font-semibold text-cyan-200 hover:bg-cyan-900/70 flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Volume2 className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span>{language === 'bn' ? 'রিংটোন শুনতে ট্যাপ করুন' : 'Tap to enable ringtone sound'}</span>
            </button>
          )}

          {user.isGuest && incomingCall.mediaKind === 'video' ? (
            <p className="text-xs text-amber-300 bg-amber-950/40 border border-amber-500/40 rounded-lg p-2.5 mb-3.5">
              {language === 'bn'
                ? 'গেস্ট অ্যাকাউন্টে ভিডিও কল গ্রহণ করা যায় না। ভিডিও কল করতে ফ্রি অ্যাকাউন্ট তৈরি করুন।'
                : 'Guest accounts cannot accept video calls. Register a free account to unlock video calls.'}
            </p>
          ) : (
            <p className="text-xs text-slate-300 mb-3.5">
              {language === 'bn'
                ? 'একটি নতুন কল এসেছে। রিসিভ করতে গ্রহণ করুন চাপুন।'
                : 'Incoming 1-on-1 call. Accept to connect or decline to dismiss.'}
            </p>
          )}

          <div className="flex items-center gap-2">
            {user.isGuest && incomingCall.mediaKind === 'video' ? (
              <Button
                variant="primary"
                size="md"
                className="flex-1"
                onClick={() => {
                  audioControllerRef.current?.stopAll();
                  setIncomingCall(null);
                  router?.navigate('/user/register');
                }}
              >
                <UserPlus className="w-4 h-4 mr-1.5 shrink-0" />
                <span>{language === 'bn' ? 'রেজিস্টার করুন' : 'Register'}</span>
              </Button>
            ) : (
              <Button
                variant="accent"
                size="md"
                disabled={isAcceptingIncoming}
                className="flex-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60"
                onClick={() => void handleAcceptIncomingCall('fullscreen')}
              >
                <PhoneCall className="w-4 h-4 mr-1.5 shrink-0" />
                <span>
                  {isAcceptingIncoming
                    ? language === 'bn'
                      ? 'সংযুক্ত হচ্ছে...'
                      : 'Connecting...'
                    : language === 'bn'
                    ? 'গ্রহণ করুন'
                    : 'Accept'}
                </span>
              </Button>
            )}
            <Button
              variant="danger"
              size="md"
              disabled={isAcceptingIncoming}
              className="flex-1"
              onClick={handleRejectIncomingCall}
            >
              <PhoneOff className="w-4 h-4 mr-1.5 shrink-0" />
              <span>{language === 'bn' ? 'প্রত্যাখ্যান' : 'Decline'}</span>
            </Button>
          </div>
        </div>
      )}

      {/* Stable Floating Minimized Outgoing / Active Call Card (Fallback when in fullscreen/unmounted chat window) */}
      {ownership.shouldRenderGlobalMinimized && activeCall && (
        <div
          key={`mini_${activeCall.callId}`}
          role="region"
          aria-label="Ongoing call controls"
          data-testid="floating-active-call-banner"
          className={`fixed ${
            callNotice ? 'top-28 sm:top-6' : 'top-4 sm:top-6'
          } left-3 right-3 sm:left-auto sm:right-6 z-[80] sm:w-[360px] max-w-[calc(100vw-24px)] bg-[#0d1424]/95 backdrop-blur-md border border-slate-700/90 rounded-2xl p-4 shadow-2xl text-white`}
        >
          <div className="flex items-center gap-3">
            <AvatarView
              avatar={minimizedPartner?.avatar || '👤'}
              nickname={minimizedPartner?.nickname || 'User'}
              className="w-10 h-10 rounded-xl bg-slate-800 border border-slate-700 text-lg shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] font-mono text-cyan-400 uppercase tracking-wider">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    callStatus === 'active' || connectionState === 'connected'
                      ? 'bg-emerald-400'
                      : callStatus === 'ringing'
                      ? 'bg-amber-400'
                      : 'bg-cyan-400'
                  }`}
                />
                <span className="truncate tabular-nums">
                  {callStatus === 'ringing'
                    ? language === 'bn'
                      ? 'কল করা হচ্ছে...'
                      : 'Calling...'
                    : callStatus === 'connecting' || connectionState === 'connecting'
                    ? language === 'bn'
                      ? 'সংযুক্ত হচ্ছে...'
                      : 'Connecting...'
                    : language === 'bn'
                    ? activeCall?.mediaKind === 'video'
                      ? `ভিডিও কল · ${formatTimer(callDuration)}`
                      : `অডিও কল · ${formatTimer(callDuration)}`
                    : activeCall?.mediaKind === 'video'
                    ? `Video Calling · ${formatTimer(callDuration)}`
                    : `Audio Calling · ${formatTimer(callDuration)}`}
                </span>
              </div>
              <h4 className="text-sm font-bold text-white truncate">
                {minimizedPartner?.nickname || 'User'}
              </h4>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setIsCallModalOpen(true)}
                title={language === 'bn' ? 'কল উইন্ডো খুলুন' : 'Restore call window'}
                aria-label={language === 'bn' ? 'কল উইন্ডো খুলুন' : 'Restore call window'}
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </Button>
              <Button
                size="sm"
                variant="danger"
                onClick={() =>
                  void handleEndCall(callStatus === 'ringing' ? 'Call cancelled' : 'User pressed End Call')
                }
                title={callStatus === 'ringing' ? 'Cancel Call' : 'End Call'}
                aria-label={callStatus === 'ringing' ? 'Cancel Call' : 'End Call'}
              >
                <PhoneOff className="w-3.5 h-3.5" />
              </Button>
            </div>
          </div>
          {audioAutoplayBlocked &&
            callStatus === 'ringing' &&
            activeCall.initiator.id === user.id &&
            normalizeCallerTune(user.callerTune, 'default') !== 'off' && (
              <button
                type="button"
                onClick={() => void unlockCallAudio()}
                className="w-full mt-3 px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-[11px] font-semibold text-cyan-300 hover:bg-slate-700 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Volume2 className="w-3.5 h-3.5 shrink-0" />
                <span>{language === 'bn' ? 'কলার টিউন চালু করতে ট্যাপ করুন' : 'Tap to enable caller tune'}</span>
              </button>
            )}
        </div>
      )}

      {/* Active Call Modal (Fallback / Explicit Full-Screen Mode) */}
      {ownership.shouldRenderGlobalFullscreen && activeCall && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 backdrop-blur-md p-4">
          <div className="w-full max-w-4xl bg-[#080d1a] border border-slate-800 rounded-3xl overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
            <div className="p-4 bg-[#0d1424] border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <AvatarView
                  avatar={activeCall.initiator.id === user.id ? activeCall.callee.avatar : activeCall.initiator.avatar}
                  nickname={activeCall.initiator.id === user.id ? activeCall.callee.nickname : activeCall.initiator.nickname}
                  className="w-10 h-10 rounded-xl bg-slate-800 border border-slate-700 text-xl shrink-0"
                />
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <span>
                      {activeCall.initiator.id === user.id
                        ? activeCall.callee.nickname
                        : activeCall.initiator.nickname}
                    </span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-cyan-950 border border-cyan-800 text-cyan-400 font-mono">
                      {activeCall.mediaKind.toUpperCase()}
                    </span>
                  </h3>
                  <div className="flex items-center gap-2 text-xs text-slate-400 font-mono">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        callStatus === 'active' || connectionState === 'connected'
                          ? 'bg-emerald-400 animate-pulse'
                          : callStatus === 'ringing'
                          ? 'bg-amber-400 animate-pulse'
                          : 'bg-cyan-400'
                      }`}
                    />
                    <span>
                      {callStatus === 'ringing'
                        ? language === 'bn'
                          ? 'কল করা হচ্ছে...'
                          : 'Calling...'
                        : callStatus === 'connecting' || connectionState === 'connecting'
                        ? language === 'bn'
                          ? 'সংযুক্ত হচ্ছে...'
                          : 'Connecting...'
                        : connectionState === 'connected'
                        ? language === 'bn'
                          ? activeCall.mediaKind === 'video'
                            ? `ভিডিও কল (${formatTimer(callDuration)})`
                            : `অডিও কল (${formatTimer(callDuration)})`
                          : activeCall.mediaKind === 'video'
                            ? `Video Calling (${formatTimer(callDuration)})`
                            : `Audio Calling (${formatTimer(callDuration)})`
                        : callStatus === 'rejected'
                        ? formatCallOutcomeMessage(
                            activeCall.outcome || 'declined',
                            activeCall.initiator.id === user.id
                              ? activeCall.callee.nickname
                              : activeCall.initiator.nickname,
                            language
                          )
                        : callStatus === 'missed'
                        ? formatCallOutcomeMessage(
                            'no_answer',
                            activeCall.initiator.id === user.id
                              ? activeCall.callee.nickname
                              : activeCall.initiator.nickname,
                            language
                          )
                        : callStatus === 'ended'
                        ? formatCallOutcomeMessage(
                            activeCall.outcome || 'ended',
                            activeCall.initiator.id === user.id
                              ? activeCall.callee.nickname
                              : activeCall.initiator.nickname,
                            language
                          )
                        : callStatus}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {audioAutoplayBlocked &&
                  callStatus === 'ringing' &&
                  activeCall.initiator.id === user.id &&
                  normalizeCallerTune(user.callerTune, 'default') !== 'off' && (
                    <button
                      type="button"
                      onClick={() => void unlockCallAudio()}
                      className="px-2.5 py-1 text-xs rounded-lg bg-cyan-950/70 border border-cyan-500/40 text-cyan-200 hover:bg-cyan-900/70 flex items-center gap-1.5 cursor-pointer"
                    >
                      <Volume2 className="w-3.5 h-3.5 shrink-0" />
                      <span>{language === 'bn' ? 'টিউন শুনুন' : 'Enable Tune'}</span>
                    </button>
                  )}
                {ownership.activeOwnerHostId && (
                  <button
                    type="button"
                    onClick={dockCallToChat}
                    className="px-3 py-1 text-xs rounded-lg border border-cyan-700/60 bg-cyan-950/40 text-cyan-200 hover:text-white cursor-pointer"
                    title={language === 'bn' ? 'চ্যাটে ফিরুন' : 'Return to chat window'}
                  >
                    {language === 'bn' ? 'চ্যাটে ফিরুন' : 'In Chat'}
                  </button>
                )}
                <button
                  onClick={() => setIsCallModalOpen(false)}
                  className="px-3 py-1 text-xs rounded-lg border border-slate-800 text-slate-400 hover:text-white cursor-pointer"
                  title="Minimize window"
                >
                  Minimize
                </button>
              </div>
            </div>

            {deviceError && (
              <div className="p-3 bg-amber-950/40 border-b border-amber-900 text-xs text-amber-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{deviceError}</span>
              </div>
            )}

            <div className="flex-1 bg-[#050811] relative p-4 flex items-center justify-center min-h-[340px]">
              {activeCall.mediaKind === 'video' ? (
                <video
                  autoPlay
                  playsInline
                  ref={remoteVideoRef}
                  className="w-full h-full object-contain rounded-2xl max-h-[500px]"
                />
              ) : (
                <div className="text-center space-y-4 py-12">
                  <div className="w-24 h-24 rounded-3xl bg-gradient-to-tr from-violet-600 to-cyan-500 p-1 mx-auto shadow-2xl">
                    <AvatarView
                      avatar={activeCall.initiator.id === user.id ? activeCall.callee.avatar : activeCall.initiator.avatar}
                      nickname={activeCall.initiator.id === user.id ? activeCall.callee.nickname : activeCall.initiator.nickname}
                      className="w-full h-full bg-[#0a0f1d] rounded-2xl text-4xl select-none"
                    />
                  </div>
                  <div>
                    <h4 className="text-lg font-bold text-white">
                      {activeCall.initiator.id === user.id ? activeCall.callee.nickname : activeCall.initiator.nickname}
                    </h4>
                    <p className="text-xs text-slate-400 font-mono mt-1">
                      {connectionState === 'connected'
                        ? language === 'bn'
                          ? `অডিও কল · ${formatTimer(callDuration)}`
                          : `Audio Calling · ${formatTimer(callDuration)}`
                        : language === 'bn'
                          ? 'সংযুক্ত হচ্ছে...'
                          : 'Connecting...'}
                    </p>
                  </div>
                </div>
              )}

              {localStream && activeCall.mediaKind === 'video' && (
                <div className="absolute bottom-6 right-6 w-36 sm:w-48 aspect-video rounded-xl border border-slate-700 bg-black overflow-hidden shadow-2xl">
                  <video
                    autoPlay
                    playsInline
                    muted
                    ref={localVideoRef}
                    className={`w-full h-full object-cover transform -scale-x-100 ${cameraActive ? 'block' : 'hidden'}`}
                  />
                  {!cameraActive && (
                    <div className="w-full h-full bg-slate-900 flex items-center justify-center text-xs text-slate-400">
                      Camera Off
                    </div>
                  )}
                  <div className="absolute bottom-1 left-2 text-[10px] text-white/80 font-mono bg-black/60 px-1 rounded">
                    You ({cameraActive ? 'Cam On' : 'Cam Off'})
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 bg-[#0c1222] border-t border-slate-800 flex items-center justify-center gap-3">
              {activeCall.mediaKind === 'video' && (
                <Button
                  size="md"
                  variant={cameraActive ? 'secondary' : 'danger'}
                  onClick={toggleCamera}
                >
                  {cameraActive ? <Video className="w-4 h-4 mr-1.5" /> : <VideoOff className="w-4 h-4 mr-1.5" />}
                  <span>{cameraActive ? 'Camera On' : 'Camera Off'}</span>
                </Button>
              )}

              <Button
                size="md"
                variant={micActive ? 'secondary' : 'danger'}
                onClick={toggleMic}
              >
                {micActive ? <Mic className="w-4 h-4 mr-1.5" /> : <MicOff className="w-4 h-4 mr-1.5" />}
                <span>{micActive ? 'Mic Mute' : 'Mic Unmuted'}</span>
              </Button>

              <Button size="md" variant="danger" onClick={() => handleEndCall('User pressed End Call')}>
                <PhoneOff className="w-4 h-4 mr-1.5" />
                <span>End Call</span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </CallContext.Provider>
  );
};

export const useCall = () => {
  const context = useContext(CallContext);
  if (!context) {
    throw new Error('useCall must be used within a CallProvider');
  }
  return context;
};

export const useOptionalCall = () => {
  return useContext(CallContext);
};
