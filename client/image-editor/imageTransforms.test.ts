import { Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultImageAdjustments,
  planImageTransform,
  readImageDimensions,
  transformImageFile,
} from './imageTransforms';

describe('planImageTransform', () => {
  it('center-crops a landscape image to a square', () => {
    expect(planImageTransform(1200, 800, 0, 'square')).toEqual({
      sourceX: 200,
      sourceY: 0,
      sourceWidth: 800,
      sourceHeight: 800,
      outputWidth: 800,
      outputHeight: 800,
    });
  });

  it('allows selecting an off-center detail without stretching it', () => {
    expect(
      planImageTransform(1200, 800, 0, 'square', {
        ...defaultImageAdjustments,
        zoom: 2,
        positionX: 1,
        positionY: 0,
      }),
    ).toEqual({
      sourceX: 800,
      sourceY: 0,
      sourceWidth: 400,
      sourceHeight: 400,
      outputWidth: 400,
      outputHeight: 400,
    });
  });

  it('keeps portrait crops inside a rotated image', () => {
    const plan = planImageTransform(1200, 800, 90, '9:16', {
      ...defaultImageAdjustments,
      positionX: 0,
      positionY: 1,
    });
    expect(plan.outputWidth / plan.outputHeight).toBeCloseTo(9 / 16, 2);
    expect(plan.sourceY + plan.sourceHeight).toBe(800);
    expect(plan.sourceX).toBe(0);
  });

  it('uses the final orientation when cropping a rotated image', () => {
    expect(planImageTransform(1200, 800, 90, '16:9')).toEqual({
      sourceX: 375,
      sourceY: 0,
      sourceWidth: 450,
      sourceHeight: 800,
      outputWidth: 800,
      outputHeight: 450,
    });
  });

  it('swaps the output dimensions for an uncropped quarter turn', () => {
    expect(planImageTransform(640, 480, 270, 'original')).toMatchObject({
      sourceWidth: 640,
      sourceHeight: 480,
      outputWidth: 480,
      outputHeight: 640,
    });
  });
});

describe('image transform ownership', () => {
  afterEach(() => vi.unstubAllGlobals());

  const installBitmap = () => {
    const bitmap = { width: 640, height: 480, close: vi.fn() };
    const createImageBitmap = vi.fn(async () => bitmap);
    vi.stubGlobal('window', { createImageBitmap });
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    return { bitmap, createImageBitmap };
  };

  it('defers decoding until execution and releases the bitmap after reading metadata', async () => {
    const { bitmap, createImageBitmap } = installBitmap();
    const dimensions = readImageDimensions(new File(['image'], 'photo.png'));
    expect(createImageBitmap).not.toHaveBeenCalled();
    await expect(Effect.runPromise(dimensions)).resolves.toEqual({ width: 640, height: 480 });
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('releases decoded resources when canceled during native canvas encoding', async () => {
    const { bitmap } = installBitmap();
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: vi.fn(), scale: vi.fn(), translate: vi.fn() }),
      toBlob: vi.fn(),
    };
    vi.stubGlobal('document', { createElement: () => canvas });
    const fiber = Effect.runFork(
      transformImageFile(new File(['image'], 'photo.png'), 0, 'original'),
    );
    await vi.waitFor(() => expect(canvas.toBlob).toHaveBeenCalledOnce());
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('releases a bitmap that finishes decoding after cancellation', async () => {
    const bitmap = { width: 640, height: 480, close: vi.fn() };
    let finish!: (value: typeof bitmap) => void;
    const createImageBitmap = vi.fn(
      () =>
        new Promise<typeof bitmap>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal('window', { createImageBitmap });
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    const fiber = Effect.runFork(readImageDimensions(new File(['image'], 'photo.png')));
    await vi.waitFor(() => expect(createImageBitmap).toHaveBeenCalledOnce());
    const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
    finish(bitmap);
    await interrupted;
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('revokes the fallback object URL when canceled during image decoding', async () => {
    const decode = vi.fn(() => new Promise<void>(() => {}));
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('window', {});
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = decode;
      },
    );
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:image', revokeObjectURL });
    const fiber = Effect.runFork(readImageDimensions(new File(['image'], 'photo.png')));
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:image');
  });

  it('plans freeform cropRect accurately across rotation and horizontal flip', async () => {
    const {
      computeCropRectForAspect,
      defaultImageAdjustments,
      planImageTransform,
      resizeCropRect,
    } = await import('./imageTransforms');

    // Top-left quarter of a 90°-rotated 1000×500 landscape -> 500×1000 portrait -> 250×500 output
    const plan = planImageTransform(1000, 500, 90, 'free', {
      ...defaultImageAdjustments,
      cropRect: { x: 0, y: 0, width: 0.5, height: 0.5 },
    });
    expect(plan).toEqual({
      sourceX: 0,
      sourceY: 250,
      sourceWidth: 500,
      sourceHeight: 250,
      outputWidth: 250,
      outputHeight: 500,
    });

    // Aspect ratio preset centered crop on 1600×800 -> square = 0.5 width centered at x=0.25
    const sq = computeCropRectForAspect(1600, 800, 0, 'square');
    expect(sq.x).toBeCloseTo(0.25, 5);
    expect(sq.width).toBeCloseTo(0.5, 5);
    expect(sq.height).toBeCloseTo(1, 5);

    // Resizing southeast handle in free mode clamps inside [0, 1]
    const resized = resizeCropRect({ x: 0.1, y: 0.1, width: 0.4, height: 0.4 }, 'se', 0.2, 0.15);
    expect(resized.width).toBeCloseTo(0.6, 5);
    expect(resized.height).toBeCloseTo(0.55, 5);
  });
});
