import { getSupabaseClient, isSupabaseConfigured } from '../lib/supabaseClient';
import { ROOMS_CONFIG } from '../config/voxanexConfig';
import { Room, ChatMessage, DirectConversation, SafetyReport, ForumTopic, BlogArticle } from '../types';
import { normalizeCountryCode } from '../utils/profilePrivacy';
import { CALL_RING_TIMEOUT_MS } from '../lib/callRegistry';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CANONICAL_ROOM_IDS = new Set<string>(ROOMS_CONFIG.map((r) => r.id));

export function isCanonicalRoomId(roomId: string): boolean {
  return typeof roomId === 'string' && CANONICAL_ROOM_IDS.has(roomId.trim());
}

function generateEphemeralPresenceKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface RoomPresenceMember {
  id: string;
  nickname: string;
  avatar: string;
  isGuest: boolean;
  gender?: string;
  country?: string;
  showCountry?: boolean;
  onlineVisibility?: 'online' | 'away' | 'stealth_invisible';
  lastSeen: number;
}

export type RoomPresenceSyncStatus = 'connecting' | 'synced' | 'unavailable' | 'error';

export interface TrackedPresencePayload {
  id: string;
  nickname: string;
  avatar: string;
  isGuest: boolean;
  gender?: string;
  country?: string;
  showCountry?: boolean;
  onlineVisibility?: 'online' | 'away' | 'stealth_invisible';
}

interface PresenceChannelEntry {
  channel: any;
  refs: number;
  trackerRefs: number;
  disposed: boolean;
  trackedMember: TrackedPresencePayload | null;
  listeners: Set<(members: RoomPresenceMember[]) => void>;
  statusListeners: Set<(status: RoomPresenceSyncStatus) => void>;
  syncStatus: RoomPresenceSyncStatus;
}

interface CountChannelEntry {
  channel: any;
  refs: number;
  trackerRefs: number;
  disposed: boolean;
  trackActive: boolean;
  listeners: Set<(count: number) => void>;
  statusListeners: Set<(status: RoomPresenceSyncStatus) => void>;
  syncStatus: RoomPresenceSyncStatus;
}

const presenceChannelRegistries = new WeakMap<object, Map<string, PresenceChannelEntry>>();
const countChannelRegistries = new WeakMap<object, Map<string, CountChannelEntry>>();

function getPresenceRegistry(supabase: any): Map<string, PresenceChannelEntry> {
  let reg = presenceChannelRegistries.get(supabase);
  if (!reg) {
    reg = new Map();
    presenceChannelRegistries.set(supabase, reg);
  }
  return reg;
}

function getCountRegistry(supabase: any): Map<string, CountChannelEntry> {
  let reg = countChannelRegistries.get(supabase);
  if (!reg) {
    reg = new Map();
    countChannelRegistries.set(supabase, reg);
  }
  return reg;
}

/**
 * Derive aggregate active count from the anonymous count-only channel state.
 * Never extracts, stores, or returns nicknames, avatars, gender, guest flags, or user IDs.
 */
export function extractAnonymousPresenceCount(
  state: Record<string, any> | null | undefined
): number {
  if (!state || typeof state !== 'object') {
    return 0;
  }

  let activeCount = 0;
  Object.entries(state).forEach(([presenceKey, presences]) => {
    if (!presenceKey || !String(presenceKey).trim() || !Array.isArray(presences) || presences.length === 0) {
      return;
    }
    const hasVisibleEntry = presences.some((p: any) => {
      if (!p || typeof p !== 'object') return false;
      if (
        p.onlineVisibility === 'stealth_invisible' ||
        p.stealth === true ||
        p.invisible === true
      ) {
        return false;
      }
      return true;
    });
    if (hasVisibleEntry) {
      activeCount++;
    }
  });

  return Math.max(0, activeCount);
}

/**
 * Extract unique, non-stealth active members from in-room roster presenceState().
 * Used exclusively by in-room participants inside PublicChatPage.
 */
export function extractActivePresenceMembers(
  state: Record<string, any> | null | undefined
): RoomPresenceMember[] {
  if (!state || typeof state !== 'object') {
    return [];
  }

  const deduped = new Map<string, RoomPresenceMember>();

  Object.entries(state).forEach(([presenceKey, presences]) => {
    if (!Array.isArray(presences)) return;
    presences.forEach((p: any) => {
      if (!p || typeof p !== 'object') return;
      if (
        p.onlineVisibility === 'stealth_invisible' ||
        p.stealth === true ||
        p.invisible === true
      ) {
        return;
      }

      const rawId =
        typeof p.id === 'string' && p.id.trim()
          ? p.id.trim()
          : typeof p.user_id === 'string' && p.user_id.trim()
            ? p.user_id.trim()
            : typeof presenceKey === 'string' && presenceKey.trim()
              ? presenceKey.trim()
              : '';

      if (!rawId) return;

      const lastSeen =
        typeof p.lastSeen === 'number' && Number.isFinite(p.lastSeen)
          ? p.lastSeen
          : Date.now();

      const existing = deduped.get(rawId);
      if (!existing || lastSeen >= existing.lastSeen) {
        const showCountry = p.showCountry !== false;
        const countryCode = showCountry ? normalizeCountryCode(p.country) : undefined;
        deduped.set(rawId, {
          id: rawId,
          nickname: typeof p.nickname === 'string' && p.nickname.trim() ? p.nickname : 'User',
          avatar: typeof p.avatar === 'string' && p.avatar ? p.avatar : '👤',
          isGuest: Boolean(p.isGuest),
          gender: p.gender,
          ...(countryCode ? { country: countryCode } : {}),
          ...(showCountry === false ? { showCountry: false } : {}),
          onlineVisibility: p.onlineVisibility,
          lastSeen,
        });
      }
    });
  });

  return Array.from(deduped.values());
}

// Internal state for managing shared realtime channels to prevent "callbacks after subscribe" and accidental disconnects
const sharedChannels = new Map<string, {
  channel: any;
  refs: number;
  listeners: Set<(...args: any[]) => void>;
  status?: string;
}>();

export const databaseService = {
  /**
   * Fetch active chat rooms from database or fallback configuration
   */
  async getRooms(): Promise<Room[]> {
    const supabase = getSupabaseClient();
    if (!supabase) return ROOMS_CONFIG;

    try {
      const { data, error } = await supabase
        .from('chat_rooms')
        .select('*')
        .eq('is_active', true)
        .order('created_at', { ascending: true });

      if (error || !data || data.length === 0) return ROOMS_CONFIG;

      return data.map((r: any) => ({
        id: r.id,
        slug: r.slug,
        name: { en: r.name_en, bn: r.name_bn },
        description: { en: r.description_en, bn: r.description_bn },
        category: r.category,
        categoryLabel: { en: r.category_label_en, bn: r.category_label_bn },
        language: r.language,
        modes: r.modes || ['text'],
        is18Plus: r.is_18_plus,
        requiresAccount: r.requires_account,
        rules: {
          en: ['Follow community conduct rules.', 'No non-consensual sharing or harassment.'],
          bn: ['কমিউনিটি আচরণবিধি মেনে চলুন।', 'অসম্মতিমূলক কনটেন্ট বা হয়রানি নিষিদ্ধ।'],
        },
        backendStatus: 'ready_local_demo',
      }));
    } catch {
      return ROOMS_CONFIG;
    }
  },

  /**
   * Resolve a roomId (slug or UUID) with explicit resolution status so callers
   * can avoid passing non-UUID slugs into PostgreSQL UUID filters.
   */
  async resolveRoomIdDetailed(
    roomId: string,
    overrideClient?: any
  ): Promise<{ id: string; resolved: boolean; error?: string }> {
    const cleanRoomId = (roomId || '').trim();
    if (!cleanRoomId) {
      return { id: '', resolved: false, error: 'Missing room identifier' };
    }
    if (UUID_REGEX.test(cleanRoomId)) {
      return { id: cleanRoomId, resolved: true };
    }

    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) {
      return { id: cleanRoomId, resolved: false, error: 'Supabase client not configured' };
    }

    try {
      const slug = cleanRoomId.replace(/^room-/, '');
      const { data, error } = await supabase
        .from('chat_rooms')
        .select('id')
        .eq('slug', slug)
        .single();

      if (data?.id) {
        return { id: data.id, resolved: true };
      }

      if (slug !== cleanRoomId) {
        const { data: fullSlugData, error: fullSlugError } = await supabase
          .from('chat_rooms')
          .select('id')
          .eq('slug', cleanRoomId)
          .single();

        if (fullSlugData?.id) {
          return { id: fullSlugData.id, resolved: true };
        }

        return {
          id: cleanRoomId,
          resolved: false,
          error: fullSlugError?.message || error?.message || `Room slug "${cleanRoomId}" could not be resolved`,
        };
      }

      return {
        id: cleanRoomId,
        resolved: false,
        error: error?.message || `Room slug "${cleanRoomId}" could not be resolved`,
      };
    } catch (err: any) {
      return {
        id: cleanRoomId,
        resolved: false,
        error: err?.message || 'Error resolving room identifier',
      };
    }
  },

  /**
   * Resolve a roomId (which could be a slug or a UUID) to the authoritative UUID
   */
  async resolveRoomId(roomId: string, overrideClient?: any): Promise<string> {
    const resolved = await this.resolveRoomIdDetailed(roomId, overrideClient);
    return resolved.id || roomId;
  },

  /**
   * Generate a deterministic UUID for a 1-on-1 conversation based on participant IDs
   */
  async getDeterministicConvId(userId1: string, userId2: string): Promise<string> {
    const sorted = [userId1, userId2].sort();
    const input = `conv:${sorted[0]}:${sorted[1]}`;
    
    // Simple deterministic UUID-like string from hash if full UUID v5 isn't available
    // In production, we'll try to use a real UUID format that the DB accepts.
    try {
      const msgUint8 = new TextEncoder().encode(input);
      const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
      
      // Format as UUID: 8-4-4-4-12
      return [
        hashHex.substring(0, 8),
        hashHex.substring(8, 12),
        hashHex.substring(12, 16),
        hashHex.substring(16, 20),
        hashHex.substring(20, 32)
      ].join('-');
    } catch {
      // Fallback to the legacy string if crypto fails (unlikely)
      return `conv_${sorted[0]}_${sorted[1]}`;
    }
  },

  /**
   * Fetch messages for a specific room, distinguishing DB errors from empty history.
   */
  async getRoomMessagesDetailed(
    roomId: string,
    limit: number = 50,
    before?: string,
    overrideClient?: any
  ): Promise<{ success: boolean; messages: ChatMessage[]; error?: string }> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) {
      return { success: false, messages: [], error: 'Supabase client not configured' };
    }

    try {
      const resolved = await this.resolveRoomIdDetailed(roomId, overrideClient);
      const realId = resolved.id;
      if (!resolved.resolved && !UUID_REGEX.test(realId)) {
        return {
          success: false,
          messages: [],
          error: resolved.error || `Room "${roomId}" could not be resolved to a valid room identifier`,
        };
      }

      const boundedLimit = Math.min(Math.max(limit, 1), 100);

      let query = supabase
        .from('messages')
        .select('*')
        .eq('room_id', realId)
        .order('created_at', { ascending: false })
        .limit(boundedLimit);

      if (before) {
        query = query.lt('created_at', before);
      }

      const { data, error } = await query;

      if (error) {
        return { success: false, messages: [], error: error.message || 'Database error fetching room messages' };
      }

      if (!Array.isArray(data)) {
        return { success: true, messages: [] };
      }

      const messages = [...data].reverse().map((m: any) => ({
        id: m.id,
        roomId: m.room_id,
        senderId: m.sender_user_id || m.sender_guest_id || 'anonymous',
        senderNickname: m.sender_nickname,
        senderAvatar: m.sender_avatar,
        content: m.content || '',
        mediaUrl: m.media_url || undefined,
        mediaType: m.media_type || undefined,
        linkPreview: m.link_preview || undefined,
        clientNonce: m.client_nonce || undefined,
        timestamp: m.created_at,
        isSystem: m.is_system,
        status: 'delivered' as const,
      }));

      return { success: true, messages };
    } catch (err: any) {
      return { success: false, messages: [], error: err?.message || 'Error fetching room messages' };
    }
  },

  /**
   * Fetch messages for a specific room
   */
  async getRoomMessages(
    roomId: string,
    limit: number = 50,
    before?: string,
    overrideClient?: any
  ): Promise<ChatMessage[]> {
    const res = await this.getRoomMessagesDetailed(roomId, limit, before, overrideClient);
    return res.messages;
  },

  /**
   * Fetch messages for a specific conversation, distinguishing DB errors from empty history.
   */
  async getConversationMessagesDetailed(
    convId: string,
    userId?: string,
    overrideClient?: any
  ): Promise<{ success: boolean; messages: ChatMessage[]; error?: string }> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) {
      return { success: false, messages: [], error: 'Supabase client not configured' };
    }

    try {
      let dbConvId = convId;
      if (userId && convId.startsWith('conv_') && !UUID_REGEX.test(convId)) {
        const parts = convId.replace('conv_', '').split('_');
        const partnerId = parts.find((p) => p !== userId);
        if (partnerId) {
          dbConvId = await this.getDeterministicConvId(userId, partnerId);
        }
      }

      if (!UUID_REGEX.test(dbConvId)) {
        return { success: false, messages: [], error: 'Invalid conversation identifier format' };
      }

      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', dbConvId)
        .order('created_at', { ascending: true });

      if (error) {
        return { success: false, messages: [], error: error.message || 'Database error fetching conversation messages' };
      }

      if (!Array.isArray(data)) {
        return { success: true, messages: [] };
      }

      const messages: ChatMessage[] = data.map((m: any) => ({
        id: m.id,
        conversationId: m.conversation_id,
        senderId: m.is_system ? 'system' : (m.sender_user_id || m.sender_guest_id || 'anonymous'),
        senderNickname: m.is_system ? 'System' : m.sender_nickname,
        senderAvatar: m.is_system ? '🤖' : m.sender_avatar,
        content: m.content || '',
        mediaUrl: m.media_url || undefined,
        mediaType: m.media_type || undefined,
        linkPreview: m.link_preview || undefined,
        clientNonce: m.client_nonce || undefined,
        timestamp: m.created_at,
        isSystem: Boolean(m.is_system),
        isDirect: true,
        status: 'delivered',
      }));

      return { success: true, messages };
    } catch (err: any) {
      return { success: false, messages: [], error: err?.message || 'Error fetching conversation messages' };
    }
  },

  /**
   * Fetch messages for a specific conversation
   */
  async getConversationMessages(convId: string, userId?: string, overrideClient?: any): Promise<ChatMessage[]> {
    const res = await this.getConversationMessagesDetailed(convId, userId, overrideClient);
    return res.messages;
  },

  /**
   * Direct RLS-authenticated fallback to fetch persisted conversations for registered users.
   */
  async getUserConversationsDetailed(
    userId: string,
    overrideClient?: any
  ): Promise<{ success: boolean; conversationIds: string[]; conversations: DirectConversation[]; error?: string }> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase || !userId || !UUID_REGEX.test(userId)) {
      return { success: false, conversationIds: [], conversations: [], error: 'Authenticated Supabase session unavailable' };
    }

    try {
      const { data: myRows, error: myErr } = await supabase
        .from('conversation_participants')
        .select('conversation_id')
        .eq('user_id', userId);

      if (myErr) {
        return { success: false, conversationIds: [], conversations: [], error: myErr.message };
      }

      const convIds = Array.from(
        new Set((Array.isArray(myRows) ? myRows : []).map((r: any) => r?.conversation_id).filter(Boolean))
      ) as string[];

      if (convIds.length === 0) {
        return { success: true, conversationIds: [], conversations: [] };
      }

      const { data: allParticipants } = await supabase
        .from('conversation_participants')
        .select('conversation_id,user_id')
        .in('conversation_id', convIds);

      const partnerByConv = new Map<string, string>();
      for (const row of Array.isArray(allParticipants) ? allParticipants : []) {
        if (row?.conversation_id && row?.user_id && row.user_id !== userId) {
          partnerByConv.set(row.conversation_id, row.user_id);
        }
      }

      const partnerIds = Array.from(new Set(Array.from(partnerByConv.values())));
      const profileMap = new Map<string, { nickname?: string; avatar_url?: string }>();
      if (partnerIds.length > 0) {
        const { data: profilesData } = await supabase
          .from('profiles')
          .select('id,nickname,avatar_url')
          .in('id', partnerIds);
        for (const p of Array.isArray(profilesData) ? profilesData : []) {
          if (p?.id) profileMap.set(p.id, p);
        }
      }

      const { data: recentMsgs } = await supabase
        .from('messages')
        .select('id,conversation_id,sender_user_id,sender_nickname,sender_avatar,content,media_type,created_at')
        .in('conversation_id', convIds)
        .order('created_at', { ascending: false });

      const latestMsgByConv = new Map<string, any>();
      for (const m of Array.isArray(recentMsgs) ? recentMsgs : []) {
        if (m?.conversation_id && !latestMsgByConv.has(m.conversation_id)) {
          latestMsgByConv.set(m.conversation_id, m);
        }
      }

      const conversations: DirectConversation[] = convIds.map((cId) => {
        const partnerId = partnerByConv.get(cId) || '';
        const profile = partnerId ? profileMap.get(partnerId) : undefined;
        const latest = latestMsgByConv.get(cId);
        const lastMsgText = latest?.content || (latest?.media_type ? `[${latest.media_type}]` : '');
        const ts = latest?.created_at || new Date(0).toISOString();

        return {
          id: cId,
          partnerId,
          partnerNickname:
            profile?.nickname ||
            (latest?.sender_user_id === partnerId ? latest?.sender_nickname : undefined) ||
            (partnerId ? `User ${partnerId.slice(0, 6)}` : 'Direct Chat'),
          partnerAvatar:
            profile?.avatar_url ||
            (latest?.sender_user_id === partnerId ? latest?.sender_avatar : undefined) ||
            '👤',
          partnerOnlineStatus: 'idle',
          lastMessage: lastMsgText,
          lastMessageTimestamp: ts,
          unreadCount: 0,
          partnerIsGuest: false,
        };
      });

      conversations.sort(
        (a, b) => new Date(b.lastMessageTimestamp).getTime() - new Date(a.lastMessageTimestamp).getTime()
      );

      return {
        success: true,
        conversationIds: conversations.map((c) => c.id),
        conversations,
      };
    } catch (err: any) {
      return { success: false, conversationIds: [], conversations: [], error: err?.message || 'Database error' };
    }
  },

  /**
   * Broadcast a chat message directly via Supabase Realtime WebSocket broadcast
   */
  async broadcastMessage(roomId: string, message: ChatMessage, overrideClient?: any): Promise<string> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) return 'no_client';
    try {
      // Resolve ID to authoritative UUID for channel consistency
      const realId = await this.resolveRoomId(roomId, overrideClient);
      const channelName = `room_hub:${realId}`;
      
      const entry = sharedChannels.get(channelName);
      
      // 1. If an existing channel is already SUBSCRIBED, send immediately
      if (entry?.channel && entry.status === 'SUBSCRIBED') {
        const status = await entry.channel.send({
          type: 'broadcast',
          event: 'new_message',
          payload: { ...message, roomId: realId },
        });
        return status;
      }

      // 2. If channel exists but is still establishing subscription, wait for SUBSCRIBED
      if (entry?.channel) {
        const ready = await new Promise<boolean>((resolve) => {
          if (entry.status === 'SUBSCRIBED') return resolve(true);
          const t = setTimeout(() => resolve(false), 2000);
          const interval = setInterval(() => {
            if (entry.status === 'SUBSCRIBED') {
              clearInterval(interval);
              clearTimeout(t);
              resolve(true);
            }
          }, 80);
        });
        if (ready && entry.channel) {
          return await entry.channel.send({
            type: 'broadcast',
            event: 'new_message',
            payload: { ...message, roomId: realId },
          });
        }
      }

      // 3. Otherwise, establish a dedicated broadcast channel and wait for SUBSCRIBED status
      const tempChannel = supabase.channel(channelName, { config: { broadcast: { self: false } } });
      return await new Promise<string>((resolve) => {
        let finished = false;
        const timeout = setTimeout(() => {
          if (!finished) {
            finished = true;
            try { supabase.removeChannel(tempChannel); } catch {}
            resolve('timed_out');
          }
        }, 3500);

        tempChannel.subscribe(async (status: string) => {
          if (finished) return;
          if (status === 'SUBSCRIBED') {
            finished = true;
            clearTimeout(timeout);
            try {
              const resStatus = await tempChannel.send({
                type: 'broadcast',
                event: 'new_message',
                payload: { ...message, roomId: realId },
              });
              resolve(resStatus);
            } catch (err) {
              resolve('error');
            }
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            finished = true;
            clearTimeout(timeout);
            resolve(status);
          }
        });
      });
    } catch (e) {
      console.warn('[VX-RT] Failed to broadcast message:', e);
      return 'error';
    }
  },

  /**
   * Atomic message persistence using privileged database function.
   * Prevents duplicates at the database level using ON CONFLICT.
   */
  async atomicMessage(params: {
    id: string;
    roomId?: string;
    conversationId?: string;
    senderUserId?: string;
    senderGuestId?: string;
    senderNickname: string;
    senderAvatar: string;
    content: string;
    clientNonce?: string;
    mediaUrl?: string;
    mediaType?: 'gif' | 'image' | 'audio' | 'video' | 'document';
    linkPreview?: any;
  }, overrideClient?: any): Promise<{ success: boolean; inserted: boolean; message?: ChatMessage; error?: string }> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) return { success: false, inserted: false, error: 'Supabase client not configured' };

    try {
      let realRoomId = null;
      if (params.roomId) {
        realRoomId = await this.resolveRoomId(params.roomId, overrideClient);
      }

      // Call the privileged RPC function
      const { data, error } = await supabase.rpc('upsert_message', {
        p_id: params.id,
        p_room_id: realRoomId,
        p_conversation_id: params.conversationId || null,
        p_sender_user_id: params.senderUserId || null,
        p_sender_guest_id: params.senderGuestId || null,
        p_sender_nickname: params.senderNickname,
        p_sender_avatar: params.senderAvatar,
        p_content: params.content,
        p_client_nonce: params.clientNonce || null,
        p_media_url: params.mediaUrl || null,
        p_media_type: params.mediaType || null,
        p_link_preview: params.linkPreview || null
      });

      if (error) {
        console.error('[DatabaseService] upsert_message error:', error);
        return { success: false, inserted: false, error: error.message };
      }

      const row = Array.isArray(data) ? data[0] : data;
      if (!row) return { success: false, inserted: false, error: 'Database did not return the persisted message.' };

      const wasInserted = row.inserted === true || row.inserted === 'true';

      const message: ChatMessage = {
        id: row.id,
        roomId: row.room_id,
        conversationId: row.conversation_id,
        senderId: row.sender_user_id || row.sender_guest_id || 'usr',
        senderNickname: row.sender_nickname,
        senderAvatar: row.sender_avatar,
        content: row.content,
        mediaUrl: row.media_url || params.mediaUrl,
        mediaType: row.media_type || params.mediaType,
        linkPreview: row.link_preview || params.linkPreview,
        timestamp: row.created_at,
        clientNonce: row.client_nonce,
        isSystem: row.is_system,
        status: 'delivered'
      };

      return { success: true, inserted: wasInserted, message };
    } catch (err: any) {
      console.error('[DatabaseService] atomicMessage exception:', err);
      return { success: false, inserted: false, error: err.message || 'Internal database error' };
    }
  },

  /**
   * Send a message to a public room, persisting to Supabase and broadcasting.
   * Fails closed: if persistence fails or client is unavailable, never creates an
   * unpersisted in-memory message and never broadcasts.
   */
  async sendRoomMessage(params: {
    roomId: string;
    id?: string;
    senderUserId?: string;
    senderGuestId?: string;
    senderNickname: string;
    senderAvatar: string;
    content: string;
    mediaUrl?: string;
    mediaType?: 'gif' | 'image' | 'audio' | 'video' | 'document';
    clientNonce?: string;
  }): Promise<ChatMessage | null> {
    const supabase = getSupabaseClient();
    if (!supabase) {
      console.error('[DatabaseService] sendRoomMessage failed: Supabase client unavailable.');
      return null;
    }

    const msgId = params.id || crypto.randomUUID();
    const result = await this.atomicMessage({
      id: msgId,
      roomId: params.roomId,
      senderUserId: params.senderUserId,
      senderGuestId: params.senderGuestId,
      senderNickname: params.senderNickname,
      senderAvatar: params.senderAvatar,
      content: params.content,
      clientNonce: params.clientNonce,
      mediaUrl: params.mediaUrl,
      mediaType: params.mediaType
    }, supabase);

    if (result.success && result.message) {
      // Only broadcast on genuine fresh insertions, suppressing duplicate broadcasts
      if (result.inserted) {
        await this.broadcastMessage(params.roomId, result.message);
      }
      return result.message;
    }

    console.error('[DatabaseService] sendRoomMessage persistence failed:', result.error);
    return null;
  },

  /**
   * Subscribe to Supabase Realtime changes and WebSocket broadcasts for a room
   */
  async subscribeToRoom(roomId: string, onMessage: (msg: ChatMessage) => void): Promise<() => void> {
    const supabase = getSupabaseClient();
    if (!supabase) return () => {};

    // Ensure we use the real UUID for the Supabase subscription
    const realId = await this.resolveRoomId(roomId);

    const channelName = `room_hub:${realId}`;
    
    console.log(`[VX-RT] Subscribing to Supabase channel: ${channelName}`);

    const seenIds = new Set<string>();
    const markAndEmit = (msg: ChatMessage) => {
      if (!msg || !msg.id) return;
      if (seenIds.has(msg.id)) return;
      seenIds.add(msg.id);
      if (seenIds.size > 200) {
        const oldest = seenIds.values().next().value;
        if (oldest) seenIds.delete(oldest);
      }
      onMessage(msg);
    };

    // Shared channel logic to prevent duplicate subscriptions
    let entry = sharedChannels.get(channelName);
    if (!entry) {
      const channel = supabase.channel(channelName, { config: { broadcast: { self: false } } });
      entry = { channel, refs: 0, listeners: new Set() };
      sharedChannels.set(channelName, entry);

      channel
        .on(
          'broadcast',
          { event: 'new_message' },
          (payload: any) => {
            const msg = payload?.payload;
            if (msg) {
              console.log(`[VX-RT] [${channelName}] Received broadcast:`, msg.id, msg.content?.slice(0, 20));
              entry!.listeners.forEach(l => l(msg));
            }
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'INSERT',
            schema: 'public',
            table: 'messages',
            filter: `room_id=eq.${realId}`,
          },
          (payload: any) => {
            const row = payload?.new;
            if (row) {
              console.log(`[VX-RT] [${channelName}] Received INSERT:`, row.id);
              const msg: ChatMessage = {
                id: row.id,
                roomId: row.room_id,
                senderId: row.sender_user_id || row.sender_guest_id || 'usr',
                senderNickname: row.sender_nickname,
                senderAvatar: row.sender_avatar,
                content: row.content || '',
                mediaUrl: row.media_url || undefined,
                mediaType: row.media_type || undefined,
                linkPreview: row.link_preview || undefined,
                clientNonce: row.client_nonce || undefined,
                timestamp: row.created_at,
                status: 'delivered' as const,
              };
              entry!.listeners.forEach(l => l(msg));
            }
          }
        )
        .subscribe((status, err) => {
          if (entry) {
            entry.status = status;
          }
          if (status === 'SUBSCRIBED') {
            console.log(`[VX-RT] [${channelName}] Subscription success`);
          } else {
            console.warn(`[VX-RT] [${channelName}] Subscription status: ${status}`, err || '');
          }
        });

    }

    entry.refs++;
    const listener = (msg: ChatMessage) => markAndEmit(msg);
    entry.listeners.add(listener);

    return () => {
      const currentEntry = sharedChannels.get(channelName);
      if (currentEntry) {
        currentEntry.listeners.delete(listener);
        currentEntry.refs--;
        if (currentEntry.refs <= 0) {
          console.log(`[VX-RT] Final unsubscribe: ${channelName}`);
          supabase.removeChannel(currentEntry.channel);
          sharedChannels.delete(channelName);
        }
      }
    };
  },

  /**
   * Passively observe a single room's privacy-preserving count-only channel (`public_room_presence_count:${roomId}`).
   * Receives only anonymous presence key counts — never roster metadata or user/guest identifiers.
   */
  observeRoomPresence(
    roomId: string,
    onCount: (count: number) => void,
    onStatus?: (status: RoomPresenceSyncStatus) => void,
    overrideClient?: any
  ): () => void {
    const normalizedRoomId = typeof roomId === 'string' ? roomId.trim() : '';
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase || !isCanonicalRoomId(normalizedRoomId)) {
      onStatus?.('unavailable');
      return () => {};
    }

    const channelName = `public_room_presence_count:${normalizedRoomId}`;
    const registry = getCountRegistry(supabase);
    let entry = registry.get(channelName);

    const emitCurrentCount = (targetEntry: CountChannelEntry) => {
      try {
        if (targetEntry.syncStatus !== 'synced') return;
        const state =
          typeof targetEntry.channel.presenceState === 'function'
            ? targetEntry.channel.presenceState()
            : {};
        const count = extractAnonymousPresenceCount(state);
        targetEntry.listeners.forEach((l) => l(count));
      } catch (err) {
        console.warn('[VX-PRESENCE] Count sync error:', err);
      }
    };

    if (!entry) {
      const channel = supabase.channel(channelName, {
        config: {
          presence: {
            enabled: true,
          },
        },
      });

      const newEntry: CountChannelEntry = {
        channel,
        refs: 0,
        trackerRefs: 0,
        disposed: false,
        trackActive: false,
        listeners: new Set(),
        statusListeners: new Set(),
        syncStatus: 'connecting',
      };
      entry = newEntry;
      registry.set(channelName, newEntry);

      const handlePresenceEvent = () => emitCurrentCount(newEntry);

      channel
        .on('presence', { event: 'sync' }, handlePresenceEvent)
        .on('presence', { event: 'join' }, handlePresenceEvent)
        .on('presence', { event: 'leave' }, handlePresenceEvent)
        .subscribe(async (status: string, err?: any) => {
          if (newEntry.disposed) return;
          if (status === 'SUBSCRIBED') {
            newEntry.syncStatus = 'synced';
            newEntry.statusListeners.forEach((sl) => sl('synced'));
            if (newEntry.trackActive && typeof channel.track === 'function') {
              try {
                await channel.track({});
              } catch (trackErr) {
                console.error(`[VX-PRESENCE] [${channelName}] Anonymous count track failed:`, trackErr);
              }
            }
            emitCurrentCount(newEntry);
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            console.warn(`[VX-PRESENCE] [${channelName}] Status: ${status}`, err || '');
            newEntry.syncStatus = 'error';
            newEntry.statusListeners.forEach((sl) => sl('error'));
          }
        });
    }

    entry.refs++;
    const listener = (count: number) => onCount(count);
    entry.listeners.add(listener);

    const statusListener = onStatus ? (s: RoomPresenceSyncStatus) => onStatus(s) : null;
    if (statusListener) {
      entry.statusListeners.add(statusListener);
      statusListener(entry.syncStatus);
    }

    if (entry.syncStatus === 'synced') {
      try {
        const state =
          typeof entry.channel.presenceState === 'function'
            ? entry.channel.presenceState()
            : {};
        onCount(extractAnonymousPresenceCount(state));
      } catch {
        // non-fatal
      }
    }

    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      const currentEntry = registry.get(channelName);
      if (!currentEntry) return;
      currentEntry.listeners.delete(listener);
      if (statusListener) {
        currentEntry.statusListeners.delete(statusListener);
      }
      currentEntry.refs = Math.max(0, currentEntry.refs - 1);
      if (currentEntry.refs <= 0) {
        currentEntry.disposed = true;
        if (currentEntry.trackActive && typeof currentEntry.channel.untrack === 'function') {
          currentEntry.trackActive = false;
          Promise.resolve(currentEntry.channel.untrack()).catch(() => {});
        }
        if (typeof supabase.removeChannel === 'function') {
          supabase.removeChannel(currentEntry.channel);
        }
        registry.delete(channelName);
      }
    };
  },

  /**
   * Passively observe live aggregate participant counts across canonical rooms for `/rooms`.
   * Subscribes strictly to count-only anonymous channels and invalidates stale counts on channel error.
   */
  observeRoomsPresence(
    roomIds: string[],
    onUpdate: (snapshot: {
      counts: Record<string, number>;
      statuses: Record<string, RoomPresenceSyncStatus>;
    }) => void,
    overrideClient?: any
  ): () => void {
    const uniqueRoomIds = Array.from(
      new Set(
        roomIds
          .filter((id) => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => isCanonicalRoomId(id))
      )
    );
    if (uniqueRoomIds.length === 0) {
      onUpdate({ counts: {}, statuses: {} });
      return () => {};
    }

    const supabase = overrideClient || getSupabaseClient();
    const counts: Record<string, number> = {};
    const statuses: Record<string, RoomPresenceSyncStatus> = {};

    if (!supabase) {
      uniqueRoomIds.forEach((id) => {
        statuses[id] = 'unavailable';
      });
      onUpdate({ counts: { ...counts }, statuses: { ...statuses } });
      return () => {};
    }

    let isDisposed = false;
    const emitSnapshot = () => {
      if (isDisposed) return;
      onUpdate({
        counts: { ...counts },
        statuses: { ...statuses },
      });
    };

    const unsubscribers = uniqueRoomIds.map((roomId) => {
      statuses[roomId] = 'connecting';
      return this.observeRoomPresence(
        roomId,
        (count) => {
          if (statuses[roomId] !== 'synced') return;
          counts[roomId] = Math.max(0, Math.floor(count));
          emitSnapshot();
        },
        (status) => {
          statuses[roomId] = status;
          if (status !== 'synced') {
            delete counts[roomId];
          }
          emitSnapshot();
        },
        supabase
      );
    });

    emitSnapshot();

    return () => {
      if (isDisposed) return;
      isDisposed = true;
      unsubscribers.forEach((unsub) => unsub());
    };
  },

  /**
   * Track active room participant roster inside chat AND emit an anonymous presence token on the
   * count-only channel (`public_room_presence_count:${roomId}`).
   * When member.onlineVisibility === 'stealth_invisible', passively observes the in-room roster
   * without tracking on either the roster channel or the count-only channel.
   */
  trackPresence(
    roomId: string,
    member: TrackedPresencePayload,
    onSync: (members: RoomPresenceMember[]) => void,
    overrideClient?: any
  ): () => void {
    const normalizedRoomId = typeof roomId === 'string' ? roomId.trim() : '';
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase || !isCanonicalRoomId(normalizedRoomId) || !member?.id) return () => {};

    const isStealth = member.onlineVisibility === 'stealth_invisible';
    const rosterChannelName = `public_room_presence:${normalizedRoomId}`;
    const rosterRegistry = getPresenceRegistry(supabase);
    let rosterEntry = rosterRegistry.get(rosterChannelName);

    const emitRosterState = (targetEntry: PresenceChannelEntry) => {
      try {
        const state =
          typeof targetEntry.channel.presenceState === 'function'
            ? targetEntry.channel.presenceState()
            : {};
        const members = extractActivePresenceMembers(state);
        targetEntry.listeners.forEach((l) => l(members));
      } catch (err) {
        console.warn('[VX-PRESENCE] Roster sync error:', err);
      }
    };

    if (!rosterEntry) {
      console.log('[VX-PRESENCE] Initializing shared presence channel:', rosterChannelName);
      const channel = supabase.channel(
        rosterChannelName,
        isStealth
          ? { config: { presence: { enabled: true } } }
          : { config: { presence: { key: member.id } } }
      );

      const newEntry: PresenceChannelEntry = {
        channel,
        refs: 0,
        trackerRefs: 0,
        disposed: false,
        trackedMember: isStealth ? null : member,
        listeners: new Set(),
        statusListeners: new Set(),
        syncStatus: 'connecting',
      };
      rosterEntry = newEntry;
      rosterRegistry.set(rosterChannelName, newEntry);

      const handleRosterEvent = () => emitRosterState(newEntry);

      channel
        .on('presence', { event: 'sync' }, handleRosterEvent)
        .on('presence', { event: 'join' }, handleRosterEvent)
        .on('presence', { event: 'leave' }, handleRosterEvent)
        .on('broadcast', { event: 'presence' }, () => {
          // Compatibility shim for legacy broadcast-based presence
        })
        .subscribe(async (status: string, err?: any) => {
          if (newEntry.disposed) return;
          if (status === 'SUBSCRIBED') {
            console.log(`[VX-PRESENCE] [${rosterChannelName}] Subscribed successfully`);
            newEntry.syncStatus = 'synced';
            newEntry.statusListeners.forEach((sl) => sl('synced'));
            if (newEntry.trackedMember && typeof channel.track === 'function') {
              try {
                const trackedCountry =
                  newEntry.trackedMember.showCountry !== false
                    ? normalizeCountryCode(newEntry.trackedMember.country)
                    : undefined;
                await channel.track({
                  id: newEntry.trackedMember.id,
                  nickname: newEntry.trackedMember.nickname,
                  avatar: newEntry.trackedMember.avatar,
                  isGuest: newEntry.trackedMember.isGuest,
                  gender: newEntry.trackedMember.gender,
                  ...(trackedCountry ? { country: trackedCountry } : {}),
                  ...(newEntry.trackedMember.showCountry === false ? { showCountry: false } : {}),
                  onlineVisibility: newEntry.trackedMember.onlineVisibility,
                  lastSeen: Date.now(),
                });
              } catch (trackErr) {
                console.error(`[VX-PRESENCE] [${rosterChannelName}] Track failed:`, trackErr);
              }
            }
            emitRosterState(newEntry);
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            console.warn(`[VX-PRESENCE] [${rosterChannelName}] Status: ${status}`, err || '');
            newEntry.syncStatus = 'error';
            newEntry.statusListeners.forEach((sl) => sl('error'));
          }
        });
    } else if (!isStealth) {
      rosterEntry.trackedMember = member;
      if (rosterEntry.syncStatus === 'synced' && typeof rosterEntry.channel.track === 'function') {
        const trackedCountry =
          member.showCountry !== false ? normalizeCountryCode(member.country) : undefined;
        Promise.resolve(
          rosterEntry.channel.track({
            id: member.id,
            nickname: member.nickname,
            avatar: member.avatar,
            isGuest: member.isGuest,
            gender: member.gender,
            ...(trackedCountry ? { country: trackedCountry } : {}),
            ...(member.showCountry === false ? { showCountry: false } : {}),
            onlineVisibility: member.onlineVisibility,
            lastSeen: Date.now(),
          })
        ).catch((trackErr) => {
          console.error(`[VX-PRESENCE] [${rosterChannelName}] Track failed:`, trackErr);
        });
      }
    }

    rosterEntry.refs++;
    if (!isStealth) {
      rosterEntry.trackerRefs++;
    }
    const listener = (members: RoomPresenceMember[]) => onSync(members);
    rosterEntry.listeners.add(listener);

    if (rosterEntry.syncStatus === 'synced') {
      try {
        const state =
          typeof rosterEntry.channel.presenceState === 'function'
            ? rosterEntry.channel.presenceState()
            : {};
        onSync(extractActivePresenceMembers(state));
      } catch {
        // non-fatal
      }
    }

    // Track anonymous, metadata-free presence token on the count-only channel for non-stealth users
    const countChannelName = `public_room_presence_count:${normalizedRoomId}`;
    const countRegistry = getCountRegistry(supabase);
    let hasCountTrackerRef = false;

    if (!isStealth) {
      let countEntry = countRegistry.get(countChannelName);
      if (!countEntry) {
        const ephemeralKey = generateEphemeralPresenceKey();
        const countChannel = supabase.channel(countChannelName, {
          config: {
            presence: {
              key: ephemeralKey,
            },
          },
        });
        const newCountEntry: CountChannelEntry = {
          channel: countChannel,
          refs: 0,
          trackerRefs: 0,
          disposed: false,
          trackActive: true,
          listeners: new Set(),
          statusListeners: new Set(),
          syncStatus: 'connecting',
        };
        countEntry = newCountEntry;
        countRegistry.set(countChannelName, newCountEntry);

        countChannel.subscribe(async (status: string) => {
          if (newCountEntry.disposed) return;
          if (status === 'SUBSCRIBED') {
            newCountEntry.syncStatus = 'synced';
            newCountEntry.statusListeners.forEach((sl) => sl('synced'));
            if (newCountEntry.trackActive && typeof countChannel.track === 'function') {
              try {
                await countChannel.track({});
              } catch (trackErr) {
                console.error(`[VX-PRESENCE] [${countChannelName}] Count track failed:`, trackErr);
              }
            }
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            newCountEntry.syncStatus = 'error';
            newCountEntry.statusListeners.forEach((sl) => sl('error'));
          }
        });
      } else {
        countEntry.trackActive = true;
        if (countEntry.syncStatus === 'synced' && typeof countEntry.channel.track === 'function') {
          Promise.resolve(countEntry.channel.track({})).catch(() => {});
        }
      }

      countEntry.refs++;
      countEntry.trackerRefs++;
      hasCountTrackerRef = true;
    }

    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;

      const currentEntry = rosterRegistry.get(rosterChannelName);
      if (currentEntry) {
        currentEntry.listeners.delete(listener);
        currentEntry.refs = Math.max(0, currentEntry.refs - 1);
        if (!isStealth) {
          currentEntry.trackerRefs = Math.max(0, currentEntry.trackerRefs - 1);
        }
        if (currentEntry.trackerRefs <= 0 && currentEntry.trackedMember) {
          currentEntry.trackedMember = null;
          if (typeof currentEntry.channel.untrack === 'function') {
            Promise.resolve(currentEntry.channel.untrack()).catch(() => {});
          }
        }
        if (currentEntry.refs <= 0) {
          currentEntry.disposed = true;
          console.log('[VX-PRESENCE] Cleaning up shared presence channel:', rosterChannelName);
          if (typeof supabase.removeChannel === 'function') {
            supabase.removeChannel(currentEntry.channel);
          }
          rosterRegistry.delete(rosterChannelName);
        }
      }

      if (hasCountTrackerRef) {
        const currentCountEntry = countRegistry.get(countChannelName);
        if (currentCountEntry) {
          currentCountEntry.refs = Math.max(0, currentCountEntry.refs - 1);
          currentCountEntry.trackerRefs = Math.max(0, currentCountEntry.trackerRefs - 1);
          if (currentCountEntry.trackerRefs <= 0 && currentCountEntry.trackActive) {
            currentCountEntry.trackActive = false;
            if (typeof currentCountEntry.channel.untrack === 'function') {
              Promise.resolve(currentCountEntry.channel.untrack()).catch(() => {});
            }
          }
          if (currentCountEntry.refs <= 0) {
            currentCountEntry.disposed = true;
            if (typeof supabase.removeChannel === 'function') {
              supabase.removeChannel(currentCountEntry.channel);
            }
            countRegistry.delete(countChannelName);
          }
        }
      }
    };
  },

  /**
   * Update an already-active room presence payload (e.g. avatar or nickname change) without
   * tearing down subscriptions or sending a room leave event.
   */
  updateTrackedPresence(
    roomId: string,
    member: TrackedPresencePayload,
    overrideClient?: any
  ): void {
    const normalizedRoomId = typeof roomId === 'string' ? roomId.trim() : '';
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase || !isCanonicalRoomId(normalizedRoomId) || !member?.id) return;

    const isStealth = member.onlineVisibility === 'stealth_invisible';
    const rosterChannelName = `public_room_presence:${normalizedRoomId}`;
    const rosterEntry = getPresenceRegistry(supabase).get(rosterChannelName);
    if (!rosterEntry || rosterEntry.disposed) return;

    if (isStealth) {
      rosterEntry.trackedMember = null;
      if (typeof rosterEntry.channel.untrack === 'function') {
        Promise.resolve(rosterEntry.channel.untrack()).catch(() => {});
      }
      return;
    }

    rosterEntry.trackedMember = member;
    if (rosterEntry.syncStatus === 'synced' && typeof rosterEntry.channel.track === 'function') {
      const trackedCountry =
        member.showCountry !== false ? normalizeCountryCode(member.country) : undefined;
      Promise.resolve(
        rosterEntry.channel.track({
          id: member.id,
          nickname: member.nickname,
          avatar: member.avatar,
          isGuest: member.isGuest,
          gender: member.gender,
          ...(trackedCountry ? { country: trackedCountry } : {}),
          ...(member.showCountry === false ? { showCountry: false } : {}),
          onlineVisibility: member.onlineVisibility,
          lastSeen: Date.now(),
        })
      ).catch((trackErr) => {
        console.warn(`[VX-PRESENCE] [${rosterChannelName}] Metadata re-track failed:`, trackErr);
      });
    }
  },

  /**
   * Broadcast presence update (compatibility shim)
   */
  async broadcastPresence(roomId: string, presence: any) {
    const supabase = getSupabaseClient();
    if (!supabase) return;
    try {
      const channelName = `public_room_presence:${roomId}`;
      const entry = getPresenceRegistry(supabase).get(channelName);
      const channel = entry ? entry.channel : supabase.channel(channelName);

      await channel.send({
        type: 'broadcast',
        event: 'presence',
        payload: presence,
      });
    } catch {}
  },

  /**
   * Subscribe to presence updates (compatibility shim)
   * Note: This now hooks into the same shared channel used by trackPresence
   */
  subscribePresence(roomId: string, onUpdate: (presence: any) => void) {
    // This is now effectively a no-op or a shim because trackPresence handles the sync.
    // For legacy support, we just return a no-op unsetter.
    return () => {};
  },

  /**
   * Submit an incident report to the database
   */
  async submitReport(report: {
    reportedTargetText: string;
    category: string;
    details: string;
    reporterUserId?: string;
    reporterGuestId?: string;
  }): Promise<boolean> {
    const supabase = getSupabaseClient();
    if (!supabase) return true;

    try {
      const { error } = await supabase.from('reports').insert({
        reported_target_text: report.reportedTargetText,
        category: report.category,
        details: report.details,
        reporter_user_id: report.reporterUserId || null,
        reporter_guest_id: report.reporterGuestId || null,
        status: 'received',
      });
      return !error;
    } catch {
      return false;
    }
  },

  /**
   * Subscribe to direct messages via secure Supabase Realtime channel
   */
  async subscribeToDM(convId: string, userId: string, onMessage: (msg: ChatMessage) => void): Promise<() => void> {
    const supabase = getSupabaseClient();
    if (!supabase) return () => {};

    // Resolve deterministic identity
    let dbConvId = convId;
    if (convId.startsWith('conv_') && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(convId)) {
        const parts = convId.replace('conv_', '').split('_');
        const partnerId = parts.find(p => p !== userId);
        if (partnerId) {
            dbConvId = await this.getDeterministicConvId(userId, partnerId);
        }
    }

    const channelName = `dm:${dbConvId}:${userId}`;
    
    // Direct conversation channels are usually unique per instance but we still share to be safe
    let entry = sharedChannels.get(channelName);
    if (!entry) {
      const channel = supabase.channel(channelName);
      entry = { channel, refs: 0, listeners: new Set() };
      sharedChannels.set(channelName, entry);

      channel
        .on('broadcast', { event: 'new_dm' }, (payload) => {
          entry!.listeners.forEach(l => l(payload.payload));
        })
        .subscribe();
    }

    entry.refs++;
    const listener = (msg: ChatMessage) => onMessage(msg);
    entry.listeners.add(listener);

    return () => {
      const currentEntry = sharedChannels.get(channelName);
      if (currentEntry) {
        currentEntry.listeners.delete(listener);
        currentEntry.refs--;
        if (currentEntry.refs <= 0) {
          supabase.removeChannel(currentEntry.channel);
          sharedChannels.delete(channelName);
        }
      }
    };
  },

  /**
   * Broadcast DM via secure Supabase Realtime channel
   */
  async broadcastDM(convId: string, recipientId: string, message: ChatMessage, overrideClient?: any): Promise<string> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase) return 'no_client';
    try {
      // Resolve deterministic identity
      let dbConvId = convId;
      if (convId.startsWith('conv_') && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(convId)) {
          dbConvId = await this.getDeterministicConvId(message.senderId, recipientId);
      }

      const channel = supabase.channel(`dm:${dbConvId}:${recipientId}`);
      const status = await channel.send({
        type: 'broadcast',
        event: 'new_dm',
        payload: { ...message, conversationId: dbConvId },
      });
      return status;
    } catch (e) {
      console.error('[VX-DM] broadcastDM error:', e);
      return 'error';
    }
  },

  /**
   * Subscribe to direct message & friend request notifications for a specific user via shared Supabase broadcast channel
   */
  subscribeToUserDMs(
    userId: string,
    onMessage: (conversationId: string, message: ChatMessage) => void,
    extraCallbacks?: {
      onFriendRequestReceived?: (payload: any) => void;
      onFriendRequestUpdated?: (payload: any) => void;
    }
  ): () => void {
    const supabase = getSupabaseClient();
    if (!supabase || !userId) return () => {};

    const channelName = `user_dm:${userId}`;

    let entry: any = sharedChannels.get(channelName);
    if (!entry) {
      console.log(`[VX-DM] Creating shared user_dm channel: ${channelName}`);
      const channel = supabase.channel(channelName, {
        config: { broadcast: { self: false } },
      });
      entry = { channel, refs: 0, listeners: new Set(), status: 'connecting' };
      sharedChannels.set(channelName, entry);

      channel
        .on('broadcast', { event: 'incoming_dm' }, (payload: any) => {
          console.log(`[VX-DM] [${channelName}] Received incoming_dm:`, payload.payload?.message?.id);
          entry!.listeners.forEach((l: any) => l.onMessage?.(payload.payload?.conversationId, payload.payload?.message));
        })
        .on('broadcast', { event: 'friend_request_received' }, (payload: any) => {
          entry!.listeners.forEach((l: any) => l.onFriendRequestReceived?.(payload.payload));
        })
        .on('broadcast', { event: 'friend_request_updated' }, (payload: any) => {
          entry!.listeners.forEach((l: any) => l.onFriendRequestUpdated?.(payload.payload));
        })
        .subscribe((status: string, err?: any) => {
          if (entry) {
            entry.status = status;
          }
          if (status === 'SUBSCRIBED') {
            console.log(`[VX-DM] [${channelName}] Subscription success`);
          } else {
            console.warn(`[VX-DM] [${channelName}] Subscription status: ${status}`, err || '');
          }
        });
    }

    entry.refs++;
    const listenerEntry = {
      onMessage,
      onFriendRequestReceived: extraCallbacks?.onFriendRequestReceived,
      onFriendRequestUpdated: extraCallbacks?.onFriendRequestUpdated,
    };
    entry.listeners.add(listenerEntry);

    return () => {
      const currentEntry: any = sharedChannels.get(channelName);
      if (currentEntry) {
        currentEntry.listeners.delete(listenerEntry);
        currentEntry.refs--;
        if (currentEntry.refs <= 0) {
          console.log(`[VX-DM] Final cleanup for shared channel: ${channelName}`);
          try {
            supabase.removeChannel(currentEntry.channel);
          } catch {}
          sharedChannels.delete(channelName);
        }
      }
    };
  },

  /**
   * Broadcast event to a specific user via secure Supabase Realtime channel.
   * Uses stateless REST broadcast (`httpSend` / unsubscribed `send`) in Worker isolates.
   */
  async broadcastToUser(userId: string, event: string, payload: any, overrideClient?: any): Promise<string> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase || !userId) return 'no_client';
    const channelName = `user_dm:${userId}`;
    try {
      // For incoming DMs, ensure conversationId is resolved to UUID if it's a legacy string
      if (event === 'incoming_dm' && payload?.conversationId && payload?.message?.senderId) {
        const convId = payload.conversationId;
        if (convId.startsWith('conv_') && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(convId)) {
          payload.conversationId = await this.getDeterministicConvId(payload.message.senderId, userId);
          if (payload.message) payload.message.conversationId = payload.conversationId;
        }
      }

      if (!overrideClient) {
        const entry: any = sharedChannels.get(channelName);
        if (entry?.channel && entry.status === 'SUBSCRIBED') {
          return await entry.channel.send({
            type: 'broadcast',
            event,
            payload,
          });
        }
      }

      const tempChannel = supabase.channel(channelName, {
        config: { broadcast: { self: false } },
      });

      try {
        if (typeof tempChannel.httpSend === 'function') {
          try {
            const httpRes = await tempChannel.httpSend(event, payload, { timeout: 2500 });
            if (httpRes?.success) {
              return 'ok';
            }
          } catch {
            // Fall through to legacy REST broadcast send()
          }
        }

        const status = await tempChannel.send({
          type: 'broadcast',
          event,
          payload,
        });
        return typeof status === 'string' ? status : 'ok';
      } finally {
        try {
          supabase.removeChannel(tempChannel);
        } catch {
          // Ignore cleanup errors
        }
      }
    } catch (e) {
      console.error(`[VX-DM] broadcastToUser (${event}) error:`, e);
      return 'error';
    }
  },

  /**
   * Broadcast WebRTC signaling lifecycle events to a dedicated user channel (`webrtc_user:${userId}`).
   * Uses REST broadcast (`httpSend` / unsubscribed `send`) when running in stateless Worker isolates,
   * avoiding slow/unreliable WebSocket handshakes per HTTP request.
   */
  async broadcastWebRTCEvent(
    userId: string,
    eventName: string,
    payload: any,
    overrideClient?: any
  ): Promise<string> {
    const supabase = overrideClient || getSupabaseClient();
    if (!supabase || !userId) return 'no_client';
    const channelName = `webrtc_user:${userId}`;

    try {
      // Reuse active WebSocket subscription only on long-lived client tabs
      if (!overrideClient) {
        const entry = sharedChannels.get(channelName);
        if (entry?.channel && entry.status === 'SUBSCRIBED') {
          return await entry.channel.send({
            type: 'broadcast',
            event: eventName,
            payload,
          });
        }
      }

      const tempChannel = supabase.channel(channelName, {
        config: { broadcast: { self: false } },
      });

      try {
        // Preferred stateless HTTP REST delivery in @supabase/realtime-js >= 2.97
        if (typeof tempChannel.httpSend === 'function') {
          try {
            const httpRes = await tempChannel.httpSend(eventName, payload, { timeout: 2500 });
            if (httpRes?.success) {
              return 'ok';
            }
          } catch {
            // Fall through to legacy REST broadcast send() if Realtime server < 2.97 or mock
          }
        }

        // Calling send() without subscribe() posts over Realtime REST API
        const status = await tempChannel.send({
          type: 'broadcast',
          event: eventName,
          payload,
        });
        return typeof status === 'string' ? status : 'ok';
      } finally {
        try {
          supabase.removeChannel(tempChannel);
        } catch {
          // Ignore cleanup errors
        }
      }
    } catch (e) {
      console.warn(`[VX-WebRTC] broadcastWebRTCEvent (${eventName}) error:`, e);
      return 'error';
    }
  },

  /**
   * Subscribe to WebRTC signaling lifecycle events for a specific user via Supabase Realtime
   * (multiplexing Realtime Broadcast + postgres_changes on call_sessions & webrtc_signals).
   */
  subscribeToUserWebRTCEvents(
    userId: string,
    onEvent: (eventName: string, payload: any) => void,
    onStatusChange?: (status: string) => void
  ): () => void {
    const supabase = getSupabaseClient();
    if (!supabase || !userId) return () => {};

    const channelName = `webrtc_user:${userId}`;
    let entry: any = sharedChannels.get(channelName);

    const mapCallSessionRowToEvent = (row: any): { eventName: string; payload: any } | null => {
      if (!row || !row.id) return null;
      const sigState = String(row.signaling_state || '').toLowerCase();
      const status = String(row.status || '').toLowerCase();

      if (sigState === 'connecting' || sigState === 'accepted') {
        if (row.initiator_id === userId) {
          return {
            eventName: 'call_accepted',
            payload: {
              callId: row.id,
              calleeId: row.callee_id,
              timestamp: new Date().toISOString(),
            },
          };
        }
        return null;
      }
      if (sigState === 'rejected') {
        return {
          eventName: 'call_rejected',
          payload: {
            callId: row.id,
            reason: row.ended_reason || 'Call declined',
            timestamp: row.ended_at || new Date().toISOString(),
          },
        };
      }
      if (sigState === 'missed' || sigState === 'timed_out') {
        return {
          eventName: 'call_timeout',
          payload: {
            callId: row.id,
            conversationId: row.conversation_id,
            initiatorId: row.initiator_id,
            calleeId: row.callee_id,
            mediaKind: row.media_kind || (row.mode === 'voice' ? 'audio' : 'video'),
            outcome: row.outcome || 'no_answer',
            endedAt: row.ended_at ? Date.parse(row.ended_at) : undefined,
            reason: row.ended_reason || 'No answer (timed out)',
            timestamp: row.ended_at || new Date().toISOString(),
          },
        };
      }
      if (sigState === 'ended' || status === 'ended') {
        return {
          eventName: 'call_ended',
          payload: {
            callId: row.id,
            reason: row.ended_reason || 'Call ended',
            durationSeconds: row.duration_seconds,
            timestamp: row.ended_at || new Date().toISOString(),
          },
        };
      }
      return null;
    };

    if (!entry) {
      const channel = supabase.channel(channelName, {
        config: { broadcast: { self: false } },
      });
      entry = {
        channel,
        refs: 0,
        listeners: new Set(),
        statusListeners: new Set<(status: string) => void>(),
      };
      sharedChannels.set(channelName, entry);

      const events = [
        'incoming_call',
        'call_accepted',
        'call_rejected',
        'call_ended',
        'call_timeout',
        'webrtc_signal',
      ];

      events.forEach((evt) => {
        channel.on('broadcast', { event: evt }, (msg: any) => {
          const data = msg?.payload;
          if (data !== undefined) {
            entry!.listeners.forEach((l: any) => l(evt, data));
          }
        });
      });

      // Authoritative DB changes backup (delivers even if an edge broadcast drops)
      channel
        .on(
          'postgres_changes',
          {
            event: 'INSERT',
            schema: 'public',
            table: 'call_sessions',
            filter: `callee_id=eq.${userId}`,
          },
          (pgMsg: any) => {
            const row = pgMsg?.new;
            if (!row || row.status !== 'active') return;
            const sigState = String(row.signaling_state || '').toLowerCase();
            if (sigState !== 'ringing' && sigState !== 'initiated') return;
            const startedAtMs = row.started_at ? Date.parse(row.started_at) : Date.now();
            if (!Number.isFinite(startedAtMs) || Date.now() - startedAtMs >= CALL_RING_TIMEOUT_MS) return;
            entry!.listeners.forEach((l: any) =>
              l('incoming_call', {
                callId: row.id,
                conversationId: row.conversation_id,
                initiatorId: row.initiator_id,
                calleeId: row.callee_id,
                mediaKind: row.media_kind || (row.mode === 'voice' ? 'audio' : 'video'),
                status: 'ringing',
                startedAt: startedAtMs,
                needsHydration: true,
                timestamp: row.started_at || new Date().toISOString(),
              })
            );
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'call_sessions',
            filter: `initiator_id=eq.${userId}`,
          },
          (pgMsg: any) => {
            const mapped = mapCallSessionRowToEvent(pgMsg?.new);
            if (mapped) {
              entry!.listeners.forEach((l: any) => l(mapped.eventName, mapped.payload));
            }
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'call_sessions',
            filter: `callee_id=eq.${userId}`,
          },
          (pgMsg: any) => {
            const mapped = mapCallSessionRowToEvent(pgMsg?.new);
            if (mapped) {
              entry!.listeners.forEach((l: any) => l(mapped.eventName, mapped.payload));
            }
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'INSERT',
            schema: 'public',
            table: 'webrtc_signals',
            filter: `receiver_id=eq.${userId}`,
          },
          (pgMsg: any) => {
            const row = pgMsg?.new;
            if (!row || !row.id) return;
            entry!.listeners.forEach((l: any) =>
              l('webrtc_signal', {
                id: String(row.id),
                callId: String(row.call_id),
                senderId: String(row.sender_id),
                receiverId: String(row.receiver_id),
                type: row.signal_type,
                payload: row.payload,
                timestamp: row.created_at || new Date().toISOString(),
              })
            );
          }
        );

      channel.subscribe((status: string) => {
        if (entry) {
          entry.status = status;
          entry.statusListeners?.forEach((sl: (s: string) => void) => sl(status));
        }
      });
    }

    entry.refs++;
    const listener = (eventName: string, payload: any) => onEvent(eventName, payload);
    entry.listeners.add(listener);
    if (onStatusChange && entry.statusListeners) {
      entry.statusListeners.add(onStatusChange);
      if (entry.status) {
        onStatusChange(entry.status);
      }
    }

    return () => {
      const currentEntry: any = sharedChannels.get(channelName);
      if (currentEntry) {
        currentEntry.listeners.delete(listener);
        if (onStatusChange && currentEntry.statusListeners) {
          currentEntry.statusListeners.delete(onStatusChange);
        }
        currentEntry.refs--;
        if (currentEntry.refs <= 0) {
          try {
            supabase.removeChannel(currentEntry.channel);
          } catch {}
          sharedChannels.delete(channelName);
        }
      }
    };
  },
};

