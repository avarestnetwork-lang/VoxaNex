import { CallSessionData, WebRTCSignal, IceServerConfig, CallMediaKind } from '../types';
import { getAuthToken, connectCustomSSE } from './messagingService';
import { databaseService } from './databaseService';
import { CALL_RING_TIMEOUT_MS } from '../lib/callRegistry';

export { CALL_RING_TIMEOUT_MS };

export class WebRTCService {
  private peerConnection: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private customSseCleanup: (() => void) | null = null;
  private unsubscribeSupabaseEvents: (() => void) | null = null;
  private iceServers: IceServerConfig[] = [];

  // Active call state & ICE candidate buffering for race condition prevention
  private currentCall: CallSessionData | null = null;
  private pendingIceCandidates: RTCIceCandidateInit[] = [];
  private processedSignalIds = new Set<string>();
  private processedLifecycleEvents = new Set<string>();
  private terminalCallIds = new Set<string>();
  private inFlightCallHydrations = new Set<string>();
  private syncActiveCallInFlight = new Map<string, Promise<void>>();
  private lastAutoSyncAtByUser = new Map<string, number>();
  private recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private ringTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private activeUserId: string | null = null;
  private activeIsGuest: boolean | undefined = undefined;
  private connectedAtMs: number | null = null;

  // Callbacks
  private onRemoteStreamCallbacks: Set<(stream: MediaStream) => void> = new Set();
  private onConnectionStateCallbacks: Set<(state: RTCPeerConnectionState) => void> = new Set();
  private onCallStatusCallbacks: Set<(call: CallSessionData) => void> = new Set();
  private onIncomingCallCallbacks: Set<(call: CallSessionData) => void> = new Set();
  private onClearIncomingCallbacks: Set<() => void> = new Set();
  private onSignalCallbacks: Set<(signal: WebRTCSignal) => void> = new Set();
  private onMissedCallCallbacks: Set<(call: CallSessionData) => void> = new Set();
  private onErrorCallbacks: Set<(err: string) => void> = new Set();

  private isCallExpired(call: { startedAt?: number; status?: string } | null | undefined, nowMs = Date.now()): boolean {
    if (!call || call.status !== 'ringing') return false;
    if (typeof call.startedAt !== 'number' || !Number.isFinite(call.startedAt)) return false;
    return nowMs - call.startedAt >= CALL_RING_TIMEOUT_MS;
  }

  private markTerminalCall(callId?: string) {
    if (!callId) return;
    this.terminalCallIds.add(callId);
    if (this.terminalCallIds.size > 200) {
      const oldest = this.terminalCallIds.values().next().value;
      if (oldest) this.terminalCallIds.delete(oldest);
    }
    this.clearRingTimeoutTimer();
    this.stopRecoveryLoop();
    this.connectedAtMs = null;
  }

  private clearRingTimeoutTimer() {
    if (this.ringTimeoutTimer) {
      clearTimeout(this.ringTimeoutTimer);
      this.ringTimeoutTimer = null;
    }
  }

  private scheduleRingTimeout(call: CallSessionData, userId: string) {
    this.clearRingTimeoutTimer();
    if (!call || call.status !== 'ringing') return;
    const startedAt = typeof call.startedAt === 'number' && Number.isFinite(call.startedAt) ? call.startedAt : Date.now();
    const elapsed = Math.max(0, Date.now() - startedAt);
    const delayMs = Math.max(0, CALL_RING_TIMEOUT_MS - elapsed) + 300;
    const targetCallId = call.callId;

    this.ringTimeoutTimer = setTimeout(() => {
      this.ringTimeoutTimer = null;
      if (!this.currentCall || this.currentCall.callId !== targetCallId || this.currentCall.status !== 'ringing') {
        return;
      }
      void (async () => {
        await this.syncActiveCall(userId);
        if (this.currentCall && this.currentCall.callId === targetCallId && this.currentCall.status === 'ringing') {
          this.handleIncomingEvent(
            'call_timeout',
            {
              callId: targetCallId,
              reason: 'No answer (timed out)',
              outcome: 'no_answer',
            },
            userId
          );
        }
      })();
    }, delayMs);
  }

  private markLifecycleEventOnce(eventName: string, callId?: string): boolean {
    if (!callId) return true;
    const key = `${eventName}:${callId}`;
    if (this.processedLifecycleEvents.has(key)) return false;
    this.processedLifecycleEvents.add(key);
    if (this.processedLifecycleEvents.size > 200) {
      const oldest = this.processedLifecycleEvents.values().next().value;
      if (oldest) this.processedLifecycleEvents.delete(oldest);
    }
    return true;
  }

  private stopRecoveryLoop() {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
  }

  private ensureRecoveryLoop(userId: string) {
    if (this.recoveryTimer) return;
    this.recoveryTimer = setInterval(() => {
      if (
        !this.currentCall ||
        (this.currentCall.status !== 'ringing' && this.currentCall.status !== 'connecting')
      ) {
        this.stopRecoveryLoop();
        return;
      }
      void this.syncActiveCall(userId);
    }, 3500);
  }

  /**
   * Fetch authoritative call session by ID and return null on non-ok/error
   */
  public async fetchCallById(callId: string): Promise<CallSessionData | null> {
    if (!callId) return null;
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch(`/api/webrtc/call/${encodeURIComponent(callId)}`, { headers });
      if (!res.ok) return null;
      const data = (await res.json()) as { success?: boolean; call?: CallSessionData };
      return data?.success && data.call ? data.call : null;
    } catch {
      return null;
    }
  }

  /**
   * Sync queued WebRTC signaling messages for the current call from durable DB storage
   */
  public async syncCallSignals(callId: string, afterTimestamp?: string): Promise<void> {
    const userId = this.activeUserId;
    if (!callId || !userId) return;
    try {
      const headers = await this.getAuthHeaders();
      const qs = afterTimestamp ? `?after=${encodeURIComponent(afterTimestamp)}` : '';
      const res = await fetch(`/api/webrtc/call/${encodeURIComponent(callId)}/signals${qs}`, {
        headers,
      });
      if (!res.ok) return;
      const data = (await res.json()) as { success?: boolean; signals?: WebRTCSignal[] };
      if (!data?.success || !Array.isArray(data.signals)) return;
      for (const sig of data.signals) {
        if (sig && sig.id) {
          this.handleIncomingEvent('webrtc_signal', sig, userId);
        }
      }
    } catch {
      // Non-fatal recovery failure
    }
  }

  /**
   * Query recent missed calls for the authenticated callee from durable DB storage
   */
  public async fetchMissedCalls(sinceMs?: number): Promise<CallSessionData[]> {
    try {
      const headers = await this.getAuthHeaders();
      const qs =
        typeof sinceMs === 'number' && Number.isFinite(sinceMs) && sinceMs > 0
          ? `?since=${encodeURIComponent(String(sinceMs))}`
          : '';
      const res = await fetch(`/api/webrtc/calls/missed${qs}`, { headers });
      if (!res.ok) return [];
      const data = (await res.json()) as { success?: boolean; calls?: CallSessionData[] };
      return data?.success && Array.isArray(data.calls) ? data.calls : [];
    } catch {
      return [];
    }
  }

  private triggerAutoSync(userId: string) {
    if (!userId) return;
    const now = Date.now();
    const lastAt = this.lastAutoSyncAtByUser.get(userId) || 0;
    if (now - lastAt < 2500) {
      return;
    }
    this.lastAutoSyncAtByUser.set(userId, now);
    void this.syncActiveCall(userId);
  }

  /**
   * Recover any active/ringing call across isolate reconnects, reloads, or missed events
   */
  public async syncActiveCall(userId: string): Promise<void> {
    if (!userId) return;
    const existing = this.syncActiveCallInFlight.get(userId);
    if (existing) {
      return existing;
    }

    const syncPromise = (async () => {
      try {
        const headers = await this.getAuthHeaders();
        const res = await fetch('/api/webrtc/call/active', { headers });
        if (!res.ok) return;
        const data = (await res.json()) as { success?: boolean; call?: CallSessionData | null };
        if (!data?.success) return;

        const serverCall = data.call || null;

      if (!serverCall) {
        // Check whether local active/ringing call ended, rejected, or timed out on another isolate
        if (
          this.currentCall &&
          (this.currentCall.status === 'ringing' ||
            this.currentCall.status === 'connecting' ||
            this.currentCall.status === 'active')
        ) {
          const finalCall = await this.fetchCallById(this.currentCall.callId);
          if (finalCall) {
            if (finalCall.status === 'rejected') {
              this.handleIncomingEvent(
                'call_rejected',
                { callId: finalCall.callId, reason: finalCall.endedReason, outcome: finalCall.outcome || 'declined' },
                userId
              );
            } else if (finalCall.status === 'missed') {
              this.handleIncomingEvent(
                'call_timeout',
                { callId: finalCall.callId, reason: finalCall.endedReason, outcome: finalCall.outcome || 'no_answer' },
                userId
              );
            } else if (finalCall.status === 'ended' || finalCall.status === 'failed') {
              this.handleIncomingEvent(
                'call_ended',
                {
                  callId: finalCall.callId,
                  reason: finalCall.endedReason,
                  outcome: finalCall.outcome || (finalCall.status === 'failed' ? 'failed' : undefined),
                  durationSeconds: finalCall.durationSeconds,
                },
                userId
              );
            }
          } else if (this.isCallExpired(this.currentCall)) {
            this.handleIncomingEvent(
              'call_timeout',
              {
                callId: this.currentCall.callId,
                reason: 'No answer (timed out)',
                outcome: 'no_answer',
              },
              userId
            );
          } else {
            // Session no longer exists on server (404/deleted) -> clear local call & incoming notification cleanly
            const staleCallId = this.currentCall.callId;
            this.currentCall = null;
            this.markTerminalCall(staleCallId);
            this.cleanupPeerConnection();
            this.onClearIncomingCallbacks.forEach((cb) => cb());
          }
        } else if (!this.currentCall) {
          this.onClearIncomingCallbacks.forEach((cb) => cb());
        }
        return;
      }

      if (this.terminalCallIds.has(serverCall.callId)) {
        return;
      }

      if (serverCall.status === 'ringing') {
        if (this.isCallExpired(serverCall)) {
          return;
        }
        if (serverCall.callee?.id === userId) {
          this.handleIncomingEvent('incoming_call', serverCall, userId);
        } else if (serverCall.initiator?.id === userId && this.currentCall?.callId === serverCall.callId) {
          this.scheduleRingTimeout(serverCall, userId);
        }
        return;
      }

      if (serverCall.status === 'connecting' || serverCall.status === 'active') {
        if (
          this.currentCall &&
          this.currentCall.callId === serverCall.callId &&
          this.currentCall.status === 'ringing' &&
          serverCall.initiator?.id === userId
        ) {
          this.handleIncomingEvent(
            'call_accepted',
            { callId: serverCall.callId, calleeId: serverCall.callee?.id },
            userId
          );
        } else if (!this.currentCall) {
          this.currentCall = serverCall;
          this.onCallStatusCallbacks.forEach((cb) => cb(serverCall));
        }
        await this.syncCallSignals(serverCall.callId);
        }
      } catch {
        // Ignore transient network recovery errors
      } finally {
        this.syncActiveCallInFlight.delete(userId);
      }
    })();

    this.syncActiveCallInFlight.set(userId, syncPromise);
    return syncPromise;
  }

  private handleIncomingEvent = (eventName: string, dataObj: any, userId: string) => {
    try {
      if (!dataObj || typeof dataObj !== 'object') return;

      if (eventName === 'connected') {
        this.triggerAutoSync(userId);
        return;
      }

      if (eventName === 'incoming_call') {
        const callId = dataObj.callId;
        if (!callId || this.terminalCallIds.has(callId)) return;

        if (dataObj.status && dataObj.status !== 'ringing') return;
        const targetCalleeId = dataObj.callee?.id || dataObj.calleeId;
        if (targetCalleeId && targetCalleeId !== userId) return;

        // If triggered from postgres_changes without initiator profile, hydrate first from authoritative endpoint
        if ((dataObj.needsHydration || !dataObj.initiator?.nickname) && !this.inFlightCallHydrations.has(callId)) {
          this.inFlightCallHydrations.add(callId);
          void this.fetchCallById(callId)
            .then((fullCall) => {
              this.inFlightCallHydrations.delete(callId);
              if (
                fullCall &&
                fullCall.status === 'ringing' &&
                fullCall.callee?.id === userId &&
                !this.terminalCallIds.has(callId) &&
                !this.isCallExpired(fullCall)
              ) {
                this.handleIncomingEvent('incoming_call', fullCall, userId);
              }
            })
            .catch(() => {
              this.inFlightCallHydrations.delete(callId);
            });
          return;
        }

        const parsedTimestamp =
          typeof dataObj.timestamp === 'string' ? Date.parse(dataObj.timestamp) : NaN;
        const startedAtMs =
          typeof dataObj.startedAt === 'number' && Number.isFinite(dataObj.startedAt)
            ? dataObj.startedAt
            : Number.isFinite(parsedTimestamp)
            ? parsedTimestamp
            : Date.now();

        if (Date.now() - startedAtMs >= CALL_RING_TIMEOUT_MS) {
          return;
        }

        if (!this.markLifecycleEventOnce('incoming_call', callId)) return;

        const incomingSession: CallSessionData = {
          callId,
          conversationId: dataObj.conversationId,
          initiator: dataObj.initiator,
          callee: dataObj.callee,
          mediaKind: dataObj.mediaKind || 'video',
          status: 'ringing',
          startedAt: startedAtMs,
        };
        this.currentCall = incomingSession;
        this.connectedAtMs = null;
        this.ensureRecoveryLoop(userId);
        this.scheduleRingTimeout(incomingSession, userId);
        this.onIncomingCallCallbacks.forEach((cb) => cb(incomingSession));
      } else if (eventName === 'call_accepted') {
        if (!dataObj.callId || this.terminalCallIds.has(dataObj.callId)) return;
        if (!this.markLifecycleEventOnce('call_accepted', dataObj.callId)) return;
        this.clearRingTimeoutTimer();
        if (this.currentCall && this.currentCall.callId === dataObj.callId) {
          this.currentCall.status = 'connecting';
          this.onCallStatusCallbacks.forEach((cb) => cb(this.currentCall!));
          if (
            this.currentCall.initiator.id === userId &&
            (this.peerConnection || (this.localStream && typeof RTCPeerConnection !== 'undefined'))
          ) {
            void this.createAndSendOffer(dataObj.callId, userId);
          }
        }
      } else if (eventName === 'call_rejected') {
        if (dataObj.callId && this.terminalCallIds.has(dataObj.callId)) return;
        if (!this.markLifecycleEventOnce('call_rejected', dataObj.callId)) return;
        this.markTerminalCall(dataObj.callId);
        if (this.currentCall && this.currentCall.callId === dataObj.callId) {
          const terminalCall: CallSessionData = {
            ...this.currentCall,
            status: 'rejected',
            endedReason: dataObj.reason || 'Call declined',
            outcome: dataObj.outcome || 'declined',
          };
          this.currentCall = null;
          this.onCallStatusCallbacks.forEach((cb) => cb(terminalCall));
          this.cleanupPeerConnection();
        }
      } else if (eventName === 'call_ended') {
        if (dataObj.callId && this.terminalCallIds.has(dataObj.callId)) return;
        if (!this.markLifecycleEventOnce('call_ended', dataObj.callId)) return;
        this.markTerminalCall(dataObj.callId);
        if (this.currentCall && this.currentCall.callId === dataObj.callId) {
          const terminalCall: CallSessionData = {
            ...this.currentCall,
            status: 'ended',
            endedReason: dataObj.reason || 'Call ended',
            outcome:
              dataObj.outcome || (dataObj.reason?.toLowerCase().includes('cancel') ? 'cancelled' : 'ended'),
            durationSeconds: dataObj.durationSeconds,
          };
          this.currentCall = null;
          this.onCallStatusCallbacks.forEach((cb) => cb(terminalCall));
          this.cleanupPeerConnection();
        }
      } else if (eventName === 'call_timeout') {
        if (dataObj.callId && this.terminalCallIds.has(dataObj.callId)) return;
        if (!this.markLifecycleEventOnce('call_timeout', dataObj.callId)) return;
        this.markTerminalCall(dataObj.callId);
        if (dataObj.callId) {
          this.inFlightCallHydrations.delete(dataObj.callId);
        }
        if (this.currentCall && this.currentCall.callId === dataObj.callId) {
          const terminalCall: CallSessionData = {
            ...this.currentCall,
            status: 'missed',
            endedReason: dataObj.reason || 'No answer (timed out)',
            outcome: 'no_answer',
          };
          this.currentCall = null;
          this.onCallStatusCallbacks.forEach((cb) => cb(terminalCall));
          this.cleanupPeerConnection();
        } else if (dataObj.callId) {
          const targetCalleeId = dataObj.callee?.id || dataObj.calleeId;
          if (targetCalleeId === userId && dataObj.initiator?.nickname) {
            const missedCall: CallSessionData = {
              callId: dataObj.callId,
              conversationId: dataObj.conversationId,
              initiator: dataObj.initiator,
              callee: dataObj.callee || { id: userId, nickname: 'You', avatar: '👤' },
              mediaKind: dataObj.mediaKind || 'audio',
              status: 'missed',
              startedAt: typeof dataObj.startedAt === 'number' ? dataObj.startedAt : Date.now(),
              endedAt: typeof dataObj.endedAt === 'number' ? dataObj.endedAt : Date.now(),
              endedReason: dataObj.reason || 'No answer (timed out)',
              outcome: 'no_answer',
            };
            this.onMissedCallCallbacks.forEach((cb) => cb(missedCall));
          } else if (!targetCalleeId || targetCalleeId === userId) {
            void this.fetchCallById(dataObj.callId).then((fullCall) => {
              if (fullCall && fullCall.status === 'missed' && fullCall.callee?.id === userId) {
                this.onMissedCallCallbacks.forEach((cb) => cb(fullCall));
              }
            });
          }
        }
      } else if (eventName === 'webrtc_signal') {
        const signal: WebRTCSignal = dataObj;
        if (!signal || !signal.callId || this.terminalCallIds.has(signal.callId)) return;
        if (signal.receiverId && signal.receiverId !== userId) return;
        if (!this.currentCall || this.currentCall.callId !== signal.callId) return;
        if (signal.id) {
          if (this.processedSignalIds.has(signal.id)) return;
          this.processedSignalIds.add(signal.id);
          if (this.processedSignalIds.size > 300) {
            const oldest = this.processedSignalIds.values().next().value;
            if (oldest) this.processedSignalIds.delete(oldest);
          }
        }
        this.onSignalCallbacks.forEach((cb) => cb(signal));
        void this.handleIncomingSignal(signal, userId);
      }
    } catch (err) {
      console.error('Failed to handle incoming WebRTC signaling event', err);
    }
  };

  /**
   * Initialize signaling stream (Supabase Realtime + SSE + Active Call Recovery) with Authorization Bearer header
   */
  public subscribeToSignaling(userId: string, isGuest?: boolean): () => void {
    if (this.customSseCleanup) {
      this.customSseCleanup();
      this.customSseCleanup = null;
    }
    if (this.unsubscribeSupabaseEvents) {
      this.unsubscribeSupabaseEvents();
      this.unsubscribeSupabaseEvents = null;
    }
    this.stopRecoveryLoop();
    this.clearRingTimeoutTimer();
    if (this.activeUserId && this.activeUserId !== userId) {
      this.currentCall = null;
      this.terminalCallIds.clear();
      this.processedLifecycleEvents.clear();
      this.processedSignalIds.clear();
      this.inFlightCallHydrations.clear();
      this.cleanupPeerConnection();
      this.onClearIncomingCallbacks.forEach((cb) => cb());
    }
    this.activeUserId = userId;
    this.activeIsGuest = isGuest;

    // 1. Custom SSE Stream with Bearer Token header
    const cleanupSse = connectCustomSSE({
      url: `/api/webrtc/signaling/${encodeURIComponent(userId)}/events`,
      headers: async () => {
        const token = await getAuthToken({
          ...(isGuest !== undefined ? { isGuest } : {}),
          userId,
        });
        const headers: Record<string, string> = {};
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
        return headers;
      },
      onEvent: (eventName, dataStr) => {
        try {
          const parsed = JSON.parse(dataStr);
          this.handleIncomingEvent(eventName, parsed, userId);
        } catch {
          // ignore non-json pings
        }
      },
      onError: () => {},
      onAuthError: (status) => {
        console.warn(`[WebRTC] SSE Auth error status ${status}`);
      },
    });
    this.customSseCleanup = cleanupSse;

    // 2. Supabase Realtime channel subscription (Broadcast + postgres_changes)
    try {
      const unsubSupabase = databaseService.subscribeToUserWebRTCEvents(
        userId,
        (eventName, payload) => {
          this.handleIncomingEvent(eventName, payload, userId);
        },
        (status) => {
          if (status === 'SUBSCRIBED') {
            this.triggerAutoSync(userId);
          }
        }
      );
      this.unsubscribeSupabaseEvents = unsubSupabase;
    } catch {
      // ignore if supabase not configured
    }

    // 3. Initial active-call sync for reload / reconnect recovery
    this.triggerAutoSync(userId);

    return () => {
      if (this.customSseCleanup === cleanupSse) {
        cleanupSse();
        this.customSseCleanup = null;
      }
      if (this.unsubscribeSupabaseEvents) {
        this.unsubscribeSupabaseEvents();
        this.unsubscribeSupabaseEvents = null;
      }
      this.stopRecoveryLoop();
      if (this.activeUserId === userId) {
        this.activeUserId = null;
        this.activeIsGuest = undefined;
      }
    };
  }

  /**
   * Helper to get authenticated headers for /api/webrtc/* calls
   */
  private async getAuthHeaders(): Promise<Record<string, string>> {
    const token = await getAuthToken({
      ...(this.activeIsGuest !== undefined ? { isGuest: this.activeIsGuest } : {}),
      ...(this.activeUserId ? { userId: this.activeUserId } : {}),
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  }

  /**
   * Fetch STUN / TURN servers from backend with auth
   */
  public async fetchIceServers(): Promise<IceServerConfig[]> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/webrtc/ice-servers', { headers });
      const data = (await res.json()) as { success?: boolean; iceServers?: IceServerConfig[] };
      if (data.success && data.iceServers) {
        this.iceServers = data.iceServers;
        return data.iceServers;
      }
    } catch (err) {
      console.warn('Using default STUN servers due to API fetch failure', err);
    }
    return [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  }

  /**
   * Acquire local browser media (camera / mic) with validation
   */
  public async acquireLocalMedia(constraints: {
    video: boolean | MediaTrackConstraints;
    audio: boolean | MediaTrackConstraints;
  }): Promise<{ success: boolean; stream?: MediaStream; error?: string }> {
    try {
      if (this.localStream) {
        this.localStream.getTracks().forEach((t) => t.stop());
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        return { success: false, error: 'WebRTC MediaDevices API is not supported in this browser.' };
      }

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.localStream = stream;
      return { success: true, stream };
    } catch (err: any) {
      let friendlyError = 'Permission denied or media hardware unavailable.';
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        friendlyError = 'Camera/Microphone permission was denied by browser settings. Please allow access in the address bar.';
      } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        friendlyError = 'Requested camera or microphone hardware device was not found.';
      } else if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
        friendlyError = 'Media hardware is currently in use by another application.';
      }
      return { success: false, error: friendlyError };
    }
  }

  /**
   * Initialize RTCPeerConnection with STUN/TURN configuration and ICE candidate handling
   */
  public async initPeerConnection(callId: string, currentUserId: string): Promise<RTCPeerConnection> {
    if (this.peerConnection) {
      this.peerConnection.close();
      this.peerConnection = null;
    }
    this.pendingIceCandidates = [];

    if (this.iceServers.length === 0) {
      await this.fetchIceServers();
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
    });
    this.peerConnection = pc;

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => {
        pc.addTrack(track, this.localStream!);
      });
    }

    pc.ontrack = (event) => {
      if (event.streams && event.streams[0]) {
        this.remoteStream = event.streams[0];
      } else {
        if (!this.remoteStream) {
          this.remoteStream = new MediaStream();
        }
        this.remoteStream.addTrack(event.track);
      }
      this.onRemoteStreamCallbacks.forEach((cb) => cb(this.remoteStream!));
    };

    pc.onicecandidate = async (event) => {
      if (event.candidate) {
        await this.sendSignal(callId, currentUserId, 'ice_candidate', event.candidate.toJSON());
      }
    };

    pc.onconnectionstatechange = () => {
      this.onConnectionStateCallbacks.forEach((cb) => cb(pc.connectionState));
      if (pc.connectionState === 'connected' && this.currentCall) {
        if (this.connectedAtMs === null) {
          this.connectedAtMs = Date.now();
        }
        this.currentCall.connectedAt = this.connectedAtMs;
        this.currentCall.status = 'active';
        this.stopRecoveryLoop();
        this.onCallStatusCallbacks.forEach((cb) => cb(this.currentCall!));
      } else if (pc.connectionState === 'failed') {
        this.onErrorCallbacks.forEach((cb) => cb('WebRTC connection failed. Network or firewall issue.'));
      }
    };

    return pc;
  }

  /**
   * Create and dispatch SDP Offer
   */
  public async createAndSendOffer(callId: string, currentUserId: string) {
    if (!this.peerConnection) {
      await this.initPeerConnection(callId, currentUserId);
    }
    const pc = this.peerConnection!;
    const mediaKind = this.currentCall?.mediaKind || 'video';
    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: mediaKind === 'video',
    });
    await pc.setLocalDescription(offer);
    await this.sendSignal(callId, currentUserId, 'offer', offer);
  }

  /**
   * Handle incoming WebRTC signal with ICE candidate buffering
   */
  private async handleIncomingSignal(signal: WebRTCSignal, currentUserId: string) {
    if (!signal || !signal.callId || this.terminalCallIds.has(signal.callId)) return;
    if (!this.currentCall || this.currentCall.callId !== signal.callId) return;

    const pc = this.peerConnection;

    if (signal.type === 'offer') {
      if (!this.peerConnection) {
        await this.initPeerConnection(signal.callId, currentUserId);
      }
      if (!this.currentCall || this.currentCall.callId !== signal.callId || this.terminalCallIds.has(signal.callId)) {
        return;
      }
      const activePc = this.peerConnection!;
      await activePc.setRemoteDescription(new RTCSessionDescription(signal.payload));

      // Flush buffered ICE candidates
      if (this.pendingIceCandidates.length > 0) {
        for (const cand of this.pendingIceCandidates) {
          try {
            await activePc.addIceCandidate(new RTCIceCandidate(cand));
          } catch (err) {
            console.warn('Error flushing buffered ICE candidate', err);
          }
        }
        this.pendingIceCandidates = [];
      }

      const answer = await activePc.createAnswer();
      await activePc.setLocalDescription(answer);
      await this.sendSignal(signal.callId, currentUserId, 'answer', answer);
    } else if (signal.type === 'answer') {
      if (pc && pc.signalingState !== 'stable') {
        await pc.setRemoteDescription(new RTCSessionDescription(signal.payload));
        if (this.pendingIceCandidates.length > 0) {
          for (const cand of this.pendingIceCandidates) {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(cand));
            } catch (err) {
              console.warn('Error flushing buffered ICE candidate', err);
            }
          }
          this.pendingIceCandidates = [];
        }
      }
    } else if (signal.type === 'ice_candidate') {
      if (signal.payload) {
        if (pc && pc.remoteDescription && pc.remoteDescription.type) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(signal.payload));
          } catch (err) {
            console.warn('Error adding ICE candidate', err);
          }
        } else {
          this.pendingIceCandidates.push(signal.payload);
        }
      }
    } else if (signal.type === 'mute_state') {
      // Handled by UI listeners via onSignalCallbacks
    } else if (signal.type === 'hangup') {
      if (!this.terminalCallIds.has(signal.callId)) {
        this.markTerminalCall(signal.callId);
        if (this.currentCall && this.currentCall.callId === signal.callId) {
          const terminalCall: CallSessionData = {
            ...this.currentCall,
            status: 'ended',
            endedReason: 'Partner hung up',
            outcome: this.currentCall.outcome || 'accepted',
          };
          this.currentCall = null;
          this.onCallStatusCallbacks.forEach((cb) => cb(terminalCall));
        }
      }
      this.cleanupPeerConnection();
    }
  }

  /**
   * Send signal to backend with auth
   */
  public async sendSignal(
    callId: string,
    senderId: string,
    type: 'offer' | 'answer' | 'ice_candidate' | 'mute_state' | 'hangup',
    payload: any
  ): Promise<boolean> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/webrtc/signal', {
        method: 'POST',
        headers,
        body: JSON.stringify({ callId, senderId, type, payload }),
      });
      const data = (await res.json()) as { success?: boolean };
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  /**
   * Initiate 1-on-1 call with auth headers
   */
  public async initiateCall(params: {
    initiatorId: string;
    initiatorNickname: string;
    initiatorAvatar: string;
    calleeId: string;
    calleeNickname: string;
    calleeAvatar: string;
    mediaKind: CallMediaKind;
    conversationId?: string;
  }): Promise<{ success: boolean; call?: CallSessionData; code?: string; outcome?: string; error?: string }> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/webrtc/call/initiate', {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
      });
      const data = (await res.json()) as {
        success?: boolean;
        call?: CallSessionData;
        code?: string;
        outcome?: string;
        error?: string;
      };
      if (data.success && data.call) {
        this.connectedAtMs = null;
        this.currentCall = data.call;
        this.ensureRecoveryLoop(params.initiatorId);
        this.scheduleRingTimeout(data.call, params.initiatorId);
        return { success: true, call: data.call };
      }
      return {
        success: false,
        code: data.code,
        outcome: data.outcome,
        error: data.error || 'Failed to initiate call.',
      };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error initiating call.' };
    }
  }

  /**
   * Accept incoming call with auth headers and immediately recover any queued signals
   */
  public async acceptCall(
    callId: string,
    calleeId: string
  ): Promise<{ success: boolean; call?: CallSessionData; code?: string; error?: string }> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/webrtc/call/accept', {
        method: 'POST',
        headers,
        body: JSON.stringify({ callId, calleeId }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        call?: CallSessionData;
        code?: string;
        error?: string;
      };
      if (data.success && data.call) {
        this.connectedAtMs = null;
        this.currentCall = data.call;
        this.ensureRecoveryLoop(calleeId);
        void this.syncCallSignals(callId);
        return { success: true, call: data.call };
      }
      return { success: false, code: data.code, error: data.error || 'Failed to accept call.' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error accepting call.' };
    }
  }

  /**
   * Reject call
   */
  public async rejectCall(callId: string, calleeId: string, reason?: string): Promise<boolean> {
    this.markTerminalCall(callId);
    if (this.currentCall && this.currentCall.callId === callId) {
      this.currentCall = null;
    }
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/webrtc/call/reject', {
        method: 'POST',
        headers,
        body: JSON.stringify({ callId, calleeId, reason }),
        keepalive: true,
      });
      const data = (await res.json()) as { success?: boolean };
      this.cleanupPeerConnection();
      return Boolean(data.success);
    } catch {
      this.cleanupPeerConnection();
      return false;
    }
  }

  /**
   * End call
   */
  public async endCall(
    callId: string,
    userId: string,
    reason?: string,
    options?: { connectedAtMs?: number; connectedDurationSeconds?: number }
  ): Promise<boolean> {
    const matchingConnectedAt =
      this.currentCall && this.currentCall.callId === callId
        ? this.connectedAtMs ?? this.currentCall.connectedAt ?? null
        : null;
    const effectiveConnectedAtMs =
      typeof options?.connectedAtMs === 'number' && Number.isFinite(options.connectedAtMs)
        ? options.connectedAtMs
        : matchingConnectedAt ?? undefined;
    const effectiveDurationSeconds =
      typeof options?.connectedDurationSeconds === 'number' && Number.isFinite(options.connectedDurationSeconds)
        ? Math.max(0, Math.floor(options.connectedDurationSeconds))
        : effectiveConnectedAtMs !== undefined
        ? Math.max(0, Math.floor((Date.now() - effectiveConnectedAtMs) / 1000))
        : undefined;

    this.markTerminalCall(callId);
    if (this.currentCall && this.currentCall.callId === callId) {
      this.currentCall = null;
    }
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/webrtc/call/end', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          callId,
          userId,
          reason,
          ...(effectiveConnectedAtMs !== undefined ? { connectedAtMs: effectiveConnectedAtMs } : {}),
          ...(effectiveDurationSeconds !== undefined ? { connectedDurationSeconds: effectiveDurationSeconds } : {}),
        }),
        keepalive: true,
      });
      const data = (await res.json()) as { success?: boolean };
      this.cleanupPeerConnection();
      return Boolean(data.success);
    } catch {
      this.cleanupPeerConnection();
      return false;
    }
  }

  /**
   * Clean up PeerConnection and local/remote tracks
   */
  public cleanupPeerConnection() {
    this.clearRingTimeoutTimer();
    this.stopRecoveryLoop();
    this.connectedAtMs = null;
    if (this.peerConnection) {
      this.peerConnection.ontrack = null;
      this.peerConnection.onicecandidate = null;
      this.peerConnection.onconnectionstatechange = null;
      this.peerConnection.oniceconnectionstatechange = null;
      this.peerConnection.close();
      this.peerConnection = null;
    }
    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => track.stop());
      this.localStream = null;
    }
    this.remoteStream = null;
    this.pendingIceCandidates = [];
  }

  public toggleCamera(enabled: boolean): boolean {
    if (this.localStream) {
      const track = this.localStream.getVideoTracks()[0];
      if (track) {
        track.enabled = enabled;
        return track.enabled;
      }
    }
    return false;
  }

  public toggleMicrophone(enabled: boolean): boolean {
    if (this.localStream) {
      const track = this.localStream.getAudioTracks()[0];
      if (track) {
        track.enabled = enabled;
        return track.enabled;
      }
    }
    return false;
  }

  public onRemoteStream(cb: (stream: MediaStream) => void): () => void {
    this.onRemoteStreamCallbacks.add(cb);
    return () => this.onRemoteStreamCallbacks.delete(cb);
  }

  public onConnectionState(cb: (state: RTCPeerConnectionState) => void): () => void {
    this.onConnectionStateCallbacks.add(cb);
    return () => this.onConnectionStateCallbacks.delete(cb);
  }

  public onCallStatus(cb: (call: CallSessionData) => void): () => void {
    this.onCallStatusCallbacks.add(cb);
    return () => this.onCallStatusCallbacks.delete(cb);
  }

  public onIncomingCall(cb: (call: CallSessionData) => void): () => void {
    this.onIncomingCallCallbacks.add(cb);
    return () => this.onIncomingCallCallbacks.delete(cb);
  }

  public onClearIncoming(cb: () => void): () => void {
    this.onClearIncomingCallbacks.add(cb);
    return () => this.onClearIncomingCallbacks.delete(cb);
  }

  public onSignal(cb: (signal: WebRTCSignal) => void): () => void {
    this.onSignalCallbacks.add(cb);
    return () => this.onSignalCallbacks.delete(cb);
  }

  public onMissedCall(cb: (call: CallSessionData) => void): () => void {
    this.onMissedCallCallbacks.add(cb);
    return () => this.onMissedCallCallbacks.delete(cb);
  }

  public onError(cb: (err: string) => void): () => void {
    this.onErrorCallbacks.add(cb);
    return () => this.onErrorCallbacks.delete(cb);
  }

  public getCurrentCall(): CallSessionData | null {
    return this.currentCall;
  }

  public getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  public getRemoteStream(): MediaStream | null {
    return this.remoteStream;
  }
}

export const webrtcService = new WebRTCService();
