import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Volume2,
  VolumeX,
  ExternalLink,
  SkipForward,
  Play,
  Pause,
  Loader2,
  RotateCcw,
  RotateCw,
  Maximize,
  Minimize,
  PictureInPicture2,
} from 'lucide-react';
import { EXOCLICK_CONFIG } from '../../config/adsConfig';
import { useOptionalConsent } from '../../context/ConsentContext';
import type { VideoAdSettings, VideoPlatformSettings } from '../../types';
import {
  fetchAndResolveVast,
  isSafeHttpUrl,
  VastEventTracker,
  type ParsedVastCreative,
} from '../../lib/vastParser';

interface InStreamVastVideoPlayerProps {
  videoId: string;
  videoUrl: string;
  posterUrl?: string;
  title: string;
  adSettings?: VideoAdSettings | null;
  playerSettings?: Partial<VideoPlatformSettings> | null;
  onMainVideoPlayStarted?: () => void;
  onVideoEndedNext?: () => void;
}

type AdPodSlot = 'preroll' | 'midroll' | 'postroll';

const SESSION_PLAY_COUNT_KEY = 'cl_video_play_count_v1';
const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function shouldShowAdByFrequency(frequency?: string): boolean {
  if (!frequency || frequency === 'every_video') return true;
  if (typeof sessionStorage === 'undefined') return true;
  const rawCount = Number(sessionStorage.getItem(SESSION_PLAY_COUNT_KEY) || '0');
  if (frequency === 'once_per_session') {
    return rawCount === 0;
  }
  if (frequency === 'every_two_videos') {
    return rawCount % 2 === 0;
  }
  return true;
}

function incrementSessionPlayCount(): void {
  if (typeof sessionStorage === 'undefined') return;
  const prev = Number(sessionStorage.getItem(SESSION_PLAY_COUNT_KEY) || '0');
  sessionStorage.setItem(SESSION_PLAY_COUNT_KEY, String(prev + 1));
}

function formatTimeClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const InStreamVastVideoPlayer: React.FC<InStreamVastVideoPlayerProps> = ({
  videoId,
  videoUrl,
  posterUrl,
  title,
  adSettings,
  playerSettings,
  onMainVideoPlayStarted,
  onVideoEndedNext,
}) => {
  const consent = useOptionalConsent();
  const hasConsent = consent?.consentStatus === 'accepted';

  const effectiveSettings: VideoAdSettings = adSettings || {
    enabled: true,
    vastUrl: EXOCLICK_CONFIG.inStreamVastUrl,
    preRollEnabled: true,
    midRollEnabled: false,
    midRollDelaySeconds: 120,
    postRollEnabled: false,
    skipSeconds: 5,
    frequency: 'every_video',
  };

  const allowSpeedControl = playerSettings?.playbackSpeedEnabled !== false;
  const allowPip = playerSettings?.pipEnabled !== false;
  const allowKeyboardShortcuts = playerSettings?.keyboardShortcutsEnabled !== false;
  const allowDoubleTapSeek = playerSettings?.doubleTapSeekEnabled !== false;
  const allowAutoPlayNext = Boolean(playerSettings?.autoPlayNext);

  const pipSupported =
    allowPip && typeof document !== 'undefined' && Boolean((document as any).pictureInPictureEnabled);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mainVideoRef = useRef<HTMLVideoElement | null>(null);
  const adVideoRef = useRef<HTMLVideoElement | null>(null);
  const trackerRef = useRef<VastEventTracker | null>(null);
  const viewReportedRef = useRef<boolean>(false);
  const midRollTriggeredRef = useRef<boolean>(false);
  const postRollTriggeredRef = useRef<boolean>(false);
  const resumeTimeRef = useRef<number>(0);
  const seekHudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapRef = useRef<{ time: number; side: 'left' | 'right' } | null>(null);

  // VAST state
  const [phase, setPhase] = useState<'loading_ad' | 'playing_ad' | 'main'>('main');
  const [activeSlot, setActiveSlot] = useState<AdPodSlot | null>(null);
  const [activeCreative, setActiveCreative] = useState<ParsedVastCreative | null>(null);
  const [adElapsedSec, setAdElapsedSec] = useState<number>(0);
  const [adMuted, setAdMuted] = useState<boolean>(true);
  const [adPaused, setAdPaused] = useState<boolean>(false);

  // Modern Main Player Controls state
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [volume, setVolume] = useState<number>(1);
  const [muted, setMuted] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [showSpeedMenu, setShowSpeedMenu] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [seekFeedback, setSeekFeedback] = useState<'-10s' | '+10s' | null>(null);
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);

  const triggerSeekFeedback = useCallback((badge: '-10s' | '+10s') => {
    setSeekFeedback(badge);
    if (seekHudTimerRef.current) clearTimeout(seekHudTimerRef.current);
    seekHudTimerRef.current = setTimeout(() => {
      setSeekFeedback(null);
    }, 650);
  }, []);

  const logPlatformAdEvent = useCallback(
    (eventType: string) => {
      fetch('/api/videos/ad-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId, eventType }),
      }).catch(() => {});
    },
    [videoId]
  );

  const finishAdAndPlayMain = useCallback((resumeFromMidRoll = false) => {
    setActiveCreative(null);
    setActiveSlot(null);
    setPhase('main');
    trackerRef.current = null;

    requestAnimationFrame(() => {
      const mainEl = mainVideoRef.current;
      if (!mainEl) return;
      if (resumeFromMidRoll && resumeTimeRef.current > 0) {
        mainEl.currentTime = resumeTimeRef.current;
      }
      mainEl.play().catch(() => {});
    });
  }, []);

  const runAdSlot = useCallback(
    async (slot: AdPodSlot, signal?: AbortSignal) => {
      if (!hasConsent || !effectiveSettings.enabled || !isSafeHttpUrl(effectiveSettings.vastUrl)) {
        if (slot === 'preroll') finishAdAndPlayMain(false);
        return;
      }

      if (slot === 'midroll' && mainVideoRef.current) {
        resumeTimeRef.current = mainVideoRef.current.currentTime;
        mainVideoRef.current.pause();
      }
      if (slot === 'preroll' && mainVideoRef.current) {
        mainVideoRef.current.pause();
      }

      setActiveSlot(slot);
      setPhase('loading_ad');
      setAdElapsedSec(0);
      setAdPaused(false);

      const creative = await fetchAndResolveVast(effectiveSettings.vastUrl, {
        timeoutMs: 4500,
        signal,
      });

      if (signal?.aborted) return;

      if (!creative || !creative.mediaFileUrl) {
        finishAdAndPlayMain(slot === 'midroll');
        return;
      }

      trackerRef.current = new VastEventTracker(creative, undefined, logPlatformAdEvent);
      setActiveCreative(creative);
      setPhase('playing_ad');
      trackerRef.current.fireOnce('impression');
    },
    [effectiveSettings.enabled, effectiveSettings.vastUrl, finishAdAndPlayMain, hasConsent, logPlatformAdEvent]
  );

  // Reset player state when video changes & kick off pre-roll if eligible
  useEffect(() => {
    viewReportedRef.current = false;
    midRollTriggeredRef.current = false;
    postRollTriggeredRef.current = false;
    resumeTimeRef.current = 0;
    setCurrentTime(0);
    setDuration(0);
    setIsPlaying(false);
    setShowSpeedMenu(false);

    const controller = new AbortController();
    const eligibleByFrequency = shouldShowAdByFrequency(effectiveSettings.frequency);

    if (
      hasConsent &&
      effectiveSettings.enabled &&
      effectiveSettings.preRollEnabled &&
      eligibleByFrequency &&
      isSafeHttpUrl(effectiveSettings.vastUrl)
    ) {
      incrementSessionPlayCount();
      runAdSlot('preroll', controller.signal);
    } else {
      setActiveCreative(null);
      setActiveSlot(null);
      setPhase('main');
    }

    return () => {
      controller.abort();
    };
  }, [videoId, videoUrl]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const effectiveSkipSeconds =
    activeCreative?.skipOffsetSeconds !== undefined
      ? activeCreative.skipOffsetSeconds
      : effectiveSettings.skipSeconds ?? 5;

  const canSkipAd = adElapsedSec >= effectiveSkipSeconds;
  const skipRemaining = Math.max(0, Math.ceil(effectiveSkipSeconds - adElapsedSec));

  const handleSkipAd = () => {
    if (!canSkipAd) return;
    trackerRef.current?.fireOnce('skip');
    const wasMid = activeSlot === 'midroll';
    finishAdAndPlayMain(wasMid);
  };

  const handleAdTimeUpdate = () => {
    const el = adVideoRef.current;
    if (!el) return;
    setAdElapsedSec(el.currentTime);
    if (!el.duration || Number.isNaN(el.duration)) return;
    const pct = el.currentTime / el.duration;
    if (pct >= 0.25) trackerRef.current?.fireOnce('firstQuartile');
    if (pct >= 0.5) trackerRef.current?.fireOnce('midpoint');
    if (pct >= 0.75) trackerRef.current?.fireOnce('thirdQuartile');
  };

  const handleAdEnded = () => {
    trackerRef.current?.fireOnce('complete');
    const wasMid = activeSlot === 'midroll';
    if (activeSlot === 'postroll') {
      setActiveCreative(null);
      setActiveSlot(null);
      setPhase('main');
      if (allowAutoPlayNext) {
        onVideoEndedNext?.();
      }
      return;
    }
    finishAdAndPlayMain(wasMid);
  };

  const handleAdError = () => {
    trackerRef.current?.fireOnce('error');
    const wasMid = activeSlot === 'midroll';
    finishAdAndPlayMain(wasMid);
  };

  const toggleMainPlayPause = useCallback(() => {
    const el = mainVideoRef.current;
    if (!el || phase !== 'main') return;
    if (el.paused) {
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [phase]);

  const seekBySeconds = useCallback(
    (delta: number) => {
      const el = mainVideoRef.current;
      if (!el || phase !== 'main') return;
      const maxDur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration || 0;
      const nextTime = Math.max(0, maxDur > 0 ? Math.min(maxDur, el.currentTime + delta) : el.currentTime + delta);
      el.currentTime = nextTime;
      setCurrentTime(nextTime);
      triggerSeekFeedback(delta < 0 ? '-10s' : '+10s');
    },
    [duration, phase, triggerSeekFeedback]
  );

  const handleSeekInput = (value: number) => {
    const el = mainVideoRef.current;
    if (!el) return;
    el.currentTime = value;
    setCurrentTime(value);
  };

  const toggleMute = () => {
    const el = mainVideoRef.current;
    if (!el) return;
    const nextMuted = !el.muted;
    el.muted = nextMuted;
    setMuted(nextMuted);
    if (!nextMuted && el.volume === 0) {
      el.volume = 0.7;
      setVolume(0.7);
    }
  };

  const handleVolumeChange = (val: number) => {
    const el = mainVideoRef.current;
    if (!el) return;
    const clamped = Math.max(0, Math.min(1, val));
    el.volume = clamped;
    el.muted = clamped === 0;
    setVolume(clamped);
    setMuted(clamped === 0);
  };

  const handleRateChange = (rate: number) => {
    const el = mainVideoRef.current;
    if (el) el.playbackRate = rate;
    setPlaybackRate(rate);
    setShowSpeedMenu(false);
  };

  const toggleFullscreen = async () => {
    const container = containerRef.current;
    if (!container || typeof document === 'undefined') return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await container.requestFullscreen();
      }
    } catch {
      // Ignore fullscreen rejection
    }
  };

  const togglePip = async () => {
    const el = mainVideoRef.current as any;
    if (!el || typeof document === 'undefined') return;
    try {
      if ((document as any).pictureInPictureElement) {
        await (document as any).exitPictureInPicture();
      } else if (el.requestPictureInPicture) {
        await el.requestPictureInPicture();
      }
    } catch {
      // Ignore PiP rejection
    }
  };

  const handlePlayerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!allowKeyboardShortcuts || phase !== 'main') return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }

    if (e.code === 'Space' || e.key === ' ') {
      e.preventDefault();
      toggleMainPlayPause();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seekBySeconds(-10);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      seekBySeconds(10);
    }
  };

  const handleSurfaceInteraction = (clientX: number, rect: DOMRect) => {
    const side: 'left' | 'right' = clientX - rect.left < rect.width / 2 ? 'left' : 'right';
    const now = Date.now();
    if (
      allowDoubleTapSeek &&
      lastTapRef.current &&
      lastTapRef.current.side === side &&
      now - lastTapRef.current.time < 320
    ) {
      lastTapRef.current = null;
      seekBySeconds(side === 'left' ? -10 : 10);
      return;
    }
    lastTapRef.current = { time: now, side };
    setControlsVisible(true);
  };

  const handleMainPlay = () => {
    setIsPlaying(true);
    if (!viewReportedRef.current) {
      viewReportedRef.current = true;
      onMainVideoPlayStarted?.();
    }
  };

  const handleMainTimeUpdate = () => {
    const mainEl = mainVideoRef.current;
    if (!mainEl || phase !== 'main') return;
    setCurrentTime(mainEl.currentTime || 0);
    if (Number.isFinite(mainEl.duration) && mainEl.duration > 0) {
      setDuration(mainEl.duration);
    }
    if (
      hasConsent &&
      effectiveSettings.enabled &&
      effectiveSettings.midRollEnabled &&
      !midRollTriggeredRef.current &&
      mainEl.currentTime >= (effectiveSettings.midRollDelaySeconds || 120) &&
      mainEl.duration - mainEl.currentTime > 15
    ) {
      midRollTriggeredRef.current = true;
      runAdSlot('midroll');
    }
  };

  const handleMainEnded = () => {
    setIsPlaying(false);
    if (
      hasConsent &&
      effectiveSettings.enabled &&
      effectiveSettings.postRollEnabled &&
      !postRollTriggeredRef.current
    ) {
      postRollTriggeredRef.current = true;
      runAdSlot('postroll');
      return;
    }
    if (allowAutoPlayNext) {
      onVideoEndedNext?.();
    }
  };

  const toggleAdMute = () => {
    const el = adVideoRef.current;
    if (!el) return;
    const nextMuted = !el.muted;
    el.muted = nextMuted;
    setAdMuted(nextMuted);
    trackerRef.current?.fireOnce(nextMuted ? 'mute' : 'unmute');
  };

  const toggleAdPlayPause = () => {
    const el = adVideoRef.current;
    if (!el) return;
    if (el.paused) {
      el.play().catch(() => {});
      setAdPaused(false);
    } else {
      el.pause();
      setAdPaused(true);
    }
  };

  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handlePlayerKeyDown}
      onMouseMove={() => setControlsVisible(true)}
      data-testid="instream-vast-video-player"
      className="relative aspect-video w-full bg-black rounded-2xl overflow-hidden shadow-2xl border border-[#222530] focus:outline-none focus:ring-2 focus:ring-[#ED1670]/60 group select-none"
    >
      {/* Main Content Video (custom control bar rendered in phase === 'main') */}
      <video
        ref={mainVideoRef}
        src={videoUrl}
        poster={posterUrl || undefined}
        controls={false}
        playsInline
        preload="metadata"
        onLoadedMetadata={() => {
          const el = mainVideoRef.current;
          if (el && Number.isFinite(el.duration)) setDuration(el.duration);
        }}
        onPlay={handleMainPlay}
        onPause={() => setIsPlaying(false)}
        onTimeUpdate={handleMainTimeUpdate}
        onEnded={handleMainEnded}
        aria-label={title}
        className={`w-full h-full object-contain ${phase === 'main' ? 'block' : 'hidden'}`}
      />

      {/* Interactive Main Surface (click to play/pause, double-tap left/right to seek ±10s, stays above bottom control bar) */}
      {phase === 'main' && (
        <div
          role="presentation"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            handleSurfaceInteraction(e.clientX, rect);
            toggleMainPlayPause();
          }}
          onTouchEnd={(e) => {
            const touch = e.changedTouches?.[0];
            if (!touch) return;
            const rect = e.currentTarget.getBoundingClientRect();
            handleSurfaceInteraction(touch.clientX, rect);
          }}
          className="absolute inset-x-0 top-0 bottom-16 z-10 flex items-center justify-center cursor-pointer"
        >
          {/* Center Play Button Overlay when paused */}
          {!isPlaying && !seekFeedback && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleMainPlayPause();
              }}
              aria-label="Play video"
              className="w-16 h-16 rounded-full bg-[#ED1670]/95 hover:bg-[#ff2680] text-white flex items-center justify-center shadow-[0_0_32px_rgba(237,22,112,0.65)] transition-transform hover:scale-105 cursor-pointer"
            >
              <Play className="w-7 h-7 ml-1 fill-white" />
            </button>
          )}

          {/* Double-Tap / Keyboard ±10s Seek HUD Badge */}
          {seekFeedback && (
            <div
              data-testid="seek-feedback-badge"
              className="px-4 py-2 rounded-full bg-black/80 border border-[#ED1670]/60 text-white text-sm font-bold flex items-center gap-1.5 shadow-xl pointer-events-none"
            >
              {seekFeedback === '-10s' ? (
                <RotateCcw className="w-4 h-4 text-[#FF5FA2]" />
              ) : (
                <RotateCw className="w-4 h-4 text-[#FF5FA2]" />
              )}
              <span>{seekFeedback}</span>
            </div>
          )}
        </div>
      )}

      {/* Modern Custom Video Controls Bar (phase === 'main') */}
      {phase === 'main' && (
        <div
          data-testid="video-custom-controls"
          className={`absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-3 sm:px-4 pt-6 pb-2.5 transition-opacity duration-200 ${
            controlsVisible || !isPlaying ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
        >
          {/* Seekable Progress Scrubber */}
          <div className="mb-2 flex items-center gap-2">
            <div className="relative w-full h-2 flex items-center group/scrubber">
              <div className="w-full h-1.5 rounded-full bg-white/20 overflow-hidden">
                <div
                  className="h-full bg-[#ED1670] transition-all duration-75"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
              <input
                type="range"
                aria-label="Seek video progress"
                min={0}
                max={duration > 0 ? duration : 100}
                step={0.1}
                value={Math.min(currentTime, duration > 0 ? duration : 100)}
                onChange={(e) => handleSeekInput(Number(e.target.value))}
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-white">
            {/* Left Controls: Play/Pause, -10s, +10s, Volume, Time */}
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
              <button
                type="button"
                onClick={toggleMainPlayPause}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="p-1.5 rounded-lg hover:bg-white/10 text-white hover:text-[#FF5FA2] transition-colors cursor-pointer"
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-white" />}
              </button>

              <button
                type="button"
                onClick={() => seekBySeconds(-10)}
                aria-label="Rewind 10 seconds"
                title="Rewind 10s (Left Arrow)"
                className="px-1.5 py-1 rounded-lg hover:bg-white/10 text-[11px] font-bold text-slate-200 hover:text-[#FF5FA2] inline-flex items-center gap-0.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden xs:inline">-10s</span>
              </button>

              <button
                type="button"
                onClick={() => seekBySeconds(10)}
                aria-label="Forward 10 seconds"
                title="Forward 10s (Right Arrow)"
                className="px-1.5 py-1 rounded-lg hover:bg-white/10 text-[11px] font-bold text-slate-200 hover:text-[#FF5FA2] inline-flex items-center gap-0.5 cursor-pointer"
              >
                <RotateCw className="w-3.5 h-3.5" />
                <span className="hidden xs:inline">+10s</span>
              </button>

              {/* Volume */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  className="p-1.5 rounded-lg hover:bg-white/10 text-white hover:text-[#FF5FA2] cursor-pointer"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="w-4 h-4" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => handleVolumeChange(Number(e.target.value))}
                  className="hidden sm:block w-16 accent-[#ED1670] cursor-pointer"
                />
              </div>

              <span className="text-[11px] font-mono text-slate-300 tabular-nums pl-1 truncate">
                {formatTimeClock(currentTime)} / {formatTimeClock(duration)}
              </span>
            </div>

            {/* Right Controls: Playback Speed, PiP (if supported), Fullscreen */}
            <div className="flex items-center gap-1.5 shrink-0 relative">
              {allowSpeedControl && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowSpeedMenu((prev) => !prev)}
                    aria-label="Playback speed"
                    className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold text-white cursor-pointer tabular-nums"
                  >
                    {playbackRate}x
                  </button>
                  {showSpeedMenu && (
                    <div className="absolute bottom-9 right-0 bg-[#111319] border border-[#2A2E3C] rounded-xl p-1 shadow-2xl min-w-[72px] z-30">
                      {PLAYBACK_RATES.map((rate) => (
                        <button
                          key={rate}
                          type="button"
                          onClick={() => handleRateChange(rate)}
                          className={`w-full text-left px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                            playbackRate === rate
                              ? 'bg-[#ED1670] text-white'
                              : 'text-slate-300 hover:bg-white/10'
                          }`}
                        >
                          {rate}x
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {pipSupported && (
                <button
                  type="button"
                  onClick={togglePip}
                  aria-label="Picture in Picture"
                  title="Picture-in-Picture"
                  className="p-1.5 rounded-lg hover:bg-white/10 text-white hover:text-[#FF5FA2] cursor-pointer"
                >
                  <PictureInPicture2 className="w-4 h-4" />
                </button>
              )}

              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                title="Fullscreen"
                className="p-1.5 rounded-lg hover:bg-white/10 text-white hover:text-[#FF5FA2] cursor-pointer"
              >
                {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* VAST Ad Loading Overlay */}
      {phase === 'loading_ad' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/95 text-slate-300 z-20 gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-[#ED1670]" />
          <span className="text-xs font-medium tracking-wide text-slate-400">
            Loading sponsored message...
          </span>
        </div>
      )}

      {/* VAST In-Stream Ad Layer */}
      {phase === 'playing_ad' && activeCreative && (
        <div className="absolute inset-0 z-20 bg-black flex items-center justify-center">
          <video
            ref={adVideoRef}
            src={activeCreative.mediaFileUrl}
            autoPlay
            muted={adMuted}
            playsInline
            onPlay={() => trackerRef.current?.fireOnce('start')}
            onTimeUpdate={handleAdTimeUpdate}
            onEnded={handleAdEnded}
            onError={handleAdError}
            onClick={toggleAdPlayPause}
            className="w-full h-full object-contain cursor-pointer"
          />

          {/* Top Bar: Ad Label + Advertiser Link */}
          <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none">
            <div className="pointer-events-auto inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-black/75 border border-white/10 text-[11px] font-semibold text-white">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
              <span>Ad</span>
              {activeSlot && <span className="text-slate-400 capitalize">· {activeSlot}</span>}
            </div>

            {activeCreative.clickThroughUrl && (
              <a
                href={activeCreative.clickThroughUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackerRef.current?.fireOnce('click')}
                className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-[#ED1670]/90 hover:bg-[#ED1670] text-white text-xs font-semibold transition-colors"
              >
                <span>Visit Sponsor</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>

          {/* Bottom Controls + Skip Button */}
          <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-black/75 border border-white/10">
              <button
                type="button"
                onClick={toggleAdPlayPause}
                aria-label={adPaused ? 'Resume ad' : 'Pause ad'}
                className="p-1 text-white hover:text-[#ED1670] transition-colors cursor-pointer"
              >
                {adPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={toggleAdMute}
                aria-label={adMuted ? 'Unmute ad' : 'Mute ad'}
                className="p-1 text-white hover:text-[#ED1670] transition-colors cursor-pointer"
              >
                {adMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            </div>

            <button
              type="button"
              onClick={handleSkipAd}
              disabled={!canSkipAd}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                canSkipAd
                  ? 'bg-white text-black border-white hover:bg-slate-200 cursor-pointer shadow-lg'
                  : 'bg-black/75 text-slate-300 border-white/15 cursor-not-allowed'
              }`}
            >
              <span>{canSkipAd ? 'Skip Ad' : `Skip in ${skipRemaining}s`}</span>
              {canSkipAd && <SkipForward className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
