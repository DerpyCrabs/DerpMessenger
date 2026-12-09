import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TOGGLE_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  attachImageZoom,
  clampZoomState,
  containedImageSize,
  wheelZoomFactor,
  zoomAroundPoint,
} from "./image-zoom";

describe("image-zoom math", () => {
  it("computes contained image dimensions for portrait, landscape, and unknown natural sizes", () => {
    // Portrait photo (500x1000) in 1000x800 box -> fits height 800, width 400
    expect(
      containedImageSize({ width: 1000, height: 800 }, { width: 500, height: 1000 }),
    ).toEqual({ width: 400, height: 800 });

    // Landscape photo (2000x1000) in 1000x800 box -> fits width 1000, height 500
    expect(
      containedImageSize({ width: 1000, height: 800 }, { width: 2000, height: 1000 }),
    ).toEqual({ width: 1000, height: 500 });

    // Unknown natural size falls back to box size
    expect(
      containedImageSize({ width: 1000, height: 800 }, { width: 0, height: 0 }),
    ).toEqual({ width: 1000, height: 800 });
  });

  it("clamps pan bounds to actual rendered image content and snaps near 1x to reset", () => {
    const stage = { width: 1000, height: 800 };
    const content = { width: 400, height: 800 }; // portrait

    // Near 1x snaps cleanly to scale=1, tx=0, ty=0
    expect(clampZoomState({ scale: 1.005, tx: 50, ty: -40 }, stage, content)).toEqual({
      scale: MIN_ZOOM,
      tx: 0,
      ty: 0,
    });

    // At 2x, content is 800x1600 -> still fits horizontally (maxTx=0), vertical maxTy=400
    expect(clampZoomState({ scale: 2, tx: 120, ty: 999 }, stage, content)).toEqual({
      scale: 2,
      tx: 0,
      ty: 400,
    });

    // At 3x, content is 1200x2400 -> maxTx=100, maxTy=800
    expect(clampZoomState({ scale: 3, tx: -250, ty: -900 }, stage, content)).toEqual({
      scale: 3,
      tx: -100,
      ty: -800,
    });

    // Clamps scale to MAX_ZOOM
    expect(clampZoomState({ scale: 99, tx: 0, ty: 0 }, stage, content).scale).toBe(MAX_ZOOM);
  });

  it("keeps the focal point stationary when zooming in and out", () => {
    const stage = { width: 1000, height: 800 };
    const content = { width: 1000, height: 800 };
    const cursor = { x: 150, y: -100 };

    const zoomedIn = zoomAroundPoint(
      { scale: 1, tx: 0, ty: 0 },
      2,
      cursor,
      cursor,
      stage,
      content,
    );
    expect(zoomedIn).toEqual({ scale: 2, tx: -150, ty: 100 });

    const zoomedOut = zoomAroundPoint(zoomedIn, 1, cursor, cursor, stage, content);
    expect(zoomedOut).toEqual({ scale: 1, tx: 0, ty: 0 });
  });

  it("translates focal point when pinch midpoint moves", () => {
    const stage = { width: 800, height: 600 };
    const content = { width: 800, height: 600 };
    const next = zoomAroundPoint(
      { scale: 1, tx: 0, ty: 0 },
      2,
      { x: 50, y: 20 },
      { x: 80, y: 10 },
      stage,
      content,
    );
    // tx = 80 - (50 - 0) * 2 = -20; ty = 10 - (20 - 0) * 2 = -30
    expect(next).toEqual({ scale: 2, tx: -20, ty: -30 });
  });

  it("produces smooth zoom factors for wheel and trackpad pinch", () => {
    expect(wheelZoomFactor(-100, 0, false)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100, 0, false)).toBeLessThan(1);
    // Trackpad pinch (ctrlKey=true) is more sensitive for the same delta
    expect(wheelZoomFactor(-50, 0, true)).toBeGreaterThan(wheelZoomFactor(-50, 0, false));
    // Line mode scales up
    expect(wheelZoomFactor(-3, 1, false)).toBeGreaterThan(wheelZoomFactor(-3, 0, false));
  });
});

class FakeElement {
  readonly tagName: string;
  readonly classSet: Set<string>;
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  style: Record<string, string> = {};
  dataset: Record<string, string | undefined> = {};
  isContentEditable = false;
  private captureListeners = new Map<string, Set<(e: any) => void>>();
  private bubbleListeners = new Map<string, Set<(e: any) => void>>();
  private rectFn: () => DOMRect = () =>
    ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

  constructor(tag: string, classes: string[] = []) {
    this.tagName = tag.toUpperCase();
    this.classSet = new Set(classes);
  }

  get classList() {
    return {
      contains: (c: string) => this.classSet.has(c),
    };
  }

  append(...nodes: FakeElement[]) {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
    return this;
  }

  contains(other: FakeElement | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matchesSelector(sel: string): boolean {
    return sel
      .split(",")
      .map((s) => s.trim())
      .some((part) => {
        if (part.startsWith(".")) {
          return this.classSet.has(part.slice(1));
        }
        return this.tagName.toLowerCase() === part.toLowerCase();
      });
  }

  closest(sel: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matchesSelector(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(sel: string): FakeElement | null {
    if (sel === ":scope > img") {
      return this.children.find((c) => c.tagName === "IMG") ?? null;
    }
    if (sel === ".sm-lightbox-canvas > img.sm-lightbox-media") {
      const canvas = this.children.find((c) => c.classSet.has("sm-lightbox-canvas"));
      return canvas?.children.find((c) => c.tagName === "IMG" && c.classSet.has("sm-lightbox-media")) ?? null;
    }
    if (sel === ".sm-lightbox-stage" || sel === ".live-gallery[open] .live-viewer-frame") {
      const targetClass = sel === ".sm-lightbox-stage" ? "sm-lightbox-stage" : "live-viewer-frame";
      const stack: FakeElement[] = [...this.children];
      while (stack.length) {
        const cur = stack.shift()!;
        if (cur.classSet.has(targetClass)) return cur;
        stack.push(...cur.children);
      }
    }
    return null;
  }

  setRect(fn: () => DOMRect) {
    this.rectFn = fn;
  }

  getBoundingClientRect(): DOMRect {
    return this.rectFn();
  }

  addEventListener(
    type: string,
    fn: (e: any) => void,
    opts?: boolean | AddEventListenerOptions,
  ) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const map = capture ? this.captureListeners : this.bubbleListeners;
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  }

  dispatchEvent(ev: FakeEvent): boolean {
    ev.target = this;
    const path: FakeElement[] = [];
    let cur: FakeElement | null = this;
    while (cur) {
      path.push(cur);
      cur = cur.parentElement;
    }
    // Capture phase (root -> target)
    for (let i = path.length - 1; i >= 0; i--) {
      if (ev.stopped) break;
      const listeners = path[i].captureListeners.get(ev.type);
      if (listeners) {
        for (const fn of listeners) fn(ev);
      }
    }
    // Bubble phase (target -> root)
    for (let i = 0; i < path.length; i++) {
      if (ev.stopped) break;
      const listeners = path[i].bubbleListeners.get(ev.type);
      if (listeners) {
        for (const fn of listeners) fn(ev);
      }
    }
    return !ev.defaultPrevented;
  }
}

class FakeImageElement extends FakeElement {
  src: string;
  currentSrc: string;
  naturalWidth: number;
  naturalHeight: number;
  constructor(src: string, classes: string[] = [], natural = { width: 1000, height: 800 }) {
    super("img", classes);
    this.src = src;
    this.currentSrc = src;
    this.naturalWidth = natural.width;
    this.naturalHeight = natural.height;
  }
}

class FakeInputElement extends FakeElement {}

class FakeEvent {
  readonly type: string;
  target: FakeElement | null = null;
  defaultPrevented = false;
  stopped = false;
  [key: string]: unknown;

  constructor(type: string, props: Record<string, unknown> = {}) {
    this.type = type;
    Object.assign(this, props);
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {
    this.stopped = true;
  }
}

describe("attachImageZoom DOM interactions", () => {
  const savedGlobals: Record<string, unknown> = {};

  function installFakeDomGlobals() {
    const map: Record<string, unknown> = {
      Element: FakeElement,
      HTMLElement: FakeElement,
      HTMLImageElement: FakeImageElement,
      HTMLInputElement: FakeInputElement,
      HTMLTextAreaElement: FakeInputElement,
      HTMLSelectElement: FakeInputElement,
    };
    for (const [k, v] of Object.entries(map)) {
      if (!(k in savedGlobals)) savedGlobals[k] = (globalThis as any)[k];
      (globalThis as any)[k] = v;
    }
  }

  afterEach(() => {
    for (const [k, v] of Object.entries(savedGlobals)) {
      (globalThis as any)[k] = v;
      delete savedGlobals[k];
    }
  });

  function parseTransform(img: FakeImageElement): { scale: number; tx: number; ty: number } {
    const t = img.style.transform || "";
    const m = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/.exec(t);
    if (!m) return { scale: 1, tx: 0, ty: 0 };
    return { tx: Number(m[1]), ty: Number(m[2]), scale: Number(m[3]) };
  }

  function makeRect(left: number, top: number, width: number, height: number): DOMRect {
    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  }

  function bindRects(img: FakeImageElement, clip: FakeElement, width: number, height: number) {
    clip.setRect(() => makeRect(0, 0, width, height));
    img.setRect(() => {
      const { scale, tx, ty } = parseTransform(img);
      const w = width * scale;
      const h = height * scale;
      const cx = width / 2 + tx;
      const cy = height / 2 + ty;
      return makeRect(cx - w / 2, cy - h / 2, w, h);
    });
  }

  it("zooms with mouse wheel toward cursor and resets when zooming back out", () => {
    installFakeDomGlobals();
    const root = new FakeElement("div");
    const dialog = new FakeElement("dialog", ["live-gallery"]);
    const stage = new FakeElement("div", ["live-viewer-frame"]);
    const img = new FakeImageElement("/photo.jpg", [], { width: 1000, height: 800 });
    root.append(dialog.append(stage.append(img)));
    bindRects(img, stage, 1000, 800);

    const changes: number[] = [];
    const controller = attachImageZoom(root as unknown as HTMLElement, {
      onZoomChange: (_el, scale) => changes.push(scale),
    });

    const evIn = new FakeEvent("wheel", {
      deltaY: -200,
      deltaMode: 0,
      ctrlKey: false,
      clientX: 700,
      clientY: 400,
    });
    img.dispatchEvent(evIn);
    expect(evIn.defaultPrevented).toBe(true);
    expect(controller.getScale(img as unknown as HTMLImageElement)).toBeGreaterThan(1.4);
    expect(img.dataset.zoomed).toBe("true");
    // Cursor was right of center (700 vs 500) -> image shifts left (tx < 0)
    expect(parseTransform(img).tx).toBeLessThan(0);

    // Zoom back out past 1x -> snaps cleanly to 1x
    img.dispatchEvent(
      new FakeEvent("wheel", {
        deltaY: 500,
        deltaMode: 0,
        ctrlKey: false,
        clientX: 700,
        clientY: 400,
      }),
    );
    expect(controller.getScale(img as unknown as HTMLImageElement)).toBe(1);
    expect(img.style.transform).toBe("");
    expect(img.dataset.zoomed).toBeUndefined();
    expect(changes.length).toBeGreaterThanOrEqual(2);
  });

  it("supports two-finger pinch-to-zoom and single-finger pan after pinch", () => {
    installFakeDomGlobals();
    const root = new FakeElement("div");
    const dialog = new FakeElement("dialog", ["live-gallery"]);
    const stage = new FakeElement("div", ["live-viewer-frame"]);
    const img = new FakeImageElement("/photo.jpg", [], { width: 1000, height: 800 });
    root.append(dialog.append(stage.append(img)));
    bindRects(img, stage, 1000, 800);

    const controller = attachImageZoom(root as unknown as HTMLElement);

    // Place two fingers 100px apart around center (500, 400)
    img.dispatchEvent(new FakeEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 450, clientY: 400 }));
    img.dispatchEvent(new FakeEvent("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 550, clientY: 400 }));

    // Spread fingers to 250px apart -> ~2.5x zoom
    img.dispatchEvent(new FakeEvent("pointermove", { pointerId: 1, pointerType: "touch", clientX: 375, clientY: 400 }));
    img.dispatchEvent(new FakeEvent("pointermove", { pointerId: 2, pointerType: "touch", clientX: 625, clientY: 400 }));

    expect(controller.getScale(img as unknown as HTMLImageElement)).toBeCloseTo(2.5, 1);
    expect(img.dataset.zoomed).toBe("true");

    // Lift second finger, then pan with first finger
    img.dispatchEvent(new FakeEvent("pointerup", { pointerId: 2, pointerType: "touch", clientX: 625, clientY: 400 }));
    const beforePan = parseTransform(img);
    img.dispatchEvent(new FakeEvent("pointermove", { pointerId: 1, pointerType: "touch", clientX: 435, clientY: 440 }));
    const afterPan = parseTransform(img);
    expect(afterPan.tx).toBeGreaterThan(beforePan.tx);
    expect(afterPan.ty).toBeGreaterThan(beforePan.ty);

    img.dispatchEvent(new FakeEvent("pointerup", { pointerId: 1, pointerType: "touch", clientX: 435, clientY: 440 }));
    expect(img.dataset.panning).toBeUndefined();
  });

  it("suppresses click after panning in shared media lightbox so it does not close or toggle", () => {
    installFakeDomGlobals();
    const root = new FakeElement("div");
    const stage = new FakeElement("div", ["sm-lightbox-stage"]);
    const canvas = new FakeElement("div", ["sm-lightbox-canvas"]);
    const img = new FakeImageElement("/photo.jpg", ["sm-lightbox-media"], { width: 800, height: 600 });
    root.append(stage.append(canvas.append(img)));
    bindRects(img, canvas, 800, 600);

    const controller = attachImageZoom(root as unknown as HTMLElement);
    let clicks = 0;
    root.addEventListener("click", () => {
      clicks++;
    });

    // Zoom in via toggleZoom
    expect(controller.toggleZoom(img as unknown as HTMLImageElement)).toBe(DEFAULT_TOGGLE_ZOOM);

    // Drag to pan
    img.dispatchEvent(new FakeEvent("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 400, clientY: 300 }));
    img.dispatchEvent(new FakeEvent("pointermove", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 450, clientY: 320 }));
    img.dispatchEvent(new FakeEvent("pointerup", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 450, clientY: 320 }));

    // Browser fires click right after pointerup; it must be suppressed
    const clickEv = new FakeEvent("click");
    img.dispatchEvent(clickEv);
    expect(clickEv.defaultPrevented).toBe(true);
    expect(clicks).toBe(0);
  });

  it("ignores video elements inside viewer", () => {
    installFakeDomGlobals();
    const root = new FakeElement("div");
    const dialog = new FakeElement("dialog", ["live-gallery"]);
    const stage = new FakeElement("div", ["live-viewer-frame"]);
    const video = new FakeElement("video");
    root.append(dialog.append(stage.append(video)));
    attachImageZoom(root as unknown as HTMLElement);

    const ev = new FakeEvent("wheel", { deltaY: -100, deltaMode: 0, ctrlKey: false });
    video.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});
