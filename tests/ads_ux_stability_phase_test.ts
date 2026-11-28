import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { CentralizedAdCoordinator } from '../src/components/ads/CentralizedAdCoordinator';
import { detectVideoSliderCreative } from '../src/components/ads/ExoClickVideoSlider';
import { EXOCLICK_CONFIG } from '../src/config/adsConfig';
import { ConsentProvider } from '../src/context/ConsentContext';
import { RouterProvider } from '../src/context/RouterContext';
import {
  computeJoinRoomScrollTop,
  measureStickyHeaderHeight,
  scrollMessageListToBottom,
} from '../src/pages/PublicChatPage';

console.log('================================================================');
console.log('  ADS OPTIMIZATION, VIDEO SLIDER & JOIN SCROLL STABILITY TESTS');
console.log('================================================================');

function withMockBrowserEnv(
  pathname: string,
  storageEntries: Record<string, string>,
  fn: () => void
) {
  const prevWindow = (global as any).window;
  const prevDocument = (global as any).document;

  const store = new Map<string, string>(Object.entries(storageEntries));
  const mockLocalStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
  };

  (global as any).window = {
    location: { pathname },
    localStorage: mockLocalStorage,
    history: { pushState: () => {}, back: () => {} },
    scrollTo: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    fn();
  } finally {
    (global as any).window = prevWindow;
    (global as any).document = prevDocument;
  }
}

type MockElementSpec = {
  tagName: string;
  attrs?: Record<string, string>;
  props?: Record<string, any>;
  style?: Record<string, string>;
  children?: MockElementSpec[];
};

function makeMockHost(tree: MockElementSpec[]): HTMLElement {
  const flatten = (nodes: MockElementSpec[]): MockElementSpec[] =>
    nodes.flatMap((n) => [n, ...(n.children ? flatten(n.children) : [])]);

  const toDomNode = (spec: MockElementSpec): any => {
    const childNodes = (spec.children || []).map(toDomNode);
    const attrs = spec.attrs || {};
    return {
      tagName: spec.tagName.toUpperCase(),
      style: spec.style || {},
      ...(spec.props || {}),
      getAttribute(k: string) {
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      querySelector(selector: string) {
        if (selector === 'source[src]') {
          return childNodes.find((c) => c.tagName === 'SOURCE' && Boolean(c.getAttribute('src'))) || null;
        }
        return childNodes.find((c) => c.tagName === selector.toUpperCase()) || null;
      },
      querySelectorAll(selector: string) {
        if (selector.includes('video, iframe, canvas')) {
          return childNodes.filter((c) => ['VIDEO', 'IFRAME', 'CANVAS'].includes(c.tagName));
        }
        return [];
      },
    };
  };

  const allSpecs = flatten(tree);
  const allDomNodes = allSpecs.map(toDomNode);

  return {
    querySelector(selector: string) {
      if (selector === 'ins[data-zoneid]') {
        return allDomNodes.find((n) => n.tagName === 'INS' && n.getAttribute('data-zoneid')) || null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'video') return allDomNodes.filter((n) => n.tagName === 'VIDEO');
      if (selector === 'iframe') return allDomNodes.filter((n) => n.tagName === 'IFRAME');
      if (selector === 'img') return allDomNodes.filter((n) => n.tagName === 'IMG');
      if (selector === 'canvas, object, embed') {
        return allDomNodes.filter((n) => ['CANVAS', 'OBJECT', 'EMBED'].includes(n.tagName));
      }
      if (selector.includes('msg-video-slider')) {
        return allDomNodes.filter((n) => {
          const id = n.getAttribute('id') || '';
          const cls = n.getAttribute('class') || '';
          return id.includes('msg-video-slider') || cls.includes('msg-video-slider-container-wrapper');
        });
      }
      return [];
    },
  } as unknown as HTMLElement;
}

async function runTests() {
  const coordinatorSource = fs.readFileSync(path.resolve('src/components/ads/CentralizedAdCoordinator.tsx'), 'utf-8');
  const sliderSource = fs.readFileSync(path.resolve('src/components/ads/ExoClickVideoSlider.tsx'), 'utf-8');
  const adsConfigSource = fs.readFileSync(path.resolve('src/config/adsConfig.ts'), 'utf-8');
  const publicChatSource = fs.readFileSync(path.resolve('src/pages/PublicChatPage.tsx'), 'utf-8');
  const routerContextSource = fs.readFileSync(path.resolve('src/context/RouterContext.tsx'), 'utf-8');

  // -------------------------------------------------------------------------
  // 1. Subtask 1: ExoClick Sticky Banner (6110028) Removed Without Leftover Overlay
  // -------------------------------------------------------------------------
  console.log('\n--- 1. Sticky Banner Removal Verification ---');

  assert(!coordinatorSource.includes('ExoClickStickyBanner'), 'CentralizedAdCoordinator must not import ExoClickStickyBanner');
  assert(!coordinatorSource.includes('6110028'), 'CentralizedAdCoordinator must not reference Zone 6110028');
  for (const route of ['/', '/chat', '/rooms', '/blog']) {
    withMockBrowserEnv(route, { cookie_consent_status: 'accepted' }, () => {
      const html = renderToString(
        React.createElement(
          RouterProvider,
          null,
          React.createElement(ConsentProvider, null, React.createElement(CentralizedAdCoordinator))
        )
      );
      assert(!html.includes('exoclick-sticky-banner-container'), `Route ${route} leaves zero sticky banner overlay`);
      assert(!html.includes('eas6a97888e17'), `Route ${route} leaves zero eas6a97888e17 element`);
      assert(html.includes('exoclick-video-slider-container'), `Route ${route} keeps ExoClickVideoSlider active`);
    });
  }
  console.log('✅ [PASSED] 1.1 Sticky Banner completely unmounted with zero empty fixed overlay');

  // -------------------------------------------------------------------------
  // 2. Subtask 2: ExoClick Video Slider (6102494) Creative Detection & Reliability
  // -------------------------------------------------------------------------
  console.log('\n--- 2. ExoClick Video Slider Creative Detection & Loop Safety ---');

  assert.strictEqual(detectVideoSliderCreative(null), false);
  assert.strictEqual(
    detectVideoSliderCreative(makeMockHost([{ tagName: 'ins', attrs: { class: 'eas6a97888e31', 'data-zoneid': '6102494' } }])),
    false,
    'Unfilled ins element alone is not treated as filled creative'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([{ tagName: 'ins', attrs: { 'data-zoneid': '6102494', 'data-ad-status': 'filled' } }])
    ),
    true,
    'Detects provider data-ad-status="filled"'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([
        {
          tagName: 'video',
          children: [{ tagName: 'source', attrs: { src: 'https://cdn.example.com/slider-ad.mp4' } }],
        },
      ])
    ),
    true,
    'Detects <video> with child <source src>'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([
        {
          tagName: 'video',
          style: { display: 'none' },
          attrs: { src: 'https://cdn.example.com/hidden.mp4' },
        },
      ])
    ),
    false,
    'Ignores display:none hidden <video>'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([
        { tagName: 'iframe', attrs: { 'data-ad-error': 'true', src: 'https://cdn.example.com/err' } },
        { tagName: 'iframe', attrs: { srcdoc: '<div>Live slider ad</div>' } },
      ])
    ),
    true,
    'Skips data-ad-error iframe and detects subsequent filled srcdoc iframe'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([
        { tagName: 'img', attrs: { src: 'https://track.example.com/pixel.gif' }, props: { naturalWidth: 1, naturalHeight: 1 } },
        { tagName: 'img', attrs: { src: 'https://cdn.example.com/close-icon.png' }, props: { naturalWidth: 24, naturalHeight: 24 } },
      ])
    ),
    false,
    'Ignores 1x1 tracking pixels and ExoClick close-icon images'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([
        { tagName: 'img', attrs: { src: 'https://track.example.com/pixel.gif' }, props: { naturalWidth: 1, naturalHeight: 1 } },
        { tagName: 'img', attrs: { src: 'https://cdn.example.com/banner-300x250.jpg' }, props: { naturalWidth: 300, naturalHeight: 250 } },
      ])
    ),
    true,
    'Detects real creative <img> after tracking pixel'
  );
  assert.strictEqual(
    detectVideoSliderCreative(
      makeMockHost([
        {
          tagName: 'div',
          attrs: { id: '6102494-msg-video-slider-content', class: 'msg-video-slider-container-wrapper' },
          props: { offsetWidth: 300, offsetHeight: 169 },
        },
      ])
    ),
    true,
    'Detects visible ExoClick msg-video-slider wrapper container'
  );

  assert(
    sliderSource.includes('requestAnimationFrame') &&
      sliderSource.includes('attributeFilter') &&
      sliderSource.includes('r.target === host') &&
      sliderSource.includes('inFlightServeInsRef') &&
      sliderSource.includes('min-h-[1px] overflow-visible') &&
      !sliderSource.includes('h-0 overflow-hidden opacity-0'),
    'Video Slider uses RAF coalescing, self-mutation filtering, StrictMode in-flight guard, and non-0px viewability'
  );
  console.log('✅ [PASSED] 2.1 Video Slider (6102494) detection, StrictMode, and observer loop guards verified');

  // -------------------------------------------------------------------------
  // 3. Subtask 3 Safety Gate: No Unverified Multi-Format Zone Edits
  // -------------------------------------------------------------------------
  console.log('\n--- 3. Multi Format Zone Identity Safety Gate ---');

  assert.strictEqual(EXOCLICK_CONFIG.responsiveBannerZoneId, '6109952');
  assert.strictEqual(EXOCLICK_CONFIG.multiFormatZoneId, '6102500');
  assert(
    adsConfigSource.includes("responsiveBannerZoneId: '6109952'") &&
      adsConfigSource.includes("multiFormatZoneId: '6102500'"),
    'Both multi-format Zone IDs remain intact pending verified ExoClick Dashboard Copy-of-6102500 ID confirmation'
  );
  console.log('✅ [PASSED] 3.1 No unverified guessing or deletion of 6109952 vs 6102500');

  // -------------------------------------------------------------------------
  // 4. Subtask 4: Public Room Bottom Ad Clear Below Complete Chatroom Border
  // -------------------------------------------------------------------------
  console.log('\n--- 4. PublicChatPage Bottom Ad Positioning ---');

  const bottomWrapperMatch = publicChatSource.match(
    /data-testid="public-chatroom-bottom-wrapper"\s+className="([^"]+)"/
  );
  assert(bottomWrapperMatch, 'public-chatroom-bottom-wrapper must exist in PublicChatPage');
  assert(
    bottomWrapperMatch[1].includes('mt-2') &&
      bottomWrapperMatch[1].includes('sm:mt-3') &&
      bottomWrapperMatch[1].includes('mb-1'),
    'public-chatroom-bottom-wrapper adds balanced vertical clearance below chatroom border'
  );
  const idxChatContainer = publicChatSource.indexOf('data-testid="central-chatroom-container"');
  const idxBottomWrapper = publicChatSource.indexOf('data-testid="public-chatroom-bottom-wrapper"');
  const idxBottomSlot = publicChatSource.indexOf('slotId="public-chatroom-bottom"');
  const idxExplore = publicChatSource.indexOf('data-testid="explore-other-chatrooms-section"');
  assert(
    idxChatContainer < idxBottomWrapper && idxBottomWrapper < idxBottomSlot && idxBottomSlot < idxExplore,
    'public-chatroom-bottom renders strictly outside and below central-chatroom-container before Explore section'
  );
  assert(
    publicChatSource.includes('h-[clamp(520px,calc(100svh-11.125rem),780px)] md:h-[clamp(600px,calc(100svh-13.625rem),980px)]'),
    'Chatroom height remains unshrunk across desktop, tablet, and mobile'
  );
  console.log('✅ [PASSED] 4.1 public-chatroom-bottom positioned cleanly below chatroom border without overlap');

  // -------------------------------------------------------------------------
  // 5. Subtask 5: Join Room Scroll Position, Sticky Header Clearance & Back/Forward
  // -------------------------------------------------------------------------
  console.log('\n--- 5. Join Room Scroll Clearance & Router Navigation Semantics ---');

  assert.strictEqual(measureStickyHeaderHeight(null), 64);
  assert.strictEqual(
    measureStickyHeaderHeight({
      querySelector: () => ({ getBoundingClientRect: () => ({ height: 72 }) }) as any,
    }),
    72
  );

  // Desktop: currentScrollY=0, containerTop=188 (below 64px header + top ad), header=64 -> scroll to 112 so containerTop=76
  assert.strictEqual(
    computeJoinRoomScrollTop({ containerTop: 188, currentScrollY: 0, stickyHeaderHeight: 64, extraGap: 12 }),
    112
  );
  // Already scrolled slightly past sticky header (containerTop=32 at scrollY=156) -> backs up to scrollY=112
  assert.strictEqual(
    computeJoinRoomScrollTop({ containerTop: 32, currentScrollY: 156, stickyHeaderHeight: 64, extraGap: 12 }),
    112
  );
  // Mobile without tall top ad (containerTop=92 at scrollY=0, header=64) -> scroll to 16 (not negative)
  assert.strictEqual(
    computeJoinRoomScrollTop({ containerTop: 92, currentScrollY: 0, stickyHeaderHeight: 64, extraGap: 12 }),
    16
  );

  // Scoped message list scroll helper must scroll the inner container without calling window scrollIntoView
  let capturedScrollToOpts: any = null;
  const okScroll = scrollMessageListToBottom(
    {
      scrollHeight: 1800,
      clientHeight: 600,
      scrollTop: 0,
      scrollTo(opts: ScrollToOptions) {
        capturedScrollToOpts = opts;
      },
    },
    true
  );
  assert.strictEqual(okScroll, true);
  assert.deepStrictEqual(capturedScrollToOpts, { top: 1200, behavior: 'smooth' });

  const fallbackContainer = { scrollHeight: 900, clientHeight: 400, scrollTop: 10 };
  assert.strictEqual(scrollMessageListToBottom(fallbackContainer, false), true);
  assert.strictEqual(fallbackContainer.scrollTop, 900);

  assert(
    !publicChatSource.includes('.scrollIntoView('),
    'PublicChatPage must not call scrollIntoView() which scrolls the outer document viewport behind the sticky navbar'
  );
  assert(
    publicChatSource.includes("navigationType !== 'push'") &&
      publicChatSource.includes('lastAutoScrolledJoinKeyRef') &&
      publicChatSource.includes("'wheel'") &&
      publicChatSource.includes("'touchmove'"),
    'PublicChatPage Join Room scroll runs once per push navigation, yields to manual user scroll, and ignores pop/initial loads'
  );
  assert(
    routerContextSource.includes('navigationType: NavigationType') &&
      routerContextSource.includes("isRoomDestination ? 'auto' : 'smooth'") &&
      routerContextSource.includes("navigationType: 'pop'"),
    'RouterContext distinguishes push vs pop navigation and avoids smooth-scroll competition on room routes'
  );

  console.log('✅ [PASSED] 5.1 Join Room measured sticky-header clearance, scoped message scroll, and popstate preservation verified');
  console.log('\n================================================================');
  console.log('  ALL ADS UX & JOIN SCROLL STABILITY TESTS PASSED!');
  console.log('================================================================\n');
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
