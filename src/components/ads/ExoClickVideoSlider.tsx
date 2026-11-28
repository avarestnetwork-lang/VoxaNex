import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from '../../context/RouterContext';
import { useOptionalConsent } from '../../context/ConsentContext';
import { useOptionalPrivateChat } from '../../context/PrivateChatContext';
import { useOptionalCall } from '../../context/CallContext';
import { EXOCLICK_CONFIG, isEligibleRouteForGlobalAds } from '../../config/adsConfig';
import { serveExoClickZones } from './AdPlacementBox';
import { X, Minimize2, Maximize2, Video } from 'lucide-react';

interface ExoClickVideoSliderProps {
  className?: string;
}

function isNodeHiddenForCreative(el: Element | null): boolean {
  if (!el) return true;
  const htmlEl = el as HTMLElement;
  const style = htmlEl.style;
  if (
    style &&
    (style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0')
  ) {
    return true;
  }
  if ((htmlEl as any).hidden === true || el.getAttribute?.('aria-hidden') === 'true') {
    return true;
  }
  return false;
}

export function detectVideoSliderCreative(hostEl: HTMLElement | null): boolean {
  if (!hostEl) return false;

  const insEl = hostEl.querySelector?.('ins[data-zoneid]');
  if (insEl?.getAttribute?.('data-ad-status') === 'filled') {
    return true;
  }

  const videos = Array.from(hostEl.querySelectorAll?.('video') || []) as HTMLVideoElement[];
  for (const video of videos) {
    if (isNodeHiddenForCreative(video)) continue;
    const src = video.getAttribute?.('src') || video.src || (video as any).currentSrc || '';
    const hasSource = Boolean(video.querySelector?.('source[src]'));
    const hasMediaStream = Boolean((video as any).srcObject);
    const hasVideoFrames = (video.videoWidth || 0) > 0 || (typeof video.readyState === 'number' && video.readyState >= 1);
    if ((src && src !== 'about:blank') || hasSource || hasMediaStream || hasVideoFrames) {
      return true;
    }
  }

  const iframes = Array.from(hostEl.querySelectorAll?.('iframe') || []) as HTMLIFrameElement[];
  for (const iframe of iframes) {
    if (isNodeHiddenForCreative(iframe)) continue;
    if (iframe.getAttribute?.('data-ad-error') === 'true') continue;
    const src = iframe.getAttribute?.('src') || iframe.src || '';
    const srcdoc = iframe.getAttribute?.('srcdoc') || (iframe as any).srcdoc || '';
    if ((src && src !== 'about:blank') || (srcdoc && srcdoc.trim() !== '')) {
      return true;
    }
  }

  const imgs = Array.from(hostEl.querySelectorAll?.('img') || []) as HTMLImageElement[];
  for (const img of imgs) {
    if (isNodeHiddenForCreative(img)) continue;
    const src = img.getAttribute?.('src') || img.src || '';
    if (!src || src === 'about:blank' || src.includes('close-icon')) continue;
    const natW = img.naturalWidth || 0;
    const natH = img.naturalHeight || 0;
    const renW = img.offsetWidth || img.clientWidth || 0;
    const renH = img.offsetHeight || img.clientHeight || 0;
    // Skip 1x1 / 2x2 tracking pixels when dimensions are explicitly known
    if ((natW > 0 && natH > 0 && natW <= 2 && natH <= 2) || (renW > 0 && renH > 0 && renW <= 2 && renH <= 2)) {
      continue;
    }
    return true;
  }

  const extraMedia = Array.from(
    hostEl.querySelectorAll?.('canvas, object, embed') || []
  ) as HTMLElement[];
  for (const media of extraMedia) {
    if (isNodeHiddenForCreative(media)) continue;
    const w = media.offsetWidth || media.clientWidth || 0;
    const h = media.offsetHeight || media.clientHeight || 0;
    if (w > 20 && h > 20) {
      return true;
    }
  }

  const sliderWrappers = Array.from(
    hostEl.querySelectorAll?.(
      '[id*="-msg-video-slider-content"], [id*="msg-video-slider"], .msg-video-slider-container-wrapper'
    ) || []
  ) as HTMLElement[];
  for (const wrapper of sliderWrappers) {
    if (isNodeHiddenForCreative(wrapper)) continue;
    if (wrapper.querySelector?.('video, iframe, canvas')) {
      return true;
    }
    const w = wrapper.offsetWidth || wrapper.clientWidth || 0;
    const h = wrapper.offsetHeight || wrapper.clientHeight || 0;
    if (w > 20 && h > 20) {
      return true;
    }
  }

  return false;
}

export const ExoClickVideoSlider: React.FC<ExoClickVideoSliderProps> = ({ className = '' }) => {
  const { currentRoute } = useRouter();
  const consent = useOptionalConsent();
  const privateChat = useOptionalPrivateChat();
  const callCtx = useOptionalCall();
  const hasAcceptedConsent = consent?.consentStatus === 'accepted';

  const [isDismissed, setIsDismissed] = useState<boolean>(() => {
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        return window.sessionStorage.getItem('vx_video_slider_dismissed') === 'true';
      }
    } catch {
      // Ignore
    }
    return false;
  });

  const [isMinimized, setIsMinimized] = useState<boolean>(false);
  const [hasFilledCreative, setHasFilledCreative] = useState<boolean>(false);
  const [isCompactOrKeyboardOpen, setIsCompactOrKeyboardOpen] = useState<boolean>(false);
  const [sliderAspectStyle, setSliderAspectStyle] = useState<React.CSSProperties>({});
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const initializedZoneRef = useRef<string | null>(null);
  const inFlightServeInsRef = useRef<HTMLElement | null>(null);

  const browserPathname = typeof window !== 'undefined' ? window.location?.pathname || '' : '';
  const isRouteEligible =
    isEligibleRouteForGlobalAds(currentRoute) &&
    (!browserPathname || isEligibleRouteForGlobalAds(browserPathname));

  const isVideoCallRoute =
    currentRoute === '/av-chat' ||
    currentRoute === '/chat/video' ||
    browserPathname === '/av-chat' ||
    browserPathname === '/chat/video';

  const hasLiveCall = Boolean(
    callCtx?.isCallModalOpen || (callCtx?.activeCall && callCtx.activeCall.status !== 'ended')
  );

  const isEligible = hasAcceptedConsent && isRouteEligible && !isVideoCallRoute;
  const isLiveChatRoute =
    currentRoute === '/chat' ||
    currentRoute === '/chat/bangla' ||
    currentRoute.startsWith('/chat') ||
    currentRoute === '/messages' ||
    currentRoute === '/random';

  const hasActiveFloatingChat = Boolean(
    privateChat?.openWindows?.some(
      (w) => w.isOpen && w.displayMode === 'floating' && !w.isMinimized
    )
  );

  // Detect mobile virtual keyboard open, composer focus on compact screens, orientation changes, or short landscape viewports
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const evaluateViewportSafety = () => {
      const winH = window.innerHeight || 0;
      const winW = window.innerWidth || 0;
      const vv = window.visualViewport;
      const keyboardHeight = vv ? Math.max(0, winH - vv.height) : 0;
      const isShortLandscape = winH > 0 && winH < 480;
      const isKeyboardLikelyOpen = keyboardHeight > 140 || (vv ? vv.height < 460 : false);

      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const tagName = activeEl?.tagName?.toUpperCase() || '';
      const isEditableFocused =
        tagName === 'INPUT' ||
        tagName === 'TEXTAREA' ||
        activeEl?.getAttribute?.('contenteditable') === 'true';
      const isMobileFocusedComposer = winW < 1024 && isEditableFocused;

      setIsCompactOrKeyboardOpen(
        isShortLandscape || isKeyboardLikelyOpen || isMobileFocusedComposer
      );
    };

    evaluateViewportSafety();
    window.addEventListener('resize', evaluateViewportSafety);
    window.addEventListener('orientationchange', evaluateViewportSafety);
    window.visualViewport?.addEventListener('resize', evaluateViewportSafety);
    document.addEventListener('focusin', evaluateViewportSafety);
    document.addEventListener('focusout', evaluateViewportSafety);

    return () => {
      window.removeEventListener('resize', evaluateViewportSafety);
      window.removeEventListener('orientationchange', evaluateViewportSafety);
      window.visualViewport?.removeEventListener('resize', evaluateViewportSafety);
      document.removeEventListener('focusin', evaluateViewportSafety);
      document.removeEventListener('focusout', evaluateViewportSafety);
    };
  }, []);

  // Measure creative dimensions inside host and adapt height without distortion, clipping, or observer loops
  useEffect(() => {
    const host = containerRef.current;
    if (!host || isDismissed || !isEligible) return;

    let rafId: number | null = null;

    const syncCreativeStateAndSizing = () => {
      const hostEl = containerRef.current;
      if (!hostEl || !isMountedRef.current) return;

      const filled = detectVideoSliderCreative(hostEl);
      setHasFilledCreative((prev) => (prev === filled ? prev : filled));

      if (!filled) {
        setSliderAspectStyle((prev) => (prev.height === undefined ? prev : {}));
        return;
      }

      const hostWidth = hostEl.clientWidth || 280;
      const video = hostEl.querySelector('video') as HTMLVideoElement | null;
      const img = hostEl.querySelector('img') as HTMLImageElement | null;
      const iframe = hostEl.querySelector('iframe') as HTMLIFrameElement | null;

      let intrinsicW = 0;
      let intrinsicH = 0;

      if (video && video.videoWidth > 0 && video.videoHeight > 0) {
        intrinsicW = video.videoWidth;
        intrinsicH = video.videoHeight;
      } else if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        intrinsicW = img.naturalWidth;
        intrinsicH = img.naturalHeight;
      } else if (iframe) {
        const styleW = parseInt(iframe.style?.maxWidth || '', 10) || parseInt(iframe.getAttribute('width') || '', 10) || 0;
        const styleH = parseInt(iframe.style?.maxHeight || '', 10) || parseInt(iframe.getAttribute('height') || '', 10) || 0;
        if (styleW > 0 && styleH > 0) {
          intrinsicW = styleW;
          intrinsicH = styleH;
        }
      }

      if (intrinsicW > 0 && intrinsicH > 0) {
        const maxAllowedH = typeof window !== 'undefined' && window.innerWidth >= 1024 ? 260 : 200;
        const scaledH = Math.max(48, Math.min(maxAllowedH, Math.round((hostWidth * intrinsicH) / intrinsicW)));
        const nextHeight = `${scaledH}px`;
        setSliderAspectStyle((prev) => (prev.height === nextHeight ? prev : { height: nextHeight }));
      }
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          syncCreativeStateAndSizing();
        });
      } else {
        syncCreativeStateAndSizing();
      }
    };

    syncCreativeStateAndSizing();

    const mutObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver((records) => {
            // Ignore attribute mutations on the React-managed host element itself (e.g. style/class updates)
            if (records.every((r) => r.type === 'attributes' && r.target === host)) {
              return;
            }
            scheduleSync();
          })
        : null;
    mutObserver?.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcdoc', 'style', 'class', 'hidden', 'data-processed', 'data-ad-status', 'aria-hidden'],
    });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => scheduleSync())
        : null;
    resizeObserver?.observe(host);

    const handleMediaEvent = () => scheduleSync();
    host.addEventListener('loadedmetadata', handleMediaEvent, true);
    host.addEventListener('loadeddata', handleMediaEvent, true);
    host.addEventListener('load', handleMediaEvent, true);

    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      mutObserver?.disconnect();
      resizeObserver?.disconnect();
      host.removeEventListener('loadedmetadata', handleMediaEvent, true);
      host.removeEventListener('loadeddata', handleMediaEvent, true);
      host.removeEventListener('load', handleMediaEvent, true);
    };
  }, [isDismissed, isEligible]);

  // Pause strictly scoped slider video elements if temporarily hidden or live call opens (never touches user video players)
  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;
    if (isCompactOrKeyboardOpen || hasActiveFloatingChat || hasLiveCall || isMinimized) {
      host.querySelectorAll('video').forEach((v) => {
        try {
          if (!v.paused) v.pause();
        } catch {
          // Ignore playback control error
        }
      });
    }
  }, [isCompactOrKeyboardOpen, hasActiveFloatingChat, hasLiveCall, isMinimized]);

  const handleDismiss = () => {
    if (containerRef.current) {
      containerRef.current.querySelectorAll('video').forEach((v) => {
        try {
          v.pause();
        } catch {
          // Ignore
        }
      });
    }
    inFlightServeInsRef.current = null;
    setHasFilledCreative(false);
    setSliderAspectStyle({});
    setIsDismissed(true);
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.setItem('vx_video_slider_dismissed', 'true');
      }
    } catch {
      // Ignore
    }
  };

  // Initialize ExoClick Video Slider (Zone 6102494 / eas6a97888e31) once when eligible & accepted
  useEffect(() => {
    let effectActive = true;
    isMountedRef.current = true;
    const host = containerRef.current;

    if (isDismissed || !isEligible) {
      initializedZoneRef.current = null;
      inFlightServeInsRef.current = null;
      setHasFilledCreative(false);
      setSliderAspectStyle({});
      if (host) {
        host.querySelectorAll('video').forEach((v) => {
          try {
            v.pause();
          } catch {
            // Ignore
          }
        });
        host.innerHTML = '';
      }
      return;
    }

    if (!host) {
      return;
    }

    const zoneId = EXOCLICK_CONFIG.videoSliderZoneId; // 6102494
    const elementClass = EXOCLICK_CONFIG.videoSliderElementClass; // eas6a97888e31
    let insElement = host.querySelector?.(
      `ins.${elementClass}[data-zoneid="${zoneId}"]`
    ) as HTMLElement | null;

    if (initializedZoneRef.current !== zoneId || !insElement) {
      const domId = `exoclick-slider-${zoneId}`;
      host.innerHTML = `<ins class="${elementClass}" data-zoneid="${zoneId}" id="${domId}"></ins>`;
      initializedZoneRef.current = zoneId;
      insElement = host.querySelector?.(
        `ins.${elementClass}[data-zoneid="${zoneId}"]`
      ) as HTMLElement | null;
    }

    const alreadyProcessed =
      insElement?.getAttribute?.('data-processed') === 'true' ||
      insElement?.getAttribute?.('data-processed') === 'domain-restricted';

    if (insElement && !alreadyProcessed && inFlightServeInsRef.current !== insElement) {
      const targetIns = insElement;
      inFlightServeInsRef.current = targetIns;

      void serveExoClickZones({
        element: targetIns,
        isStillValid: () =>
          effectActive &&
          isMountedRef.current &&
          !isDismissed &&
          isEligible &&
          targetIns.isConnected !== false,
        onScriptError: () => {
          if (inFlightServeInsRef.current === targetIns) {
            inFlightServeInsRef.current = null;
          }
          if (effectActive && isMountedRef.current) {
            setHasFilledCreative(false);
          }
        },
      }).then(() => {
        if (inFlightServeInsRef.current === targetIns) {
          inFlightServeInsRef.current = null;
        }
      });
    }

    const handleNativeClose = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest?.('[class*="msg_close"]')) {
        handleDismiss();
      }
    };
    host.addEventListener('click', handleNativeClose);

    return () => {
      effectActive = false;
      isMountedRef.current = false;
      inFlightServeInsRef.current = null;
      host.removeEventListener('click', handleNativeClose);
    };
  }, [isDismissed, isEligible]);

  const toggleMinimize = () => {
    setIsMinimized((prev) => !prev);
  };

  if (isDismissed || !isEligible) {
    return null;
  }

  // Non-destructively hide slider while mobile keyboard, short landscape viewport,
  // live WebRTC call, or open bottom-right floating private chat window needs that space
  const shouldTemporarilyHide = isCompactOrKeyboardOpen || hasActiveFloatingChat || hasLiveCall;

  // Lift safely above mobile/tablet composer + safe-area inset on <1024px; desktop bottom-right
  const bottomPlacementClass = isLiveChatRoute
    ? 'bottom-[calc(88px+env(safe-area-inset-bottom,0px))] lg:bottom-4'
    : 'bottom-[calc(12px+env(safe-area-inset-bottom,0px))] lg:bottom-4';

  const isVisuallyCollapsed = !hasFilledCreative;

  return (
    <aside
      aria-label="Sponsored video advertisement"
      data-testid="exoclick-video-slider-container"
      data-exoclick-zone={EXOCLICK_CONFIG.videoSliderZoneId}
      data-exoclick-class={EXOCLICK_CONFIG.videoSliderElementClass}
      data-ad-status={hasFilledCreative ? 'filled' : 'idle'}
      aria-hidden={shouldTemporarilyHide ? 'true' : undefined}
      className={
        shouldTemporarilyHide
          ? 'hidden'
          : isVisuallyCollapsed
          ? `fixed right-2 sm:right-4 ${bottomPlacementClass} z-40 w-[min(288px,calc(100vw-16px))] sm:w-[300px] lg:w-[320px] xl:w-[340px] max-w-[calc(100vw-16px)] min-h-[1px] overflow-visible pointer-events-none`.trim()
          : `fixed right-2 sm:right-4 ${bottomPlacementClass} z-40 w-[min(288px,calc(100vw-16px))] sm:w-[300px] lg:w-[320px] xl:w-[340px] max-w-[calc(100vw-16px)] transition-all duration-300 ${className}`.trim()
      }
      style={{ paddingBottom: isVisuallyCollapsed ? undefined : 'env(safe-area-inset-bottom, 0px)' }}
    >
      <div
        className={
          isVisuallyCollapsed
            ? 'w-full'
            : 'bg-[#0b1222]/95 border border-slate-700/80 rounded-xl shadow-2xl overflow-hidden ring-1 ring-white/10'
        }
      >
        {/* Header Bar with Tap-Safe User Controls (shown ONLY once ExoClick returns a real creative) */}
        {hasFilledCreative && (
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[#0e172a] border-b border-slate-800 text-[11px] font-semibold text-slate-300 select-none">
            <div className="flex items-center gap-1.5 min-w-0">
              <Video className="w-3 h-3 text-cyan-400 shrink-0" />
              <span className="text-[10px] uppercase tracking-wider text-slate-400 truncate">
                Sponsored Video
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={toggleMinimize}
                aria-label={isMinimized ? 'Expand video ad' : 'Minimize video ad'}
                className="min-w-[28px] min-h-[28px] p-1.5 rounded flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
              >
                {isMinimized ? <Maximize2 className="w-3 h-3" /> : <Minimize2 className="w-3 h-3" />}
              </button>
              <button
                type="button"
                onClick={handleDismiss}
                aria-label="Close and dismiss video ad"
                className="min-w-[28px] min-h-[28px] p-1.5 rounded flex items-center justify-center text-slate-400 hover:text-rose-400 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          </div>
        )}

        {/* Keep video host mounted and adapt height smoothly to creative dimensions without cropping/distortion */}
        <div
          data-testid="exoclick-video-slider-host"
          ref={containerRef}
          className={
            isMinimized
              ? 'hidden'
              : hasFilledCreative
              ? 'w-full min-h-[64px] max-h-[min(220px,36dvh)] lg:max-h-[260px] bg-black/70 flex items-center justify-center overflow-hidden'
              : 'w-full'
          }
          style={isMinimized || !hasFilledCreative ? undefined : sliderAspectStyle}
        />
      </div>
    </aside>
  );
};
