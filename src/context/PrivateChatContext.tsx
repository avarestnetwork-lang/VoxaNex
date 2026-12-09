import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { DirectConversation, ChatMessage } from '../types';
import { useAuth } from './AuthContext';
import { messagingService } from '../services/messagingService';
import { guestSessionService } from '../services/guestSessionService';
import { databaseService } from '../services/databaseService';
import { formatCallHistoryText, CallActivityMetadata } from '../lib/callHistory';

export type ConversationDisplayMode = 'closed' | 'floating' | 'maximized';

export interface FloatingChatWindow {
  conversationId: string;
  partnerId: string;
  partnerNickname: string;
  partnerAvatar: string;
  partnerGender?: string;
  partnerIsGuest?: boolean;
  isMinimized: boolean;
  isMaximized: boolean;
  displayMode: ConversationDisplayMode;
  messages: ChatMessage[];
  unreadCount: number;
  draft: string;
  isOpen: boolean;
}

interface PrivateChatContextType {
  conversations: DirectConversation[];
  openWindows: FloatingChatWindow[];
  autoOpenPrivateChats: boolean;
  setAutoOpenPrivateChats: (val: boolean) => void;
  openChat: (partner: { id: string; nickname: string; avatar: string; gender?: string; isGuest?: boolean }) => Promise<void>;
  closeChat: (conversationId: string) => void;
  minimizeChat: (conversationId: string) => void;
  maximizeChat: (conversationId: string) => void;
  sendMessage: (conversationId: string, content: string, media?: { url: string; type: 'gif' | 'image' | 'audio' | 'video' | 'document' }) => Promise<boolean>;
  markAsRead: (conversationId: string) => void;
  totalUnreadCount: number;
  latestToast: { id: string; title: string; message: string; avatar: string; conversationId: string; partnerId: string } | null;
  clearToast: () => void;
}

const PrivateChatContext = createContext<PrivateChatContextType | undefined>(undefined);

export function consolidateWindows(windows: FloatingChatWindow[]): FloatingChatWindow[] {
  const map = new Map<string, FloatingChatWindow>();
  for (const w of windows) {
    if (!w || !w.partnerId) continue;
    const key = w.partnerId; // Deduplicate by partner identity to prevent duplicate windows for the same pair
    const existing = map.get(key);
    if (existing) {
      // Merge message collections
      const msgMap = new Map<string, ChatMessage>();
      existing.messages.forEach(m => { if (m && m.id) msgMap.set(m.id, m); });
      w.messages.forEach(m => { if (m && m.id) msgMap.set(m.id, m); });
      const mergedMessages = Array.from(msgMap.values()).sort((a, b) => {
        const tA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const tB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return (isNaN(tA) ? 0 : tA) - (isNaN(tB) ? 0 : tB);
      });

      // Prefer UUID conversationId over legacy conv_A_B format
      const isNewUuid = /^[0-9a-f]{8}-[0-9a-f]{4}/.test(w.conversationId);
      const isExistingUuid = /^[0-9a-f]{8}-[0-9a-f]{4}/.test(existing.conversationId);
      const conversationId = isNewUuid ? w.conversationId : existing.conversationId;

      const draft = (w.draft !== undefined && w.draft !== '') ? w.draft : existing.draft;
      const unreadCount = Math.max(existing.unreadCount || 0, w.unreadCount || 0);
      const isOpen = existing.isOpen || w.isOpen;
      const isMinimized = existing.isMinimized && w.isMinimized;
      const isMaximized = existing.isMaximized || w.isMaximized;
      const displayMode = (w.displayMode === 'maximized' || existing.displayMode === 'maximized') ? 'maximized' :
                          (w.displayMode === 'floating' || existing.displayMode === 'floating') ? 'floating' : 'closed';

      map.set(key, {
        ...existing,
        conversationId,
        partnerId: w.partnerId || existing.partnerId,
        partnerNickname: w.partnerNickname || existing.partnerNickname,
        partnerAvatar: w.partnerAvatar || existing.partnerAvatar,
        partnerGender: w.partnerGender || existing.partnerGender,
        partnerIsGuest: w.partnerIsGuest ?? existing.partnerIsGuest,
        messages: mergedMessages,
        unreadCount,
        draft,
        isOpen,
        isMinimized,
        isMaximized,
        displayMode,
      });
    } else {
      const msgMap = new Map<string, ChatMessage>();
      w.messages.forEach(m => { if (m && m.id) msgMap.set(m.id, m); });
      const sortedMessages = Array.from(msgMap.values()).sort((a, b) => {
        const tA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
        const tB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
        return (isNaN(tA) ? 0 : tA) - (isNaN(tB) ? 0 : tB);
      });
      map.set(key, {
        ...w,
        messages: sortedMessages,
      });
    }
  }
  return Array.from(map.values());
}

export const PrivateChatProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const [conversations, setConversations] = useState<DirectConversation[]>([]);
  const [openWindows, setOpenWindows] = useState<FloatingChatWindow[]>([]);
  const isRestoredRef = useRef(false);

  // Persist autoOpenPrivateChats preference
  const [autoOpenPrivateChats, setAutoOpenPrivateChats] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('vx_auto_open_chats');
      return saved !== null ? JSON.parse(saved) : true;
    } catch { return true; }
  });

  useEffect(() => {
    localStorage.setItem('vx_auto_open_chats', JSON.stringify(autoOpenPrivateChats));
  }, [autoOpenPrivateChats]);

  // Restore/Persist openWindows (metadata only, no messages)
  useEffect(() => {
    if (!user.id) return;
    isRestoredRef.current = false;
    try {
      const saved = localStorage.getItem(`vx_open_windows_${user.id}`);
      if (saved) {
        const parsed = JSON.parse(saved);
        setOpenWindows(consolidateWindows(parsed.map((w: any) => ({ ...w, messages: [], unreadCount: 0 }))));
      }
    } catch {}
    isRestoredRef.current = true;
  }, [user.id]);

  useEffect(() => {
    if (!user.id || !isRestoredRef.current) return;
    const metadata = openWindows.map(w => ({
      conversationId: w.conversationId,
      partnerId: w.partnerId,
      partnerNickname: w.partnerNickname,
      partnerAvatar: w.partnerAvatar,
      partnerGender: w.partnerGender,
      partnerIsGuest: w.partnerIsGuest,
      displayMode: w.displayMode,
      isMinimized: w.isMinimized,
      isMaximized: w.isMaximized,
      isOpen: w.isOpen,
      unreadCount: w.unreadCount,
      draft: w.draft
    }));
    localStorage.setItem(`vx_open_windows_${user.id}`, JSON.stringify(metadata));
  }, [openWindows, user.id]);

  const [latestToast, setLatestToast] = useState<{ id: string; title: string; message: string; avatar: string; conversationId: string; partnerId: string } | null>(null);

  const activeSubscriptionsRef = useRef<Map<string, () => void>>(new Map());
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const knownConversationIdsRef = useRef<Set<string>>(new Set());
  const closedConversationIdsRef = useRef<Set<string>>(new Set());
  const openWindowsRef = useRef<FloatingChatWindow[]>([]);
  const lastConvSnapshotRef = useRef<Map<string, string>>(new Map());
  const partnerByConvIdRef = useRef<Map<string, { id: string; nickname: string; avatar: string; gender?: string; isGuest?: boolean }>>(new Map());

  useEffect(() => {
    openWindowsRef.current = openWindows;
  }, [openWindows]);

  // Play subtle notification sound
  const playBeep = () => {
    try {
      if (!user.notificationSounds) return;
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15); // A5
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.2);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.2);
    } catch {
      // ignore audio restrictions
    }
  };

  // Add conversation ID to known set
  const trackConversation = (convId: string) => {
    knownConversationIdsRef.current.add(convId);
    try {
      const stored = Array.from(knownConversationIdsRef.current);
      localStorage.setItem(`vx_known_convs_${user.id}`, JSON.stringify(stored));
    } catch {
      // ignore
    }
  };

  // Restore known conversations from localStorage and server-backed list on mount / user change
  useEffect(() => {
    if (!user.id) return;
    async function initConvs() {
      try {
        const saved = localStorage.getItem(`vx_known_convs_${user.id}`);
        if (saved) {
          const parsed: string[] = JSON.parse(saved);
          parsed.forEach((id) => knownConversationIdsRef.current.add(id));
        }
      } catch {
        // ignore
      }

      // Fetch server-backed conversations with authoritative partner metadata for this user
      try {
        const userOpts = { isGuest: user.isGuest, userId: user.id };
        const convRes = await messagingService.fetchUserConversationsDetailed(user.id, userOpts);
        if (convRes.success) {
          if (convRes.conversations.length > 0) {
            setConversations(convRes.conversations);
            const convByPartnerId = new Map<string, typeof convRes.conversations[number]>();
            const convById = new Map<string, typeof convRes.conversations[number]>();
            convRes.conversations.forEach((c) => {
              convById.set(c.id, c);
              lastConvSnapshotRef.current.set(
                c.id,
                `${c.lastMessageTimestamp || ''}|${c.unreadCount || 0}|${c.lastMessage || ''}`
              );
              if (c.partnerId) {
                convByPartnerId.set(c.partnerId, c);
                partnerByConvIdRef.current.set(c.id, {
                  id: c.partnerId,
                  nickname: c.partnerNickname,
                  avatar: c.partnerAvatar,
                  gender: c.partnerGender,
                  isGuest: c.partnerIsGuest,
                });
              }
            });

            // Reconcile stale localStorage partnerAvatar/partnerNickname with authoritative server profiles
            setOpenWindows((prev) =>
              consolidateWindows(
                prev.map((w) => {
                  const matched = convById.get(w.conversationId) || convByPartnerId.get(w.partnerId);
                  if (!matched) return w;
                  return {
                    ...w,
                    partnerNickname: matched.partnerNickname || w.partnerNickname,
                    partnerAvatar: matched.partnerAvatar || w.partnerAvatar,
                    partnerGender: matched.partnerGender || w.partnerGender,
                    partnerIsGuest: matched.partnerIsGuest ?? w.partnerIsGuest,
                  };
                })
              )
            );
          }
          convRes.conversationIds.forEach((id) => knownConversationIdsRef.current.add(id));
        }
      } catch {
        // ignore
      }

      // Seed seenMessageIdsRef for active/recent conversations so reload does not treat old messages as brand-new
      const userOpts = { isGuest: user.isGuest, userId: user.id };
      const seedIds = Array.from(knownConversationIdsRef.current).slice(0, 8);
      await Promise.all(
        seedIds.map(async (convId) => {
          try {
            const res = await messagingService.fetchConversationMessages(convId, user.id, userOpts);
            if (res.success && res.messages) {
              res.messages.forEach((m) => {
                if (m.id) seenMessageIdsRef.current.add(m.id);
              });
            }
          } catch {
            // ignore
          }
        })
      );
    }
    initConvs();
  }, [user.id, user.isGuest]);

  // Open or focus a chat window with a partner (Rule 1: Always starts in 'floating' mode)
  const openChat = useCallback(async (partner: { id: string; nickname: string; avatar: string; gender?: string; isGuest?: boolean }) => {
    if (!user.id || !partner.id || partner.id === user.id) return;

    // Use canonical UUID for the conversation
    const conversationId = await databaseService.getDeterministicConvId(user.id, partner.id);
    
    trackConversation(conversationId);
    closedConversationIdsRef.current.delete(conversationId);
    partnerByConvIdRef.current.set(conversationId, {
      id: partner.id,
      nickname: partner.nickname,
      avatar: partner.avatar,
      gender: partner.gender,
      isGuest: partner.isGuest,
    });

    console.log('[DIAGNOSTIC] private_popup_opened', { conversationId, partnerId: partner.id });

    setOpenWindows((prev) => {
      // Search by either conversationId OR partnerId to handle legacy migration seamlessly
      const existingIndex = prev.findIndex((w) => w.conversationId === conversationId || w.partnerId === partner.id);
      
      let updated: FloatingChatWindow[];
      if (existingIndex >= 0) {
        updated = prev.map((w, idx) =>
          idx === existingIndex || w.partnerId === partner.id
            ? {
                ...w,
                conversationId, // Update to canonical ID if it was legacy
                partnerId: partner.id,
                partnerNickname: partner.nickname || w.partnerNickname,
                partnerAvatar: partner.avatar || w.partnerAvatar,
                partnerGender: partner.gender || w.partnerGender,
                partnerIsGuest: partner.isGuest ?? w.partnerIsGuest,
                isOpen: true,
                displayMode: 'floating',
                isMaximized: false,
                isMinimized: false,
                unreadCount: 0,
              }
            : w
        );
      } else {
        updated = [
          ...prev,
          {
            conversationId,
            partnerId: partner.id,
            partnerNickname: partner.nickname,
            partnerAvatar: partner.avatar,
            partnerGender: partner.gender,
            partnerIsGuest: partner.isGuest,
            isMinimized: false,
            isMaximized: false,
            displayMode: 'floating',
            messages: [],
            unreadCount: 0,
            draft: '',
            isOpen: true,
          },
        ];
      }
      return consolidateWindows(updated);
    });
  }, [user.id]);

  // Listen for call-initiated / incoming call chat popup events
  useEffect(() => {
    const handleOpenPartner = (e: Event) => {
      const customEvent = e as CustomEvent<{ partner: { id: string; nickname: string; avatar: string; gender?: string; isGuest?: boolean } }>;
      if (customEvent.detail?.partner) {
        void openChat(customEvent.detail.partner);
      }
    };
    window.addEventListener('vx:open-private-chat-partner', handleOpenPartner as EventListener);
    return () => {
      window.removeEventListener('vx:open-private-chat-partner', handleOpenPartner as EventListener);
    };
  }, [openChat]);

  const closeChat = useCallback((conversationId: string) => {
    closedConversationIdsRef.current.add(conversationId);
    setOpenWindows((prev) =>
      consolidateWindows(
        prev
          .map((w) =>
            w.conversationId === conversationId
              ? { ...w, isOpen: false, isMaximized: false, displayMode: 'closed' as ConversationDisplayMode }
              : w
          )
          .filter((w) => w.conversationId !== conversationId)
      )
    );
  }, []);

  // Rule 10: Minimize from maximized transitions it back to floating. If already floating, toggle isMinimized.
  const minimizeChat = useCallback((conversationId: string) => {
    setOpenWindows((prev) =>
      consolidateWindows(
        prev.map((w) => {
          if (w.conversationId !== conversationId) return w;
          if (w.displayMode === 'maximized' || w.isMaximized) {
            return {
              ...w,
              displayMode: 'floating' as ConversationDisplayMode,
              isMaximized: false,
              isMinimized: false,
            };
          }
          return { ...w, isMinimized: !w.isMinimized };
        })
      )
    );
  }, []);

  // Rule 10: Only an explicit maximize action may transition a private conversation from floating to maximized.
  const maximizeChat = useCallback((conversationId: string) => {
    setOpenWindows((prev) =>
      consolidateWindows(
        prev.map((w) => {
          if (w.conversationId !== conversationId) return w;
          const willMaximize = w.displayMode !== 'maximized';
          const nextMode: ConversationDisplayMode = willMaximize ? 'maximized' : 'floating';
          return {
            ...w,
            displayMode: nextMode,
            isMaximized: willMaximize,
            isMinimized: false,
          };
        })
      )
    );
  }, []);

  const markAsRead = useCallback((conversationId: string) => {
    setOpenWindows((prev) =>
      consolidateWindows(prev.map((w) => (w.conversationId === conversationId ? { ...w, unreadCount: 0 } : w)))
    );
  }, []);

  // Rule 2 & 3: Sending a message must never automatically create a large private-chat tab,
  // and send-success callback must not change the window mode to maximized.
  const sendMessage = useCallback(async (conversationId: string, content: string, media?: { url: string; type: 'gif' | 'image' | 'audio' | 'video' | 'document' }) => {
    const clean = content.trim();
    if ((!clean && !media) || !user.id) return false;
    trackConversation(conversationId);

    const targetWindow = openWindows.find((w) => w.conversationId === conversationId);
    if (!targetWindow) return false;

    const tempId = `temp_${Date.now()}`;
    const optimisticMsg: ChatMessage = {
      id: tempId,
      conversationId,
      senderId: user.id,
      senderNickname: user.nickname,
      senderAvatar: user.avatar,
      recipientId: targetWindow.partnerId,
      content: clean,
      mediaUrl: media?.url,
      mediaType: media?.type,
      timestamp: new Date().toISOString(),
      isDirect: true,
      status: 'sending',
    };

    setOpenWindows((prev) =>
      consolidateWindows(
        prev.map((w) =>
          w.conversationId === conversationId ? { ...w, messages: [...w.messages, optimisticMsg], draft: '' } : w
        )
      )
    );

    const res = await messagingService.sendConversationMessage(conversationId, {
      senderId: user.id,
      senderNickname: user.nickname,
      senderAvatar: user.avatar,
      recipientId: targetWindow.partnerId,
      content: clean,
      mediaUrl: media?.url,
      mediaType: media?.type,
      senderType: user.isGuest ? 'guest' : 'registered',
      isGuest: user.isGuest,
    });

    if (res.success && res.message) {
      const confirmed = res.message;
      seenMessageIdsRef.current.add(confirmed.id);
      console.log('[DIAGNOSTIC] private_message_persisted', { messageId: confirmed.id, conversationId });
      setOpenWindows((prev) =>
        consolidateWindows(
          prev.map((w) =>
            w.conversationId === conversationId
              ? {
                  ...w,
                  messages: w.messages.map((m) => (m.id === tempId ? confirmed : m)),
                  // Authoritative check: Preserve existing displayMode, NEVER set to maximized!
                  displayMode: (w.displayMode === 'maximized' ? 'maximized' : 'floating') as ConversationDisplayMode,
                  isMaximized: w.displayMode === 'maximized',
                }
              : w
          )
        )
      );
      return true;
    } else {
      setOpenWindows((prev) =>
        consolidateWindows(
          prev.map((w) =>
            w.conversationId === conversationId
              ? {
                  ...w,
                  messages: w.messages.map((m) => (m.id === tempId ? { ...m, status: 'failed' } : m)),
                }
              : w
          )
        )
      );
      return false;
    }
  }, [user, openWindows]);

  // Handle incoming message processing
  const handleIncomingMessage = useCallback((msg: ChatMessage, conversationId: string, partnerInfo?: { id: string; nickname: string; avatar: string; gender?: string }) => {
    if (!msg || !msg.id) return;

    // [DIAGNOSTIC]
    console.log('[DIAGNOSTIC] handleIncomingMessage_Arrival', {
      msgId: msg.id,
      conversationId,
      senderId: msg.senderId,
      autoOpenPrivateChats
    });

    // Rule 4: A sender echo event must update the conversation's messages without opening another UI or changing mode
    if (msg.senderId === user.id) {
      setOpenWindows((prev) =>
        consolidateWindows(
          prev.map((w) => {
            if (w.conversationId !== conversationId) return w;
            const exists = w.messages.some((m) => m.id === msg.id);
            if (exists) return w;
            const hasTemp = w.messages.some(
              (m) =>
                (m.clientNonce && msg.clientNonce && m.clientNonce === msg.clientNonce) ||
                (m.id.startsWith('temp_') && m.content === msg.content)
            );
            if (hasTemp) {
              return {
                ...w,
                messages: w.messages.map((m) =>
                  (m.clientNonce && msg.clientNonce && m.clientNonce === msg.clientNonce) ||
                  (m.id.startsWith('temp_') && m.content === msg.content)
                    ? msg
                    : m
                ),
              };
            }
            return {
              ...w,
              messages: [...w.messages, msg],
            };
          })
        )
      );
      return;
    }

    if (seenMessageIdsRef.current.has(msg.id)) return; // Deduplicate

    seenMessageIdsRef.current.add(msg.id);
    trackConversation(conversationId);
    console.log('[DIAGNOSTIC] private_message_event_received', { messageId: msg.id, conversationId, senderId: msg.senderId });

    const cachedPartner = partnerByConvIdRef.current.get(conversationId);
    const isPlaceholderAvatar = (av?: string) => !av || av === '👤' || av === '⚡' || av === '🛡️';
    const resolvedMsgAvatar = msg.senderAvatar && !isPlaceholderAvatar(msg.senderAvatar) ? msg.senderAvatar : undefined;
    const partnerId = partnerInfo?.id || cachedPartner?.id || msg.senderId;
    const partnerNickname = partnerInfo?.nickname || cachedPartner?.nickname || msg.senderNickname || 'User';
    const partnerAvatar =
      (partnerInfo?.avatar && !isPlaceholderAvatar(partnerInfo.avatar) ? partnerInfo.avatar : undefined) ||
      resolvedMsgAvatar ||
      cachedPartner?.avatar ||
      msg.senderAvatar ||
      '👤';
    const partnerGender = partnerInfo?.gender || cachedPartner?.gender;
    const partnerIsGuest = cachedPartner?.isGuest;
    if (partnerId) {
      partnerByConvIdRef.current.set(conversationId, {
        id: partnerId,
        nickname: partnerNickname,
        avatar: partnerAvatar,
        gender: partnerGender,
        isGuest: partnerIsGuest,
      });
    }

    const isSystemCallActivity = Boolean(msg.isSystem && msg.linkPreview?.callActivity);
    const callActivityMeta = msg.linkPreview?.callActivity as CallActivityMetadata | undefined;
    const previewLastMsg = isSystemCallActivity && callActivityMeta
      ? formatCallHistoryText(callActivityMeta, user.id, 'en', partnerNickname)
      : (msg.content || (msg.mediaType ? `[${msg.mediaType}]` : ''));

    const existingIndexForSys = openWindows.findIndex((w) => w.conversationId === conversationId || w.partnerId === partnerId);
    if (isSystemCallActivity && existingIndexForSys < 0) {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId || (partnerId && c.partnerId === partnerId)
            ? {
                ...c,
                lastMessage: previewLastMsg,
                lastMessageTimestamp: msg.timestamp || c.lastMessageTimestamp,
              }
            : c
        )
      );
      return;
    }

    setConversations((prev) =>
      prev.map((c) =>
        c.id === conversationId || (partnerId && c.partnerId === partnerId)
          ? {
              ...c,
              partnerNickname: partnerNickname || c.partnerNickname,
              partnerAvatar: partnerAvatar || c.partnerAvatar,
              lastMessage: previewLastMsg,
              lastMessageTimestamp: msg.timestamp || c.lastMessageTimestamp,
            }
          : c
      )
    );

    setOpenWindows((prev) => {
      // Search by either conversationId OR partnerId to ensure robust reconciliation
      const existingIndex = prev.findIndex((w) => w.conversationId === conversationId || w.partnerId === partnerId);
      const isFocused = existingIndex >= 0 && prev[existingIndex].isOpen && !prev[existingIndex].isMinimized;

      let updated: FloatingChatWindow[];
      if (existingIndex >= 0) {
        updated = prev.map((w, idx) =>
          idx === existingIndex || w.partnerId === partnerId
            ? {
                ...w,
                conversationId, // Update to current incoming ID (canonical UUID)
                partnerId,
                partnerNickname: partnerNickname || w.partnerNickname,
                partnerAvatar:
                  (!isPlaceholderAvatar(partnerAvatar) ? partnerAvatar : w.partnerAvatar) || partnerAvatar || w.partnerAvatar,
                partnerGender: partnerGender || w.partnerGender,
                partnerIsGuest: partnerIsGuest ?? w.partnerIsGuest,
                messages: w.messages.some((m) => m.id === msg.id) ? w.messages : [...w.messages, msg],
                unreadCount: isFocused ? 0 : w.unreadCount + 1,
                isOpen: true,
                isMinimized: false,
                displayMode: (w.displayMode === 'maximized' ? 'maximized' : 'floating') as ConversationDisplayMode,
              }
            : w
        );
      } else {
        updated = [
          ...prev,
          {
            conversationId,
            partnerId,
            partnerNickname,
            partnerAvatar,
            partnerGender,
            partnerIsGuest,
            isMinimized: false,
            isMaximized: false,
            displayMode: 'floating',
            messages: [msg],
            unreadCount: 1,
            draft: '',
            isOpen: true,
          },
        ];
      }
      return consolidateWindows(updated);
    });

    playBeep();
    console.log('[DIAGNOSTIC] private_notification_displayed', { messageId: msg.id, sender: partnerNickname });
    setLatestToast({
      id: msg.id,
      title: partnerNickname,
      message: msg.content || '[Media Attachment]',
      avatar: partnerAvatar,
      conversationId,
      partnerId,
    });
  }, [user.id, autoOpenPrivateChats]);

  // Fix 1: Global Notifications (SSE Stream authenticated via explicit user identity)
  useEffect(() => {
    if (!user.id) return;

    const userOpts = { isGuest: user.isGuest, userId: user.id };
    const unsubUserEvents = messagingService.subscribeToUserEvents(
      user.id,
      {
        onMessage: (msg) => {
          if (msg && msg.conversationId) {
            handleIncomingMessage(msg, msg.conversationId);
          }
        },
      },
      userOpts
    );

    const unsubSupabase = databaseService.subscribeToUserDMs(user.id, (conversationId: string, message: ChatMessage) => {
      handleIncomingMessage(message, conversationId);
    });

    return () => {
      unsubUserEvents();
      unsubSupabase();
    };
  }, [user.id, user.isGuest, handleIncomingMessage]);


  // Fix 3: Bounded, visibility-aware delta recovery sync (replaces blind 3s multi-conversation polling)
  useEffect(() => {
    if (!user.id) return;
    let isCancelled = false;
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    let syncInFlight = false;
    let syncAbortController: AbortController | null = null;
    let lastSyncAt = Date.now();

    const getNextDelayMs = () => {
      if (typeof document !== 'undefined' && document.hidden) return 60000;
      return 20000;
    };

    const scheduleSync = (delayMs = getNextDelayMs()) => {
      if (isCancelled) return;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        void runDeltaSync();
      }, delayMs);
    };

    const runDeltaSync = async () => {
      if (isCancelled || syncInFlight) return;
      if (typeof document !== 'undefined' && document.hidden) {
        scheduleSync(60000);
        return;
      }

      syncInFlight = true;
      lastSyncAt = Date.now();
      if (syncAbortController) {
        syncAbortController.abort();
      }
      syncAbortController = new AbortController();
      const signal = syncAbortController.signal;

      try {
        const userOpts = { isGuest: user.isGuest, userId: user.id };
        const convListRes = await messagingService.fetchUserConversationsDetailed(user.id, userOpts);
        if (isCancelled) return;

        const targetConvIds = new Set<string>();
        if (convListRes.success) {
          for (const c of convListRes.conversations) {
            knownConversationIdsRef.current.add(c.id);
            if (c.partnerId) {
              partnerByConvIdRef.current.set(c.id, {
                id: c.partnerId,
                nickname: c.partnerNickname,
                avatar: c.partnerAvatar,
                gender: c.partnerGender,
                isGuest: c.partnerIsGuest,
              });
            }
            const nextSnap = `${c.lastMessageTimestamp || ''}|${c.unreadCount || 0}|${c.lastMessage || ''}`;
            const prevSnap = lastConvSnapshotRef.current.get(c.id);
            if (prevSnap === undefined || prevSnap !== nextSnap) {
              lastConvSnapshotRef.current.set(c.id, nextSnap);
              if (!closedConversationIdsRef.current.has(c.id)) {
                targetConvIds.add(c.id);
              }
            }
          }
          if (convListRes.conversations.length > 0) {
            setConversations(convListRes.conversations);
          }
        }

        // Also include currently open windows that are minimized (no active PrivateChatPane polling)
        for (const w of openWindowsRef.current) {
          if (w.isOpen && w.isMinimized) {
            targetConvIds.add(w.conversationId);
          }
        }

        const boundedIds = Array.from(targetConvIds).slice(0, 5);
        for (const convId of boundedIds) {
          if (isCancelled) break;
          try {
            const res = await messagingService.fetchConversationMessages(convId, user.id, userOpts, signal);
            if (!isCancelled && res.success && res.messages.length > 0) {
              for (const m of res.messages) {
                if (!seenMessageIdsRef.current.has(m.id)) {
                  seenMessageIdsRef.current.add(m.id);
                  if (m.senderId !== user.id && !closedConversationIdsRef.current.has(convId)) {
                    const existingWin = openWindowsRef.current.find((w) => w.conversationId === convId);
                    const cachedPartner = partnerByConvIdRef.current.get(convId);
                    let partnerId = existingWin?.partnerId || cachedPartner?.id || '';
                    if (!partnerId && convId.startsWith('conv_')) {
                      const parts = convId.slice('conv_'.length).split('_');
                      partnerId = parts.find((p) => p && p !== user.id) || '';
                    }
                    if (!partnerId) {
                      partnerId = m.senderId;
                    }
                    handleIncomingMessage(m, convId, {
                      id: partnerId,
                      nickname: existingWin?.partnerNickname || cachedPartner?.nickname || m.senderNickname || 'User',
                      avatar: existingWin?.partnerAvatar || cachedPartner?.avatar || m.senderAvatar || '👤',
                      gender: existingWin?.partnerGender || cachedPartner?.gender,
                    });
                  }
                }
              }
            }
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      } finally {
        syncInFlight = false;
        if (!isCancelled) {
          scheduleSync();
        }
      }
    };

    const handleVisibilityChange = () => {
      if (isCancelled || typeof document === 'undefined' || document.hidden) return;
      if (Date.now() - lastSyncAt >= 10000) {
        scheduleSync(150);
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    scheduleSync(20000);

    return () => {
      isCancelled = true;
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
      }
      if (syncAbortController) {
        syncAbortController.abort();
        syncAbortController = null;
      }
    };
  }, [user.id, user.isGuest, handleIncomingMessage]);

  const totalUnreadCount = openWindows.reduce((acc, w) => acc + w.unreadCount, 0);

  const clearToast = () => setLatestToast(null);

  return (
    <PrivateChatContext.Provider
      value={{
        conversations,
        openWindows,
        autoOpenPrivateChats,
        setAutoOpenPrivateChats,
        openChat,
        closeChat,
        minimizeChat,
        maximizeChat,
        sendMessage,
        markAsRead,
        totalUnreadCount,
        latestToast,
        clearToast,
      }}
    >
      {children}
    </PrivateChatContext.Provider>
  );
};

export const usePrivateChat = () => {
  const context = useContext(PrivateChatContext);
  if (!context) {
    throw new Error('usePrivateChat must be used within a PrivateChatProvider');
  }
  return context;
};

export const useOptionalPrivateChat = (): PrivateChatContextType | undefined => {
  return useContext(PrivateChatContext);
};
