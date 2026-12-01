/**
 * Pure viewport clamping, default positioning, and pointer/touch drag helpers
 * for the floating broadcast window. Kept separate from SFU/media lifecycles.
 */

export interface FloatingPosition {
  x: number;
  y: number;
}

export interface ViewportRect {
  width: number;
  height: number;
  safeTop?: number;
  safeRight?: number;
  safeBottom?: number;
  safeLeft?: number;
}

export interface WindowSize {
  width: number;
  height: number;
}

export const FLOATING_EDGE_PADDING_PX = 8;

export function clampFloatingPosition(
  pos: FloatingPosition,
  viewport: ViewportRect,
  winSize: WindowSize,
  edgePadding: number = FLOATING_EDGE_PADDING_PX
): FloatingPosition {
  const vw = Math.max(1, Number.isFinite(viewport.width) ? viewport.width : 360);
  const vh = Math.max(1, Number.isFinite(viewport.height) ? viewport.height : 640);
  const ww = Math.max(1, Number.isFinite(winSize.width) ? winSize.width : 288);
  const wh = Math.max(1, Number.isFinite(winSize.height) ? winSize.height : 320);

  const safeLeft = Math.max(0, viewport.safeLeft || 0);
  const safeRight = Math.max(0, viewport.safeRight || 0);
  const safeTop = Math.max(0, viewport.safeTop || 0);
  const safeBottom = Math.max(0, viewport.safeBottom || 0);

  const minX = edgePadding + safeLeft;
  const minY = edgePadding + safeTop;
  const maxX = Math.max(minX, vw - ww - edgePadding - safeRight);
  const maxY = Math.max(minY, vh - wh - edgePadding - safeBottom);

  const safeX = Number.isFinite(pos.x) ? pos.x : maxX;
  const safeY = Number.isFinite(pos.y) ? pos.y : maxY;

  return {
    x: Math.round(Math.min(Math.max(safeX, minX), maxX)),
    y: Math.round(Math.min(Math.max(safeY, minY), maxY)),
  };
}

export function getDefaultFloatingPosition(
  viewport: ViewportRect,
  winSize: WindowSize,
  marginBottom: number = 80,
  marginRight: number = 16,
  edgePadding: number = FLOATING_EDGE_PADDING_PX
): FloatingPosition {
  const desired: FloatingPosition = {
    x: viewport.width - winSize.width - marginRight - (viewport.safeRight || 0),
    y: viewport.height - winSize.height - marginBottom - (viewport.safeBottom || 0),
  };
  return clampFloatingPosition(desired, viewport, winSize, edgePadding);
}

export function computeDraggedPosition(params: {
  startPos: FloatingPosition;
  startPointer: FloatingPosition;
  currentPointer: FloatingPosition;
  viewport: ViewportRect;
  winSize: WindowSize;
  edgePadding?: number;
}): FloatingPosition {
  const { startPos, startPointer, currentPointer, viewport, winSize, edgePadding = FLOATING_EDGE_PADDING_PX } = params;
  const dx = currentPointer.x - startPointer.x;
  const dy = currentPointer.y - startPointer.y;
  return clampFloatingPosition(
    {
      x: startPos.x + dx,
      y: startPos.y + dy,
    },
    viewport,
    winSize,
    edgePadding
  );
}

const INTERACTIVE_TAG_NAMES = new Set(['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'LABEL']);

/**
 * Prevents accidental dragging when users interact with header controls
 * (mute, play/pause, minimize, maximize/restore, close, etc.).
 */
export function isInteractiveDragExcludedTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  let current: any = target;

  while (current && typeof current === 'object') {
    if (typeof current.getAttribute === 'function') {
      if (current.getAttribute('data-no-drag') === 'true') return true;
      if (current.getAttribute('role') === 'button') return true;
    }
    if (current.dataset && current.dataset.noDrag === 'true') {
      return true;
    }
    if (typeof current.tagName === 'string' && INTERACTIVE_TAG_NAMES.has(current.tagName.toUpperCase())) {
      return true;
    }
    current = current.parentElement || current.parentNode || null;
  }
  return false;
}

export function readViewportRect(): ViewportRect {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800 };
  }
  const vv = window.visualViewport;
  const width = Math.round(vv?.width || window.innerWidth || document.documentElement?.clientWidth || 1280);
  const height = Math.round(vv?.height || window.innerHeight || document.documentElement?.clientHeight || 800);
  return {
    width,
    height,
    safeTop: vv?.offsetTop ? Math.max(0, Math.round(vv.offsetTop)) : 0,
    safeLeft: vv?.offsetLeft ? Math.max(0, Math.round(vv.offsetLeft)) : 0,
  };
}
