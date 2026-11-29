import React, { useState, useEffect, useRef } from 'react';
import { RoomBroadcast, AppLanguage, BroadcastSessionStatus } from '../../types';
import {
  broadcastService,
  BROADCAST_HEARTBEAT_INTERVAL_MS,
} from '../../services/broadcastService';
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
  Repeat,
  Film,
  RefreshCw,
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
  language: AppLanguage;
  isStartingLive?: boolean;
  errorMessage?: string | null;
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
  language,
  isStartingLive = false,
  errorMessage,
}) => {
  const [displayMode, setDisplayMode] = useState<'normal' | 'minimized' | 'maximized'>('normal');
  const [isMuted, setIsMuted] = useState(isBroadcaster);
  const [isPlaying, setIsPlaying] = useState(true);
  const [loopCount, setLoopCount] = useState(0);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [sessionState, setSessionState] = useState<BroadcastSessionStatus>(
    isPreview ? 'idle' : 'connecting'
  );
  const [retryCounter, setRetryCounter] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const localMediaRef = useRef<MediaStream | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const heartbeatIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const lastTimeRef = useRef<number>(0);

  // Latest callbacks kept in refs so useEffect does not restart active SFU connections
  const onBroadcastLiveRef = useRef(onBroadcastLive);
  onBroadcastLiveRef.current = onBroadcastLive;
  const onBroadcastFailedRef = useRef(onBroadcastFailed);
  onBroadcastFailedRef.current = onBroadcastFailed;

  const isLocalVideo =
    Boolean(localVideoFile) ||
    broadcast.sourceType === 'local_video' ||
    Boolean(broadcast.videoFileName);

  const displayFileName =
    localVideoFile?.name ||
    broadcast.videoFileName ||
    (isLocalVideo ? 'Local Video File' : undefined);

  const cleanupActivePipeline = () => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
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

  // Handle upstream broadcast termination detected by room polling
  useEffect(() => {
    if (!isBroadcaster && isEnded) {
      cleanupActivePipeline();
      setSessionState('ended');
      setStreamError('The broadcaster has ended this live stream.');
    }
  }, [isEnded, isBroadcaster]);

  // Main lifecycle: preview playback, broadcaster SFU publish + heartbeat, or viewer SFU subscribe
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
        if (!isCancelled && !hbRes.success && hbRes.code === 'BROADCAST_ENDED') {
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
              ? 'Connection to Cloudflare Realtime SFU was lost.'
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
      // CASE 1: Broadcaster with Local Video File (Preview OR Live SFU Publish)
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
                reject(new Error('Timed out loading local video file.'));
              }, 8000);
              const onLoaded = () => {
                cleanup();
                resolve();
              };
              const onErr = () => {
                cleanup();
                reject(new Error('Unsupported or corrupted local video file.'));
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
            // Preview-only playback: never claim LIVE or publish to SFU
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

          // Live SFU publication of local looping video:
          // Keep audio tracks unmuted inside captureStream() while muting local volume if requested.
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
              'This browser does not support video captureStream() required to broadcast a local file via WebRTC SFU.'
            );
          }

          const capturedStream: MediaStream = captureFn.call(videoEl, 30);
          localMediaRef.current = capturedStream;

          if (capturedStream.getVideoTracks().length === 0) {
            throw new Error('Could not capture a live video track from the selected file.');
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
            throw new Error(pubRes.error || 'Failed to publish video stream to Cloudflare Realtime SFU.');
          }

          peerConnectionRef.current = pubRes.peerConnection;
          monitorPeerState(pubRes.peerConnection, true);
          setSessionState('live');
          startHeartbeatLoop(broadcast.id);
          onBroadcastLiveRef.current?.(pubRes.broadcast);
        } catch (err: any) {
          if (!isCancelled) {
            const msg = err?.message || 'Failed to publish local video file to live room.';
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
      // CASE 2: Broadcaster with Live Camera & Microphone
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
            // If mic hardware is missing, retry with video-only before failing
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
            throw new Error(pubRes.error || 'Failed to publish camera stream to Cloudflare Realtime SFU.');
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
      // CASE 3: Viewer Mode (Cloudflare Calls SFU Subscriber Session)
      // -----------------------------------------------------------------------
      if (!broadcast.sessionId) {
        setSessionState('unavailable');
        setStreamError(
          'Live Room SFU Broadcast requires Cloudflare Calls application credentials (CALLS_APP_ID, CALLS_APP_SECRET) to be configured in Worker environment.'
        );
        return;
      }

      try {
        const subRes = await broadcastService.subscribeViewerToSfu({
          broadcastId: broadcast.id,
          onRemoteStream: (remoteStream) => {
            if (isCancelled) return;
            const videoEl = videoRef.current;
            if (!videoEl) return;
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
                // Fallback: start muted playback so remote video frames render immediately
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

        // Attach remote stream if tracks already arrived during handshake
        if (videoRef.current && subRes.remoteStream && subRes.remoteStream.getTracks().length > 0) {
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

  // Video looping listener: fallback onended + timeupdate loop detection for local video
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isBroadcaster || !isLocalVideo) return;

    const handleEnded = () => {
      setLoopCount((prev) => prev + 1);
      video.currentTime = 0;
      video.play().catch(() => {});
    };

    const handleTimeUpdate = () => {
      const current = video.currentTime;
      const prev = lastTimeRef.current;
      const duration = video.duration;

      if (duration && duration > 1 && prev > duration - 0.5 && current < 1) {
        setLoopCount((count) => count + 1);
      }
      lastTimeRef.current = current;
    };

    video.addEventListener('ended', handleEnded);
    video.addEventListener('timeupdate', handleTimeUpdate);

    return () => {
      video.removeEventListener('ended', handleEnded);
      video.removeEventListener('timeupdate', handleTimeUpdate);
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
    // Active broadcaster closing the live window ends their broadcast cleanly
    // so there is never a zombie live entry without media. Viewers only close their own session.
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
    ? 'Local Video • Not Yet Live'
    : sessionState === 'connecting'
    ? isBroadcaster
      ? 'Publishing to SFU...'
      : 'Connecting to SFU stream...'
    : sessionState === 'reconnecting'
    ? 'Reconnecting stream...'
    : sessionState === 'ended'
    ? 'Broadcast Ended'
    : sessionState === 'error' || sessionState === 'unavailable'
    ? 'Stream Unavailable'
    : isBroadcaster
    ? isLocalVideo
      ? 'Broadcasting Video File'
      : 'Broadcasting Camera'
    : 'Room Live Stream';

  // Minimized Mode: Compact pill docked bottom right (keeps WebRTC + heartbeat active!)
  if (displayMode === 'minimized') {
    return (
      <div
        className="fixed bottom-20 right-4 z-40 bg-[#0c1220] border border-violet-600/70 rounded-xl shadow-2xl p-2.5 flex items-center gap-3 text-white cursor-pointer hover:border-violet-500 transition-all pointer-events-auto"
        onClick={() => setDisplayMode('normal')}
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
            <span className="text-[10px] text-rose-400 font-semibold block truncate">
              {isPreview
                ? 'Local Video Preview'
                : sessionState === 'live'
                ? isLocalVideo
                  ? `Looping: ${displayFileName}`
                  : 'LIVE Broadcast'
                : statusSubtitle}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0 ml-1" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => setDisplayMode('normal')}
            className="p-1 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white transition-colors cursor-pointer"
            title="Restore"
            aria-label="Restore broadcast"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleWindowClose}
            className="p-1 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
            title={isBroadcaster && !isPreview ? 'End Broadcast' : 'Close'}
            aria-label="Close broadcast"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  // Normal (1:1 Compact) & Maximized Modes
  const containerClasses =
    displayMode === 'maximized'
      ? 'fixed inset-x-4 top-16 bottom-24 sm:inset-auto sm:top-20 sm:right-6 sm:w-[480px] sm:h-[480px] max-w-[95vw] max-h-[85vh] z-50 bg-[#0c1220] border-2 border-violet-600/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden pointer-events-auto transition-all duration-200'
      : 'fixed bottom-20 right-4 z-40 w-72 h-80 sm:w-80 sm:h-92 bg-[#0c1220] border-2 border-violet-600/70 rounded-2xl shadow-2xl flex flex-col overflow-hidden pointer-events-auto transition-all duration-200';

  const isConnectingOverlay = sessionState === 'connecting' && !streamError && !errorMessage;

  return (
    <div className={containerClasses}>
      {/* Broadcast Window Header */}
      <div className="px-3 py-2 bg-[#090d18] border-b border-slate-800/80 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-base select-none shrink-0">{broadcast.broadcasterAvatar || '👤'}</span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-bold text-white truncate">
                {isPreview ? 'Broadcast Preview' : broadcast.broadcasterNickname}
              </span>
              <span className={`w-2 h-2 rounded-full ${statusDotColor} animate-pulse shrink-0`} />
            </div>
            <span className="text-[10px] text-emerald-400 font-mono flex items-center gap-1 truncate">
              {statusSubtitle}
            </span>
          </div>
        </div>

        {/* Boxed Action Buttons */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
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
            onClick={() => setDisplayMode('minimized')}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title="Minimize"
            aria-label="Minimize broadcast"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setDisplayMode(displayMode === 'maximized' ? 'normal' : 'maximized')}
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
            onClick={handleWindowClose}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 hover:bg-slate-800 hover:border-rose-500/50 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title={isBroadcaster && !isPreview ? 'End Broadcast' : 'Close viewer'}
            aria-label="Close broadcast viewer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main Video Viewport */}
      <div className="relative flex-1 bg-black flex items-center justify-center overflow-hidden">
        {/* Status Badge Overlay */}
        <div className="absolute top-2.5 left-2.5 z-20 flex items-center gap-1.5">
          {isPreview ? (
            <div className="flex items-center gap-1 bg-amber-500/90 text-black font-bold text-[10px] px-2 py-0.5 rounded shadow">
              <span className="w-1.5 h-1.5 rounded-full bg-black animate-pulse" />
              <span>PREVIEW</span>
            </div>
          ) : sessionState === 'live' ? (
            <div className="flex items-center gap-1 bg-rose-600/90 text-white font-bold text-[10px] px-2 py-0.5 rounded shadow">
              <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
              <span>LIVE</span>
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

          {isLocalVideo && (
            <div className="flex items-center gap-1 bg-violet-950/80 border border-violet-700/60 text-violet-200 text-[10px] px-1.5 py-0.5 rounded shadow backdrop-blur-xs">
              <Repeat className="w-2.5 h-2.5 text-violet-400" />
              <span className="font-mono">Loop: #{loopCount + 1}</span>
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
              {isBroadcaster ? 'Publishing Live Stream...' : 'Connecting to Live Stream...'}
            </p>
            <p className="text-[10px] text-slate-400 mt-1">
              Negotiating Cloudflare Realtime SFU media session
            </p>
          </div>
        )}

        {/* Autoplay blocked unmute pill overlay */}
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

        {/* Error, Ended, or SFU Unavailable Banner */}
        {(streamError || errorMessage) && (
          <div className="absolute inset-0 bg-[#090d18]/95 flex flex-col items-center justify-center p-4 text-center z-20">
            <AlertCircle className="w-8 h-8 text-amber-400 mb-2" />
            <p className="text-xs font-bold text-white mb-1">
              {sessionState === 'ended'
                ? language === 'bn'
                  ? 'সম্প্রচার শেষ হয়েছে'
                  : 'Broadcast Ended'
                : language === 'bn'
                ? 'সম্প্রচার সেবা বিজ্ঞপ্তি'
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

      {/* Broadcaster Preview & Live Control Bar */}
      <div className="px-3 py-2 bg-[#090d18] border-t border-slate-800/80 shrink-0">
        {displayFileName && (
          <div className="mb-2 flex items-center justify-between text-[10px] text-slate-400 bg-[#101729] px-2 py-1 rounded-lg border border-slate-800/60">
            <span className="flex items-center gap-1.5 truncate">
              <Film className="w-3 h-3 text-violet-400 shrink-0" />
              <span className="truncate font-mono">{displayFileName}</span>
            </span>
            <span className="text-[9px] text-violet-300 font-semibold shrink-0 ml-1">
              Infinite Auto-Repeat
            </span>
          </div>
        )}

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
              <span>{isStartingLive ? 'Publishing...' : 'Go Live to Room'}</span>
            </button>
          </div>
        ) : isBroadcaster ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] text-emerald-400 font-mono">
              <span className={`w-2 h-2 rounded-full ${statusDotColor} animate-pulse`} />
              <span>
                {sessionState === 'live'
                  ? 'Broadcasting Live'
                  : sessionState === 'connecting'
                  ? 'Publishing to SFU...'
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
        ) : (
          <div className="text-[10px] text-slate-500 flex items-center justify-between font-mono">
            <span>
              {sessionState === 'live'
                ? 'Live Remote SFU Stream'
                : sessionState === 'ended'
                ? 'Stream Ended'
                : 'ChatLustora SFU'}
            </span>
            <span>Cloudflare Calls</span>
          </div>
        )}
      </div>
    </div>
  );
};
