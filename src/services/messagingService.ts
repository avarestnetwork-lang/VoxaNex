import { ChatMessage, DirectConversation } from '../types';
import { guestSessionService } from './guestSessionService';
import { databaseService } from './databaseService';
import { isSupabaseConfigured, getSupabaseClient } from '../lib/supabaseClient';

export interface RealtimePresenceMember {
  id: string;
  nickname: string;
  avatar: string;
  isGuest: boolean;
  lastSeen: number;
  gender?: string;
  country?: string;
  showCountry?: boolean;
}

export interface LinkPreviewData {
  url: string;
  title?: string;
  description?: string;
  image?: string;
}

export interface GifItem {
  id: string;
  title: string;
  url: string;
  tags: string[];
}

import { ChatMediaType } from '../lib/mediaValidation';

export interface UploadedMediaAsset {
  uploadId: string;
  url: string;
  mediaType: ChatMediaType;
  mimeType: string;
  fileName: string;
  fileSize: number;
}

export interface SendMessageOptions {
  senderId: string;
  senderNickname: string;
  senderAvatar: string;
  senderType: 'registered' | 'guest';
  content: string;
  mediaUrl?: string;
  mediaType?: ChatMediaType;
  linkPreview?: LinkPreviewData;
  clientNonce?: string;
}

const API_BASE = (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_API_BASE_URL) || (typeof window !== 'undefined' && window.location?.origin) || 'https://voxanex.test';

let __testAuthTokenResolver: ((options?: AuthTokenOptions | boolean) => Promise<string | null> | string | null) | null = null;
export const setTestAuthTokenResolver = (resolver: ((options?: AuthTokenOptions | boolean) => Promise<string | null> | string | null) | null) => {
  __testAuthTokenResolver = resolver;
};

export interface AuthTokenOptions {
  isGuest?: boolean;
  senderType?: 'registered' | 'guest';
  userId?: string;
  allowPublicFallback?: boolean;
}

export async function getAuthToken(options?: AuthTokenOptions | boolean): Promise<string | null> {
  if (typeof __testAuthTokenResolver === 'function') {
    return await __testAuthTokenResolver(options);
  }

  const isGuest =
    typeof options === 'boolean'
      ? options
      : options?.isGuest !== undefined
      ? options.isGuest
      : options?.senderType !== undefined
      ? options.senderType === 'guest'
      : undefined;

  // 1. Explicit guest identity request
  if (isGuest === true) {
    const guestToken =
      guestSessionService.getStoredToken() ||
      (typeof localStorage !== 'undefined' ? localStorage.getItem('vx_guest_token') : undefined);
    return guestToken || null;
  }

  // 2. Explicit registered member identity request
  if (isGuest === false) {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { data } = await supabase.auth.getSession();
        if (data?.session?.access_token) {
          return data.session.access_token;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  // 3. Unspecified caller identity (options or isGuest not explicitly provided):
  const optsObj = typeof options === 'object' && options !== null ? options : undefined;

  if (optsObj?.userId && optsObj.userId.startsWith('guest_')) {
    const guestToken =
      guestSessionService.getStoredToken() ||
      (typeof localStorage !== 'undefined' ? localStorage.getItem('vx_guest_token') : undefined);
    return guestToken || null;
  }

  const guestToken =
    guestSessionService.getStoredToken() ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('vx_guest_token') : undefined);

  const supabase = getSupabaseClient();
  let memberToken: string | null = null;
  if (supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      if (data?.session?.access_token) {
        memberToken = data.session.access_token;
      }
    } catch {
      // ignore
    }
  }

  if (guestToken && !memberToken) {
    return guestToken;
  }

  if (memberToken && !guestToken) {
    return memberToken;
  }

  if (memberToken && guestToken) {
    return memberToken;
  }

  if (optsObj?.allowPublicFallback) {
    return memberToken || guestToken || null;
  }

  return null;
}

export interface CustomSSEOptions {
  url: string;
  headers?: Record<string, string> | (() => Promise<Record<string, string>> | Record<string, string>);
  onOpen?: () => void;
  onEvent: (event: string, data: string) => void;
  onError?: (err: Error) => void;
  onAuthError?: (status: number, message: string) => void;
}

const SSE_INITIAL_DELAY_MS = 1000;
const SSE_MAX_DELAY_MS = 30000;
const SSE_STABLE_OPEN_THRESHOLD_MS = 10000;

function computeSseRetryDelay(currentDelay: number): number {
  const jitter = currentDelay <= SSE_INITIAL_DELAY_MS
    ? Math.floor(Math.random() * 250)
    : Math.floor(Math.random() * Math.min(2000, currentDelay * 0.2));
  return currentDelay + jitter;
}

export function connectCustomSSE(options: CustomSSEOptions): () => void {
  const { url, headers = {}, onOpen, onEvent, onError, onAuthError } = options;
  let isCancelled = false;
  let controller: AbortController | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let reconnectTimeout: any = null;
  let retryDelay = SSE_INITIAL_DELAY_MS;
  let waitingForVisibility = false;

  const scheduleReconnect = () => {
    if (isCancelled) return;
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }

    if (typeof document !== 'undefined' && document.hidden) {
      waitingForVisibility = true;
      return;
    }

    const waitMs = computeSseRetryDelay(retryDelay);
    reconnectTimeout = setTimeout(() => {
      reconnectTimeout = null;
      retryDelay = Math.min(Math.round(retryDelay * 1.5), SSE_MAX_DELAY_MS);
      startConnection();
    }, waitMs);
  };

  const handleVisibilityChange = () => {
    if (isCancelled || typeof document === 'undefined' || document.hidden) return;
    if (waitingForVisibility) {
      waitingForVisibility = false;
      retryDelay = SSE_INITIAL_DELAY_MS;
      startConnection();
    }
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  const startConnection = async () => {
    if (isCancelled) return;
    if (typeof document !== 'undefined' && document.hidden) {
      waitingForVisibility = true;
      return;
    }
    controller = new AbortController();
    let openedAt = 0;

    try {
      const resolvedHeaders = typeof headers === 'function' ? await headers() : headers;
      if (isCancelled) return;
      const response = await fetch(url, {
        headers: {
          'Accept': 'text/event-stream',
          ...resolvedHeaders,
        },
        signal: controller.signal,
      });

      if (response.status === 401 || response.status === 403) {
        const errorText = await response.text().catch(() => '');
        onAuthError?.(response.status, errorText);
        return;
      }

      if (!response.ok) {
        onError?.(new Error(`HTTP ${response.status}`));
        scheduleReconnect();
        return;
      }

      openedAt = Date.now();
      onOpen?.();

      activeReader = response.body?.getReader();
      if (!activeReader) {
        onError?.(new Error('ReadableStream body missing'));
        return;
      }

      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!isCancelled) {
        const { done, value } = await activeReader.read();
        if (done) break;

        if (openedAt > 0 && Date.now() - openedAt >= SSE_STABLE_OPEN_THRESHOLD_MS) {
          retryDelay = SSE_INITIAL_DELAY_MS;
        }

        buffer += decoder.decode(value, { stream: true });

        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';

        for (const block of parts) {
          if (!block.trim()) continue;

          const lines = block.split(/\r?\n/);
          let currentEvent = 'message';
          const dataLines: string[] = [];

          for (const line of lines) {
            if (line.startsWith(':')) {
              continue;
            }
            if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const dataVal = line.slice(5);
              dataLines.push(dataVal.startsWith(' ') ? dataVal.slice(1) : dataVal);
            }
          }

          if (dataLines.length > 0) {
            onEvent(currentEvent, dataLines.join('\n'));
          }
        }
      }

      if (openedAt > 0 && Date.now() - openedAt >= SSE_STABLE_OPEN_THRESHOLD_MS) {
        retryDelay = SSE_INITIAL_DELAY_MS;
      }
    } catch (err: any) {
      if (err?.name === 'AbortError' || isCancelled) return;
      onError?.(err);
    } finally {
      if (activeReader) {
        await activeReader.cancel().catch(() => {});
        activeReader = undefined;
      }
    }

    scheduleReconnect();
  };

  startConnection();

  return () => {
    isCancelled = true;
    waitingForVisibility = false;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    if (reconnectTimeout) {
      clearTimeout(reconnectTimeout);
      reconnectTimeout = null;
    }
    if (controller) controller.abort();
    activeReader?.cancel().catch(() => {});
  };
}

const inFlightConversationListRequests = new Map<
  string,
  Promise<{
    success: boolean;
    conversationIds: string[];
    conversations: DirectConversation[];
    error?: string;
    status?: number;
  }>
>();

export const messagingService = {
  /**
   * Fetch paginated message history for a public room with explicit error distinction
   * and Supabase fallback when Worker history is unexpectedly empty or unavailable.
   */
  async fetchRoomHistory(
    roomId: string,
    limit = 50,
    before?: string,
    signal?: AbortSignal
  ): Promise<{ success: boolean; messages: ChatMessage[]; error?: string }> {
    let workerError: string | undefined;
    let workerConfirmedEmpty = false;

    try {
      const origin = (typeof window !== 'undefined' && window.location?.origin) || API_BASE;
      const endpoint = `${API_BASE}/api/chat/rooms/${roomId}/messages`;
      const url = new URL(endpoint, origin);
      url.searchParams.set('limit', limit.toString());
      if (before) url.searchParams.set('before', before);

      const token = await getAuthToken({ allowPublicFallback: true });
      const headers: Record<string, string> = {};
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const res = await fetch(url.toString(), { headers, ...(signal ? { signal } : {}) });

      // Never bypass adult-room or session authorization rejections via direct DB fallback
      if (res.status === 401 || res.status === 403) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        return {
          success: false,
          messages: [],
          error: errData?.error || `Unauthorized to access room history (HTTP ${res.status})`,
        };
      }

      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json().catch(() => ({}))) as {
            success?: boolean;
            messages?: ChatMessage[];
            error?: string;
            source?: string;
          };

          if (data.success !== false && Array.isArray(data.messages)) {
            if (data.messages.length > 0) {
              return { success: true, messages: data.messages };
            }
            workerConfirmedEmpty = data.success === true;
          } else {
            workerError = data.error || 'Malformed room history payload';
          }
        } else {
          workerError = 'Unexpected non-JSON response from message service';
        }
      } else {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        workerError = errData?.error || `Failed to load room history (HTTP ${res.status})`;
      }

      // Fallback to direct Supabase query if Worker returned empty or failed
      if (isSupabaseConfigured()) {
        const dbRes = await databaseService.getRoomMessagesDetailed(roomId, limit, before);
        if (dbRes.success) {
          if (dbRes.messages.length > 0 || !workerError) {
            return { success: true, messages: dbRes.messages };
          }
        } else if (workerError) {
          return { success: false, messages: [], error: dbRes.error || workerError };
        }
      }

      if (workerConfirmedEmpty && !workerError) {
        return { success: true, messages: [] };
      }

      return {
        success: false,
        messages: [],
        error: workerError || 'Failed to load room message history',
      };
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        return { success: false, messages: [], error: 'Aborted' };
      }
      if (isSupabaseConfigured()) {
        const dbRes = await databaseService.getRoomMessagesDetailed(roomId, limit, before);
        if (dbRes.success) {
          return { success: true, messages: dbRes.messages };
        }
      }
      return { success: false, messages: [], error: 'Network error connecting to message service' };
    }
  },

  async getIdentityHeaders(options?: AuthTokenOptions | boolean): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = await getAuthToken(options);
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  },

  /**
   * Send a message to a public room with server-side validation and multi-transport broadcast
   */
  async sendRoomMessage(
    roomId: string,
    options: SendMessageOptions
  ): Promise<{ success: boolean; message?: ChatMessage; error?: string }> {
    try {
      const headers = await this.getIdentityHeaders();
      const guestToken = guestSessionService.getStoredToken() || (typeof localStorage !== 'undefined' ? localStorage.getItem('vx_guest_token') : undefined);
      const clientNonce =
        options.clientNonce || `nonce_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      let confirmedMessage: ChatMessage | null = null;

      // 1. Primary dispatch: Server API route
      const res = await fetch(`${API_BASE}/api/chat/rooms/${roomId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ...options,
          guestToken,
          clientNonce,
        }),
      });

      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as { success?: boolean; message?: ChatMessage; error?: string };
          if (data.success && data.message) {
            confirmedMessage = data.message;
          } else {
            return { success: false, error: data.error || 'Message was not accepted' };
          }
        }
      } else {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        const errorMsg = errData?.error || `Server rejected message (HTTP ${res.status})`;
        return { success: false, error: errorMsg };
      }

      if (!confirmedMessage) {
        return { success: false, error: 'Server did not return a confirmed message.' };
      }

      // 2. Cross-tab delivery in the same browser
      try {
        if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
          const bc = new BroadcastChannel(`vx_tab_chat_${roomId}`);
          bc.postMessage(confirmedMessage);
          bc.close();
        }
      } catch {
        // ignore
      }

      return { success: true, message: confirmedMessage };
    } catch {
      return { success: false, error: 'Network unreachable. Message could not be delivered.' };
    }
  },

  /**
   * Subscribe to live room events via SSE, Supabase Realtime, and cross-tab BroadcastChannel
   */
  subscribeToRoom(
    roomId: string,
    callbacks: {
      onMessage: (msg: ChatMessage) => void;
      onPresence?: (members: RealtimePresenceMember[]) => void;
      onTyping?: (typers: string[]) => void;
      onStatusChange?: (status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected') => void;
    }
  ): () => void {
    let isClosed = false;
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    let syncInFlight = false;
    let syncAbortController: AbortController | null = null;
    let sseConnected = false;
    let lastSyncAt = Date.now();
    let broadcastChannel: BroadcastChannel | null = null;

    // Deduplication registry for incoming messages to prevent duplicate callbacks
    const processedIds = new Set<string>();
    const emitUniqueMessage = (msg: ChatMessage) => {
      if (!msg || !msg.id) return;
      if (processedIds.has(msg.id)) return;
      processedIds.add(msg.id);
      if (processedIds.size > 300) {
        const oldest = processedIds.values().next().value;
        if (oldest) processedIds.delete(oldest);
      }
      callbacks.onMessage(msg);
    };

    const getSyncDelayMs = () => {
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (hidden) return 45000;
      if (sseConnected) return 20000;
      return 5000;
    };

    const scheduleNextSync = (delayMs = getSyncDelayMs()) => {
      if (isClosed) return;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        void runBackgroundSync();
      }, delayMs);
    };

    const runBackgroundSync = async () => {
      if (isClosed || syncInFlight) return;
      syncInFlight = true;
      lastSyncAt = Date.now();
      if (syncAbortController) {
        syncAbortController.abort();
      }
      syncAbortController = new AbortController();
      const signal = syncAbortController.signal;

      try {
        const historyRes = await messagingService.fetchRoomHistory(roomId, 15, undefined, signal);
        if (!isClosed && historyRes.success && historyRes.messages.length > 0) {
          for (const m of historyRes.messages) {
            if (!processedIds.has(m.id)) {
              emitUniqueMessage(m);
            }
          }
        }
      } catch {
        // quiet background sync
      } finally {
        syncInFlight = false;
        if (!isClosed) {
          scheduleNextSync();
        }
      }
    };

    const handleVisibilityChange = () => {
      if (isClosed || typeof document === 'undefined' || document.hidden) return;
      if (Date.now() - lastSyncAt >= 5000) {
        scheduleNextSync(100);
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    // 1. Subscribe to Supabase Realtime (WebSocket Broadcast + Postgres Changes)
    let unsubSupabase = () => {};
    if (isSupabaseConfigured()) {
      databaseService.subscribeToRoom(roomId, (msg) => {
        emitUniqueMessage(msg);
      }).then(unsub => {
        if (isClosed) unsub();
        else unsubSupabase = unsub;
      });
    }

    // 2. Cross-tab BroadcastChannel
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        broadcastChannel = new BroadcastChannel(`vx_tab_chat_${roomId}`);
        broadcastChannel.onmessage = (event) => {
          if (event.data && event.data.roomId === roomId) {
            emitUniqueMessage(event.data);
          }
        };
      }
    } catch {
      // ignore
    }

    // 3. Server-Sent Events (SSE) stream via connectCustomSSE with Authorization
    callbacks.onStatusChange?.('connecting');
    const cleanupSSE = connectCustomSSE({
      url: `${API_BASE}/api/chat/rooms/${roomId}/events`,
      headers: async () => {
        const headers: Record<string, string> = {};
        const token = await getAuthToken({ allowPublicFallback: true });
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
        return headers;
      },
      onOpen: () => {
        sseConnected = true;
        if (!syncInFlight) {
          scheduleNextSync(getSyncDelayMs());
        }
        callbacks.onStatusChange?.('connected');
      },
      onEvent: (eventName: string, dataStr: string) => {
        if (eventName === 'connected') {
          sseConnected = true;
          if (!syncInFlight) {
            scheduleNextSync(getSyncDelayMs());
          }
          callbacks.onStatusChange?.('connected');
        } else if (eventName === 'new_message' || eventName === 'message') {
          try {
            const msg = JSON.parse(dataStr);
            emitUniqueMessage(msg);
          } catch (err) {
            console.warn('Failed to parse incoming room message', err);
          }
        } else if (eventName === 'presence_update') {
          try {
            const members = JSON.parse(dataStr);
            callbacks.onPresence?.(members);
          } catch {
            // ignore
          }
        } else if (eventName === 'typing_update') {
          try {
            const data = JSON.parse(dataStr);
            callbacks.onTyping?.(data.typers || []);
          } catch {
            // ignore
          }
        }
      },
      onError: () => {
        sseConnected = false;
        if (!isClosed) {
          callbacks.onStatusChange?.('reconnecting');
        }
      },
      onAuthError: (status, message) => {
        sseConnected = false;
        console.warn(`[VX-Room] SSE authorization error ${status}:`, message);
        if (!isClosed) {
          callbacks.onStatusChange?.('disconnected');
        }
      },
    });

    // 4. Adaptive background recovery sync (20s when SSE connected, 5s degraded, 45s background)
    scheduleNextSync(sseConnected ? 20000 : 6000);

    return () => {
      isClosed = true;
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
      if (broadcastChannel) {
        try {
          broadcastChannel.close();
        } catch {
          // ignore
        }
      }
      cleanupSSE();
      unsubSupabase();
      callbacks.onStatusChange?.('disconnected');
    };
  },

  /**
   * Send typing status heartbeat
   */
  async sendTyping(roomId: string, memberId: string, nickname: string, isTyping: boolean) {
    try {
      const headers = await this.getIdentityHeaders();
      await fetch(`${API_BASE}/api/chat/rooms/${roomId}/typing`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ memberId, nickname, isTyping }),
      });
    } catch {
      // non-critical
    }
  },

  /**
   * Send presence heartbeat
   */
  async sendPresence(
    roomId: string,
    member: {
      id: string;
      nickname: string;
      avatar: string;
      isGuest: boolean;
      gender?: string;
      country?: string;
      showCountry?: boolean;
    }
  ): Promise<RealtimePresenceMember[]> {
    try {
      const headers = await this.getIdentityHeaders();
      const res = await fetch(`${API_BASE}/api/chat/rooms/${roomId}/presence`, {
        method: 'POST',
        headers,
        body: JSON.stringify(member),
      });
      if (!res.ok) {
        return [];
      }
      const data = (await res.json()) as { members?: any[] };
      return Array.isArray(data?.members) ? data.members : [];
    } catch {
      return [];
    }
  },

  /**
   * Signal immediate departure from a room
   */
  async leaveRoom(roomId: string, memberId: string): Promise<void> {
    try {
      const headers = await this.getIdentityHeaders();
      await fetch(`${API_BASE}/api/chat/rooms/${roomId}/presence`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: memberId, action: 'leave' }),
        keepalive: true,
      });
    } catch {
      // non-fatal
    }
  },

  // ---------------------------------------------------------------------------
  // DIRECT CONVERSATIONS
  // ---------------------------------------------------------------------------

  async getOrCreateConversation(
    userId: string,
    partnerId: string,
    options?: AuthTokenOptions | boolean
  ): Promise<{ success: boolean; conversationId?: string; slug?: string; error?: string; status?: number }> {
    try {
      const opts = typeof options === 'boolean' ? { isGuest: options, userId } : { userId, ...options };
      const token = await getAuthToken(opts);
      if (!token) {
        return { success: false, error: 'Unauthorized: Authentication token required for direct messages.', status: 401 };
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      };

      const res = await fetch(`${API_BASE}/api/chat/conversations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId, partnerId }),
      });

      let data: any = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }

      if (!res.ok || data.success === false) {
        const errorMsg = data.error || `Failed to initialize conversation (HTTP ${res.status})`;
        return { success: false, error: errorMsg, status: res.status };
      }

      return {
        success: true,
        conversationId: data.conversationId,
        slug: data.slug,
      };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to initialize conversation' };
    }
  },

  async fetchConversationMessages(
    convId: string,
    userId: string,
    options?: AuthTokenOptions | boolean,
    signal?: AbortSignal
  ): Promise<{ success: boolean; messages: ChatMessage[]; error?: string; status?: number }> {
    const opts = typeof options === 'boolean' ? { isGuest: options, userId } : { userId, ...options };
    const isGuestCaller = opts.isGuest === true || (typeof userId === 'string' && userId.startsWith('guest_'));

    try {
      const token = await getAuthToken(opts);
      if (!token) {
        return { success: false, messages: [], error: 'Unauthorized: Authentication token required for direct messages.', status: 401 };
      }
      const url = `${API_BASE}/api/chat/conversations/${convId}/messages?userId=${encodeURIComponent(userId)}`;
      const headers: Record<string, string> = { 'Authorization': `Bearer ${token}` };

      const res = await fetch(url, { headers, ...(signal ? { signal } : {}) });

      let data: any = {};
      try {
        data = await res.json();
      } catch {
        data = {};
      }

      if (res.ok && data.success !== false) {
        return { success: true, messages: Array.isArray(data.messages) ? data.messages : [] };
      }

      const errorMsg = data.error || `Failed to fetch direct messages (HTTP ${res.status})`;

      // Preserve authorization/validation errors immediately without fallback
      if (res.status >= 400 && res.status < 500) {
        return { success: false, messages: [], error: errorMsg, status: res.status };
      }

      // Registered members can fall back to RLS-protected direct Supabase read on 5xx Worker failure
      if (!isGuestCaller && isSupabaseConfigured()) {
        const dbRes = await databaseService.getConversationMessagesDetailed(convId, userId);
        if (dbRes.success) {
          return { success: true, messages: dbRes.messages };
        }
      }

      return { success: false, messages: [], error: errorMsg, status: res.status };
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        return { success: false, messages: [], error: 'Aborted' };
      }
      if (!isGuestCaller && isSupabaseConfigured()) {
        const dbRes = await databaseService.getConversationMessagesDetailed(convId, userId);
        if (dbRes.success) {
          return { success: true, messages: dbRes.messages };
        }
      }
      return { success: false, messages: [], error: err.message || 'Failed to fetch direct messages' };
    }
  },

  async sendConversationMessage(
    convId: string,
    options: {
      senderId: string;
      senderNickname: string;
      senderAvatar: string;
      recipientId: string;
      content: string;
      mediaUrl?: string;
      mediaType?: ChatMediaType;
      linkPreview?: LinkPreviewData;
      clientNonce?: string;
      senderType?: 'registered' | 'guest';
      isGuest?: boolean;
    }
  ): Promise<{ success: boolean; message?: ChatMessage; error?: string }> {
    try {
      const isGuest =
        options.isGuest !== undefined
          ? options.isGuest
          : options.senderType !== undefined
          ? options.senderType === 'guest'
          : options.senderId.startsWith('guest_');

      const token = await getAuthToken({ isGuest, senderType: options.senderType, userId: options.senderId });
      if (!token) {
        return { success: false, error: 'Unauthorized: Authentication token required to send direct message.' };
      }
      const guestToken = isGuest ? token : undefined;

      const clientNonce = options.clientNonce || `nonce_dm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      let confirmedMessage: ChatMessage | null = null;

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      };

      const res = await fetch(`${API_BASE}/api/chat/conversations/${convId}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...options, guestToken, clientNonce }),
      });

      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as { success?: boolean; message?: ChatMessage; error?: string };
          if (data.success && data.message) {
            confirmedMessage = data.message;
          } else {
            return { success: false, error: data.error || 'Direct message was not accepted' };
          }
        } else {
          const text = await res.text();
          try {
            const data = JSON.parse(text) as { success?: boolean; message?: ChatMessage; error?: string };
            if (data.success && data.message) {
              confirmedMessage = data.message;
            } else {
              return { success: false, error: data.error || 'Direct message was not accepted' };
            }
          } catch {
            return { success: false, error: 'Invalid server response format' };
          }
        }
      } else {
        const errData = (await res.json().catch(() => ({}))) as { error?: string };
        const errorMsg = errData?.error || `Server rejected direct message (HTTP ${res.status})`;
        return { success: false, error: errorMsg };
      }

      if (!confirmedMessage) {
        return { success: false, error: 'Server did not return a confirmed direct message.' };
      }

      // Cross-tab broadcast
      try {
        if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
          const bc = new BroadcastChannel(`vx_tab_dm_${convId}`);
          bc.postMessage(confirmedMessage);
          bc.close();
        }
      } catch {
        // ignore
      }

      return { success: true, message: confirmedMessage };
    } catch {
      return { success: false, error: 'Network unreachable. Direct message could not be delivered.' };
    }
  },

  async fetchUserConversationsDetailed(
    userId: string,
    options?: AuthTokenOptions | boolean
  ): Promise<{
    success: boolean;
    conversationIds: string[];
    conversations: DirectConversation[];
    error?: string;
    status?: number;
  }> {
    const opts = typeof options === 'boolean' ? { isGuest: options, userId } : { userId, ...options };
    const isGuestCaller = opts.isGuest === true || (typeof userId === 'string' && userId.startsWith('guest_'));
    const inflightKey = `${userId}:${isGuestCaller ? 'guest' : 'member'}`;

    const existingPromise = inFlightConversationListRequests.get(inflightKey);
    if (existingPromise) {
      return existingPromise;
    }

    const requestPromise = (async () => {
      try {
        const authToken = await getAuthToken(opts);
        if (!authToken) {
          return {
            success: false,
            conversationIds: [],
            conversations: [],
            error: 'Unauthorized: Authentication token required.',
            status: 401,
          };
        }

        const url = `${API_BASE}/api/chat/conversations/list?userId=${encodeURIComponent(userId)}`;
        const headers: Record<string, string> = { Authorization: `Bearer ${authToken}` };
        const res = await fetch(url, { headers });
        const data = (await res.json().catch(() => ({}))) as {
          success?: boolean;
          conversations?: string[];
          conversationDetails?: Array<{
            id: string;
            partnerId?: string;
            partnerNickname?: string;
            partnerAvatar?: string;
            partnerIsGuest?: boolean;
            partnerGender?: string;
            lastMessage?: string;
            lastMessageTimestamp?: string;
            unreadCount?: number;
          }>;
          error?: string;
        };

        if (res.ok && data.success) {
          const ids = Array.isArray(data.conversations) ? data.conversations : [];
          let conversations: DirectConversation[];

          if (Array.isArray(data.conversationDetails)) {
            conversations = data.conversationDetails.map((d) => ({
              id: d.id,
              partnerId: d.partnerId || '',
              partnerNickname:
                d.partnerNickname || (d.partnerId ? `User ${d.partnerId.slice(0, 6)}` : 'Direct Chat'),
              partnerAvatar: d.partnerAvatar || '👤',
              partnerOnlineStatus: 'idle',
              lastMessage: d.lastMessage || '',
              lastMessageTimestamp: d.lastMessageTimestamp || '',
              unreadCount: d.unreadCount || 0,
              partnerIsGuest: d.partnerIsGuest,
              partnerGender: d.partnerGender,
            }));
          } else {
            conversations = ids.map((cId) => {
              let partnerId = '';
              if (cId.startsWith('conv_')) {
                const parts = cId.slice('conv_'.length).split('_');
                partnerId = parts.find((p) => p !== userId) || '';
              }
              return {
                id: cId,
                partnerId,
                partnerNickname: partnerId ? `User ${partnerId.slice(0, 6)}` : 'Direct Chat',
                partnerAvatar: '👤',
                partnerOnlineStatus: 'idle',
                lastMessage: '',
                lastMessageTimestamp: '',
                unreadCount: 0,
              };
            });
          }

          return {
            success: true,
            conversationIds: ids,
            conversations,
          };
        }

        if (res.status >= 400 && res.status < 500) {
          return {
            success: false,
            conversationIds: [],
            conversations: [],
            error: data.error || `Failed to load conversations (HTTP ${res.status})`,
            status: res.status,
          };
        }

        if (!isGuestCaller && isSupabaseConfigured()) {
          const dbRes = await databaseService.getUserConversationsDetailed(userId);
          if (dbRes.success) {
            return dbRes;
          }
        }

        return {
          success: false,
          conversationIds: [],
          conversations: [],
          error: data.error || `Failed to load conversations (HTTP ${res.status})`,
          status: res.status,
        };
      } catch (err: any) {
        if (!isGuestCaller && isSupabaseConfigured()) {
          const dbRes = await databaseService.getUserConversationsDetailed(userId);
          if (dbRes.success) {
            return dbRes;
          }
        }
        return {
          success: false,
          conversationIds: [],
          conversations: [],
          error: err?.message || 'Failed to load conversations',
        };
      } finally {
        inFlightConversationListRequests.delete(inflightKey);
      }
    })();

    inFlightConversationListRequests.set(inflightKey, requestPromise);
    return requestPromise;
  },

  async fetchUserConversations(userId: string, options?: AuthTokenOptions | boolean): Promise<string[]> {
    const res = await this.fetchUserConversationsDetailed(userId, options);
    return res.success ? res.conversationIds : [];
  },

  async sendConversationTyping(
    convId: string,
    memberId: string,
    nickname: string,
    isTyping: boolean,
    options?: AuthTokenOptions | boolean
  ) {
    try {
      const opts = typeof options === 'boolean' ? { isGuest: options, userId: memberId } : { userId: memberId, ...options };
      const headers = await this.getIdentityHeaders(opts);
      if (!headers['Authorization']) return false;
      const res = await fetch(`${API_BASE}/api/chat/conversations/${convId}/typing`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ memberId, nickname, isTyping }),
      });
      return res.ok;
    } catch {
      // non-critical
      return false;
    }
  },

  async sendConversationRead(
    convId: string,
    userId: string,
    messageId: string,
    options?: AuthTokenOptions | boolean
  ) {
    try {
      const opts = typeof options === 'boolean' ? { isGuest: options, userId } : { userId, ...options };
      const headers = await this.getIdentityHeaders(opts);
      if (!headers['Authorization']) return false;
      const res = await fetch(`${API_BASE}/api/chat/conversations/${convId}/read`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId, messageId }),
      });
      return res.ok;
    } catch {
      // non-critical
      return false;
    }
  },

  subscribeToConversation(
    convId: string,
    userId: string,
    callbacksOrOnMessage:
      | {
          onMessage: (msg: ChatMessage) => void;
          onTyping?: (typers: string[]) => void;
          onRead?: (receipt: { userId: string; messageId: string; readAt: string }) => void;
        }
      | ((msg: ChatMessage) => void),
    options?: AuthTokenOptions | boolean
  ): () => void {
    const callbacks =
      typeof callbacksOrOnMessage === 'function'
        ? { onMessage: callbacksOrOnMessage }
        : callbacksOrOnMessage;

    let isClosed = false;
    let unsubscribeSSE = () => {};
    let unsubSupabase = () => {};
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    let syncInFlight = false;
    let syncAbortController: AbortController | null = null;
    let sseConnected = false;
    let lastSyncAt = Date.now();
    let broadcastChannel: BroadcastChannel | null = null;
    const seenDmIds = new Set<string>();

    const emitUniqueDm = (msg: ChatMessage) => {
      if (!msg || !msg.id) return;
      if (seenDmIds.has(msg.id)) return;
      seenDmIds.add(msg.id);
      if (seenDmIds.size > 200) {
        const oldest = seenDmIds.values().next().value;
        if (oldest) seenDmIds.delete(oldest);
      }
      callbacks.onMessage(msg);
    };

    const getSyncDelayMs = () => {
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (hidden) return 45000;
      if (sseConnected) return 20000;
      return 6000;
    };

    const scheduleNextSync = (delayMs = getSyncDelayMs()) => {
      if (isClosed) return;
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        void runBackgroundSync();
      }, delayMs);
    };

    const runBackgroundSync = async () => {
      if (isClosed || syncInFlight) return;
      syncInFlight = true;
      lastSyncAt = Date.now();
      if (syncAbortController) {
        syncAbortController.abort();
      }
      syncAbortController = new AbortController();
      const signal = syncAbortController.signal;

      try {
        const res = await messagingService.fetchConversationMessages(convId, userId, options, signal);
        if (!isClosed && res.success && res.messages.length > 0) {
          for (const m of res.messages) {
            if (!seenDmIds.has(m.id)) {
              emitUniqueDm(m);
            }
          }
        }
      } catch {
        // ignore
      } finally {
        syncInFlight = false;
        if (!isClosed) {
          scheduleNextSync();
        }
      }
    };

    const handleVisibilityChange = () => {
      if (isClosed || typeof document === 'undefined' || document.hidden) return;
      if (Date.now() - lastSyncAt >= 6000) {
        scheduleNextSync(100);
      }
    };

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    // 1. Cross-tab BroadcastChannel (local browser tabs)
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        broadcastChannel = new BroadcastChannel(`vx_tab_dm_${convId}`);
        broadcastChannel.onmessage = (event) => {
          if (event.data) {
            emitUniqueDm(event.data);
          }
        };
      }
    } catch {
      // ignore
    }

    // Authenticated network transports setup
    (async () => {
      if (isClosed) return;
      const opts = typeof options === 'boolean' ? { isGuest: options, userId } : { userId, ...options };
      const authToken = await getAuthToken(opts);
      if (isClosed || !authToken) {
        return; // Fail closed: unauthenticated or closed during pending resolution
      }

      // 2. SSE Connection (Authenticated via HTTP Headers - Authorization)
      const headers: Record<string, string> = {
        'Authorization': `Bearer ${authToken}`,
      };

      const cleanup = connectCustomSSE({
        url: `${API_BASE}/api/chat/conversations/${convId}/events`,
        headers,
        onOpen: () => {
          sseConnected = true;
          if (!syncInFlight) {
            scheduleNextSync(getSyncDelayMs());
          }
        },
        onEvent: (eventName, dataStr) => {
          if (eventName === 'connected') {
            sseConnected = true;
            if (!syncInFlight) {
              scheduleNextSync(getSyncDelayMs());
            }
          } else if (eventName === 'new_dm' || eventName === 'message') {
            try {
              const msg = JSON.parse(dataStr);
              emitUniqueDm(msg);
            } catch {
              // ignore
            }
          } else if (eventName === 'dm_typing') {
            try {
              const data = JSON.parse(dataStr);
              callbacks.onTyping?.(data.typers || []);
            } catch {
              // ignore
            }
          } else if (eventName === 'dm_read') {
            try {
              const receipt = JSON.parse(dataStr);
              callbacks.onRead?.(receipt);
            } catch {
              // ignore
            }
          }
        },
        onError: () => {
          sseConnected = false;
        },
        onAuthError: (status, message) => {
          sseConnected = false;
          console.warn(`[VX-DM] SSE authorization error ${status}:`, message);
        },
      });

      if (isClosed) {
        cleanup();
        return;
      }
      unsubscribeSSE = cleanup;

      // 4. Supabase Realtime Private channel subscription (Shared state)
      if (isSupabaseConfigured() && !isClosed) {
        databaseService.subscribeToDM(convId, userId, (msg) => {
          console.log('[VX-DM] Received new_dm event from Supabase for conversation:', convId);
          emitUniqueDm(msg);
        }).then(unsub => {
          if (isClosed) {
            unsub();
          } else {
            unsubSupabase = unsub;
          }
        });
      }

      // 3. Adaptive fallback recovery sync (20s when SSE connected, 6s degraded, 45s background)
      if (!isClosed) {
        scheduleNextSync(sseConnected ? 20000 : 8000);
      }
    })();

    return () => {
      isClosed = true;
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
      unsubscribeSSE();
      unsubSupabase();
      if (broadcastChannel) {
        try {
          broadcastChannel.close();
        } catch {
          // ignore
        }
      }
    };
  },

  /**
   * Subscribe to direct user events stream (Authenticated via headers)
   */
  subscribeToUserEvents(
    userId: string,
    callbacks: {
      onMessage?: (msg: ChatMessage) => void;
      onFriendRequestReceived?: (payload: { connection?: any }) => void;
      onFriendRequestUpdated?: (payload: { connection?: any; removedId?: string; status?: string }) => void;
      onAuthError?: (status: number, message: string) => void;
    },
    options?: AuthTokenOptions | boolean
  ): () => void {
    let unsubscribeSSE = () => {};
    let unsubscribeSupabase = () => {};
    let isClosed = false;

    if (callbacks.onFriendRequestReceived || callbacks.onFriendRequestUpdated) {
      unsubscribeSupabase = databaseService.subscribeToUserDMs(
        userId,
        () => {},
        {
          onFriendRequestReceived: (payload) => callbacks.onFriendRequestReceived?.(payload),
          onFriendRequestUpdated: (payload) => callbacks.onFriendRequestUpdated?.(payload),
        }
      );
    }

    (async () => {
      if (isClosed) return;
      const opts = typeof options === 'boolean' ? { isGuest: options, userId } : { userId, ...options };
      const authToken = await getAuthToken(opts);
      if (isClosed || !authToken) return;

      const headers: Record<string, string> = {
        'Authorization': `Bearer ${authToken}`,
      };

      const cleanup = connectCustomSSE({
        url: `${API_BASE}/api/chat/user/${userId}/events`,
        headers,
        onEvent: (eventName, dataStr) => {
          if (eventName === 'new_dm' || eventName === 'message' || eventName === 'incoming_dm') {
            try {
              const parsed = JSON.parse(dataStr);
              const msg = parsed?.message ? parsed.message : parsed;
              callbacks.onMessage?.(msg);
            } catch {
              // ignore
            }
          } else if (eventName === 'friend_request_received') {
            try {
              const payload = JSON.parse(dataStr);
              callbacks.onFriendRequestReceived?.(payload);
            } catch {
              // ignore
            }
          } else if (eventName === 'friend_request_updated') {
            try {
              const payload = JSON.parse(dataStr);
              callbacks.onFriendRequestUpdated?.(payload);
            } catch {
              // ignore
            }
          }
        },
        onAuthError: callbacks.onAuthError,
      });

      if (isClosed) {
        cleanup();
      } else {
        unsubscribeSSE = cleanup;
      }
    })();

    return () => {
      isClosed = true;
      unsubscribeSSE();
      unsubscribeSupabase();
    };
  },

  // ---------------------------------------------------------------------------
  // CONTENT & ABUSE UTILITIES
  // ---------------------------------------------------------------------------

  async uploadChatMedia(params: {
    file: File;
    contextType: 'room' | 'conversation';
    contextId: string;
    isGuest?: boolean;
    userId?: string;
    idempotencyKey?: string;
    onProgress?: (percent: number) => void;
    registerAbort?: (abortFn: () => void) => void;
  }): Promise<{
    success: boolean;
    media?: UploadedMediaAsset;
    error?: string;
    code?: string;
    aborted?: boolean;
  }> {
    try {
      const token = await getAuthToken({
        isGuest: params.isGuest,
        senderType: params.isGuest ? 'guest' : 'registered',
        userId: params.userId,
        allowPublicFallback: true,
      });

      if (!token) {
        return {
          success: false,
          error: 'Authentication required before uploading media.',
        };
      }

      const formData = new FormData();
      formData.append('file', params.file, params.file.name);
      formData.append('contextType', params.contextType);
      formData.append('contextId', params.contextId);

      return await new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        params.registerAbort?.(() => {
          try {
            xhr.abort();
          } catch {
            // ignore
          }
        });

        xhr.open('POST', `${API_BASE}/api/media/upload`, true);
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        if (params.idempotencyKey) {
          xhr.setRequestHeader('X-Idempotency-Key', params.idempotencyKey);
        }

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable && evt.total > 0) {
            const pct = Math.min(99, Math.max(1, Math.round((evt.loaded / evt.total) * 100)));
            params.onProgress?.(pct);
          }
        };

        xhr.onload = () => {
          let payload: any = {};
          try {
            payload = JSON.parse(xhr.responseText || '{}');
          } catch {
            payload = {};
          }

          if (xhr.status >= 200 && xhr.status < 300 && payload.success && payload.media) {
            params.onProgress?.(100);
            resolve({
              success: true,
              media: payload.media as UploadedMediaAsset,
            });
          } else {
            resolve({
              success: false,
              error: payload.error || `Upload failed (HTTP ${xhr.status}).`,
              code: typeof payload.code === 'string' ? payload.code : undefined,
            });
          }
        };

        xhr.onerror = () => {
          resolve({
            success: false,
            error: 'Network error while uploading attachment.',
          });
        };

        xhr.onabort = () => {
          resolve({
            success: false,
            aborted: true,
            error: 'Upload cancelled.',
          });
        };

        xhr.send(formData);
      });
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Unable to upload media attachment.',
      };
    }
  },

  async searchGifs(query = ''): Promise<GifItem[]> {
    const fallbackGifs: GifItem[] = [
      { id: 'gif-1', title: 'Thumbs Up / Good Job', url: 'https://media.giphy.com/media/3o7TKSjRrfIPjeiDiM/giphy.gif', tags: ['thumbsup', 'nice', 'valo'] },
      { id: 'gif-2', title: 'Celebrate / Party', url: 'https://media.giphy.com/media/xT9IgzoKnwFNmISR8I/giphy.gif', tags: ['party', 'celebrate', 'anondo'] },
      { id: 'gif-3', title: 'Wave / Hello Dhaka', url: 'https://media.giphy.com/media/l0HlHFRbmaZtBRhXG/giphy.gif', tags: ['hello', 'hi', 'kmn acho'] },
      { id: 'gif-4', title: 'Tea Cup / Cha Adda', url: 'https://media.giphy.com/media/26BRv0ThflsHCqDrG/giphy.gif', tags: ['tea', 'cha', 'adda'] },
      { id: 'gif-5', title: 'Laughing / Haha', url: 'https://media.giphy.com/media/3oEjI6SIIHBdRxXI40/giphy.gif', tags: ['laugh', 'haha', 'lol'] },
      { id: 'gif-6', title: 'Love & Heart', url: 'https://media.giphy.com/media/3o7btQgJ34CAWBUah2/giphy.gif', tags: ['love', 'heart', 'valobashi'] },
    ];
    try {
      const res = await fetch(`${API_BASE}/api/gifs/search?q=${encodeURIComponent(query)}`);
      if (!res.ok) throw new Error('GIF fetch non-OK');
      const data = (await res.json()) as { gifs?: GifItem[] };
      if (Array.isArray(data.gifs)) {
        return data.gifs;
      }
      throw new Error('Malformed GIF response');
    } catch {
      const q = query.trim().toLowerCase();
      if (!q) return fallbackGifs;
      return fallbackGifs.filter(
        (g) => g.title.toLowerCase().includes(q) || g.tags.some((t) => t.includes(q))
      );
    }
  },

  async fetchLinkPreview(url: string): Promise<LinkPreviewData | null> {
    try {
      const res = await fetch(`${API_BASE}/api/link-preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { preview?: LinkPreviewData | null };
      return data.preview || null;
    } catch {
      return null;
    }
  },

  async toggleBlock(blockerId: string, targetId: string, blocked: boolean): Promise<boolean> {
    try {
      const res = await fetch(`${API_BASE}/api/moderation/block`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blockerId, targetId, blocked }),
      });
      const data = (await res.json()) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  },
};
