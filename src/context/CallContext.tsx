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
import { CallSessionData, CallMediaKind, CallSessionStatus } from '../types';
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
  X,
} from 'lucide-react';

interface CallContextType {
  activeCall: CallSessionData | null;
  callStatus: CallSessionStatus;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  cameraActive: boolean;
  micActive: boolean;
  connectionState: RTCPeerConnectionState;
  deviceError: string | null;
  callNotice: CallNoticePayload | null;
  showCallNotice: (message: string, requiresRegistration?: boolean) => void;
  clearCallNotice: () => void;
  initiateCall: (params: {
    calleeId: string;
    calleeNickname: string;
    calleeAvatar: string;
    mediaKind: CallMediaKind;
    conversationId?: string;
    partnerIsGuest?: boolean;
    partnerAudioCallEnabled?: boolean;
    partnerVideoCallEnabled?: boolean;
  }) => Promise<{ success: boolean; code?: string; requiresRegistration?: boolean; error?: string }>;
  acceptIncomingCall: () => Promise<void>;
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

  const [callDuration, setCallDuration] = useState(0);
  const durationTimerRef = useRef<NodeJS.Timeout | null>(null);
  const modalCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoOpenedCallIdRef = useRef<string | null>(null);
  const languageRef = useRef(language);
  const userIdRef = useRef<string | undefined>(user?.id);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    userIdRef.current = user?.id;
  }, [user?.id]);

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

  // Subscribe to SSE incoming calls & signals when user has an active registered or guest session
  useEffect(() => {
    if (!user || !user.id || !hasActiveSession) {
      setActiveCall(null);
      setIncomingCall(null);
      setCallStatus('idle');
      setIsCallModalOpen(false);
      setIsCallingInProgress(false);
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
    });

    const unsubClearIncoming = webrtcService.onClearIncoming(() => {
      setIncomingCall(null);
    });

    const unsubMissedCall = webrtcService.onMissedCall((missedCall) => {
      if (cancelled) return;
      setIncomingCall((prev) => (prev?.callId === missedCall.callId ? null : prev));
      processMissedCalls([missedCall]);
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

        if (modalCloseTimerRef.current) {
          clearTimeout(modalCloseTimerRef.current);
        }
        modalCloseTimerRef.current = setTimeout(() => {
          setIsCallModalOpen(false);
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
          setIsCallModalOpen(true);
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

  // Bind local stream to video ref
  useEffect(() => {
    if (localVideoRef.current && localStream) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream]);

  // Bind remote stream to video/audio refs when modal opens
  useEffect(() => {
    if (isCallModalOpen && remoteStream) {
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = remoteStream;
      }
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = remoteStream;
      }
    }
  }, [isCallModalOpen, remoteStream]);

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
        autoOpenedCallIdRef.current = res.call.callId;
        setActiveCall(res.call);
        setCallStatus('ringing');
        setIsCallModalOpen(true);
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
    [user, hasActiveSession, isCallingInProgress, language, router]
  );

  /**
   * Recipient accepts call
   */
  const handleAcceptIncomingCall = useCallback(async () => {
    if (!incomingCall) return;

    const gate = evaluateIncomingCallAcceptGate({
      currentUser: user,
      hasActiveSession,
      mediaKind: incomingCall.mediaKind,
      initiatorIsGuest: incomingCall.initiator?.isGuest,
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

    if (modalCloseTimerRef.current) {
      clearTimeout(modalCloseTimerRef.current);
      modalCloseTimerRef.current = null;
    }

    setDeviceError(null);
    setCallNotice(null);
    setCallDuration(0);

    const mediaRes = await webrtcService.acquireLocalMedia({
      video: incomingCall.mediaKind === 'video',
      audio: true,
    });

    if (!mediaRes.success) {
      setDeviceError(mediaRes.error || 'Unable to access microphone/camera.');
      await webrtcService.rejectCall(incomingCall.callId, user.id, 'Permission denied');
      setIncomingCall(null);
      return;
    }

    setLocalStream(mediaRes.stream || null);
    setCameraActive(incomingCall.mediaKind === 'video');
    setMicActive(true);

    await webrtcService.initPeerConnection(incomingCall.callId, user.id);

    const res = await webrtcService.acceptCall(incomingCall.callId, user.id);
    if (res.success && res.call) {
      autoOpenedCallIdRef.current = res.call.callId;
      setActiveCall(res.call);
      setCallStatus('connecting');
      setIncomingCall(null);
      setIsCallModalOpen(true);
    } else {
      const mappedError = mapCallServerErrorMessage(res.code, res.error, language);
      const needsReg = res.code === 'GUEST_VIDEO_CALL_FORBIDDEN';
      setDeviceError(mappedError);
      setCallNotice({ message: mappedError, requiresRegistration: needsReg });
      if (needsReg) {
        router?.navigate('/user/register');
      }
      setIncomingCall(null);
      webrtcService.cleanupPeerConnection();
    }
  }, [incomingCall, user, hasActiveSession, language, router]);

  /**
   * Recipient rejects call
   */
  const handleRejectIncomingCall = useCallback(async () => {
    if (!incomingCall) return;
    await webrtcService.rejectCall(incomingCall.callId, user.id, 'Call declined');
    setIncomingCall(null);
  }, [incomingCall, user.id]);

  /**
   * End call
   */
  const handleEndCall = useCallback(
    async (reason = 'Call hung up') => {
      const call = activeCall || incomingCall;
      if (call) {
        const finalReason =
          call.status === 'ringing' && call.initiator.id === user.id ? 'Call cancelled' : reason;
        await webrtcService.endCall(call.callId, user.id, finalReason);
      }
      webrtcService.cleanupPeerConnection();
      setActiveCall(null);
      setIncomingCall(null);
      setCallStatus('ended');
      setLocalStream(null);
      setRemoteStream(null);
      setIsCallModalOpen(false);
      setIsCallingInProgress(false);
      if (durationTimerRef.current) {
        clearInterval(durationTimerRef.current);
        durationTimerRef.current = null;
      }
    },
    [activeCall, incomingCall, user.id]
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

  return (
    <CallContext.Provider
      value={{
        activeCall,
        callStatus,
        localStream,
        remoteStream,
        cameraActive,
        micActive,
        connectionState,
        deviceError,
        callNotice,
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

      {/* Calling Restriction / Registration Prompt Toast */}
      {callNotice && (
        <div
          role="alert"
          data-testid="call-notice-toast"
          className="fixed top-6 left-1/2 -translate-x-1/2 z-[90] max-w-md w-[calc(100vw-24px)] bg-[#0d1424] border border-amber-500/60 rounded-2xl p-4 shadow-2xl text-white"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 space-y-2">
              <p className="text-xs leading-relaxed text-amber-100">{callNotice.message}</p>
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

      {/* Incoming Call Banner */}
      {incomingCall && (
        <div className="fixed top-6 right-6 z-[80] max-w-sm w-full bg-[#0d1424] border-2 border-cyan-500 rounded-2xl p-5 shadow-2xl shadow-cyan-950/80 animate-bounce duration-1000">
          <div className="flex items-center gap-3 mb-3">
            <AvatarView
              avatar={incomingCall.initiator.avatar}
              nickname={incomingCall.initiator.nickname}
              className="w-12 h-12 rounded-2xl bg-cyan-950 border border-cyan-500 text-2xl shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-xs font-mono text-cyan-400 uppercase tracking-wider">
                <PhoneIncoming className="w-3.5 h-3.5 animate-pulse" />
                <span>Incoming {incomingCall.mediaKind === 'video' ? 'Video' : 'Audio'} Call</span>
              </div>
              <h3 className="text-base font-bold text-white truncate">
                {incomingCall.initiator.nickname}
              </h3>
            </div>
          </div>

          {user.isGuest && incomingCall.mediaKind === 'video' ? (
            <p className="text-xs text-amber-300 bg-amber-950/40 border border-amber-500/40 rounded-lg p-2.5 mb-4">
              {language === 'bn'
                ? 'গেস্ট অ্যাকাউন্টে ভিডিও কল গ্রহণ করা যায় না। ভিডিও কল করতে ফ্রি অ্যাকাউন্ট তৈরি করুন।'
                : 'Guest accounts cannot accept video calls. Register a free account to unlock video calls.'}
            </p>
          ) : (
            <p className="text-xs text-slate-400 mb-4">
              {language === 'bn'
                ? 'একটি নতুন কল এসেছে। রিসিভ করতে সম্মতি দিন।'
                : 'Incoming 1-on-1 WebRTC call session. Click Accept to establish peer connection.'}
            </p>
          )}

          <div className="flex items-center gap-2">
            {user.isGuest && incomingCall.mediaKind === 'video' ? (
              <Button
                variant="primary"
                size="md"
                className="flex-1"
                onClick={() => {
                  setIncomingCall(null);
                  router?.navigate('/user/register');
                }}
              >
                <UserPlus className="w-4 h-4 mr-1.5" />
                <span>{language === 'bn' ? 'রেজিস্টার করুন' : 'Register'}</span>
              </Button>
            ) : (
              <Button
                variant="accent"
                size="md"
                className="flex-1 bg-emerald-600 hover:bg-emerald-500"
                onClick={handleAcceptIncomingCall}
              >
                <PhoneCall className="w-4 h-4 mr-1.5" />
                <span>{language === 'bn' ? 'গ্রহণ করুন' : 'Accept'}</span>
              </Button>
            )}
            <Button
              variant="danger"
              size="md"
              className="flex-1"
              onClick={handleRejectIncomingCall}
            >
              <PhoneOff className="w-4 h-4 mr-1.5" />
              <span>{language === 'bn' ? 'প্রত্যাখ্যান' : 'Decline'}</span>
            </Button>
          </div>
        </div>
      )}

      {/* Active Call Modal */}
      {isCallModalOpen && activeCall && (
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
                          ? 'bg-amber-400 animate-ping'
                          : 'bg-cyan-400'
                      }`}
                    />
                    <span>
                      {callStatus === 'ringing'
                        ? language === 'bn'
                          ? 'কল বাজছে...'
                          : 'Ringing partner...'
                        : callStatus === 'connecting' || connectionState === 'connecting'
                        ? language === 'bn'
                          ? 'সংযুক্ত হচ্ছে...'
                          : 'Negotiating WebRTC ICE & DTLS...'
                        : connectionState === 'connected'
                        ? language === 'bn'
                          ? `সংযুক্ত (${formatTimer(callDuration)})`
                          : `Connected (${formatTimer(callDuration)})`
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
                    <span className="text-slate-600">·</span>
                    <span className="text-slate-500">ICE: {connectionState}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={() => setIsCallModalOpen(false)}
                  className="px-3 py-1 text-xs rounded-lg border border-slate-800 text-slate-400 hover:text-white"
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
                        ? `Audio stream connected · ${formatTimer(callDuration)}`
                        : 'WebRTC Peer Signaling Active...'}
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
