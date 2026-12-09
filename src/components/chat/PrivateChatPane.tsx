import React, { useState, useEffect, useRef, useId } from 'react';
import { ChatMessage } from '../../types';
import { messagingService, LinkPreviewData, GifItem } from '../../services/messagingService';
import { formatDhakaTime } from '../../utils/date';
import { getGenderInfo } from '../../pages/PublicChatPage';
import { EmojiPicker } from './EmojiPicker';
import { GifPicker } from './GifPicker';
import { TypingIndicator } from './TypingIndicator';
import { SecureMediaRenderer } from './SecureMediaRenderer';
import { ComposerAttachmentPreview } from './ComposerAttachmentPreview';
import { InChatCallPanel } from './InChatCallPanel';
import { useChatMediaAttachment } from '../../hooks/useChatMediaAttachment';
import {
  IMAGE_ACCEPT_ATTRIBUTE,
  ATTACHMENT_ACCEPT_ATTRIBUTE,
  SUPPORTED_IMAGE_FORMATS_TEXT,
  SUPPORTED_ALL_FORMATS_TEXT,
} from '../../lib/mediaValidation';
import { Button } from '../ui/Button';
import { AvatarView } from '../common/AvatarView';
import { useCall } from '../../context/CallContext';
import { useOptionalRouter } from '../../context/RouterContext';
import {
  Send,
  ArrowLeft,
  Smile,
  Image as ImageIcon,
  Paperclip,
  Upload,
  Check,
  CheckCheck,
  RotateCcw,
  Shield,
  MessageSquare,
  Minimize2,
  Maximize2,
  X,
  Phone,
  Video,
  PhoneOff,
  Minus,
} from 'lucide-react';
import { formatCallHistoryText, CallActivityMetadata, sortMessagesChronologically } from '../../lib/callHistory';

interface PrivateChatPaneProps {
  conversationId: string;
  partner: {
    id: string;
    nickname: string;
    avatar: string;
    gender?: string;
    isGuest?: boolean;
  };
  currentUser: {
    id: string;
    nickname: string;
    avatar: string;
    isGuest?: boolean;
    callerTune?: string;
    ringtone?: string;
  };
  onClose: () => void;
  onMinimize?: () => void;
  onMaximize?: () => void;
  language: 'en' | 'bn';
}

export const PrivateChatPane: React.FC<PrivateChatPaneProps> = ({
  conversationId,
  partner,
  currentUser,
  onClose,
  onMinimize,
  onMaximize,
  language,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [loading, setLoading] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [partnerTyping, setPartnerTyping] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showGifPicker, setShowGifPicker] = useState(false);
  const [showImageMenu, setShowImageMenu] = useState(false);
  const [lastReadMessageId, setLastReadMessageId] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const typingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastTypingSentAtRef = useRef<number>(0);
  const typingActiveRef = useRef<boolean>(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);

  const hostId = useId();
  const router = useOptionalRouter();
  const {
    initiateCall,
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
    audioAutoplayBlocked,
    callPresentation,
    incomingCallOwnerHostId,
    activeCallOwnerHostId,
    registerChatCallHost,
    expandCallToFullscreen,
    acceptIncomingCall,
    rejectIncomingCall,
    endCurrentCall,
    toggleCamera,
    toggleMic,
    unlockCallAudio,
    isCallModalOpen,
    showCallNotice,
  } = useCall();
  const [isStartingCall, setIsStartingCall] = useState<'audio' | 'video' | null>(null);

  useEffect(() => {
    return registerChatCallHost({
      hostId,
      conversationId,
      resolvedConversationId: activeConversationId,
      partnerId: partner.id,
    });
  }, [registerChatCallHost, hostId, conversationId, activeConversationId, partner.id]);

  const isGuestUser = currentUser.isGuest === true;
  const isPartnerKnownGuest = partner.isGuest === true;
  const isCallBlocked = Boolean(activeCall || incomingCall || isCallModalOpen || isStartingCall);
  const canInitiateAudio = !isCallBlocked;
  const canInitiateVideo = !isGuestUser && !isPartnerKnownGuest && !isCallBlocked;

  const ownsIncomingCall = Boolean(incomingCall && incomingCallOwnerHostId === hostId);
  const ownsActiveCall = Boolean(
    activeCall && callPresentation === 'in_chat' && activeCallOwnerHostId === hostId
  );

  const handleStartCall = async (mediaKind: 'audio' | 'video') => {
    if (isCallBlocked) {
      showCallNotice(
        language === 'bn' ? 'একটি কল ইতিমধ্যে চলছে বা প্রক্রিয়াধীন আছে।' : 'A call is already active or in progress.'
      );
      return;
    }

    setIsStartingCall(mediaKind);
    const res = await initiateCall({
      calleeId: partner.id,
      calleeNickname: partner.nickname,
      calleeAvatar: partner.avatar,
      mediaKind,
      conversationId: activeConversationId || conversationId,
      presentationMode: 'in_chat',
      partnerIsGuest: partner.isGuest,
    });
    setIsStartingCall(null);

    if (!res.success && res.error) {
      showCallNotice(res.error, res.requiresRegistration);
    }
  };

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
    contextType: 'conversation',
    contextId: activeConversationId,
    isGuest: currentUser.isGuest,
    userId: currentUser.id,
  });

  const partnerRef = useRef(partner);
  useEffect(() => {
    partnerRef.current = partner;
  }, [partner]);

  const scrollToBottom = (smooth = true) => {
    messagesEndRef.current?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto' });
  };

  // 1. Load History & Subscribe
  useEffect(() => {
    let cancel = false;
    let unsubscribeFn: (() => void) | null = null;

    async function init() {
      setLoading(true);
      setInitError(null);
      setActiveConversationId(null);

      const userOpts = { isGuest: currentUser.isGuest, userId: currentUser.id };
      const initRes = await messagingService.getOrCreateConversation(currentUser.id, partner.id, userOpts);
      if (cancel) return;

      if (!initRes.success) {
        setInitError(initRes.error || 'Failed to initialize conversation');
        setLoading(false);
        return;
      }

      const verifiedConvId = initRes.conversationId || conversationId;
      setActiveConversationId(verifiedConvId);

      const res = await messagingService.fetchConversationMessages(verifiedConvId, currentUser.id, userOpts);
      if (cancel) return;

      if (res.success) {
        if (res.messages.length > 0) {
          setMessages(sortMessagesChronologically(res.messages));
          // Mark newest incoming message as read
          const incoming = res.messages.filter((m) => m.senderId === partner.id);
          if (incoming.length > 0) {
            const latest = incoming[incoming.length - 1];
            messagingService.sendConversationRead(verifiedConvId, currentUser.id, latest.id, userOpts);
          }
        } else {
          const currentPartner = partnerRef.current;
          // Welcome message placeholder
          setMessages([
            {
              id: `welcome_${Date.now()}`,
              conversationId: verifiedConvId,
              senderId: currentPartner.id,
              senderNickname: currentPartner.nickname,
              senderAvatar: currentPartner.avatar,
              content:
                language === 'bn'
                  ? `হ্যালো! এখানে আমরা নিরাপদে ব্যক্তিগত বার্তা পাঠাতে পারি।`
                  : `Hello! We can now exchange private messages here securely.`,
              timestamp: new Date().toISOString(),
              isDirect: true,
              status: 'delivered',
            },
          ]);
        }
      } else {
        setInitError(res.error || 'Failed to fetch conversation history');
      }
      setLoading(false);
      setTimeout(() => scrollToBottom(false), 50);

      if (!cancel && res.success) {
        unsubscribeFn = messagingService.subscribeToConversation(verifiedConvId, currentUser.id, {
          onMessage: (newMsg) => {
            setMessages((prev) => {
              const cleaned = prev.filter((m) => !m.id.startsWith('welcome_'));
              if (cleaned.some((m) => m.id === newMsg.id)) return sortMessagesChronologically(cleaned);
              if (newMsg.clientNonce && cleaned.some((m) => m.clientNonce === newMsg.clientNonce)) {
                return sortMessagesChronologically(cleaned.map((m) => (m.clientNonce === newMsg.clientNonce ? newMsg : m)));
              }
              return sortMessagesChronologically([...cleaned, newMsg]);
            });

            if (newMsg.senderId === partner.id) {
              messagingService.sendConversationRead(verifiedConvId, currentUser.id, newMsg.id, userOpts);
            }

            setTimeout(() => scrollToBottom(true), 50);
          },
          onTyping: (typers) => {
            setPartnerTyping(typers.includes(partnerRef.current.nickname));
          },
          onRead: (receipt) => {
            if (receipt.userId === partner.id) {
              setLastReadMessageId(receipt.messageId);
            }
          },
        }, userOpts);
      }
    }

    init();

    return () => {
      cancel = true;
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (typingActiveRef.current && activeConversationId) {
        typingActiveRef.current = false;
        lastTypingSentAtRef.current = 0;
        void messagingService.sendConversationTyping(
          activeConversationId,
          currentUser.id,
          currentUser.nickname,
          false,
          { isGuest: currentUser.isGuest, userId: currentUser.id }
        );
      }
      if (unsubscribeFn) unsubscribeFn();
    };
  }, [conversationId, partner.id, currentUser.id, currentUser.isGuest, language]);

  useEffect(() => {
    const handleSync = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      const targetConvId = detail?.conversationId;
      if (activeConversationId && (!targetConvId || targetConvId === activeConversationId)) {
        const userOpts = { isGuest: currentUser.isGuest, userId: currentUser.id };
        void messagingService.fetchConversationMessages(activeConversationId, currentUser.id, userOpts).then((res) => {
          if (res.success && res.messages.length > 0) {
            setMessages(sortMessagesChronologically(res.messages));
          }
        });
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('vx:call-history-sync', handleSync as EventListener);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('vx:call-history-sync', handleSync as EventListener);
      }
    };
  }, [activeConversationId, currentUser.id, currentUser.isGuest]);

  const isComposerDisabled = loading || Boolean(initError) || !activeConversationId;

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setInputText(val);
    if (isComposerDisabled || !activeConversationId) return;

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);

    if (!val.trim()) {
      if (typingActiveRef.current) {
        typingActiveRef.current = false;
        lastTypingSentAtRef.current = 0;
        void messagingService.sendConversationTyping(
          activeConversationId,
          currentUser.id,
          currentUser.nickname,
          false,
          { isGuest: currentUser.isGuest, userId: currentUser.id }
        );
      }
      return;
    }

    const now = Date.now();
    if (!typingActiveRef.current || now - lastTypingSentAtRef.current >= 2000) {
      typingActiveRef.current = true;
      lastTypingSentAtRef.current = now;
      void messagingService.sendConversationTyping(
        activeConversationId,
        currentUser.id,
        currentUser.nickname,
        true,
        { isGuest: currentUser.isGuest, userId: currentUser.id }
      );
    }

    typingTimeoutRef.current = setTimeout(() => {
      typingTimeoutRef.current = null;
      if (activeConversationId && typingActiveRef.current) {
        typingActiveRef.current = false;
        lastTypingSentAtRef.current = 0;
        void messagingService.sendConversationTyping(
          activeConversationId,
          currentUser.id,
          currentUser.nickname,
          false,
          { isGuest: currentUser.isGuest, userId: currentUser.id }
        );
      }
    }, 2500);
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isComposerDisabled || !activeConversationId) return;
    const clean = inputText.trim();
    if (!canSendMessage(clean)) return;

    const tempId = `temp_${Date.now()}`;
    const nonce = `nonce_dm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const mediaToSend = stagedMedia;

    const optimisticMsg: ChatMessage = {
      id: tempId,
      conversationId: activeConversationId,
      senderId: currentUser.id,
      senderNickname: currentUser.nickname,
      senderAvatar: currentUser.avatar,
      recipientId: partner.id,
      content: clean,
      mediaUrl: mediaToSend?.url,
      mediaType: mediaToSend?.type,
      timestamp: new Date().toISOString(),
      status: 'sending',
      clientNonce: nonce,
    };

    setMessages((prev) => [...prev.filter((m) => !m.id.startsWith('welcome_')), optimisticMsg]);
    setInputText('');
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (typingActiveRef.current && activeConversationId) {
      typingActiveRef.current = false;
      lastTypingSentAtRef.current = 0;
      void messagingService.sendConversationTyping(
        activeConversationId,
        currentUser.id,
        currentUser.nickname,
        false,
        { isGuest: currentUser.isGuest, userId: currentUser.id }
      );
    }
    markSent();
    setShowEmojiPicker(false);
    setShowGifPicker(false);
    setShowImageMenu(false);
    setTimeout(() => scrollToBottom(true), 50);

    const result = await messagingService.sendConversationMessage(activeConversationId, {
      senderId: currentUser.id,
      senderNickname: currentUser.nickname,
      senderAvatar: currentUser.avatar,
      recipientId: partner.id,
      content: clean,
      mediaUrl: mediaToSend?.url,
      mediaType: mediaToSend?.type,
      clientNonce: nonce,
      senderType: currentUser.isGuest ? 'guest' : 'registered',
      isGuest: currentUser.isGuest,
    });

    if (result.success && result.message) {
      const confirmed = result.message;
      setMessages((prev) => {
        if (prev.some((m) => m.id === confirmed.id)) {
          return prev.filter((m) => m.id !== tempId);
        }
        return prev.map((m) =>
          m.id === tempId || (nonce && m.clientNonce === nonce)
            ? { ...confirmed, status: 'delivered' }
            : m
        );
      });
    } else {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === tempId ? { ...m, status: 'failed' } : m
        )
      );
    }
  };

  const handleRetryMessage = async (failedMsg: ChatMessage) => {
    if (!activeConversationId) return;
    setMessages((prev) =>
      prev.map((m) => (m.id === failedMsg.id ? { ...m, status: 'sending' } : m))
    );

    const result = await messagingService.sendConversationMessage(activeConversationId, {
      senderId: currentUser.id,
      senderNickname: currentUser.nickname,
      senderAvatar: currentUser.avatar,
      recipientId: partner.id,
      content: failedMsg.content,
      mediaUrl: failedMsg.mediaUrl,
      mediaType: failedMsg.mediaType,
      clientNonce: failedMsg.clientNonce,
      senderType: currentUser.isGuest ? 'guest' : 'registered',
      isGuest: currentUser.isGuest,
    });

    if (result.success && result.message) {
      const confirmed = result.message;
      setMessages((prev) => {
        if (prev.some((m) => m.id === confirmed.id)) {
          return prev.filter((m) => m.id !== failedMsg.id);
        }
        return prev.map((m) => (m.id === failedMsg.id ? { ...confirmed, status: 'delivered' } : m));
      });
    } else {
      setMessages((prev) =>
        prev.map((m) => (m.id === failedMsg.id ? { ...m, status: 'failed' } : m))
      );
    }
  };

  const handleClosePane = () => {
    removeAttachment();
    onClose();
  };

  const partnerGender = getGenderInfo(partner.gender);

  return (
    <div className="flex-1 flex flex-col h-full bg-[#0a0f1d] overflow-hidden">
      {/* Conversation Top Header */}
      <div className="p-3 bg-[#0d1424] border-b border-slate-800 flex items-center justify-between gap-3 shrink-0 h-14 sm:h-16">
        <div className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
          {!onMinimize && (
            <button
              onClick={handleClosePane}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
              title="Return to Public Chatroom"
              aria-label="Back"
            >
              <ArrowLeft className="w-5 h-5 text-cyan-400" />
            </button>
          )}
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <AvatarView avatar={partner.avatar} nickname={partner.nickname} className="w-8 h-8 rounded-full text-base shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <h2 className={`font-bold text-sm tracking-tight truncate ${partnerGender.textColor}`}>
                  {partner.nickname}
                </h2>
                {partnerGender.isDisclosed && partnerGender.icon && (
                  <span
                    className="text-[9px] px-1.5 py-0.2 rounded border font-mono shrink-0 hidden xs:inline-block"
                    style={{
                      color: partnerGender.colorHex,
                      borderColor: `${partnerGender.colorHex}50`,
                      backgroundColor: `${partnerGender.colorHex}15`,
                    }}
                  >
                    {partnerGender.icon} {partnerGender.label}
                  </span>
                )}
                <span className="text-[9px] text-slate-400 border border-slate-700/80 px-1 py-0.2 rounded bg-slate-800/40 shrink-0 hidden sm:inline-block">
                  {partner.isGuest ? 'Guest' : 'Member'}
                </span>
              </div>
              <div className="text-[10px] text-slate-400 flex items-center gap-1.5 mt-0.5 truncate">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                <span className="text-emerald-400 font-medium truncate">Direct 1-on-1 Session</span>
              </div>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            disabled={!canInitiateAudio}
            onClick={() => handleStartCall('audio')}
            className={`p-1.5 rounded-lg border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0 flex items-center justify-center ${
              isStartingCall === 'audio'
                ? 'bg-cyan-600 text-white border-cyan-500 animate-pulse'
                : 'border-slate-800 bg-[#101729] text-cyan-400 hover:text-white hover:bg-slate-800 hover:border-cyan-500/50'
            }`}
            title={canInitiateAudio ? (language === 'bn' ? 'অডিও কল শুরু করুন' : 'Start audio call') : (language === 'bn' ? 'কল ইতিমধ্যে চলছে' : 'A call is already active')}
            aria-label="Start audio call"
          >
            <Phone className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={!canInitiateVideo}
            onClick={() => handleStartCall('video')}
            className={`p-1.5 rounded-lg border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0 flex items-center justify-center ${
              isStartingCall === 'video'
                ? 'bg-violet-600 text-white border-violet-500 animate-pulse'
                : 'border-slate-800 bg-[#101729] text-violet-400 hover:text-white hover:bg-slate-800 hover:border-violet-500/50'
            }`}
            title={
              isGuestUser
                ? (language === 'bn' ? 'ভিডিও কলের জন্য রেজিস্ট্রেশন করুন' : 'Register to unlock video calls')
                : isPartnerKnownGuest
                ? (language === 'bn' ? 'অতিথি পার্টনারের সাথে ভিডিও কল সম্ভব নয়' : 'Video calls unavailable with guest partner')
                : canInitiateVideo
                ? (language === 'bn' ? 'ভিডিও কল শুরু করুন' : 'Start video call')
                : (language === 'bn' ? 'কল ইতিমধ্যে চলছে' : 'A call is already active')
            }
            aria-label="Start video call"
          >
            <Video className="w-4 h-4" />
          </button>

          {onMinimize && (
            <button
              type="button"
              onClick={onMinimize}
              className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 hover:border-slate-700 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
              title="Minimize"
              aria-label="Minimize chat"
            >
              <Minus className="w-4 h-4" />
            </button>
          )}
          {onMaximize && (
            <button
              type="button"
              onClick={onMaximize}
              className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 hover:border-slate-700 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
              title="Maximize to large tab"
              aria-label="Maximize chat"
            >
              <Maximize2 className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={handleClosePane}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 hover:bg-slate-800 hover:border-rose-500/50 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title="Close"
            aria-label="Close chat"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* In-Chat Call Presentation Panel (Incoming or Active/Outgoing owned by this conversation) */}
      {(ownsIncomingCall || ownsActiveCall) && (ownsIncomingCall ? incomingCall : activeCall) && (
        <InChatCallPanel
          mode={ownsIncomingCall ? 'incoming' : 'active'}
          call={(ownsIncomingCall ? incomingCall : activeCall)!}
          callStatus={callStatus}
          connectionState={connectionState}
          callDuration={callDuration}
          localStream={localStream}
          remoteStream={remoteStream}
          cameraActive={cameraActive}
          micActive={micActive}
          deviceError={deviceError}
          audioAutoplayBlocked={audioAutoplayBlocked}
          isAcceptingIncoming={isAcceptingIncoming}
          currentUser={currentUser}
          language={language}
          onAcceptIncoming={acceptIncomingCall}
          onRejectIncoming={rejectIncomingCall}
          onEndCall={endCurrentCall}
          onToggleCamera={toggleCamera}
          onToggleMic={toggleMic}
          onUnlockAudio={unlockCallAudio}
          onExpandToFullscreen={expandCallToFullscreen}
          onRegisterForVideo={() => {
            void rejectIncomingCall();
            router?.navigate('/user/register');
          }}
        />
      )}

      {/* Messages Scroll Area */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3 scrollbar-thin scrollbar-thumb-slate-800 scrollbar-track-transparent">
        {initError ? (
          <div className="py-8 flex flex-col items-center justify-center text-center text-rose-400 p-6 bg-rose-950/20 rounded-xl border border-rose-900/50 m-4">
            <Shield className="w-8 h-8 mb-2 text-rose-500" />
            <p className="font-semibold text-sm mb-1">{language === 'bn' ? 'চ্যাট শুরু করতে সমস্যা হয়েছে' : 'Conversation Initialization Failed'}</p>
            <p className="text-xs text-rose-300 font-mono">{initError}</p>
          </div>
        ) : loading ? (
          <div className="py-12 text-center text-xs text-slate-400 animate-pulse">Loading conversation history...</div>
        ) : (
          messages.map((msg, idx) => {
            const callMeta = msg.linkPreview?.callActivity as CallActivityMetadata | undefined;
            if (msg.isSystem && callMeta) {
              const text = formatCallHistoryText(callMeta, currentUser.id, language, partner.nickname);
              const isVideo = callMeta.mediaKind === 'video';
              const isMissedOrDeclinedOrBusy = ['no_answer', 'declined', 'busy', 'connected_elsewhere'].includes(callMeta.outcome);

              return (
                <div key={`${msg.id}-${idx}`} className="flex justify-center my-2">
                  <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#131b2e] border border-slate-800 text-slate-300 text-xs shadow-sm max-w-sm">
                    {isVideo ? (
                      <Video className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                    ) : isMissedOrDeclinedOrBusy ? (
                      <PhoneOff className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                    ) : (
                      <Phone className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    )}
                    <span className="font-medium truncate">{text}</span>
                    <span className="text-[10px] text-slate-400 font-mono shrink-0">
                      {formatDhakaTime(msg.timestamp, language).split(' ').slice(-1)[0]}
                    </span>
                  </div>
                </div>
              );
            }

            const isMe = msg.senderId === currentUser.id;
            const isDelivered = msg.status === 'delivered';
            const isSending = msg.status === 'sending';
            const isFailed = msg.status === 'failed';
            const isRead = isMe && isDelivered && (lastReadMessageId === msg.id || !!lastReadMessageId);
            const liveAvatar = isMe
              ? currentUser.avatar || msg.senderAvatar
              : msg.senderAvatar && msg.senderAvatar !== '👤' && msg.senderAvatar !== '⚡'
              ? msg.senderAvatar
              : partner.avatar || msg.senderAvatar;
            const liveNickname = isMe ? currentUser.nickname || msg.senderNickname : partner.nickname || msg.senderNickname;

            return (
              <div
                key={`${msg.id}-${idx}`}
                className={`flex items-start gap-2.5 max-w-xl ${isMe ? 'ml-auto flex-row-reverse' : ''}`}
              >
                <AvatarView avatar={liveAvatar} nickname={liveNickname} className="w-8 h-8 rounded-lg text-sm shrink-0 shadow-sm" />
                <div
                  className={`rounded-2xl px-3.5 py-2 text-xs leading-relaxed max-w-[85%] sm:max-w-md shadow-sm ${
                    isMe
                      ? 'bg-violet-600 text-white rounded-tr-none'
                      : 'bg-[#131c31] border border-slate-800 text-slate-200 rounded-tl-none'
                  }`}
                >
                  <div
                    className={`flex items-center justify-between gap-3 text-[9px] mb-0.5 ${
                      isMe ? 'text-violet-200' : 'text-slate-400'
                    }`}
                  >
                    <span className="font-semibold truncate max-w-[80px]">{msg.senderNickname}</span>
                    <span className="font-mono shrink-0">{formatDhakaTime(msg.timestamp, language)}</span>
                  </div>

                  {msg.content && <p className="break-words whitespace-pre-wrap">{msg.content}</p>}

                  {msg.mediaUrl && (
                    <div className="mt-2 rounded-lg overflow-hidden border border-slate-700/60 max-w-full">
                      <SecureMediaRenderer
                        mediaUrl={msg.mediaUrl}
                        mediaType={msg.mediaType}
                        alt="Shared attachment"
                        className="w-full max-h-48 object-contain bg-black/20"
                        isGuest={currentUser.isGuest}
                        userId={currentUser.id}
                      />
                    </div>
                  )}

                  {isMe && (
                    <div className="mt-1 flex items-center justify-end gap-1 text-[9px] font-mono">
                      {isSending && <span className="text-violet-300">Sending...</span>}
                      {isFailed && (
                        <button
                          type="button"
                          onClick={() => handleRetryMessage(msg)}
                          className="inline-flex items-center gap-0.5 text-rose-200 hover:text-white underline cursor-pointer"
                        >
                          <RotateCcw className="w-2.5 h-2.5" />
                          <span>Failed · Retry</span>
                        </button>
                      )}
                      {isDelivered && (
                        <span className="flex items-center gap-0.5" title={isRead ? 'Read by partner' : 'Delivered'}>
                          {isRead ? (
                            <>
                              <CheckCheck className="w-3 h-3 text-cyan-300" />
                              <span className="text-cyan-300 font-semibold uppercase">Read</span>
                            </>
                          ) : (
                            <>
                              <Check className="w-3 h-3 text-violet-200" />
                              <span className="text-violet-200 uppercase">Sent</span>
                            </>
                          )}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Typing Indicator */}
      {partnerTyping && !initError && (
        <div className="px-4 py-1 bg-[#090d18] border-t border-slate-800/60 text-[10px] text-cyan-400 flex items-center gap-2 shrink-0">
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-bounce" />
          <span className="truncate">{partner.nickname} is typing...</span>
        </div>
      )}

      {/* Attachment Staging & Upload Progress Preview */}
      <ComposerAttachmentPreview
        attachment={attachment}
        onCancel={cancelUpload}
        onRetry={retryUpload}
        onRemove={removeAttachment}
        compact={true}
      />

      {/* Composer */}
      <div className="p-2 sm:p-3 border-t border-slate-800 bg-[#0c1222] shrink-0 relative">
        <input
          ref={imageInputRef}
          type="file"
          accept={IMAGE_ACCEPT_ATTRIBUTE}
          className="hidden"
          data-testid="private-image-input"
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
          data-testid="private-attachment-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) {
              selectFile(file, 'attachment');
            }
          }}
        />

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
            data-testid="private-image-menu"
            className="absolute bottom-full left-2 mb-2 w-60 rounded-xl border border-slate-700/80 bg-[#0e1526] shadow-2xl p-1.5 z-40"
          >
            <button
              type="button"
              onClick={() => {
                setShowImageMenu(false);
                imageInputRef.current?.click();
              }}
              className="w-full flex items-start gap-2.5 p-2 rounded-lg hover:bg-slate-800/80 text-left transition-colors cursor-pointer"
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
              className="w-full flex items-start gap-2.5 p-2 rounded-lg hover:bg-slate-800/80 text-left transition-colors cursor-pointer"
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

        <form onSubmit={handleSendMessage} className="flex items-center gap-1.5 sm:gap-2">
          <div className="flex items-center gap-1 shrink-0">
            {/* 1. Emoji */}
            <button
              type="button"
              disabled={isComposerDisabled}
              onClick={() => {
                setShowEmojiPicker(!showEmojiPicker);
                setShowImageMenu(false);
                setShowGifPicker(false);
              }}
              className="p-2 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
              aria-label="Pick emoji"
              title="Emoji picker"
            >
              <Smile className="w-4 h-4" />
            </button>

            {/* 2. Image (Upload Image or Pick GIF) */}
            <button
              type="button"
              disabled={isComposerDisabled || isAttachmentBusy}
              onClick={() => {
                if (showGifPicker) {
                  setShowGifPicker(false);
                } else {
                  setShowImageMenu(!showImageMenu);
                }
                setShowEmojiPicker(false);
              }}
              className={`p-2 rounded-lg border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0 ${
                showImageMenu || showGifPicker
                  ? 'bg-fuchsia-600 text-white border-fuchsia-500'
                  : 'border-slate-800 bg-[#101729] text-slate-400 hover:text-white'
              }`}
              aria-label="Image or GIF attachment"
              title={`Image (${SUPPORTED_IMAGE_FORMATS_TEXT}) or GIF`}
            >
              <ImageIcon className="w-4 h-4" />
            </button>

            {/* 3. Unified Attachment Picker (Images, Video, Audio, Documents) */}
            <button
              type="button"
              disabled={isComposerDisabled}
              onClick={() => {
                setShowEmojiPicker(false);
                setShowImageMenu(false);
                setShowGifPicker(false);
                attachmentInputRef.current?.click();
              }}
              className="p-2 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-cyan-300 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
              aria-label="Attach file"
              title={`Attach file (${SUPPORTED_ALL_FORMATS_TEXT})`}
            >
              <Paperclip className="w-4 h-4" />
            </button>
          </div>

          {/* 4. Message Input */}
          <input
            type="text"
            disabled={isComposerDisabled}
            value={inputText}
            onChange={handleInputChange}
            placeholder={loading ? 'Loading...' : initError ? 'Error' : `Message...`}
            className="flex-1 min-w-0 bg-[#101729] border border-slate-800 rounded-lg px-3 py-2 text-xs sm:text-sm text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500 disabled:opacity-50 disabled:cursor-not-allowed"
          />

          {/* 5. Send */}
          <button 
            type="submit" 
            disabled={isComposerDisabled || !canSendMessage(inputText.trim())} 
            className="bg-cyan-600 hover:bg-cyan-500 disabled:bg-slate-800 text-white p-2 rounded-lg transition-all flex items-center justify-center shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label="Send message"
          >
            <Send className="w-4 h-4" />
          </button>
        </form>
      </div>
    </div>
  );
};
