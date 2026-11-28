import React, { useState, useEffect, useRef } from 'react';
import { RoomBroadcast, AppLanguage } from '../../types';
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
  Camera,
} from 'lucide-react';

export interface FloatingBroadcastViewerProps {
  broadcast: RoomBroadcast;
  isBroadcaster: boolean;
  localVideoFile?: File | null;
  isPreview?: boolean;
  onGoLive?: () => void;
  onClose: () => void;
  onEndBroadcast?: () => void;
  language: AppLanguage;
  isStartingLive?: boolean;
  errorMessage?: string | null;
}

export const FloatingBroadcastViewer: React.FC<FloatingBroadcastViewerProps> = ({
  broadcast,
  isBroadcaster,
  localVideoFile,
  isPreview = false,
  onGoLive,
  onClose,
  onEndBroadcast,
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
  const [isConnecting, setIsConnecting] = useState(true);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const localMediaRef = useRef<MediaStream | null>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const lastTimeRef = useRef<number>(0);

  // Derive source type
  const isLocalVideo =
    Boolean(localVideoFile) ||
    broadcast.sourceType === 'local_video' ||
    Boolean(broadcast.videoFileName);

  const displayFileName =
    localVideoFile?.name ||
    broadcast.videoFileName ||
    (isLocalVideo ? 'Local Video File' : undefined);

  // Set up media: local video file, local camera, or remote viewer stream
  useEffect(() => {
    let isCancelled = false;

    async function initMedia() {
      setIsConnecting(true);
      setStreamError(null);

      // Clean up previous object URL if any
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
      if (localMediaRef.current) {
        localMediaRef.current.getTracks().forEach((t) => t.stop());
        localMediaRef.current = null;
      }

      if (isBroadcaster && isLocalVideo && localVideoFile) {
        // --- CASE 1: Broadcaster with Local Video File ---
        try {
          const objectUrl = URL.createObjectURL(localVideoFile);
          objectUrlRef.current = objectUrl;

          if (isCancelled) {
            URL.revokeObjectURL(objectUrl);
            return;
          }

          if (videoRef.current) {
            videoRef.current.srcObject = null;
            videoRef.current.src = objectUrl;
            // Mandatory infinite auto-repeat configuration
            videoRef.current.loop = true;
            videoRef.current.muted = isMuted;

            videoRef.current
              .play()
              .then(() => {
                if (!isCancelled) {
                  setIsPlaying(true);
                  setIsConnecting(false);
                }
              })
              .catch(() => {
                if (!isCancelled) {
                  setAutoplayBlocked(true);
                  setIsConnecting(false);
                }
              });
          }
        } catch (err: any) {
          if (!isCancelled) {
            setStreamError('Failed to load local video file for playback.');
            setIsConnecting(false);
          }
        }
      } else if (isBroadcaster && !isLocalVideo) {
        // --- CASE 2: Broadcaster with Live Camera ---
        try {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setStreamError('Camera access is not supported on this browser.');
            setIsConnecting(false);
            return;
          }

          const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 640 }, facingMode: 'user' },
            audio: true,
          });

          if (isCancelled) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }

          localMediaRef.current = stream;
          if (videoRef.current) {
            videoRef.current.src = '';
            videoRef.current.srcObject = stream;
            videoRef.current.muted = true; // Broadcaster preview muted to avoid feedback loop
            videoRef.current.play().catch(() => setAutoplayBlocked(true));
          }
          setIsConnecting(false);
        } catch (err: any) {
          if (!isCancelled) {
            let msg = 'Failed to access camera/microphone.';
            if (err.name === 'NotAllowedError') {
              msg = 'Camera permission denied. Please allow camera access in browser settings.';
            } else if (err.name === 'NotFoundError') {
              msg = 'No camera or microphone hardware found.';
            }
            setStreamError(msg);
            setIsConnecting(false);
          }
        }
      } else {
        // --- CASE 3: Viewer Mode ---
        if (!broadcast.sessionId) {
          setIsConnecting(false);
          setStreamError(
            'Live Room SFU Broadcast requires Cloudflare Calls application credentials (CALLS_APP_ID, CALLS_APP_SECRET) to be configured in Worker environment.'
          );
          return;
        }

        setIsConnecting(false);
      }
    }

    initMedia();

    return () => {
      isCancelled = true;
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
          peerConnectionRef.current.close();
        } catch {}
        peerConnectionRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.srcObject = null;
        videoRef.current.src = '';
      }
    };
  }, [isBroadcaster, isLocalVideo, localVideoFile, broadcast.sessionId]);

  // Video looping listener: fallback onended + timeupdate loop detection
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isLocalVideo) return;

    // Guarded onended fallback
    const handleEnded = () => {
      setLoopCount((prev) => prev + 1);
      video.currentTime = 0;
      video.play().catch(() => {});
    };

    // Timeupdate listener to track loop resets when video.loop = true seamlessly wraps around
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
  }, [isLocalVideo]);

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
    if (videoRef.current) {
      const next = !videoRef.current.muted;
      videoRef.current.muted = next;
      setIsMuted(next);
    }
  };

  const handlePlayUnmute = () => {
    if (videoRef.current) {
      videoRef.current.muted = false;
      setIsMuted(false);
      videoRef.current
        .play()
        .then(() => {
          setIsPlaying(true);
          setAutoplayBlocked(false);
        })
        .catch(() => {});
    }
  };

  // Minimized Mode: Compact pill docked bottom right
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
              <span className={`w-2 h-2 rounded-full ${isPreview ? 'bg-amber-400' : 'bg-emerald-400'} animate-pulse shrink-0`} />
              <span className="truncate">
                {isPreview ? 'Broadcast Preview' : broadcast.broadcasterNickname}
              </span>
            </div>
            <span className="text-[10px] text-rose-400 font-semibold block truncate">
              {isPreview ? 'Local Video Preview' : isLocalVideo ? `Looping: ${displayFileName}` : 'LIVE Broadcast'}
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
            onClick={onClose}
            className="p-1 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 transition-colors cursor-pointer"
            title="Close"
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
              <span
                className={`w-2 h-2 rounded-full ${
                  isPreview ? 'bg-amber-400' : 'bg-emerald-400'
                } animate-pulse shrink-0`}
              />
            </div>
            <span className="text-[10px] text-emerald-400 font-mono flex items-center gap-1 truncate">
              {isPreview
                ? 'Local Video • Not Yet Live'
                : isBroadcaster
                ? isLocalVideo
                  ? 'Broadcasting Video File'
                  : 'Broadcasting Camera'
                : 'Room Live Stream'}
            </span>
          </div>
        </div>

        {/* Boxed Action Buttons */}
        <div className="flex items-center gap-1 shrink-0">
          {/* Mute/Unmute */}
          <button
            type="button"
            onClick={toggleMute}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title={isMuted ? 'Unmute' : 'Mute'}
            aria-label="Toggle mute"
          >
            {isMuted ? <VolumeX className="w-3.5 h-3.5 text-rose-400" /> : <Volume2 className="w-3.5 h-3.5 text-slate-300" />}
          </button>

          {/* Play/Pause for local video */}
          {isLocalVideo && (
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

          {/* Minimize */}
          <button
            type="button"
            onClick={() => setDisplayMode('minimized')}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title="Minimize"
            aria-label="Minimize broadcast"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>

          {/* Maximize / Restore */}
          <button
            type="button"
            onClick={() => setDisplayMode(displayMode === 'maximized' ? 'normal' : 'maximized')}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title={displayMode === 'maximized' ? 'Restore to compact' : 'Maximize'}
            aria-label="Toggle maximize broadcast"
          >
            {displayMode === 'maximized' ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          {/* Close */}
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg border border-slate-800 bg-[#101729] text-slate-400 hover:text-rose-400 hover:bg-slate-800 hover:border-rose-500/50 transition-colors cursor-pointer shrink-0 flex items-center justify-center"
            title="Close viewer"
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
          ) : (
            <div className="flex items-center gap-1 bg-rose-600/90 text-white font-bold text-[10px] px-2 py-0.5 rounded shadow">
              <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
              <span>LIVE</span>
            </div>
          )}

          {/* Infinite Auto-Repeat Loop Indicator */}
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
          loop={isLocalVideo}
          className={`w-full h-full object-contain ${
            isBroadcaster && !isLocalVideo ? 'scale-x-[-1]' : ''
          }`}
        />

        {/* Loading Spinner */}
        {isConnecting && (
          <div className="absolute inset-0 bg-black/75 flex flex-col items-center justify-center p-4 text-center z-10">
            <Radio className="w-8 h-8 text-emerald-400 animate-spin mb-2" />
            <p className="text-xs font-semibold text-white">Connecting Media...</p>
            <p className="text-[10px] text-slate-400 mt-1">Preparing video pipeline</p>
          </div>
        )}

        {/* Autoplay blocked overlay */}
        {autoplayBlocked && (
          <div className="absolute inset-0 bg-black/80 flex flex-col items-center justify-center p-4 text-center z-20">
            <Volume2 className="w-8 h-8 text-amber-400 mb-2" />
            <p className="text-xs font-semibold text-white mb-2">Audio is muted by browser policy</p>
            <button
              onClick={handlePlayUnmute}
              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold shadow cursor-pointer transition-colors"
            >
              Click to Play & Unmute
            </button>
          </div>
        )}

        {/* Error or SFU Unavailable Banner */}
        {(streamError || errorMessage) && (
          <div className="absolute inset-0 bg-[#090d18]/95 flex flex-col items-center justify-center p-4 text-center z-20">
            <AlertCircle className="w-8 h-8 text-amber-400 mb-2" />
            <p className="text-xs font-bold text-white mb-1">
              {language === 'bn' ? 'সম্প্রচার সেবা বিজ্ঞপ্তি' : 'Broadcast Notice'}
            </p>
            <p className="text-[11px] text-slate-300 leading-relaxed max-w-xs">
              {errorMessage || streamError}
            </p>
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
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <span>Broadcasting Live</span>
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
            <span>Room Live Stream</span>
            <span>ChatLustora SFU</span>
          </div>
        )}
      </div>
    </div>
  );
};
