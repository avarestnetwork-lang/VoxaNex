import React, { useState, useEffect, useRef, useCallback } from 'react';
import { RoomBroadcast, AppLanguage, BroadcastSessionStatus } from '../../types';
import {
  broadcastService,
  BROADCAST_HEARTBEAT_INTERVAL_MS,
  VIEWER_HEARTBEAT_INTERVAL_MS,
} from '../../services/broadcastService';
import {
  clampFloatingPosition,
  computeDraggedPosition,
  FloatingPosition,
  getDefaultFloatingPosition,
  isInteractiveDragExcludedTarget,
  readViewportRect,
  WindowSize,
} from '../../utils/floatingWindowDrag';
import { formatLiveViewerBadge } from '../../utils/viewerCount';
import {
  Minus,
  Maximize2,
  Minimize2,
  X,
  Radio,
  Volume2,
  VolumeX,
  AlertCircle,
  Play,
  Pause,
  RefreshCw,
  GripHorizontal,
} from 'lucide-react';

export interface FloatingBroadcastViewerProps {
  broadcast: RoomBroadcast;
  isBroadcaster: boolean;
  localVideoFile?: File | null;
  isPreview?: boolean;
  isEnded?: boolean;
  onGoLive?: () => void;
  onClose: () => void;
  onEndBroadcast?: () => void;
  onBroadcastLive?: (updatedBroadcast: RoomBroadcast) => void;
  onBroadcastFailed?: (errorMessage: string, broadcastId?: string) => void;
  onViewerCountUpdate?: (broadcastId: string, viewerCount: number, viewerCountAvailable: boolean) => void;
  language: AppLanguage;
  isStartingLive?: boolean;
  errorMessage?: string | null;
}

function getResponsiveNormalSize(viewportWidth: number): WindowSize {
  return viewportWidth >= 640
    ? { width: 320, height: 368 }
    : { width: 288, height: 320 };
}

export const FloatingBroadcastViewer: React.FC<FloatingBroadcastViewerProps> = ({
  broadcast,
  isBroadcaster,
  localVideoFile,
  isPreview = false,
  isEnded = false,
  onGoLive,
  onClose,
  onEndBroadcast,
  onBroadcastLive,
  onBroadcastFailed,
  onViewerCountUpdate,
  language,
  isStartingLive = false,
  errorMessage,
}) => {
  const [displayMode, setDisplayMode] = useState<'normal' | 'minimized' | 'maximized'>('normal');
  const [isMuted, setIsMuted] = useState(isBroadcaster);
  const [isPlaying, setIsPlaying] = useState(true);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [sessionState, setSessionState] = useState<BroadcastSessionStatus>(
    isPreview ? 'idle' : 'connecting'
  );
  const [retryCounter, setRetryCounter] = useState(0);

  // Draggable window position state (kept completely separate from media/SFU lifecycle)
  const [normalPosition, setNormalPosition] = useState<FloatingPosition>(() => {
    const vp = readViewportRect();
    return getDefaultFloatingPosition(vp, getResponsiveNormalSize(vp.width));
  });
  const [isDragging, setIsDragging] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragSessionRef = useRef<{
    pointerId: number;
    startPointer: FloatingPosition;
    startPos: FloatingPosition;
    winSize: WindowSize;
  } | null>(null);
  const normalPositionRef = useRef<FloatingPosition>(normalPosition);
  normalPositionRef.current = normalPosition;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const localMediaRef = useRef<MediaStream | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const heartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const viewerHeartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const viewerJoinedRef = useRef<boolean>(false);
  const objectUrlRef = useRef<string | null>(null);

  const [liveViewerCount, setLiveViewerCount] = useState<number>(broadcast.viewerCount ?? 0);
  const [liveViewerCountAvailable, setLiveViewerCountAvailable] = useState<boolean>(
    Boolean(broadcast.viewerCountAvailable)
  );

  // Sync viewer count updates from parent room poll cleanly without touching media pipeline
  useEffect(() => {
    setLiveViewerCount(broadcast.viewerCount ?? 0);
    setLiveViewerCountAvailable(Boolean(broadcast.viewerCountAvailable));
  }, [broadcast.id, broadcast.viewerCount, broadcast.viewerCountAvailable]);

  // Latest callbacks kept in refs so useEffect does not restart active connections
  const onBroadcastLiveRef = useRef(onBroadcastLive);
  onBroadcastLiveRef.current = onBroadcastLive;
  const onBroadcastFailedRef = useRef(onBroadcastFailed);
  onBroadcastFailedRef.current = onBroadcastFailed;
  const onViewerCountUpdateRef = useRef(onViewerCountUpdate);
  onViewerCountUpdateRef.current = onViewerCountUpdate;

  const isLocalVideo =
    Boolean(localVideoFile) ||
    broadcast.sourceType === 'local_video';

  const measureNormalWindowSize = useCallback((): WindowSize => {
    const vp = readViewportRect();
    const el = containerRef.current;
    if (el && displayMode === 'normal') {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      }
    }
    return getResponsiveNormalSize(vp.width);
  }, [displayMode]);

  // Keep floating window safely clamped inside viewport across resizes / orientation changes
  useEffect(() => {
    const handleViewportResize = () => {
      const vp = readViewportRect();
      const winSize = measureNormalWindowSize();
      setNormalPosition((prev) => clampFloatingPosition(prev, vp, winSize));
    };

    window.addEventListener('resize', handleViewportResize);
    window.addEventListener('orientationchange', handleViewportResize);
    window.visualViewport?.addEventListener('resize', handleViewportResize);

    return () => {
      window.removeEventListener('resize', handleViewportResize);
      window.removeEventListener('orientationchange', handleViewportResize);
      window.visualViewport?.removeEventListener('resize', handleViewportResize);
    };
  }, [measureNormalWindowSize]);

  // Global pointer drag listeners while dragging (supports desktop mouse & mobile touch)
  useEffect(() => {
    if (!isDragging) return;

    const handlePointerMove = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      const vp = readViewportRect();
      const nextPos = computeDraggedPosition({
        startPos: session.startPos,
        startPointer: session.startPointer,
        currentPointer: { x: e.clientX, y: e.clientY },
        viewport: vp,
        winSize: session.winSize,
      });
      setNormalPosition(nextPos);
    };

    const stopDragging = (e: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || e.pointerId !== session.pointerId) return;
      dragSessionRef.current = null;
      setIsDragging(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', stopDragging);
    window.addEventListener('pointercancel', stopDragging);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', stopDragging);
      window.removeEventListener('pointercancel', stopDragging);
    };
  }, [isDragging]);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (displayMode !== 'normal') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isInteractiveDragExcludedTarget(e.target)) return;

    const vp = readViewportRect();
    const winSize = measureNormalWindowSize();
    const clampedStart = clampFloatingPosition(normalPositionRef.current, vp, winSize);

    dragSessionRef.current = {
      pointerId: e.pointerId,
      startPointer: { x: e.clientX, y: e.clientY },
      startPos: clampedStart,
      winSize,
    };
    setIsDragging(true);
  };

  const restoreNormalDisplayMode = () => {
    const vp = readViewportRect();
    const winSize = getResponsiveNormalSize(vp.width);
    setNormalPosition((prev) => clampFloatingPosition(prev, vp, winSize));
    setDisplayMode('normal');
  };

  const cleanupActivePipeline = () => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
    if (viewerHeartbeatIntervalRef.current) {
      clearInterval(viewerHeartbeatIntervalRef.current);
      viewerHeartbeatIntervalRef.current = null;
    }
    if (viewerJoinedRef.current) {
      viewerJoinedRef.current = false;
      broadcastService
        .leaveViewer(broadcast.id, { roomId: broadcast.roomId, keepalive: true })
        .catch(() => {});
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    if (localMediaRef.current) {
      localMediaRef.current.getTracks().forEach((track) => track.stop());
      localMediaRef.current = null;
    }
    if (peerConnectionRef.current) {
      try {
        peerConnectionRef.current.onconnectionstatechange = null;
        peerConnectionRef.current.oniceconnectionstatechange = null;
        peerConnectionRef.current.ontrack = null;
        peerConnectionRef.current.close();
      } catch {
        // ignore close errors
      }
      peerConnectionRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
      videoRef.current.src = '';
    }
  };

  // Best-effort viewer lease cleanup if browser tab closes or refreshes while watching
  useEffect(() => {
    if (isBroadcaster || isPreview) return;
    const handleViewerPageHide = () => {
      if (viewerJoinedRef.current) {
        viewerJoinedRef.current = false;
        broadcastService
          .leaveViewer(broadcast.id, { roomId: broadcast.roomId, keepalive: true })
          .catch(() => {});
      }
    };
    window.addEventListener('pagehide', handleViewerPageHide);
    return () => window.removeEventListener('pagehide', handleViewerPageHide);
  }, [broadcast.id, broadcast.roomId, isBroadcaster, isPreview]);

  // Handle upstream broadcast termination detected by room polling
  useEffect(() => {
    if (!isBroadcaster && isEnded) {
      cleanupActivePipeline();
      setSessionState('ended');
      setStreamError('The broadcaster has ended this live stream.');
    }
  }, [isEnded, isBroadcaster]);

  // Main lifecycle: preview playback, broadcaster publish + heartbeat, or viewer subscribe
  useEffect(() => {
    let isCancelled = false;

    const startHeartbeatLoop = (broadcastId: string) => {
      if (heartbeatIntervalRef.current) {
        clearInterval(heartbeatIntervalRef.current);
      }
      heartbeatIntervalRef.current = setInterval(async () => {
        if (isCancelled) return;
        const pcState = peerConnectionRef.current?.connectionState;
        const reportedStatus =
          pcState === 'disconnected' || pcState === 'connecting' ? 'reconnecting' : 'live';
        const hbRes = await broadcastService.heartbeatBroadcast(broadcastId, reportedStatus);
        if (isCancelled) return;
        if (hbRes.success && hbRes.broadcast) {
          const nextAvail = Boolean(hbRes.broadcast.viewerCountAvailable);
          const nextCount =
            nextAvail && typeof hbRes.broadcast.viewerCount === 'number'
              ? hbRes.broadcast.viewerCount
              : 0;
          setLiveViewerCount(nextCount);
          setLiveViewerCountAvailable(nextAvail);
          onViewerCountUpdateRef.current?.(broadcastId, nextCount, nextAvail);
        } else if (!hbRes.success && hbRes.code === 'BROADCAST_ENDED') {
          setSessionState('ended');
          setStreamError('Broadcast lease expired or session ended.');
          if (heartbeatIntervalRef.current) {
            clearInterval(heartbeatIntervalRef.current);
            heartbeatIntervalRef.current = null;
          }
        }
      }, BROADCAST_HEARTBEAT_INTERVAL_MS);
    };

    const monitorPeerState = (pc: RTCPeerConnection, isPub: boolean) => {
      const handleState = () => {
        if (isCancelled) return;
        const state = pc.connectionState || pc.iceConnectionState;
        if (state === 'connected') {
          setSessionState('live');
          setStreamError(null);
        } else if (state === 'disconnected') {
          setSessionState('reconnecting');
        } else if (state === 'failed') {
          setSessionState('unavailable');
          setStreamError(
            isPub
              ? 'Broadcast stream connection was lost.'
              : 'Live video stream connection lost or unavailable.'
          );
        }
      };
      pc.onconnectionstatechange = handleState;
      pc.oniceconnectionstatechange = handleState;
    };

    async function initMedia() {
      cleanupActivePipeline();
      setStreamError(null);
      setAutoplayBlocked(false);

      if (isPreview) {
        setSessionState('idle');
      } else {
        setSessionState('connecting');
      }

      // -----------------------------------------------------------------------
      // CASE 1: Broadcaster with Prerecorded Local Video (Preview OR Live)
      // -----------------------------------------------------------------------
      if (isBroadcaster && isLocalVideo && localVideoFile) {
        try {
          const objectUrl = URL.createObjectURL(localVideoFile);
          objectUrlRef.current = objectUrl;

          if (isCancelled) {
            URL.revokeObjectURL(objectUrl);
            return;
          }

          const videoEl = videoRef.current;
          if (!videoEl) {
            throw new Error('Video preview element failed to initialize.');
          }

          videoEl.srcObject = null;
          videoEl.src = objectUrl;
          videoEl.loop = true;

          // Wait until frames are decodable before playing/capturing stream
          if (videoEl.readyState < 2) {
            await new Promise<void>((resolve, reject) => {
              const timeout = setTimeout(() => {
                cleanup();
                reject(new Error('Timed out loading selected video.'));
              }, 8000);
              const onLoaded = () => {
                cleanup();
                resolve();
              };
              const onErr = () => {
                cleanup();
                reject(new Error('Unsupported or corrupted video file.'));
              };
              const cleanup = () => {
                clearTimeout(timeout);
                videoEl.removeEventListener('loadeddata', onLoaded);
                videoEl.removeEventListener('canplay', onLoaded);
                videoEl.removeEventListener('error', onErr);
              };
              videoEl.addEventListener('loadeddata', onLoaded);
              videoEl.addEventListener('canplay', onLoaded);
              videoEl.addEventListener('error', onErr);
            });
          }

          if (isCancelled) return;

          if (isPreview) {
            videoEl.muted = isMuted;
            try {
              await videoEl.play();
              if (!isCancelled) {
                setIsPlaying(true);
                setSessionState('idle');
              }
            } catch {
              videoEl.muted = true;
              setIsMuted(true);
              await videoEl.play().catch(() => {
                if (!isCancelled) setAutoplayBlocked(true);
              });
              if (!isCancelled) setSessionState('idle');
            }
            return;
          }

          // Live publication of looping prerecorded video:
          // Keep audio tracks active inside captureStream() while muting local volume if requested.
          videoEl.muted = false;
          videoEl.volume = isMuted ? 0 : 1;
          try {
            await videoEl.play();
          } catch {
            videoEl.muted = true;
            setIsMuted(true);
            await videoEl.play().catch(() => {
              if (!isCancelled) setAutoplayBlocked(true);
            });
          }

          if (isCancelled) return;
          setIsPlaying(true);

          const captureFn =
            (videoEl as any).captureStream || (videoEl as any).mozCaptureStream;
          if (typeof captureFn !== 'function') {
            throw new Error(
              'This browser does not support video capture required to stream a prerecorded video.'
            );
          }

          const capturedStream: MediaStream = captureFn.call(videoEl, 30);
          localMediaRef.current = capturedStream;

          if (capturedStream.getVideoTracks().length === 0) {
            throw new Error('Could not capture a live video track from the selected video.');
          }

          const pubRes = await broadcastService.publishStreamToSfu({
            broadcast,
            stream: capturedStream,
          });

          if (isCancelled) {
            try {
              pubRes.peerConnection?.close();
            } catch {}
            return;
          }

          if (!pubRes.success || !pubRes.peerConnection || !pubRes.broadcast) {
            throw new Error(pubRes.error || 'Failed to publish live stream.');
          }

          peerConnectionRef.current = pubRes.peerConnection;
          monitorPeerState(pubRes.peerConnection, true);
          setSessionState('live');
          startHeartbeatLoop(broadcast.id);
          onBroadcastLiveRef.current?.(pubRes.broadcast);
        } catch (err: any) {
          if (!isCancelled) {
            const msg = err?.message || 'Failed to start live video stream.';
            setStreamError(msg);
            setSessionState('error');
            if (!isPreview) {
              onBroadcastFailedRef.current?.(msg, broadcast.id);
            }
          }
        }
        return;
      }

      // -----------------------------------------------------------------------
      // CASE 2: Broadcaster with Live Camera & Microphone (never looped)
      // -----------------------------------------------------------------------
      if (isBroadcaster && !isLocalVideo) {
        try {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            throw new Error('Camera access is not supported on this browser.');
          }

          let stream: MediaStream;
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              video: { width: { ideal: 640 }, height: { ideal: 640 }, facingMode: 'user' },
              audio: true,
            });
          } catch (camErr: any) {
            if (camErr?.name === 'NotFoundError' || camErr?.name === 'OverconstrainedError') {
              stream = await navigator.mediaDevices.getUserMedia({
                video: true,
                audio: false,
              });
            } else {
              throw camErr;
            }
          }

          if (isCancelled) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }

          localMediaRef.current = stream;
          if (videoRef.current) {
            videoRef.current.loop = false;
            videoRef.current.src = '';
            videoRef.current.srcObject = stream;
            videoRef.current.muted = true; // Broadcaster camera preview stays locally muted to prevent echo
            videoRef.current.play().catch(() => {
              if (!isCancelled) setAutoplayBlocked(true);
            });
          }

          const pubRes = await broadcastService.publishStreamToSfu({
            broadcast,
            stream,
          });

          if (isCancelled) {
            try {
              pubRes.peerConnection?.close();
            } catch {}
            return;
          }

          if (!pubRes.success || !pubRes.peerConnection || !pubRes.broadcast) {
            throw new Error(pubRes.error || 'Failed to publish camera stream.');
          }

          peerConnectionRef.current = pubRes.peerConnection;
          monitorPeerState(pubRes.peerConnection, true);
          setSessionState('live');
          startHeartbeatLoop(broadcast.id);
          onBroadcastLiveRef.current?.(pubRes.broadcast);
        } catch (err: any) {
          if (!isCancelled) {
            let msg = err?.message || 'Failed to access camera/microphone.';
            if (err?.name === 'NotAllowedError') {
              msg = 'Camera permission denied. Please allow camera access in browser settings.';
            } else if (err?.name === 'NotFoundError') {
              msg = 'No camera hardware found.';
            }
            setStreamError(msg);
            setSessionState('error');
            onBroadcastFailedRef.current?.(msg, broadcast.id);
          }
        }
        return;
      }

      // -----------------------------------------------------------------------
      // CASE 3: Viewer Mode (never looped)
      // -----------------------------------------------------------------------
      if (!broadcast.sessionId) {
        setSessionState('unavailable');
        setStreamError('Live broadcast is currently unavailable.');
        return;
      }

      try {
        const subRes = await broadcastService.subscribeViewerToSfu({
          broadcastId: broadcast.id,
          onRemoteStream: (remoteStream) => {
            if (isCancelled) return;
            const videoEl = videoRef.current;
            if (!videoEl) return;
            videoEl.loop = false;
            if (videoEl.srcObject !== remoteStream) {
              videoEl.src = '';
              videoEl.srcObject = remoteStream;
            }
            videoEl.muted = isMuted;
            videoEl
              .play()
              .then(() => {
                if (!isCancelled) {
                  setIsPlaying(true);
                  setAutoplayBlocked(false);
                }
              })
              .catch(() => {
                videoEl.muted = true;
                setIsMuted(true);
                videoEl
                  .play()
                  .then(() => {
                    if (!isCancelled) {
                      setIsPlaying(true);
                      setAutoplayBlocked(true);
                    }
                  })
                  .catch(() => {
                    if (!isCancelled) setAutoplayBlocked(true);
                  });
              });
          },
        });

        if (isCancelled) {
          try {
            subRes.peerConnection?.close();
          } catch {}
          return;
        }

        if (!subRes.success || !subRes.peerConnection) {
          setSessionState(subRes.unavailable ? 'unavailable' : 'error');
          setStreamError(
            subRes.error ||
              'Unable to connect to broadcaster stream. The broadcaster may have disconnected.'
          );
          return;
        }

        peerConnectionRef.current = subRes.peerConnection;
        monitorPeerState(subRes.peerConnection, false);

        const sendViewerLeaseBeat = async () => {
          if (isCancelled) return;
          const hb = await broadcastService.sendViewerHeartbeat(broadcast.id);
          if (isCancelled) return;
          if (hb.success && hb.viewerCountAvailable && typeof hb.viewerCount === 'number') {
            setLiveViewerCount(hb.viewerCount);
            setLiveViewerCountAvailable(true);
            onViewerCountUpdateRef.current?.(broadcast.id, hb.viewerCount, true);
          } else if (!hb.success && hb.code === 'BROADCAST_NOT_LIVE') {
            setSessionState('ended');
            setStreamError('The broadcaster has ended this live stream.');
            if (viewerHeartbeatIntervalRef.current) {
              clearInterval(viewerHeartbeatIntervalRef.current);
              viewerHeartbeatIntervalRef.current = null;
            }
          }
        };

        viewerJoinedRef.current = true;
        sendViewerLeaseBeat();
        if (viewerHeartbeatIntervalRef.current) {
          clearInterval(viewerHeartbeatIntervalRef.current);
        }
        viewerHeartbeatIntervalRef.current = setInterval(
          sendViewerLeaseBeat,
          VIEWER_HEARTBEAT_INTERVAL_MS
        );

        if (videoRef.current && subRes.remoteStream && subRes.remoteStream.getTracks().length > 0) {
          videoRef.current.loop = false;
          videoRef.current.src = '';
          videoRef.current.srcObject = subRes.remoteStream;
          videoRef.current.play().catch(() => {
            if (videoRef.current) {
              videoRef.current.muted = true;
              setIsMuted(true);
              videoRef.current.play().catch(() => {});
              setAutoplayBlocked(true);
            }
          });
        }

        const pcState = subRes.peerConnection.connectionState || subRes.peerConnection.iceConnectionState;
        if (pcState === 'connected') {
          setSessionState('live');
        }
      } catch (err: any) {
        if (!isCancelled) {
          setSessionState('error');
          setStreamError(err?.message || 'Failed to subscribe to live broadcast.');
        }
      }
    }

    initMedia();

    return () => {
      isCancelled = true;
      cleanupActivePipeline();
    };
  }, [broadcast.id, broadcast.sessionId, isBroadcaster, isLocalVideo, isPreview, localVideoFile, retryCounter]);

  // Internal automatic video repeat fallback exclusively for compatible prerecorded broadcaster videos
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isBroadcaster || !isLocalVideo) return;

    const handleEnded = () => {
      video.currentTime = 0;
      video.play().catch(() => {});
    };

    video.addEventListener('ended', handleEnded);
    return () => {
      video.removeEventListener('ended', handleEnded);
    };
  }, [isBroadcaster, isLocalVideo]);

  const togglePlayPause = () => {
    if (!videoRef.current) return;
    if (isPlaying) {
      videoRef.current.pause();
      setIsPlaying(false);
    } else {
      videoRef.current
        .play()
        .then(() => {
          setIsPlaying(true);
          setAutoplayBlocked(false);
        })
        .catch(() => {});
    }
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    const nextMuted = !isMuted;
    if (isBroadcaster && isLocalVideo && !isPreview) {
      // Keep captureStream audio live while silencing local speakers when muted
      videoRef.current.muted = false;
      videoRef.current.volume = nextMuted ? 0 : 1;
    } else {
      videoRef.current.muted = nextMuted;
    }
    setIsMuted(nextMuted);
    if (!nextMuted) {
      setAutoplayBlocked(false);
    }
  };

  const handlePlayUnmute = () => {
    if (!videoRef.current) return;
    videoRef.current.muted = false;
    videoRef.current.volume = 1;
    setIsMuted(false);
    videoRef.current
      .play()
      .then(() => {
        setIsPlaying(true);
        setAutoplayBlocked(false);
      })
      .catch(() => {});
  };

  const handleWindowClose = () => {
    if (isBroadcaster && !isPreview && onEndBroadcast) {
      onEndBroadcast();
      return;
    }
    onClose();
  };

  const statusDotColor = isPreview
    ? 'bg-amber-400'
    : sessionState === 'live'
    ? 'bg-emerald-400'
    : sessionState === 'reconnecting' || sessionState === 'connecting'
    ? 'bg-amber-400'
    : 'bg-rose-500';

  const statusSubtitle = isPreview
    ? 'Preview'
    : sessionState === 'connecting'
    ? 'Connecting...'
    : sessionState === 'reconnecting'
    ? 'Reconnecting...'
    : sessionState === 'ended'
    ? 'Broadcast Ended'
    : sessionState === 'error' || sessionState === 'unavailable'
    ? 'Stream Unavailable'
    : 'Live Broadcast';

  const viewerBadge = formatLiveViewerBadge({
    viewerCount: liveViewerCount,
    viewerCountAvailable: liveViewerCountAvailable,
  });
  const isConnectingOverlay = sessionState === 'connecting' && !streamError && !errorMessage;

  const mainWindowClasses =
    displayMode === 'minimized'
      ? 'fixed -left-[9999px] top-0 w-1 h-1 opacity-0 pointer-events-none overflow-hidden'
      : displayMode === 'maximized'
      ? 'fixed inset-x-3 top-16 bottom-20 sm:inset-auto sm:top-20 sm:right-6 sm:w-[480px] sm:h-[480px] max-w-[calc(100vw-16px)] max-h-[calc(100dvh-24px)] z-50 bg-[#0c1220] border-2 border-violet-600/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden pointer-events-auto transition-all duration-200'
      : `fixed z-40 w-72 h-80 sm:w-80 sm:h-92 bg-[#0c1220] border-2 border-violet-600/70 rounded-2xl shadow-2xl flex flex-col overflow-hidden pointer-events-auto ${
          isDragging ? 'ring-2 ring-violet-400/60' : ''
        }`;

  const mainWindowStyle =
    displayMode === 'normal'
      ? { left: `${normalPosition.x}px`, top: `${normalPosition.y}px` }
      : undefined;

  return (
    <>
      {/* Minimized Mode: Compact pill docked bottom right while keeping single <video> & SFU stream alive */}
      {displayMode === 'minimized' && (
        <div
          data-testid="broadcast-minimized-bar"
          className="fixed bottom-20 right-4 z-40 bg-[#0c1220] border border-violet-600/70 rounded-xl shadow-2xl p-2.5 flex items-center gap-3 text-white cursor-pointer hover:border-violet-500 transition-all pointer-events-auto"
          onClick={restoreNormalDisplayMode}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-base select-none shrink-0">{broadcast.broadcasterAvatar || '👤'}</span>
            <div className="min-w-0">
              <div className="text-xs font-bold truncate flex items-center gap-1.5">
                <span className={`w-2 h-2 rounded-full ${statusDotColor} animate-pulse shrink-0`} />
                <span className="truncate">
                  {isPreview ? 'Broadcast Preview' : broadcast.broadcasterNickname}
                </span>
              </div>
              <span className="text-[10px] text-slate-300 font-semibold block truncate">
                {isPreview
                  ? 'Preview'
                  : sessionState === 'live'
                  ? viewerBadge.badgeText
                  : statusSubtitle}
              </span>
            </div>
          </div>

          <div
            className="flex items-center gap-1 shrink-0 ml-1"
            data-no-drag="true"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              data-no-drag="true"
              onClick={restoreNormalDisplayMode}
              className="p-1 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white transition-colors cursor-pointer"
              title="Restore"
              aria-label="Restore broadcast"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-no-drag="true"
              onClick={handleWindowClose}
              className="p-1 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
              title={isBroadcaster && !isPreview ? 'End Broadcast' : 'Close'}
              aria-label="Close broadcast"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Persistent Main Broadcast Window (kept mounted so minimize/drag/maximize never touch media) */}
      <div
        ref={containerRef}
        data-testid="floating-broadcast-window"
        className={mainWindowClasses}
        style={mainWindowStyle}
        aria-hidden={displayMode === 'minimized'}
      >
        {/* Designated Draggable Window Header */}
        <div
          data-testid="broadcast-drag-handle"
          onPointerDown={handleHeaderPointerDown}
          className={`px-3 py-2 bg-[#090d18] border-b border-slate-800/80 flex items-center justify-between shrink-0 select-none ${
            displayMode === 'normal'
              ? 'touch-none cursor-grab active:cursor-grabbing'
              : ''
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {displayMode === 'normal' && (
              <GripHorizontal className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />
            )}
            <span className="text-base select-none shrink-0">{broadcast.broadcasterAvatar || '👤'}</span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-bold text-white truncate">
                  {isPreview ? 'Broadcast Preview' : broadcast.broadcasterNickname}
                </span>
                <span className={`w-2 h-2 rounded-full ${statusDotColor} animate-pulse shrink-0`} />
              </div>
              <span className="text-[10px] text-emerald-400 font-medium flex items-center gap-1 truncate">
                {statusSubtitle}
              </span>
            </div>
          </div>

          {/* Interactive Action Controls (strictly excluded from dragging) */}
          <div
            className="flex items-center gap-1 shrink-0"
            data-no-drag="true"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              data-no-drag="true"
              onClick={toggleMute}
              className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
              title={isMuted ? 'Unmute' : 'Mute'}
              aria-label="Toggle mute"
            >
              {isMuted ? (
                <VolumeX className="w-3.5 h-3.5 text-rose-400" />
              ) : (
                <Volume2 className="w-3.5 h-3.5 text-slate-300" />
              )}
            </button>

            {isBroadcaster && isLocalVideo && (
              <button
                type="button"
                data-no-drag="true"
                onClick={togglePlayPause}
                className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
                title={isPlaying ? 'Pause' : 'Play'}
                aria-label="Toggle play pause"
              >
                {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              </button>
            )}

            <button
              type="button"
              data-no-drag="true"
              onClick={() => setDisplayMode('minimized')}
              className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
              title="Minimize"
              aria-label="Minimize broadcast"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              data-no-drag="true"
              onClick={() =>
                displayMode === 'maximized'
                  ? restoreNormalDisplayMode()
                  : setDisplayMode('maximized')
              }
              className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
              title={displayMode === 'maximized' ? 'Restore to compact' : 'Maximize'}
              aria-label="Toggle maximize broadcast"
            >
              {displayMode === 'maximized' ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
            </button>

            <button
              type="button"
              data-no-drag="true"
              onClick={handleWindowClose}
              className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 hover:bg-slate-800 hover:border-rose-500/50 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
              title={isBroadcaster && !isPreview ? 'End Broadcast' : 'Close viewer'}
              aria-label="Close broadcast viewer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Clean Video-Focused Viewport */}
        <div className="relative flex-1 bg-black flex items-center justify-center overflow-hidden">
          {/* Status & Viewer Count Badge Overlay */}
          <div className="absolute top-2.5 left-2.5 z-20 flex items-center gap-1.5">
            {isPreview ? (
              <div className="flex items-center gap-1 bg-amber-500/90 text-black font-bold text-[10px] px-2 py-0.5 rounded shadow">
                <span className="w-1.5 h-1.5 rounded-full bg-black animate-pulse" />
                <span>PREVIEW</span>
              </div>
            ) : sessionState === 'live' ? (
              <div
                data-testid="broadcast-live-badge"
                className="flex items-center gap-1.5 bg-rose-600/90 text-white font-bold text-[10px] px-2 py-0.5 rounded shadow"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                <span>{viewerBadge.badgeText}</span>
                {!viewerBadge.isAvailable && viewerBadge.watchingText && (
                  <span
                    className="text-white/80 font-medium"
                    aria-label="Viewer count unavailable"
                  >
                    · {viewerBadge.watchingText}
                  </span>
                )}
              </div>
            ) : sessionState === 'connecting' || sessionState === 'reconnecting' ? (
              <div className="flex items-center gap-1 bg-amber-500/90 text-black font-bold text-[10px] px-2 py-0.5 rounded shadow">
                <span className="w-1.5 h-1.5 rounded-full bg-black animate-pulse" />
                <span>{sessionState === 'reconnecting' ? 'RECONNECTING' : 'CONNECTING'}</span>
              </div>
            ) : (
              <div className="flex items-center gap-1 bg-slate-700/90 text-white font-bold text-[10px] px-2 py-0.5 rounded shadow">
                <span>{sessionState === 'ended' ? 'ENDED' : 'OFFLINE'}</span>
              </div>
            )}
          </div>

          {/* Video Element */}
          <video
            ref={videoRef}
            autoPlay
            playsInline
            loop={isBroadcaster && isLocalVideo}
            className={`w-full h-full object-contain ${
              isBroadcaster && !isLocalVideo ? 'scale-x-[-1]' : ''
            }`}
          />

          {/* Loading Spinner */}
          {isConnectingOverlay && (
            <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center p-4 text-center z-10">
              <Radio className="w-8 h-8 text-emerald-400 animate-spin mb-2" />
              <p className="text-xs font-semibold text-white">
                {isBroadcaster ? 'Starting Live Broadcast...' : 'Connecting to Live Stream...'}
              </p>
            </div>
          )}

          {/* Autoplay blocked unmute overlay */}
          {autoplayBlocked && !streamError && !errorMessage && (
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20">
              <button
                type="button"
                onClick={handlePlayUnmute}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow-lg cursor-pointer transition-colors flex items-center gap-1.5 whitespace-nowrap"
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>Click to Unmute Audio</span>
              </button>
            </div>
          )}

          {/* Error, Ended, or Unavailable Banner */}
          {(streamError || errorMessage) && (
            <div className="absolute inset-0 bg-[#090d18]/95 flex flex-col items-center justify-center p-4 text-center z-20">
              <AlertCircle className="w-8 h-8 text-amber-400 mb-2" />
              <p className="text-xs font-bold text-white mb-1">
                {sessionState === 'ended'
                  ? language === 'bn'
                    ? 'সম্প্রচার শেষ হয়েছে'
                    : 'Broadcast Ended'
                  : language === 'bn'
                  ? 'সম্প্রচার বিজ্ঞপ্তি'
                  : 'Broadcast Notice'}
              </p>
              <p className="text-[11px] text-slate-300 leading-relaxed max-w-xs mb-3">
                {errorMessage || streamError}
              </p>
              {!isBroadcaster && sessionState !== 'ended' && sessionState !== 'unavailable' && (
                <button
                  type="button"
                  onClick={() => setRetryCounter((c) => c + 1)}
                  className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Stream</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Broadcaster-Only Functional Action Bar (no filenames, no repeat labels, no SFU branding) */}
        {(isPreview || isBroadcaster) && (
          <div className="px-3 py-2 bg-[#090d18] border-t border-slate-800/80 shrink-0">
            {isPreview ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-1.5 px-2 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-colors cursor-pointer text-center"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={onGoLive}
                  disabled={isStartingLive}
                  className="flex-1 py-1.5 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-emerald-800 text-white text-xs font-bold shadow transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Radio className="w-3.5 h-3.5 text-emerald-200 animate-pulse" />
                  <span>{isStartingLive ? 'Starting...' : 'Go Live to Room'}</span>
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[11px] text-emerald-400 font-medium">
                  <span className={`w-2 h-2 rounded-full ${statusDotColor} animate-pulse`} />
                  <span>
                    {sessionState === 'live'
                      ? 'Broadcasting Live'
                      : sessionState === 'connecting'
                      ? 'Starting...'
                      : sessionState === 'reconnecting'
                      ? 'Reconnecting...'
                      : 'Broadcast Stopped'}
                  </span>
                </div>
                {onEndBroadcast && (
                  <button
                    type="button"
                    onClick={onEndBroadcast}
                    className="py-1 px-3 rounded-lg bg-rose-600/90 hover:bg-rose-600 text-white text-xs font-bold shadow transition-colors cursor-pointer"
                  >
                    End Broadcast
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
};
