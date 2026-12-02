import { icon } from '../ui/controls';
import { Command, Mount, UiSchema } from '@effect/ui';
import { Html } from '@effect/ui/html';
import { Effect, Queue, Schema, Stream } from 'effect';
import { acquirePreview } from './imageEditorPreview';
import type { ImageStroke } from './imageDrawing';
import {
  beginImageEdit,
  changeImageEdit,
  endImageEdit,
  imageEditHistory,
  initialImageEdit,
  redoImageEdit,
  undoImageEdit,
  type ImageEdit,
  type ImageEditHistory,
} from './imageEditHistory';
import {
  computeCropRectForAspect,
  FULL_CROP_RECT,
  planImageTransform,
  transformImageFile,
  type CropRect,
  type ImageRotation,
} from './imageTransforms';

const crops = ['free', 'original', 'square', '4:3', '16:9', '3:4', '9:16'] as const;
const adjustments = ['brightness', 'contrast', 'saturation'] as const;
const Edit = Schema.declare<ImageEdit>(
  (v): v is ImageEdit => !!v && typeof v === 'object' && 'strokes' in v,
);
const History = Schema.declare<ImageEditHistory>(
  (v): v is ImageEditHistory => !!v && typeof v === 'object' && 'present' in v,
);
const Stroke = Schema.declare<ImageStroke>(
  (v): v is ImageStroke => !!v && typeof v === 'object' && 'points' in v,
);
const Rect = Schema.declare<CropRect>(
  (v): v is CropRect => !!v && typeof v === 'object' && 'width' in v && 'height' in v,
);
const Tool = Schema.Literals(['crop', 'draw', 'adjust']),
  Adjustment = Schema.Literals(adjustments),
  Crop = Schema.Literals(crops);
const Msg = UiSchema.TaggedEnum({
  Close: {},
  Apply: {},
  Applied: { file: Schema.File },
  Error: { error: Schema.String },
  Dimensions: { naturalWidth: Schema.Number, naturalHeight: Schema.Number },
  Rotate: {},
  Flip: {},
  Reset: {},
  Undo: {},
  Redo: {},
  Tool: { value: Tool },
  Crop: { value: Crop },
  CropRect: { rect: Rect },
  Adjustment: { value: Adjustment },
  Slider: { value: Schema.Number },
  Gesture: { begin: Schema.Boolean },
  Brush: { width: Schema.Number },
  Color: { value: Schema.String },
  Stroke: { value: Stroke },
  Move: { x: Schema.Number, y: Schema.Number },
});
const Events = UiSchema.TaggedEnum({ Close: {}, Apply: { file: Schema.File } });
const canvas = Mount.makeStream(
  'Render and edit staged image',
  {
    args: { file: Schema.File, edit: Edit, tool: Tool, color: Schema.String, width: Schema.Number },
  },
  (node: HTMLCanvasElement, initial, changes) =>
    Stream.callback<typeof Msg.Type>((queue) =>
      Effect.gen(function* () {
        let current = initial;
        const send = (m: typeof Msg.Type) => {
          Queue.offerUnsafe(queue, m);
        };
        const acquire = () =>
          acquirePreview(node, () => ({
            ...current.edit,
            file: current.file,
            cropping: current.tool === 'crop',
            drawing:
              current.tool === 'draw' ? { color: current.color, width: current.width } : undefined,
            move: (x, y) => send(Msg.Move({ x, y })),
            cropChange: (rect) => send(Msg.CropRect({ rect })),
            dimensions: (size) => send(Msg.Dimensions(size)),
            stroke: (value) => send(Msg.Stroke({ value })),
            error: (error) => send(Msg.Error({ error })),
            gesture: (begin) => send(Msg.Gesture({ begin })),
          }));
        let preview = acquire();
        yield* Effect.addFinalizer(() => Effect.sync(() => preview.dispose()));
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const replace = current.file !== next.file;
            current = next;
            if (replace) {
              preview.dispose();
              preview = acquire();
            } else preview.update();
          }),
        );
      }),
    ),
);
const keyboard = Mount.makeStream(
  'Image editor keyboard shortcuts',
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<typeof Msg.Type>((q) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const handler = (e: KeyboardEvent) => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            const key = e.key.toLowerCase();
            if (key !== 'z' && key !== 'y') return;
            e.preventDefault();
            e.stopPropagation();
            Queue.offerUnsafe(q, key === 'y' || e.shiftKey ? Msg.Redo() : Msg.Undo());
          };
          node.addEventListener('keydown', handler);
          return handler;
        }),
        (handler) => Effect.sync(() => node.removeEventListener('keydown', handler)),
      ),
    ),
);
const apply = Command.make(
  'Apply staged image edits',
  { args: { file: Schema.File, edit: Edit }, mode: 'switch' },
  ({ file, edit }) =>
    transformImageFile(file, edit.rotation, edit.crop, edit.adjustments, edit.strokes).pipe(
      Effect.match({
        onSuccess: (file) => Msg.Applied({ file }),
        onFailure: (error) => Msg.Error({ error: String(error) }),
      }),
    ),
);
export const ImageEditor = Html.component({
  name: 'ImageAttachmentEditor',
  props: Schema.Struct({ file: Schema.File }),
  model: Schema.Struct({
    history: History,
    tool: Tool,
    adjustment: Adjustment,
    color: Schema.String,
    width: Schema.Number,
    naturalWidth: Schema.Number,
    naturalHeight: Schema.Number,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  message: Msg,
  events: Events,
}).make({
  init: () => ({
    history: imageEditHistory({ ...initialImageEdit(), crop: 'free' }),
    tool: 'crop',
    adjustment: 'brightness',
    color: '#ff5252',
    width: 0.012,
    naturalWidth: 0,
    naturalHeight: 0,
    busy: false,
    error: '',
  }),
  update: ($, a) => {
    const m = $.model,
      edit = m.history.present;
    const change = (patch: Partial<ImageEdit>) =>
      $.evolve({ history: changeImageEdit(m.history, { ...edit, ...patch }) });
    if (a._tag === 'Applied') return $.evolve({ busy: false }).emit(Events.Apply({ file: a.file }));
    if (a._tag === 'Error') return $.evolve({ error: a.error, busy: false });
    if (a._tag === 'Dimensions')
      return $.evolve({ naturalWidth: a.naturalWidth, naturalHeight: a.naturalHeight });
    if (a._tag === 'Close') return $.emit(Events.Close());
    if (m.busy) return m;
    switch (a._tag) {
      case 'Apply':
        return $.evolve({ busy: true }).run(apply.make({ file: $.props.file, edit }));
      case 'Tool':
        return $.evolve({ tool: a.value });
      case 'Adjustment':
        return $.evolve({ adjustment: a.value });
      case 'Color':
        return $.evolve({ color: a.value });
      case 'Brush':
        return $.evolve({ width: a.width });
      case 'Stroke':
        return change({ strokes: [...edit.strokes, a.value] });
      case 'Move':
        return change({ adjustments: { ...edit.adjustments, positionX: a.x, positionY: a.y } });
      case 'CropRect':
        return change({ adjustments: { ...edit.adjustments, cropRect: a.rect } });
      case 'Flip': {
        const nextFlip = !edit.adjustments.flip;
        const rect = edit.adjustments.cropRect;
        return change({
          adjustments: {
            ...edit.adjustments,
            flip: nextFlip,
            ...(rect ? { cropRect: { ...rect, x: Math.max(0, 1 - rect.x - rect.width) } } : {}),
          },
        });
      }
      case 'Slider':
        return change({
          adjustments: {
            ...edit.adjustments,
            [m.adjustment]: a.value,
          },
        });
      case 'Rotate': {
        const nextRotation = ((edit.rotation + 90) % 360) as ImageRotation;
        const nextRect =
          m.naturalWidth > 0 && m.naturalHeight > 0 && edit.crop !== 'free' && edit.crop !== 'original'
            ? computeCropRectForAspect(m.naturalWidth, m.naturalHeight, nextRotation, edit.crop)
            : FULL_CROP_RECT;
        return change({
          rotation: nextRotation,
          adjustments: { ...edit.adjustments, cropRect: nextRect },
        });
      }
      case 'Crop': {
        const nextRect =
          m.naturalWidth > 0 && m.naturalHeight > 0
            ? computeCropRectForAspect(m.naturalWidth, m.naturalHeight, edit.rotation, a.value)
            : FULL_CROP_RECT;
        return change({
          crop: a.value,
          adjustments: { ...edit.adjustments, cropRect: nextRect },
        });
      }
      case 'Undo':
        return $.evolve({ history: undoImageEdit(m.history) });
      case 'Redo':
        return $.evolve({ history: redoImageEdit(m.history) });
      case 'Reset':
        return change({ ...initialImageEdit(), crop: 'free' });
      case 'Gesture':
        return $.evolve({ history: (a.begin ? beginImageEdit : endImageEdit)(m.history) });
    }
  },
  view: (h, m) => {
    const edit = m.history.present;
    const button = (label: string, text: string, action: typeof Msg.Type) =>
      h.button
        .attr('type', 'button')
        .attr('aria-label', label)
        .attr('title', label)
        .on('click', action)
        .children(icon(h, text));
    const plan =
      m.naturalWidth > 0 && m.naturalHeight > 0
        ? planImageTransform(m.naturalWidth, m.naturalHeight, edit.rotation, edit.crop, edit.adjustments)
        : undefined;
    const cropLabel = (v: typeof Crop.Type) =>
      v === 'free' ? 'Free' : v === 'original' ? 'Original' : v === 'square' ? '1:1' : v;
    return h.dialog
      .class('image-editor-overlay')
      .modal(true)
      .attr('aria-label', 'Edit image')
      .on('cancel', Msg.Close())
      .onMount(keyboard())
      .children(
        h.section.class('image-editor').children(
          h.header.children(
            h.div.class('image-editor-header-left').children(
              h.button
                .attr('type', 'button')
                .class('image-editor-reset')
                .disabled(m.busy)
                .on('click', Msg.Reset())
                .children('Reset'),
              plan &&
                h.span
                  .class('image-editor-dims')
                  .children(`${plan.outputWidth} × ${plan.outputHeight} px`),
            ),
            h.div
              .class('image-editor-history')
              .children(
                button('Undo image edit', 'undo-2', Msg.Undo()).disabled(
                  m.busy || !m.history.past.length,
                ),
                button('Redo image edit', 'redo-2', Msg.Redo()).disabled(
                  m.busy || !m.history.future.length,
                ),
              ),
            button('Close image editor', 'x', Msg.Close()),
          ),
          h.div.class('image-editor-preview').children(
            h.canvas
              .attr('tabindex', '0')
              .attr('data-drawing', m.tool === 'draw' ? 'true' : undefined)
              .attr(
                'aria-label',
                m.tool === 'draw'
                  ? 'Image edit preview. Draw on the image.'
                  : 'Image edit preview. Drag crop handles to crop or use arrow keys to move.',
              )
              .onMount(
                canvas({ file: h.props.file, edit, tool: m.tool, color: m.color, width: m.width }),
              ),
          ),
          m.error && h.p.class('image-editor-error').attr('role', 'alert').children(m.error),
          h.div.class('image-editor-tool-options').children(
            m.tool === 'crop' &&
              h.div
                .class('image-editor-aspect-pills')
                .attr('role', 'group')
                .attr('aria-label', 'Crop aspect ratio')
                .children(
                  ...crops.map((v) =>
                    h.button
                      .attr('type', 'button')
                      .class('aspect-pill')
                      .attr('aria-pressed', String(edit.crop === v))
                      .on('click', Msg.Crop({ value: v }))
                      .children(cropLabel(v)),
                  ),
                ),
            m.tool === 'adjust' &&
              h.div.class('image-editor-aspect-pills').children(
                ...adjustments.map((v) =>
                  h.button
                    .attr('type', 'button')
                    .class('aspect-pill')
                    .attr('aria-pressed', String(m.adjustment === v))
                    .on('click', Msg.Adjustment({ value: v }))
                    .children(v[0]!.toUpperCase() + v.slice(1)),
                ),
              ),
            m.tool === 'adjust' &&
              h.div.class('image-editor-slider-row').children(
                h.input
                  .attr('type', 'range')
                  .attr('aria-label', m.adjustment)
                  .attr('min', '0')
                  .attr('max', '200')
                  .attr('step', '1')
                  .value(String(edit.adjustments[m.adjustment]))
                  .on('pointerdown', Msg.Gesture({ begin: true }))
                  .on('change', Msg.Gesture({ begin: false }))
                  .on('input', ({ value }) => Msg.Slider({ value: Number(value) })),
                h.output.children(edit.adjustments[m.adjustment] + '%'),
              ),
            m.tool === 'draw' &&
              h.div.class('image-editor-slider-row').children(
                h.input
                  .attr('type', 'color')
                  .attr('aria-label', 'Brush color')
                  .value(m.color)
                  .on('input', ({ value }) => Msg.Color({ value })),
                h.input
                  .attr('type', 'range')
                  .attr('aria-label', 'Brush size')
                  .attr('min', '0.003')
                  .attr('max', '0.06')
                  .attr('step', '0.001')
                  .value(String(m.width))
                  .on('input', ({ value }) => Msg.Brush({ width: Number(value) })),
                h.span
                  .class('image-editor-brush-sample')
                  .style({
                    background: m.color,
                    width: Math.max(4, m.width * 400) + 'px',
                    height: Math.max(4, m.width * 400) + 'px',
                  }),
              ),
          ),
          h.footer.children(
            h.button
              .attr('type', 'button')
              .class('image-editor-edge')
              .on('click', Msg.Close())
              .children('Cancel'),
            h.div
              .class('image-editor-tools')
              .attr('role', 'group')
              .attr('aria-label', 'Image tools')
              .children(
                button('Crop', 'crop', Msg.Tool({ value: 'crop' })).attr(
                  'aria-pressed',
                  String(m.tool === 'crop'),
                ),
                m.tool === 'crop' && button('Rotate right', 'rotate-cw', Msg.Rotate()),
                m.tool === 'crop' &&
                  button('Flip horizontally', 'flip-horizontal-2', Msg.Flip()).attr(
                    'aria-pressed',
                    String(edit.adjustments.flip),
                  ),
                button('Draw', 'pencil', Msg.Tool({ value: 'draw' })).attr(
                  'aria-pressed',
                  String(m.tool === 'draw'),
                ),
                button('Adjust image', 'sliders-horizontal', Msg.Tool({ value: 'adjust' })).attr(
                  'aria-pressed',
                  String(m.tool === 'adjust'),
                ),
              ),
            h.button
              .attr('type', 'button')
              .class('image-editor-edge primary')
              .disabled(m.busy || !!m.error)
              .on('click', Msg.Apply())
              .children(m.busy ? 'Saving…' : 'Done'),
          ),
        ),
      );
  },
});
