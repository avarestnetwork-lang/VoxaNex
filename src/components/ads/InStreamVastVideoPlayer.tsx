import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Volume2, VolumeX, ExternalLink, SkipForward, Play, Pause, Loader2 } from 'lucide-react';
import { EXOCLICK_CONFIG } from '../../config/adsConfig';
import { useOptionalConsent } from '../../context/ConsentContext';
import type { VideoAdSettings } from '../../types';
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
  onMainVideoPlayStarted?: () => void;
}

type AdPodSlot = 'preroll' | 'midroll' | 'postroll';

const SESSION_PLAY_COUNT_KEY = 'cl_video_play_count_v1';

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

export const InStreamVastVideoPlayer: React.FC<InStreamVastVideoPlayerProps> = ({
  videoId,
  videoUrl,
  posterUrl,
  title,
  adSettings,
  onMainVideoPlayStarted,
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

  const mainVideoRef = useRef<HTMLVideoElement | null>(null);
  const adVideoRef = useRef<HTMLVideoElement | null>(null);
  const trackerRef = useRef<VastEventTracker | null>(null);
  const viewReportedRef = useRef<boolean>(false);
  const midRollTriggeredRef = useRef<boolean>(false);
  const postRollTriggeredRef = useRef<boolean>(false);
  const resumeTimeRef = useRef<number>(0);

  const [phase, setPhase] = useState<'loading_ad' | 'playing_ad' | 'main'>('main');
  const [activeSlot, setActiveSlot] = useState<AdPodSlot | null>(null);
  const [activeCreative, setActiveCreative] = useState<ParsedVastCreative | null>(null);
  const [adElapsedSec, setAdElapsedSec] = useState<number>(0);
  const [adMuted, setAdMuted] = useState<boolean>(true);
  const [adPaused, setAdPaused] = useState<boolean>(false);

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

  const finishAdAndPlayMain = useCallback(
    (resumeFromMidRoll = false) => {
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
    },
    []
  );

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
      return;
    }
    finishAdAndPlayMain(wasMid);
  };

  const handleAdError = () => {
    trackerRef.current?.fireOnce('error');
    const wasMid = activeSlot === 'midroll';
    finishAdAndPlayMain(wasMid);
  };

  const handleMainPlay = () => {
    if (!viewReportedRef.current) {
      viewReportedRef.current = true;
      onMainVideoPlayStarted?.();
    }
  };

  const handleMainTimeUpdate = () => {
    const mainEl = mainVideoRef.current;
    if (!mainEl || phase !== 'main') return;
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
    if (
      hasConsent &&
      effectiveSettings.enabled &&
      effectiveSettings.postRollEnabled &&
      !postRollTriggeredRef.current
    ) {
      postRollTriggeredRef.current = true;
      runAdSlot('postroll');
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

  return (
    <div
      data-testid="instream-vast-video-player"
      className="relative aspect-video w-full bg-black rounded-2xl overflow-hidden shadow-2xl border border-[#222530]"
    >
      {/* Main Content Video (paused automatically while VAST ad is active) */}
      <video
        ref={mainVideoRef}
        src={videoUrl}
        poster={posterUrl || undefined}
        controls={phase === 'main'}
        playsInline
        preload="metadata"
        onPlay={handleMainPlay}
        onTimeUpdate={handleMainTimeUpdate}
        onEnded={handleMainEnded}
        aria-label={title}
        className={`w-full h-full object-contain ${phase === 'main' ? 'block' : 'hidden'}`}
      />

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
