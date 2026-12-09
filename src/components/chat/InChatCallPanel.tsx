import React, { useEffect, useRef, useState } from 'react';
import {
  PhoneCall,
  PhoneIncoming,
  PhoneOff,
  Video,
  VideoOff,
  Mic,
  MicOff,
  Minimize2,
  Maximize2,
  Expand,
  Volume2,
  UserPlus,
  AlertTriangle,
} from 'lucide-react';
import { AppLanguage, CallSessionData, CallSessionStatus } from '../../types';
import { CallPresentationMode } from '../../context/CallContext';
import { formatCallOutcomeMessage } from '../../lib/callingPreferences';
import { normalizeCallerTune, normalizeRingtone } from '../../lib/callAudio';
import { AvatarView } from '../common/AvatarView';
import { Button } from '../ui/Button';

export interface InChatCallPanelProps {
  mode: 'incoming' | 'active';
  call: CallSessionData;
  callStatus: CallSessionStatus;
  connectionState: RTCPeerConnectionState;
  callDuration: number;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  cameraActive: boolean;
  micActive: boolean;
  deviceError: string | null;
  audioAutoplayBlocked: boolean;
  isAcceptingIncoming: boolean;
  currentUser: {
    id: string;
    isGuest?: boolean;
    callerTune?: string;
    ringtone?: string;
  };
  language: AppLanguage;
  onAcceptIncoming: (preferredPresentation?: CallPresentationMode) => Promise<void> | void;
  onRejectIncoming: () => Promise<void> | void;
  onEndCall: (reason?: string) => Promise<void> | void;
  onToggleCamera: () => void;
  onToggleMic: () => void;
  onUnlockAudio: () => Promise<boolean>;
  onExpandToFullscreen: () => void;
  onRegisterForVideo?: () => void;
}

function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export const InChatCallPanel: React.FC<InChatCallPanelProps> = ({
  mode,
  call,
  callStatus,
  connectionState,
  callDuration,
  localStream,
  remoteStream,
  cameraActive,
  micActive,
  deviceError,
  audioAutoplayBlocked,
  isAcceptingIncoming,
  currentUser,
  language,
  onAcceptIncoming,
  onRejectIncoming,
  onEndCall,
  onToggleCamera,
  onToggleMic,
  onUnlockAudio,
  onExpandToFullscreen,
  onRegisterForVideo,
}) => {
  const [isPanelMinimized, setIsPanelMinimized] = useState(false);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);

  const isCaller = call.initiator?.id === currentUser.id;
  const partner = isCaller ? call.callee : call.initiator;
  const isGuestUser = currentUser.isGuest === true;
  const isVideoCall = call.mediaKind === 'video';

  // Reset compact minimized state when a new call arrives or call finishes
  useEffect(() => {
    setIsPanelMinimized(false);
  }, [call.callId]);

  // Attach local camera stream whenever expanded video stage mounts or stream updates
  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream || null;
    }
  }, [localStream, isPanelMinimized, mode, isVideoCall]);

  // Attach remote stream to video element (muted so audio stays on CallContext's single remoteAudioRef)
  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream || null;
    }
  }, [remoteStream, isPanelMinimized, mode, isVideoCall]);

  const formattedTimer = formatCallDuration(callDuration);
  const isTerminal =
    mode === 'active' &&
    (callStatus === 'ended' ||
      callStatus === 'rejected' ||
      callStatus === 'missed' ||
      callStatus === 'failed');

  const isOutgoingRinging = mode === 'active' && callStatus === 'ringing' && isCaller;
  const isConnected = connectionState === 'connected' || callStatus === 'active';

  const statusText = (() => {
    if (isOutgoingRinging) {
      if (language === 'bn') {
        return isVideoCall ? 'ভিডিও কল করা হচ্ছে...' : 'অডিও কল করা হচ্ছে...';
      }
      return isVideoCall ? 'Calling video...' : 'Calling...';
    }
    if (!isConnected) {
      return language === 'bn' ? 'সংযুক্ত হচ্ছে...' : 'Connecting...';
    }
    if (language === 'bn') {
      return isVideoCall ? `ভিডিও কল · ${formattedTimer}` : `অডিও কল · ${formattedTimer}`;
    }
    return isVideoCall ? `Video Call · ${formattedTimer}` : `Audio Call · ${formattedTimer}`;
  })();

  // 1. Incoming Call UI inside the matching Private Chat Window
  if (mode === 'incoming') {
    const showRingtoneUnlock =
      audioAutoplayBlocked && normalizeRingtone(currentUser.ringtone as any, 'default') !== 'off';
    const guestVideoBlocked = isGuestUser && isVideoCall;

    return (
      <section
        aria-label="In-chat incoming call"
        data-testid="in-chat-incoming-call"
        className="shrink-0 bg-[#0b1325] border-b border-cyan-500/40 px-3.5 py-3 text-white"
      >
        <div className="flex items-center gap-3">
          <AvatarView
            avatar={call.initiator.avatar}
            nickname={call.initiator.nickname}
            className="w-11 h-11 rounded-2xl bg-cyan-950 border border-cyan-500/50 text-xl shrink-0"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-xs font-medium text-cyan-300">
              {isVideoCall ? (
                <Video className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <PhoneIncoming className="w-3.5 h-3.5 shrink-0" />
              )}
              <span className="truncate">
                {language === 'bn'
                  ? isVideoCall
                    ? 'ইনকামিং ভিডিও কল'
                    : 'ইনকামিং অডিও কল'
                  : isVideoCall
                  ? 'Incoming Video Call'
                  : 'Incoming Audio Call'}
              </span>
            </div>
            <h3 className="text-sm font-semibold text-white truncate mt-0.5">
              {call.initiator.nickname}
            </h3>
          </div>
        </div>

        {showRingtoneUnlock && (
          <button
            type="button"
            onClick={() => void onUnlockAudio()}
            className="w-full mt-2.5 px-3 py-1.5 rounded-lg bg-cyan-950/60 border border-cyan-500/35 text-xs font-medium text-cyan-200 hover:bg-cyan-900/60 flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
          >
            <Volume2 className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
            <span>{language === 'bn' ? 'রিংটোন শুনতে ট্যাপ করুন' : 'Tap to enable ringtone sound'}</span>
          </button>
        )}

        {guestVideoBlocked && (
          <p className="mt-2.5 text-xs text-amber-200 bg-amber-950/40 border border-amber-500/40 rounded-lg px-2.5 py-2">
            {language === 'bn'
              ? 'গেস্ট অ্যাকাউন্টে ভিডিও কল গ্রহণ করা যায় না। ভিডিও কল করতে ফ্রি অ্যাকাউন্ট তৈরি করুন।'
              : 'Guest accounts cannot accept video calls. Register a free account to unlock video calls.'}
          </p>
        )}

        <div className="flex items-center gap-2 mt-3">
          {guestVideoBlocked ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              className="flex-1 min-h-[40px] whitespace-nowrap"
              onClick={() => onRegisterForVideo?.()}
            >
              <UserPlus className="w-4 h-4 mr-1.5 shrink-0" />
              <span>{language === 'bn' ? 'রেজিস্টার করুন' : 'Register'}</span>
            </Button>
          ) : (
            <Button
              type="button"
              variant="accent"
              size="sm"
              disabled={isAcceptingIncoming}
              className="flex-1 min-h-[40px] bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 whitespace-nowrap"
              onClick={() => void onAcceptIncoming('in_chat')}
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
            type="button"
            variant="danger"
            size="sm"
            disabled={isAcceptingIncoming}
            className="flex-1 min-h-[40px] whitespace-nowrap"
            onClick={() => void onRejectIncoming()}
          >
            <PhoneOff className="w-4 h-4 mr-1.5 shrink-0" />
            <span>{language === 'bn' ? 'প্রত্যাখ্যান' : 'Decline'}</span>
          </Button>
        </div>
      </section>
    );
  }

  // 2. Brief Terminal Outcome Strip (ended / rejected / missed / failed)
  if (isTerminal) {
    const outcomeText =
      callStatus === 'rejected'
        ? formatCallOutcomeMessage(call.outcome || 'declined', partner?.nickname, language)
        : callStatus === 'missed'
        ? formatCallOutcomeMessage('no_answer', partner?.nickname, language)
        : formatCallOutcomeMessage(call.outcome || 'ended', partner?.nickname, language);

    return (
      <section
        aria-label="Call status outcome"
        data-testid="in-chat-call-outcome"
        className="shrink-0 bg-[#0b1325] border-b border-slate-800 px-3.5 py-2.5 text-xs text-slate-300 flex items-center justify-between gap-2"
      >
        <span className="truncate font-medium">{outcomeText}</span>
      </section>
    );
  }

  // 3. Minimized-within-chat compact bar (keeps WebRTC/streams alive while yielding chat space)
  if (isPanelMinimized) {
    return (
      <section
        aria-label="Minimized in-chat call"
        data-testid="in-chat-call-minimized"
        className="shrink-0 bg-[#0b1325] border-b border-slate-800 px-3 py-2 text-white flex items-center justify-between gap-2"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <AvatarView
            avatar={partner?.avatar || '👤'}
            nickname={partner?.nickname || 'User'}
            className="w-7 h-7 rounded-lg bg-slate-800 border border-slate-700 text-sm shrink-0"
          />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold text-white truncate">
              {partner?.nickname || 'User'}
            </div>
            <div className="text-[11px] text-cyan-300 truncate tabular-nums">
              {statusText}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!isOutgoingRinging && (
            <button
              type="button"
              onClick={onToggleMic}
              className={`p-2 rounded-lg border text-xs transition-colors cursor-pointer ${
                micActive
                  ? 'border-slate-700 bg-slate-800/80 text-slate-200 hover:bg-slate-700'
                  : 'border-rose-500/60 bg-rose-950/60 text-rose-200 hover:bg-rose-900/60'
              }`}
              aria-label={micActive ? 'Mute microphone' : 'Unmute microphone'}
              title={micActive ? 'Mute microphone' : 'Unmute microphone'}
            >
              {micActive ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
            </button>
          )}
          <button
            type="button"
            onClick={() => setIsPanelMinimized(false)}
            className="p-2 rounded-lg border border-slate-700 bg-slate-800/80 text-cyan-300 hover:text-white hover:bg-slate-700 transition-colors cursor-pointer"
            aria-label={language === 'bn' ? 'কল প্যানেল বড় করুন' : 'Restore call view'}
            title={language === 'bn' ? 'কল প্যানেল বড় করুন' : 'Restore call view'}
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() =>
              void onEndCall(isOutgoingRinging ? 'Call cancelled' : 'User pressed End Call')
            }
            className="p-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white transition-colors cursor-pointer"
            aria-label={isOutgoingRinging ? 'Cancel call' : 'End call'}
            title={isOutgoingRinging ? 'Cancel call' : 'End call'}
          >
            <PhoneOff className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>
    );
  }

  // 4. Expanded In-Chat Outgoing / Active Call Stage
  const showCallerTuneUnlock =
    audioAutoplayBlocked &&
    isOutgoingRinging &&
    normalizeCallerTune(currentUser.callerTune as any, 'default') !== 'off';

  return (
    <section
      aria-label="In-chat call controls"
      data-testid="in-chat-active-call"
      className="shrink-0 bg-[#0b1325] border-b border-slate-800 px-3 py-3 text-white space-y-2.5"
    >
      {deviceError && (
        <div className="px-2.5 py-2 rounded-lg bg-amber-950/45 border border-amber-700/60 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="truncate">{deviceError}</span>
        </div>
      )}

      {isVideoCall && !isOutgoingRinging ? (
        /* Active / Connecting In-Chat Video Stage */
        <div className="space-y-2.5">
          <div className="relative w-full aspect-video max-h-[210px] sm:max-h-[245px] bg-[#050811] rounded-xl overflow-hidden border border-slate-800">
            {remoteStream ? (
              <video
                ref={remoteVideoRef}
                data-testid="in-chat-remote-video"
                autoPlay
                playsInline
                muted
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center gap-2 px-4 text-center">
                <AvatarView
                  avatar={partner?.avatar || '👤'}
                  nickname={partner?.nickname || 'User'}
                  className="w-14 h-14 rounded-2xl bg-slate-900 border border-slate-700 text-2xl"
                />
                <span className="text-xs text-slate-300 font-medium">
                  {language === 'bn' ? 'ভিডিও সংযোগ হচ্ছে...' : 'Connecting video...'}
                </span>
              </div>
            )}

            {/* Measured contrast scrim top overlay */}
            <div className="absolute inset-x-0 top-0 bg-gradient-to-b from-black/80 via-black/40 to-transparent px-3 py-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate">
                  {partner?.nickname || 'User'}
                </div>
                <div className="text-[11px] text-cyan-200 tabular-nums truncate">
                  {statusText}
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setIsPanelMinimized(true)}
                  className="p-1.5 rounded-lg bg-black/50 hover:bg-black/75 text-slate-200 hover:text-white transition-colors cursor-pointer"
                  aria-label={language === 'bn' ? 'মিনিমাইজ করুন' : 'Minimize call view'}
                  title={language === 'bn' ? 'মিনিমাইজ করুন' : 'Minimize call view'}
                >
                  <Minimize2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={onExpandToFullscreen}
                  className="p-1.5 rounded-lg bg-black/50 hover:bg-black/75 text-slate-200 hover:text-white transition-colors cursor-pointer"
                  aria-label={language === 'bn' ? 'ফুল স্ক্রিন' : 'Full screen'}
                  title={language === 'bn' ? 'ফুল স্ক্রিন' : 'Full screen'}
                >
                  <Expand className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Local Picture-in-Picture preview */}
            {localStream && (
              <div className="absolute bottom-2.5 right-2.5 w-20 sm:w-28 aspect-video rounded-lg border border-slate-700 bg-black overflow-hidden shadow-lg">
                <video
                  ref={localVideoRef}
                  data-testid="in-chat-local-video"
                  autoPlay
                  playsInline
                  muted
                  className={`w-full h-full object-cover transform -scale-x-100 ${
                    cameraActive ? 'block' : 'hidden'
                  }`}
                />
                {!cameraActive && (
                  <div className="w-full h-full bg-slate-900 flex items-center justify-center text-[10px] text-slate-400">
                    {language === 'bn' ? 'ক্যামেরা বন্ধ' : 'Camera Off'}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={cameraActive ? 'secondary' : 'danger'}
              onClick={onToggleCamera}
              className="min-h-[38px] whitespace-nowrap"
            >
              {cameraActive ? <Video className="w-4 h-4 mr-1.5 shrink-0" /> : <VideoOff className="w-4 h-4 mr-1.5 shrink-0" />}
              <span>{cameraActive ? (language === 'bn' ? 'ক্যামেরা' : 'Camera') : (language === 'bn' ? 'ক্যামেরা বন্ধ' : 'Cam Off')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant={micActive ? 'secondary' : 'danger'}
              onClick={onToggleMic}
              className="min-h-[38px] whitespace-nowrap"
            >
              {micActive ? <Mic className="w-4 h-4 mr-1.5 shrink-0" /> : <MicOff className="w-4 h-4 mr-1.5 shrink-0" />}
              <span>{micActive ? (language === 'bn' ? 'মিউট' : 'Mute') : (language === 'bn' ? 'আনমিউট' : 'Unmute')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="danger"
              onClick={() => void onEndCall('User pressed End Call')}
              className="min-h-[38px] whitespace-nowrap"
            >
              <PhoneOff className="w-4 h-4 mr-1.5 shrink-0" />
              <span>{language === 'bn' ? 'শেষ করুন' : 'End'}</span>
            </Button>
          </div>
        </div>
      ) : (
        /* Outgoing Ringing (Audio or Video) OR Active Audio Call */
        <div className="space-y-2.5">
          <div className="flex items-center gap-3">
            <AvatarView
              avatar={partner?.avatar || '👤'}
              nickname={partner?.nickname || 'User'}
              className="w-11 h-11 rounded-2xl bg-slate-800 border border-slate-700 text-xl shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-white truncate">
                {partner?.nickname || 'User'}
              </div>
              <div className="text-xs text-cyan-300 truncate tabular-nums mt-0.5">
                {statusText}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {!isOutgoingRinging && (
                <button
                  type="button"
                  onClick={() => setIsPanelMinimized(true)}
                  className="p-1.5 rounded-lg border border-slate-700 bg-slate-800/70 text-slate-300 hover:text-white cursor-pointer transition-colors"
                  aria-label={language === 'bn' ? 'মিনিমাইজ করুন' : 'Minimize call view'}
                  title={language === 'bn' ? 'মিনিমাইজ করুন' : 'Minimize call view'}
                >
                  <Minimize2 className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={onExpandToFullscreen}
                className="p-1.5 rounded-lg border border-slate-700 bg-slate-800/70 text-slate-300 hover:text-white cursor-pointer transition-colors"
                aria-label={language === 'bn' ? 'ফুল স্ক্রিন' : 'Full screen'}
                title={language === 'bn' ? 'ফুল স্ক্রিন' : 'Full screen'}
              >
                <Expand className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {showCallerTuneUnlock && (
            <button
              type="button"
              onClick={() => void onUnlockAudio()}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-800/90 border border-slate-700 text-xs font-medium text-cyan-200 hover:bg-slate-700 flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              <Volume2 className="w-3.5 h-3.5 shrink-0" />
              <span>{language === 'bn' ? 'কলার টিউন চালু করতে ট্যাপ করুন' : 'Tap to enable caller tune'}</span>
            </button>
          )}

          <div className="flex items-center justify-center gap-2">
            {!isOutgoingRinging && (
              <Button
                type="button"
                size="sm"
                variant={micActive ? 'secondary' : 'danger'}
                onClick={onToggleMic}
                className="flex-1 min-h-[38px] whitespace-nowrap"
              >
                {micActive ? <Mic className="w-4 h-4 mr-1.5 shrink-0" /> : <MicOff className="w-4 h-4 mr-1.5 shrink-0" />}
                <span>{micActive ? (language === 'bn' ? 'মিউট' : 'Mute') : (language === 'bn' ? 'আনমিউট' : 'Unmute')}</span>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="danger"
              onClick={() =>
                void onEndCall(isOutgoingRinging ? 'Call cancelled' : 'User pressed End Call')
              }
              className="flex-1 min-h-[38px] whitespace-nowrap"
            >
              <PhoneOff className="w-4 h-4 mr-1.5 shrink-0" />
              <span>
                {isOutgoingRinging
                  ? language === 'bn'
                    ? 'কল বাতিল'
                    : 'Cancel Call'
                  : language === 'bn'
                  ? 'শেষ করুন'
                  : 'End Call'}
              </span>
            </Button>
          </div>
        </div>
      )}
    </section>
  );
};
