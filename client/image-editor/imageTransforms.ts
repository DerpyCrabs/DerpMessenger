import { Effect } from 'effect';
import { renderImageStrokes, type ImageStroke } from './imageDrawing';

export type CropAspect = 'free' | 'original' | 'square' | '4:3' | '16:9' | '3:4' | '9:16';
export type ImageRotation = 0 | 90 | 180 | 270;

export interface CropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type CropHandle = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export interface ImageAdjustments {
  zoom: number;
  positionX: number;
  positionY: number;
  flip: boolean;
  brightness: number;
  contrast: number;
  saturation: number;
  cropRect?: CropRect;
}
export const defaultImageAdjustments: ImageAdjustments = {
  zoom: 1,
  positionX: 0.5,
  positionY: 0.5,
  flip: false,
  brightness: 100,
  contrast: 100,
  saturation: 100,
};

export interface ImageTransformPlan {
  sourceX: number;
  sourceY: number;
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
}

const cropRatios: Record<Exclude<CropAspect, 'free' | 'original'>, number> = {
  square: 1,
  '4:3': 4 / 3,
  '16:9': 16 / 9,
  '3:4': 3 / 4,
  '9:16': 9 / 16,
};

export const FULL_CROP_RECT: CropRect = { x: 0, y: 0, width: 1, height: 1 };

export function clampCropRect(rect: CropRect, minSize = 0.06): CropRect {
  const width = Math.max(minSize, Math.min(1, Number.isFinite(rect.width) ? rect.width : 1));
  const height = Math.max(minSize, Math.min(1, Number.isFinite(rect.height) ? rect.height : 1));
  const x = Math.max(0, Math.min(1 - width, Number.isFinite(rect.x) ? rect.x : 0));
  const y = Math.max(0, Math.min(1 - height, Number.isFinite(rect.y) ? rect.y : 0));
  return { x, y, width, height };
}

export function aspectRatioForCrop(
  crop: CropAspect,
  rotatedWidth: number,
  rotatedHeight: number,
): number | undefined {
  if (crop === 'free') return undefined;
  if (crop === 'original') return rotatedWidth / rotatedHeight;
  return cropRatios[crop];
}

export function computeCropRectForAspect(
  width: number,
  height: number,
  rotation: ImageRotation,
  crop: CropAspect,
): CropRect {
  if (crop === 'free' || crop === 'original') return FULL_CROP_RECT;
  const quarterTurn = rotation === 90 || rotation === 270;
  const rotW = quarterTurn ? height : width;
  const rotH = quarterTurn ? width : height;
  const targetRatio = cropRatios[crop];
  const currentRatio = rotW / rotH;
  if (currentRatio > targetRatio) {
    const rw = (rotH * targetRatio) / rotW;
    return clampCropRect({ x: (1 - rw) / 2, y: 0, width: rw, height: 1 });
  }
  const rh = rotW / targetRatio / rotH;
  return clampCropRect({ x: 0, y: (1 - rh) / 2, width: 1, height: rh });
}

export function resizeCropRect(
  start: CropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  lockedPixelRatio?: number,
  imagePixelRatio = 1,
  minSize = 0.06,
): CropRect {
  if (handle === 'move') {
    return clampCropRect({
      x: start.x + dx,
      y: start.y + dy,
      width: start.width,
      height: start.height,
    });
  }
  let left = start.x;
  let right = start.x + start.width;
  let top = start.y;
  let bottom = start.y + start.height;

  const moveL = handle.includes('w');
  const moveR = handle.includes('e');
  const moveT = handle.includes('n');
  const moveB = handle.includes('s');

  if (moveL) left = Math.max(0, Math.min(right - minSize, left + dx));
  if (moveR) right = Math.min(1, Math.max(left + minSize, right + dx));
  if (moveT) top = Math.max(0, Math.min(bottom - minSize, top + dy));
  if (moveB) bottom = Math.min(1, Math.max(top + minSize, bottom + dy));

  let w = right - left;
  let h = bottom - top;

  if (lockedPixelRatio && lockedPixelRatio > 0 && imagePixelRatio > 0) {
    // w / h in normalized coords must equal lockedPixelRatio / imagePixelRatio
    const normRatio = lockedPixelRatio / imagePixelRatio;
    const horizontalLead =
      handle === 'e' || handle === 'w' || (moveL || moveR ? Math.abs(dx) >= Math.abs(dy) : false);
    if (horizontalLead) {
      h = w / normRatio;
      if (moveT && !moveB) top = bottom - h;
      else if (moveB && !moveT) bottom = top + h;
      else {
        const cy = (top + bottom) / 2;
        top = cy - h / 2;
        bottom = cy + h / 2;
      }
    } else {
      w = h * normRatio;
      if (moveL && !moveR) left = right - w;
      else if (moveR && !moveL) right = left + w;
      else {
        const cx = (left + right) / 2;
        left = cx - w / 2;
        right = cx + w / 2;
      }
    }
    // Clamp inside [0, 1] while maintaining locked ratio
    if (left < 0) {
      const shift = -left;
      left = 0;
      if (!moveR) {
        w = Math.max(minSize, right);
        h = w / normRatio;
        if (moveT) top = bottom - h;
        else bottom = top + h;
      } else {
        right = Math.min(1, right + shift);
      }
    }
    if (right > 1) {
      right = 1;
      w = right - left;
      h = w / normRatio;
      if (moveT) top = bottom - h;
      else bottom = top + h;
    }
    if (top < 0) {
      top = 0;
      h = bottom - top;
      w = h * normRatio;
      if (moveL) left = right - w;
      else right = left + w;
    }
    if (bottom > 1) {
      bottom = 1;
      h = bottom - top;
      w = h * normRatio;
      if (moveL) left = right - w;
      else right = left + w;
    }
    if (left < 0 || right > 1 || top < 0 || bottom > 1 || w < minSize || h < minSize) {
      return start;
    }
  }

  return clampCropRect({ x: left, y: top, width: w, height: h }, minSize);
}

export function planImageTransform(
  width: number,
  height: number,
  rotation: ImageRotation,
  crop: CropAspect,
  adjustments: ImageAdjustments = defaultImageAdjustments,
): ImageTransformPlan {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    throw new Error('The image has invalid dimensions.');
  const quarterTurn = rotation === 90 || rotation === 270;
  if (adjustments.cropRect) {
    const r = clampCropRect(adjustments.cropRect);
    const fx = adjustments.flip ? 1 - r.x - r.width : r.x;
    const fy = r.y;
    const fw = r.width;
    const fh = r.height;
    let sx = fx,
      sy = fy,
      sw = fw,
      sh = fh;
    if (rotation === 90) {
      sx = fy;
      sy = 1 - fx - fw;
      sw = fh;
      sh = fw;
    } else if (rotation === 180) {
      sx = 1 - fx - fw;
      sy = 1 - fy - fh;
      sw = fw;
      sh = fh;
    } else if (rotation === 270) {
      sx = 1 - fy - fh;
      sy = fx;
      sw = fh;
      sh = fw;
    }
    const sourceX = sx * width;
    const sourceY = sy * height;
    const sourceWidth = Math.max(1, sw * width);
    const sourceHeight = Math.max(1, sh * height);
    return {
      sourceX,
      sourceY,
      sourceWidth,
      sourceHeight,
      outputWidth: Math.max(1, Math.round(quarterTurn ? sourceHeight : sourceWidth)),
      outputHeight: Math.max(1, Math.round(quarterTurn ? sourceWidth : sourceHeight)),
    };
  }
  let sourceWidth = width;
  let sourceHeight = height;
  if (crop !== 'original' && crop !== 'free') {
    const outputRatio = cropRatios[crop];
    const sourceRatio = quarterTurn ? 1 / outputRatio : outputRatio;
    if (width / height > sourceRatio) sourceWidth = height * sourceRatio;
    else sourceHeight = width / sourceRatio;
  }
  const zoom = Math.min(4, Math.max(1, adjustments.zoom));
  sourceWidth /= zoom;
  sourceHeight /= zoom;
  return {
    sourceX: (width - sourceWidth) * Math.max(0, Math.min(1, adjustments.positionX)),
    sourceY: (height - sourceHeight) * Math.max(0, Math.min(1, adjustments.positionY)),
    sourceWidth,
    sourceHeight,
    outputWidth: Math.max(1, Math.round(quarterTurn ? sourceHeight : sourceWidth)),
    outputHeight: Math.max(1, Math.round(quarterTurn ? sourceWidth : sourceHeight)),
  };
}

const decodeImage = (file: File) =>
  Effect.gen(function* () {
    if (yield* Effect.try({ try: () => 'createImageBitmap' in window, catch: (error) => error })) {
      const resource = yield* Effect.acquireRelease(
        Effect.sync(() => ({ closed: false, bitmap: undefined as ImageBitmap | undefined })),
        (value) =>
          Effect.sync(() => {
            value.closed = true;
            value.bitmap?.close();
          }),
      );
      const bitmap = yield* Effect.tryPromise({
        try: () =>
          createImageBitmap(file).then((value) => {
            if (resource.closed) value.close();
            else resource.bitmap = value;
            return value;
          }),
        catch: (error) => error,
      });
      return { source: bitmap, width: bitmap.width, height: bitmap.height };
    }
    const url = yield* Effect.acquireRelease(
      Effect.try({ try: () => URL.createObjectURL(file), catch: (error) => error }),
      (value) => Effect.sync(() => URL.revokeObjectURL(value)),
    );
    const image = yield* Effect.try({
      try: () => {
        const value = new Image();
        value.src = url;
        return value;
      },
      catch: (error) => error,
    });
    yield* Effect.tryPromise({ try: () => image.decode(), catch: (error) => error });
    return { source: image, width: image.naturalWidth, height: image.naturalHeight };
  });

function outputMimeType(file: File) {
  return ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ? file.type : 'image/png';
}

export const readImageDimensions = (file: File) =>
  Effect.scoped(decodeImage(file).pipe(Effect.map(({ width, height }) => ({ width, height }))));

function outputName(file: File, mimeType: string) {
  const extension = mimeType === 'image/jpeg' ? 'jpg' : (mimeType.split('/')[1] ?? 'png');
  return file.name.replace(/(?:\.[^.]+)?$/, `.${extension}`);
}

export function renderImageTransform(
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  width: number,
  height: number,
  rotation: ImageRotation,
  crop: CropAspect,
  adjustments: ImageAdjustments = defaultImageAdjustments,
  maxSize = Infinity,
  strokes: readonly ImageStroke[] = [],
) {
  const plan = planImageTransform(width, height, rotation, crop, adjustments);
  const scale = Math.min(1, maxSize / Math.max(plan.outputWidth, plan.outputHeight));
  canvas.width = Math.max(1, Math.round(plan.outputWidth * scale));
  canvas.height = Math.max(1, Math.round(plan.outputHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Image editing is unavailable in this browser.');
  context.filter = `brightness(${adjustments.brightness}%) contrast(${adjustments.contrast}%) saturate(${adjustments.saturation}%)`;
  context.scale(canvas.width / plan.outputWidth, canvas.height / plan.outputHeight);
  if (adjustments.flip) {
    context.translate(plan.outputWidth, 0);
    context.scale(-1, 1);
  }
  if (rotation === 90) {
    context.translate(plan.outputWidth, 0);
    context.rotate(Math.PI / 2);
  } else if (rotation === 180) {
    context.translate(plan.outputWidth, plan.outputHeight);
    context.rotate(Math.PI);
  } else if (rotation === 270) {
    context.translate(0, plan.outputHeight);
    context.rotate(-Math.PI / 2);
  }
  const quarterTurn = rotation === 90 || rotation === 270;
  context.drawImage(
    source,
    plan.sourceX,
    plan.sourceY,
    plan.sourceWidth,
    plan.sourceHeight,
    0,
    0,
    quarterTurn ? plan.outputHeight : plan.outputWidth,
    quarterTurn ? plan.outputWidth : plan.outputHeight,
  );
  context.filter = 'none';
  context.scale(
    (quarterTurn ? plan.outputHeight : plan.outputWidth) / plan.sourceWidth,
    (quarterTurn ? plan.outputWidth : plan.outputHeight) / plan.sourceHeight,
  );
  context.translate(-plan.sourceX, -plan.sourceY);
  renderImageStrokes(context, strokes, width, height);
}

export function transformImageFile(
  file: File,
  rotation: ImageRotation,
  crop: CropAspect,
  adjustments: ImageAdjustments = defaultImageAdjustments,
  strokes: readonly ImageStroke[] = [],
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const decoded = yield* decodeImage(file);
      const canvas = yield* Effect.try({
        try: () => {
          const canvas = document.createElement('canvas');
          renderImageTransform(
            canvas,
            decoded.source,
            decoded.width,
            decoded.height,
            rotation,
            crop,
            adjustments,
            Infinity,
            strokes,
          );
          return canvas;
        },
        catch: (error) => error,
      });
      const mimeType = outputMimeType(file);
      const blob = yield* Effect.callback<Blob, unknown>((resume) => {
        try {
          canvas.toBlob(
            (value) =>
              resume(
                value
                  ? Effect.succeed(value)
                  : Effect.fail(new Error('The edited image was empty.')),
              ),
            mimeType,
            0.92,
          );
        } catch (error) {
          resume(Effect.fail(error));
        }
      });
      return new File([blob], outputName(file, mimeType), {
        type: mimeType,
        lastModified: Date.now(),
      });
    }),
  );
}
