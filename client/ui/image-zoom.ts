export interface ZoomState {
  scale: number;
  tx: number;
  ty: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
export const DEFAULT_TOGGLE_ZOOM = 2.5;
const SNAP_THRESHOLD = 1.01;
const DRAG_THRESHOLD_PX = 4;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Compute the rendered image content size inside an `object-fit: contain` box.
 */
export function containedImageSize(box: Size, natural: Size): Size {
  if (box.width <= 0 || box.height <= 0) return { width: 0, height: 0 };
  if (natural.width <= 0 || natural.height <= 0) return { width: box.width, height: box.height };
  const boxRatio = box.width / box.height;
  const natRatio = natural.width / natural.height;
  if (natRatio > boxRatio) {
    return { width: box.width, height: box.width / natRatio };
  }
  return { width: box.height * natRatio, height: box.height };
}

/**
 * Clamp translation `(tx, ty)` so the zoomed image cannot be panned past the
 * edges of its stage (and stays centered along any axis where it still fits).
 */
export function clampZoomState(
  state: ZoomState,
  stage: Size,
  content: Size,
): ZoomState {
  const scale = clamp(state.scale, MIN_ZOOM, MAX_ZOOM);
  if (scale <= SNAP_THRESHOLD) {
    return { scale: MIN_ZOOM, tx: 0, ty: 0 };
  }
  const maxTx = Math.max(0, (content.width * scale - stage.width) / 2);
  const maxTy = Math.max(0, (content.height * scale - stage.height) / 2);
  return {
    scale,
    tx: clamp(state.tx, -maxTx, maxTx),
    ty: clamp(state.ty, -maxTy, maxTy),
  };
}

/**
 * Zoom around a focal point, keeping the image point under `fromPoint` aligned
 * with `toPoint` (for wheel zoom, `toPoint === fromPoint`; for two-finger pinch,
 * `fromPoint` is the previous midpoint and `toPoint` is the current midpoint).
 * Both points are expressed relative to the un-transformed image center.
 */
export function zoomAroundPoint(
  state: ZoomState,
  nextScaleRaw: number,
  fromOffset: Point,
  toOffset: Point,
  stage: Size,
  content: Size,
): ZoomState {
  const nextScale = clamp(nextScaleRaw, MIN_ZOOM, MAX_ZOOM);
  if (nextScale <= SNAP_THRESHOLD) {
    return { scale: MIN_ZOOM, tx: 0, ty: 0 };
  }
  const ratio = nextScale / state.scale;
  const tx = toOffset.x - (fromOffset.x - state.tx) * ratio;
  const ty = toOffset.y - (fromOffset.y - state.ty) * ratio;
  return clampZoomState({ scale: nextScale, tx, ty }, stage, content);
}

/**
 * Convert a wheel event's delta into a smooth multiplicative zoom factor.
 */
export function wheelZoomFactor(deltaY: number, deltaMode: number, ctrlKey: boolean): number {
  let dy = deltaY;
  if (deltaMode === 1) dy *= 32; // DOM_DELTA_LINE
  else if (deltaMode === 2) dy *= 240; // DOM_DELTA_PAGE
  const clamped = clamp(dy, -300, 300);
  // Trackpad pinch gestures emit wheel events with ctrlKey=true and small deltas.
  const sensitivity = ctrlKey ? 0.008 : 0.0022;
  return Math.exp(-clamped * sensitivity);
}

export interface ImageZoomOptions {
  signal?: AbortSignal;
  onZoomChange?: (img: HTMLImageElement, scale: number) => void;
}

export interface ImageZoomController {
  getScale(img: HTMLImageElement): number;
  reset(img: HTMLImageElement): void;
  toggleZoom(img: HTMLImageElement, focalClientPoint?: Point): number;
}

const STAGE_SELECTOR = ".live-viewer-frame, .sm-lightbox-stage";
const CONTROL_SELECTOR = "button, a, input, textarea, select, [role='button']";

function findViewerStage(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>(STAGE_SELECTOR);
}

function findStageImage(stage: HTMLElement): HTMLImageElement | null {
  if (stage.classList.contains("live-viewer-frame")) {
    return stage.querySelector<HTMLImageElement>(":scope > img");
  }
  if (stage.classList.contains("sm-lightbox-stage")) {
    return stage.querySelector<HTMLImageElement>(".sm-lightbox-canvas > img.sm-lightbox-media");
  }
  return null;
}

function isControlTarget(target: EventTarget | null, stage: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  const ctrl = target.closest(CONTROL_SELECTOR);
  return !!ctrl && stage.contains(ctrl);
}

function measureMetrics(
  img: HTMLImageElement,
  stage: HTMLElement,
  state: ZoomState,
): { center: Point; stageSize: Size; contentSize: Size } {
  const imgRect = img.getBoundingClientRect();
  const clipRect = (img.parentElement ?? stage).getBoundingClientRect();
  const baseW = state.scale > 0 ? imgRect.width / state.scale : imgRect.width;
  const baseH = state.scale > 0 ? imgRect.height / state.scale : imgRect.height;
  const center: Point = {
    x: imgRect.left + imgRect.width / 2 - state.tx,
    y: imgRect.top + imgRect.height / 2 - state.ty,
  };
  const contentSize = containedImageSize(
    { width: baseW, height: baseH },
    { width: img.naturalWidth, height: img.naturalHeight },
  );
  return {
    center,
    stageSize: { width: clipRect.width, height: clipRect.height },
    contentSize,
  };
}

export function attachImageZoom(
  root: HTMLElement,
  options: ImageZoomOptions = {},
): ImageZoomController {
  const { signal, onZoomChange } = options;
  const states = new WeakMap<HTMLImageElement, { src: string; zoom: ZoomState }>();

  const getState = (img: HTMLImageElement): ZoomState => {
    const entry = states.get(img);
    if (!entry || entry.src !== img.currentSrc && entry.src !== img.src) {
      const fresh: ZoomState = { scale: MIN_ZOOM, tx: 0, ty: 0 };
      states.set(img, { src: img.currentSrc || img.src, zoom: fresh });
      return fresh;
    }
    return entry.zoom;
  };

  const applyState = (img: HTMLImageElement, next: ZoomState, panning = false) => {
    const prev = getState(img);
    states.set(img, { src: img.currentSrc || img.src, zoom: next });
    if (next.scale <= SNAP_THRESHOLD) {
      img.style.transform = "";
      img.style.transformOrigin = "";
      delete img.dataset.zoomed;
      delete img.dataset.panning;
    } else {
      img.style.transformOrigin = "50% 50%";
      img.style.transform = `translate3d(${next.tx.toFixed(2)}px, ${next.ty.toFixed(2)}px, 0) scale(${next.scale.toFixed(4)})`;
      img.dataset.zoomed = "true";
      if (panning) img.dataset.panning = "true";
      else delete img.dataset.panning;
    }
    if (Math.abs(prev.scale - next.scale) > 0.0001) {
      onZoomChange?.(img, next.scale);
    }
  };

  const reset = (img: HTMLImageElement) => {
    applyState(img, { scale: MIN_ZOOM, tx: 0, ty: 0 }, false);
  };

  const toggleZoom = (img: HTMLImageElement, focalClientPoint?: Point): number => {
    const stage = findViewerStage(img);
    const current = getState(img);
    if (current.scale > SNAP_THRESHOLD || !stage) {
      reset(img);
      return MIN_ZOOM;
    }
    const { center, stageSize, contentSize } = measureMetrics(img, stage, current);
    const offset: Point = focalClientPoint
      ? { x: focalClientPoint.x - center.x, y: focalClientPoint.y - center.y }
      : { x: 0, y: 0 };
    const next = zoomAroundPoint(current, DEFAULT_TOGGLE_ZOOM, offset, offset, stageSize, contentSize);
    applyState(img, next, false);
    return next.scale;
  };

  // Pointer tracking for drag-to-pan and two-finger pinch-to-zoom.
  let activeStage: HTMLElement | null = null;
  let activeImg: HTMLImageElement | null = null;
  const pointers = new Map<number, Point>();
  let panStartPointer: Point | null = null;
  let panStartState: ZoomState | null = null;
  let pinchPrevDist = 0;
  let pinchPrevMid: Point | null = null;
  let didDrag = false;
  let suppressClickUntil = 0;

  // Double-tap tracking for touch in .live-gallery
  let lastTapTime = 0;
  let lastTapPoint: Point | null = null;

  const clearGesture = () => {
    if (activeImg) {
      delete activeImg.dataset.panning;
    }
    activeStage = null;
    activeImg = null;
    pointers.clear();
    panStartPointer = null;
    panStartState = null;
    pinchPrevDist = 0;
    pinchPrevMid = null;
    didDrag = false;
  };

  const getPinchMetrics = (): { dist: number; mid: Point } | null => {
    if (pointers.size < 2) return null;
    const [p1, p2] = Array.from(pointers.values());
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    return {
      dist: Math.hypot(dx, dy),
      mid: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 },
    };
  };

  // Prevent native browser image dragging when panning.
  root.addEventListener(
    "dragstart",
    (e) => {
      const stage = findViewerStage(e.target);
      if (stage && e.target instanceof HTMLImageElement) {
        e.preventDefault();
      }
    },
    { signal },
  );

  // Mouse wheel & trackpad pinch zoom.
  root.addEventListener(
    "wheel",
    (e) => {
      const stage = findViewerStage(e.target);
      if (!stage) return;
      const img = findStageImage(stage);
      if (!img) return;
      e.preventDefault();
      const current = getState(img);
      const factor = wheelZoomFactor(e.deltaY, e.deltaMode, e.ctrlKey);
      const { center, stageSize, contentSize } = measureMetrics(img, stage, current);
      const offset: Point = {
        x: e.clientX - center.x,
        y: e.clientY - center.y,
      };
      const next = zoomAroundPoint(
        current,
        current.scale * factor,
        offset,
        offset,
        stageSize,
        contentSize,
      );
      applyState(img, next, false);
    },
    { signal, passive: false },
  );

  // Guard against Safari / mobile WebView native page pinch-zoom.
  root.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length < 2) return;
      const stage = findViewerStage(e.target);
      if (!stage || !findStageImage(stage)) return;
      e.preventDefault();
    },
    { signal, passive: false },
  );

  root.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const stage = findViewerStage(e.target);
      if (!stage || isControlTarget(e.target, stage)) return;
      const img = findStageImage(stage);
      if (!img) return;

      if (activeStage && activeStage !== stage) {
        clearGesture();
      }
      activeStage = stage;
      activeImg = img;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      try {
        (e.target as Element).setPointerCapture?.(e.pointerId);
      } catch {}

      if (pointers.size === 1) {
        const current = getState(img);
        didDrag = false;
        if (current.scale > SNAP_THRESHOLD) {
          panStartPointer = { x: e.clientX, y: e.clientY };
          panStartState = { ...current };
        } else {
          panStartPointer = null;
          panStartState = null;
        }
      } else if (pointers.size === 2) {
        didDrag = true;
        panStartPointer = null;
        panStartState = null;
        const pinch = getPinchMetrics();
        if (pinch) {
          pinchPrevDist = pinch.dist;
          pinchPrevMid = pinch.mid;
        }
      }
    },
    { signal },
  );

  root.addEventListener(
    "pointermove",
    (e) => {
      if (!activeStage || !activeImg || !pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size >= 2) {
        const pinch = getPinchMetrics();
        if (!pinch || pinchPrevDist <= 0 || !pinchPrevMid) {
          if (pinch) {
            pinchPrevDist = pinch.dist;
            pinchPrevMid = pinch.mid;
          }
          return;
        }
        const current = getState(activeImg);
        const { center, stageSize, contentSize } = measureMetrics(activeImg, activeStage, current);
        const scaleRatio = pinch.dist / pinchPrevDist;
        const fromOffset: Point = {
          x: pinchPrevMid.x - center.x,
          y: pinchPrevMid.y - center.y,
        };
        const toOffset: Point = {
          x: pinch.mid.x - center.x,
          y: pinch.mid.y - center.y,
        };
        const next = zoomAroundPoint(
          current,
          current.scale * scaleRatio,
          fromOffset,
          toOffset,
          stageSize,
          contentSize,
        );
        pinchPrevDist = pinch.dist;
        pinchPrevMid = pinch.mid;
        didDrag = true;
        applyState(activeImg, next, next.scale > SNAP_THRESHOLD);
        return;
      }

      if (pointers.size === 1 && panStartPointer && panStartState) {
        const dx = e.clientX - panStartPointer.x;
        const dy = e.clientY - panStartPointer.y;
        if (!didDrag && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
          didDrag = true;
        }
        if (didDrag) {
          const { stageSize, contentSize } = measureMetrics(activeImg, activeStage, getState(activeImg));
          const next = clampZoomState(
            {
              scale: panStartState.scale,
              tx: panStartState.tx + dx,
              ty: panStartState.ty + dy,
            },
            stageSize,
            contentSize,
          );
          applyState(activeImg, next, true);
        }
      }
    },
    { signal },
  );

  const finishPointer = (e: PointerEvent) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    try {
      (e.target as Element).releasePointerCapture?.(e.pointerId);
    } catch {}

    if (didDrag) {
      suppressClickUntil = Date.now() + 300;
    }

    if (pointers.size === 1 && activeImg) {
      // Transition smoothly from 2-finger pinch to 1-finger pan.
      const remaining = Array.from(pointers.values())[0];
      const current = getState(activeImg);
      pinchPrevDist = 0;
      pinchPrevMid = null;
      if (current.scale > SNAP_THRESHOLD) {
        panStartPointer = { ...remaining };
        panStartState = { ...current };
      } else {
        panStartPointer = null;
        panStartState = null;
      }
      return;
    }

    if (pointers.size === 0) {
      // Double-tap to zoom on touch devices in .live-gallery
      if (
        e.type === "pointerup" &&
        e.pointerType === "touch" &&
        !didDrag &&
        activeStage?.classList.contains("live-viewer-frame") &&
        activeImg
      ) {
        const now = Date.now();
        const pt = { x: e.clientX, y: e.clientY };
        if (
          lastTapPoint &&
          now - lastTapTime < 300 &&
          Math.hypot(pt.x - lastTapPoint.x, pt.y - lastTapPoint.y) < 32
        ) {
          toggleZoom(activeImg, pt);
          lastTapTime = 0;
          lastTapPoint = null;
        } else {
          lastTapTime = now;
          lastTapPoint = pt;
        }
      }
      clearGesture();
    }
  };

  root.addEventListener("pointerup", finishPointer, { signal });
  root.addEventListener("pointercancel", finishPointer, { signal });

  // Suppress click immediately after panning/pinching so lightbox doesn't close or toggle zoom.
  root.addEventListener(
    "click",
    (e) => {
      if (Date.now() <= suppressClickUntil && findViewerStage(e.target)) {
        suppressClickUntil = 0;
        e.preventDefault();
        e.stopPropagation();
      }
    },
    { signal, capture: true },
  );

  // Double-click to zoom/reset in .live-gallery (desktop).
  root.addEventListener(
    "dblclick",
    (e) => {
      const stage = findViewerStage(e.target);
      if (!stage || !stage.classList.contains("live-viewer-frame")) return;
      if (isControlTarget(e.target, stage)) return;
      const img = findStageImage(stage);
      if (!img) return;
      e.preventDefault();
      toggleZoom(img, { x: e.clientX, y: e.clientY });
    },
    { signal },
  );

  // Keyboard zoom shortcuts (+, =, -, 0) when an image viewer is open.
  root.addEventListener(
    "keydown",
    (e) => {
      if (e.altKey || e.metaKey) return;
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      ) {
        return;
      }
      if (!["+", "=", "-", "_", "0"].includes(e.key)) return;
      const stage =
        root.querySelector<HTMLElement>(".sm-lightbox-stage") ??
        root.querySelector<HTMLElement>(".live-gallery[open] .live-viewer-frame");
      if (!stage) return;
      const img = findStageImage(stage);
      if (!img) return;
      e.preventDefault();
      if (e.key === "0") {
        reset(img);
        return;
      }
      const current = getState(img);
      const { stageSize, contentSize } = measureMetrics(img, stage, current);
      const factor = e.key === "+" || e.key === "=" ? 1.35 : 1 / 1.35;
      const next = zoomAroundPoint(
        current,
        current.scale * factor,
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        stageSize,
        contentSize,
      );
      applyState(img, next, false);
    },
    { signal },
  );

  return {
    getScale: (img) => getState(img).scale,
    reset,
    toggleZoom,
  };
}
