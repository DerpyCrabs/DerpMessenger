import { imagePointFromPreview, type ImageStroke } from './imageDrawing';
import {
  aspectRatioForCrop,
  clampCropRect,
  FULL_CROP_RECT,
  planImageTransform,
  renderImageTransform,
  resizeCropRect,
  type CropAspect,
  type CropHandle,
  type CropRect,
  type ImageAdjustments,
  type ImageRotation,
} from './imageTransforms';

export interface PreviewInput {
  file: File;
  rotation: ImageRotation;
  crop: CropAspect;
  adjustments: ImageAdjustments;
  cropping?: boolean;
  drawing?: { color: string; width: number } | undefined;
  strokes?: readonly ImageStroke[];
  stroke?: (stroke: ImageStroke) => void;
  move: (positionX: number, positionY: number) => void;
  cropChange?: (rect: CropRect) => void;
  dimensions?: (size: { naturalWidth: number; naturalHeight: number }) => void;
  error: (message: string) => void;
  gesture?: (begin: boolean) => void;
}

const HANDLE_CURSORS: Record<CropHandle, string> = {
  move: 'move',
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
};

function hitTestCropHandle(
  px: number,
  py: number,
  rect: CropRect,
  width: number,
  height: number,
): CropHandle | null {
  const x0 = rect.x * width;
  const y0 = rect.y * height;
  const x1 = (rect.x + rect.width) * width;
  const y1 = (rect.y + rect.height) * height;
  const tol = 14;
  const nearL = Math.abs(px - x0) <= tol;
  const nearR = Math.abs(px - x1) <= tol;
  const nearT = Math.abs(py - y0) <= tol;
  const nearB = Math.abs(py - y1) <= tol;
  const inX = px >= x0 - tol && px <= x1 + tol;
  const inY = py >= y0 - tol && py <= y1 + tol;
  if (nearL && nearT) return 'nw';
  if (nearR && nearT) return 'ne';
  if (nearR && nearB) return 'se';
  if (nearL && nearB) return 'sw';
  if (nearT && inX) return 'n';
  if (nearB && inX) return 's';
  if (nearL && inY) return 'w';
  if (nearR && inY) return 'e';
  if (px > x0 && px < x1 && py > y0 && py < y1) return 'move';
  return null;
}

function drawCropOverlay(ctx: CanvasRenderingContext2D, width: number, height: number, rect: CropRect) {
  const x = Math.round(rect.x * width);
  const y = Math.round(rect.y * height);
  const w = Math.max(2, Math.round(rect.width * width));
  const h = Math.max(2, Math.round(rect.height * height));

  ctx.save();
  // Darkened scrim outside crop rectangle
  ctx.fillStyle = 'rgba(8, 10, 15, 0.58)';
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.rect(x, y, w, h);
  ctx.fill('evenodd');

  // Rule-of-thirds grid inside crop box
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
  ctx.lineWidth = Math.max(1, width / 900);
  ctx.beginPath();
  ctx.moveTo(x + w / 3, y);
  ctx.lineTo(x + w / 3, y + h);
  ctx.moveTo(x + (2 * w) / 3, y);
  ctx.lineTo(x + (2 * w) / 3, y + h);
  ctx.moveTo(x, y + h / 3);
  ctx.lineTo(x + w, y + h / 3);
  ctx.moveTo(x, y + (2 * h) / 3);
  ctx.lineTo(x + w, y + (2 * h) / 3);
  ctx.stroke();

  // Crisp outer border
  const border = Math.max(1.5, width / 650);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.lineWidth = border;
  ctx.strokeRect(x + border / 2, y + border / 2, Math.max(1, w - border), Math.max(1, h - border));

  // Corner L-brackets & edge mid-bars
  const arm = Math.max(14, Math.min(28, Math.min(w, h) * 0.22));
  const thick = Math.max(3, width / 260);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = thick;
  ctx.lineCap = 'round';
  ctx.beginPath();
  // Top-left
  ctx.moveTo(x, y + arm);
  ctx.lineTo(x, y);
  ctx.lineTo(x + arm, y);
  // Top-right
  ctx.moveTo(x + w - arm, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + arm);
  // Bottom-right
  ctx.moveTo(x + w, y + h - arm);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w - arm, y + h);
  // Bottom-left
  ctx.moveTo(x + arm, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + h - arm);
  // Edge center bars
  const bar = Math.max(12, Math.min(24, Math.min(w, h) * 0.16));
  ctx.moveTo(x + w / 2 - bar / 2, y);
  ctx.lineTo(x + w / 2 + bar / 2, y);
  ctx.moveTo(x + w / 2 - bar / 2, y + h);
  ctx.lineTo(x + w / 2 + bar / 2, y + h);
  ctx.moveTo(x, y + h / 2 - bar / 2);
  ctx.lineTo(x, y + h / 2 + bar / 2);
  ctx.moveTo(x + w, y + h / 2 - bar / 2);
  ctx.lineTo(x + w, y + h / 2 + bar / 2);
  ctx.stroke();
  ctx.restore();
}

export function acquirePreview(canvas: HTMLCanvasElement, input: () => PreviewInput) {
  const image = new Image();
  const url = URL.createObjectURL(input().file);
  let painting: { id: number; stroke: ImageStroke } | undefined;
  let ready = false;
  let disposed = false;
  let cropDrag:
    | {
        id: number;
        handle: CropHandle;
        startX: number;
        startY: number;
        startRect: CropRect;
      }
    | undefined;
  let panDrag:
    | { id: number; x: number; y: number; positionX: number; positionY: number }
    | undefined;

  const activeCropRect = (value: PreviewInput): CropRect =>
    value.adjustments.cropRect ? clampCropRect(value.adjustments.cropRect) : FULL_CROP_RECT;

  const draw = () => {
    if (!ready || disposed) return;
    const value = input();
    try {
      if (value.cropping) {
        // Show full rotated/flipped image with interactive crop frame overlay
        renderImageTransform(
          canvas,
          image,
          image.naturalWidth,
          image.naturalHeight,
          value.rotation,
          'original',
          { ...value.adjustments, zoom: 1, positionX: 0.5, positionY: 0.5, cropRect: undefined },
          1600,
          [...(value.strokes ?? []), ...(painting ? [painting.stroke] : [])],
        );
        const ctx = canvas.getContext('2d');
        if (ctx) {
          drawCropOverlay(ctx, canvas.width, canvas.height, activeCropRect(value));
        }
      } else {
        renderImageTransform(
          canvas,
          image,
          image.naturalWidth,
          image.naturalHeight,
          value.rotation,
          value.crop,
          value.adjustments,
          1600,
          [...(value.strokes ?? []), ...(painting ? [painting.stroke] : [])],
        );
      }
    } catch (error) {
      value.error(error instanceof Error ? error.message : 'Could not preview this image.');
    }
  };
  image.onload = () => {
    ready = true;
    input().dimensions?.({ naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight });
    draw();
  };
  image.onerror = () => input().error('Could not load this image.');
  image.src = url;

  const point = (event: PointerEvent) => {
    const value = input();
    const bounds = canvas.getBoundingClientRect();
    return imagePointFromPreview(
      (event.clientX - bounds.left) / bounds.width,
      (event.clientY - bounds.top) / bounds.height,
      image.naturalWidth,
      image.naturalHeight,
      planImageTransform(
        image.naturalWidth,
        image.naturalHeight,
        value.rotation,
        value.crop,
        value.adjustments,
      ),
      value.rotation,
      value.adjustments.flip,
    );
  };

  const updateHoverCursor = (event: PointerEvent) => {
    const value = input();
    if (!ready || value.drawing) {
      canvas.style.cursor = '';
      return;
    }
    if (!value.cropping) {
      canvas.style.cursor = '';
      return;
    }
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const hit = hitTestCropHandle(
      event.clientX - bounds.left,
      event.clientY - bounds.top,
      activeCropRect(value),
      bounds.width,
      bounds.height,
    );
    canvas.style.cursor = hit ? HANDLE_CURSORS[hit] : 'crosshair';
  };

  const down = (event: PointerEvent) => {
    if (!ready || event.button !== 0) return;
    const value = input();
    if (value.drawing) {
      if (painting) return;
      painting = { id: event.pointerId, stroke: { ...value.drawing, points: [point(event)] } };
      canvas.setPointerCapture(event.pointerId);
      canvas.focus();
      event.preventDefault();
      draw();
      return;
    }
    if (value.cropping && value.cropChange) {
      const bounds = canvas.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const px = event.clientX - bounds.left;
      const py = event.clientY - bounds.top;
      const rect = activeCropRect(value);
      const hit = hitTestCropHandle(px, py, rect, bounds.width, bounds.height);
      if (hit) {
        cropDrag = {
          id: event.pointerId,
          handle: hit,
          startX: event.clientX,
          startY: event.clientY,
          startRect: rect,
        };
      } else {
        // Dragging outside starts a new crop box from that anchor
        const nx = Math.max(0, Math.min(0.94, px / bounds.width));
        const ny = Math.max(0, Math.min(0.94, py / bounds.height));
        const seed: CropRect = { x: nx, y: ny, width: 0.06, height: 0.06 };
        value.cropChange(seed);
        cropDrag = {
          id: event.pointerId,
          handle: 'se',
          startX: event.clientX,
          startY: event.clientY,
          startRect: seed,
        };
      }
      value.gesture?.(true);
      canvas.setPointerCapture(event.pointerId);
      canvas.focus();
      event.preventDefault();
      return;
    }
    panDrag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      positionX: value.adjustments.positionX,
      positionY: value.adjustments.positionY,
    };
    value.gesture?.(true);
    canvas.setPointerCapture(event.pointerId);
    canvas.focus();
    event.preventDefault();
  };

  const move = (event: PointerEvent) => {
    if (painting && event.pointerId === painting.id) {
      const samples = event.getCoalescedEvents?.() ?? [];
      painting.stroke = {
        ...painting.stroke,
        points: [...painting.stroke.points, ...(samples.length ? samples : [event]).map(point)],
      };
      draw();
      return;
    }
    if (cropDrag && event.pointerId === cropDrag.id) {
      const value = input();
      const bounds = canvas.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const dx = (event.clientX - cropDrag.startX) / bounds.width;
      const dy = (event.clientY - cropDrag.startY) / bounds.height;
      const quarter = value.rotation === 90 || value.rotation === 270;
      const rotW = quarter ? image.naturalHeight : image.naturalWidth;
      const rotH = quarter ? image.naturalWidth : image.naturalHeight;
      const locked = aspectRatioForCrop(value.crop, rotW, rotH);
      const next = resizeCropRect(
        cropDrag.startRect,
        cropDrag.handle,
        dx,
        dy,
        locked,
        rotW / rotH,
      );
      value.cropChange?.(next);
      return;
    }
    if (!panDrag || event.pointerId !== panDrag.id) {
      updateHoverCursor(event);
      return;
    }
    const value = input();
    const plan = planImageTransform(
      image.naturalWidth,
      image.naturalHeight,
      value.rotation,
      value.crop,
      value.adjustments,
    );
    const bounds = canvas.getBoundingClientRect();
    const quarter = value.rotation === 90 || value.rotation === 270;
    const dx =
      ((event.clientX - panDrag.x) / bounds.width) *
      (quarter ? plan.sourceHeight : plan.sourceWidth) *
      (value.adjustments.flip ? -1 : 1);
    const dy =
      ((event.clientY - panDrag.y) / bounds.height) *
      (quarter ? plan.sourceWidth : plan.sourceHeight);
    const [sx, sy] =
      value.rotation === 90
        ? [dy, -dx]
        : value.rotation === 180
          ? [-dx, -dy]
          : value.rotation === 270
            ? [-dy, dx]
            : [dx, dy];
    const rangeX = image.naturalWidth - plan.sourceWidth;
    const rangeY = image.naturalHeight - plan.sourceHeight;
    value.move(
      rangeX > 0 ? Math.max(0, Math.min(1, panDrag.positionX - sx / rangeX)) : 0.5,
      rangeY > 0 ? Math.max(0, Math.min(1, panDrag.positionY - sy / rangeY)) : 0.5,
    );
  };

  const up = (event: PointerEvent) => {
    if (painting && event.pointerId === painting.id) {
      const stroke = painting.stroke;
      painting = undefined;
      if (event.type !== 'pointercancel') input().stroke?.(stroke);
      draw();
    }
    if (cropDrag && event.pointerId === cropDrag.id) {
      input().gesture?.(false);
      cropDrag = undefined;
    }
    if (panDrag && event.pointerId === panDrag.id) {
      input().gesture?.(false);
      panDrag = undefined;
    }
  };

  const key = (event: KeyboardEvent) => {
    const value = input();
    if (value.drawing) return;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.05 : 0.015;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    if (value.cropping && value.cropChange) {
      value.cropChange(resizeCropRect(activeCropRect(value), 'move', dx, dy));
      return;
    }
    const adjDx = value.adjustments.flip ? -dx : dx;
    const [sx, sy] =
      value.rotation === 90
        ? [dy, -adjDx]
        : value.rotation === 180
          ? [-adjDx, -dy]
          : value.rotation === 270
            ? [-dy, adjDx]
            : [adjDx, dy];
    value.move(
      Math.max(0, Math.min(1, value.adjustments.positionX + sx)),
      Math.max(0, Math.min(1, value.adjustments.positionY + sy)),
    );
  };

  canvas.addEventListener('pointerdown', down);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('lostpointercapture', up);
  canvas.addEventListener('keydown', key);
  return {
    update: draw,
    dispose() {
      disposed = true;
      canvas.style.cursor = '';
      image.onload = null;
      image.onerror = null;
      URL.revokeObjectURL(url);
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      canvas.removeEventListener('lostpointercapture', up);
      canvas.removeEventListener('keydown', key);
    },
  };
}
