import type { Actions } from "../ui/component";
import { list, domBinding, domMount, component, view } from "effectweb";
const showModal = domMount((dialog: HTMLDialogElement) => {
  queueMicrotask(() => {
    if (dialog.isConnected && !dialog.open) dialog.showModal();
  });
});
import { icon } from "../ui/controls";
import { messages } from "effectweb/advanced";
import { Effect, Schema } from "effect";
import { acquirePreview } from "./imageEditorPreview";
import type { ImageStroke } from "./imageDrawing";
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
} from "./imageEditHistory";
import {
  computeCropRectForAspect,
  FULL_CROP_RECT,
  planImageTransform,
  transformImageFile,
  type CropRect,
  type ImageRotation,
} from "./imageTransforms";

const crops = ["free", "original", "square", "4:3", "16:9", "3:4", "9:16"] as const;
const adjustments = ["brightness", "contrast", "saturation"] as const;
const Edit = Schema.declare<ImageEdit>(
  (v): v is ImageEdit => !!v && typeof v === "object" && "strokes" in v,
);
const History = Schema.declare<ImageEditHistory>(
  (v): v is ImageEditHistory => !!v && typeof v === "object" && "present" in v,
);
const Stroke = Schema.declare<ImageStroke>(
  (v): v is ImageStroke => !!v && typeof v === "object" && "points" in v,
);
const Rect = Schema.declare<CropRect>(
  (v): v is CropRect => !!v && typeof v === "object" && "width" in v && "height" in v,
);
const Tool = Schema.Literals(["crop", "draw", "adjust"]),
  Adjustment = Schema.Literals(adjustments),
  Crop = Schema.Literals(crops);
const Msg = messages({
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
const Events = messages({ Close: {}, Apply: { file: Schema.File } });
type PreviewInput = {
  file: File;
  edit: ImageEdit;
  tool: typeof Tool.Type;
  color: string;
  width: number;
  dispatch: (message: typeof Msg.Type) => void;
};
function canvas(node: HTMLCanvasElement, read: () => PreviewInput) {
  return acquirePreview(node, () => {
    const { file, edit, tool, color, width, dispatch } = read();
    return {
      ...edit,
      file,
      cropping: tool === "crop",
      drawing: tool === "draw" ? { color, width } : undefined,
      move: (x, y) => dispatch(Msg.create.Move({ x, y })),
      cropChange: (rect) => dispatch(Msg.create.CropRect({ rect })),
      dimensions: (size) => dispatch(Msg.create.Dimensions(size)),
      stroke: (value) => dispatch(Msg.create.Stroke({ value })),
      error: (error) => dispatch(Msg.create.Error({ error })),
      gesture: (begin) => dispatch(Msg.create.Gesture({ begin })),
    };
  });
}
const apply = ({ file, edit }: { file: File; edit: typeof Edit.Type }) => ({
  key: "Apply staged image edits",
  policy: "replace" as const,
  effect: transformImageFile(file, edit.rotation, edit.crop, edit.adjustments, edit.strokes).pipe(
    Effect.match({
      onSuccess: (file) => Msg.create.Applied({ file }),
      onFailure: (error) => Msg.create.Error({ error: String(error) }),
    }),
  ),
});
const ImageAttachmentEditorInput = Schema.Struct({ file: Schema.File });
const ImageAttachmentEditorState = Schema.Struct({
  history: History,
  tool: Tool,
  adjustment: Adjustment,
  color: Schema.String,
  width: Schema.Number,
  naturalWidth: Schema.Number,
  naturalHeight: Schema.Number,
  busy: Schema.Boolean,
  error: Schema.String,
});
export const ImageEditor = component<
  {
    identity: string;
    data: typeof ImageAttachmentEditorInput.Type;
    actions: Actions<typeof Events.Type>;
  },
  { state: typeof ImageAttachmentEditorState.Type },
  typeof Msg.Type
>(
  {
    identity: (input) => input.identity,
    init: () => ({
      state: {
        history: imageEditHistory({ ...initialImageEdit(), crop: "free" }),
        tool: "crop",
        adjustment: "brightness",
        color: "#ff5252",
        width: 0.012,
        naturalWidth: 0,
        naturalHeight: 0,
        busy: false,
        error: "",
      },
    }),
    update: (current, a) => {
      const m = current.state,
        edit = m.history.present;
      const change = (patch: Partial<ImageEdit>) => ({
        model: {
          ...current,
          state: { ...current.state, history: changeImageEdit(m.history, { ...edit, ...patch }) },
        },
      });
      if (a._tag === "Applied")
        return {
          model: { ...current, state: { ...current.state, busy: false } },
          commands: [
            {
              key: "Apply",
              policy: "queue" as const,
              effect: Effect.sync(() => current.props.actions.Apply({ file: a.file })),
            },
          ],
        };
      if (a._tag === "Error")
        return { model: { ...current, state: { ...current.state, error: a.error, busy: false } } };
      if (a._tag === "Dimensions")
        return {
          model: {
            ...current,
            state: {
              ...current.state,
              naturalWidth: a.naturalWidth,
              naturalHeight: a.naturalHeight,
            },
          },
        };
      if (a._tag === "Close")
        return {
          model: current,
          commands: [
            {
              key: "Close",
              policy: "queue" as const,
              effect: Effect.sync(() => current.props.actions.Close()),
            },
          ],
        };
      if (m.busy) return { model: current };
      switch (a._tag) {
        case "Apply":
          return {
            model: { ...current, state: { ...current.state, busy: true } },
            commands: [apply({ file: current.props.data.file, edit })],
          };
        case "Tool":
          return { model: { ...current, state: { ...current.state, tool: a.value } } };
        case "Adjustment":
          return { model: { ...current, state: { ...current.state, adjustment: a.value } } };
        case "Color":
          return { model: { ...current, state: { ...current.state, color: a.value } } };
        case "Brush":
          return { model: { ...current, state: { ...current.state, width: a.width } } };
        case "Stroke":
          return change({ strokes: [...edit.strokes, a.value] });
        case "Move":
          return change({ adjustments: { ...edit.adjustments, positionX: a.x, positionY: a.y } });
        case "CropRect":
          return change({ adjustments: { ...edit.adjustments, cropRect: a.rect } });
        case "Flip": {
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
        case "Slider":
          return change({
            adjustments: {
              ...edit.adjustments,
              [m.adjustment]: a.value,
            },
          });
        case "Rotate": {
          const nextRotation = ((edit.rotation + 90) % 360) as ImageRotation;
          const nextRect =
            m.naturalWidth > 0 &&
            m.naturalHeight > 0 &&
            edit.crop !== "free" &&
            edit.crop !== "original"
              ? computeCropRectForAspect(m.naturalWidth, m.naturalHeight, nextRotation, edit.crop)
              : FULL_CROP_RECT;
          return change({
            rotation: nextRotation,
            adjustments: { ...edit.adjustments, cropRect: nextRect },
          });
        }
        case "Crop": {
          const nextRect =
            m.naturalWidth > 0 && m.naturalHeight > 0
              ? computeCropRectForAspect(m.naturalWidth, m.naturalHeight, edit.rotation, a.value)
              : FULL_CROP_RECT;
          return change({
            crop: a.value,
            adjustments: { ...edit.adjustments, cropRect: nextRect },
          });
        }
        case "Undo":
          return {
            model: { ...current, state: { ...current.state, history: undoImageEdit(m.history) } },
          };
        case "Redo":
          return {
            model: { ...current, state: { ...current.state, history: redoImageEdit(m.history) } },
          };
        case "Reset":
          return change({ ...initialImageEdit(), crop: "free" });
        case "Gesture":
          return {
            model: {
              ...current,
              state: {
                ...current.state,
                history: (a.begin ? beginImageEdit : endImageEdit)(m.history),
              },
            },
          };
      }
    },
  },
  view(({ props: { data: input }, state: m }, dispatch) => {
    const edit = m.history.present;
    const button = (
      label: string,
      text: string,
      action: () => typeof Msg.Type,
      props: { disabled?: boolean; "aria-pressed"?: boolean } = {},
    ) => (
      <button
        type="button"
        {...props}
        aria-label={label}
        title={label}
        onClick={() => {
          dispatch(action());
        }}
      >
        {icon(text)}
      </button>
    );
    const plan =
      m.naturalWidth > 0 && m.naturalHeight > 0
        ? planImageTransform(
            m.naturalWidth,
            m.naturalHeight,
            edit.rotation,
            edit.crop,
            edit.adjustments,
          )
        : undefined;
    const cropLabel = (v: typeof Crop.Type) =>
      v === "free" ? "Free" : v === "original" ? "Original" : v === "square" ? "1:1" : v;
    return (
      <dialog
        class={"image-editor-overlay"}
        use={showModal}
        onKeyDown={(event) => {
          if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
          const key = event.key.toLowerCase();
          if (key !== "z" && key !== "y") return;
          event.preventDefault();
          event.stopPropagation();
          dispatch(key === "y" || event.shiftKey ? Msg.create.Redo() : Msg.create.Undo());
        }}
        aria-label={"Edit image"}
        onCancel={() => {
          dispatch(Msg.create.Close());
        }}
      >
        <section class={"image-editor"}>
          <header>
            <div class={"image-editor-header-left"}>
              <button
                type={"button"}
                class={"image-editor-reset"}
                disabled={m.busy}
                onClick={() => {
                  dispatch(Msg.create.Reset());
                }}
              >
                Reset
              </button>
              {plan && (
                <span
                  class={"image-editor-dims"}
                >{`${plan.outputWidth} × ${plan.outputHeight} px`}</span>
              )}
            </div>
            <div class={"image-editor-history"}>
              {button("Undo image edit", "undo-2", () => Msg.create.Undo(), {
                disabled: m.busy || !m.history.past.length,
              })}
              {button("Redo image edit", "redo-2", () => Msg.create.Redo(), {
                disabled: m.busy || !m.history.future.length,
              })}
            </div>
            {button("Close image editor", "x", () => Msg.create.Close())}
          </header>
          <div class={"image-editor-preview"}>
            <canvas
              tabindex={0}
              data-drawing={m.tool === "draw" ? "true" : undefined}
              aria-label={
                m.tool === "draw"
                  ? "Image edit preview. Draw on the image."
                  : "Image edit preview. Drag crop handles to crop or use arrow keys to move."
              }
              use={domBinding(
                { dispatch, file: input.file, edit, tool: m.tool, color: m.color, width: m.width },
                canvas,
                { identity: input.file },
              )}
            />
          </div>
          {m.error && (
            <p class={"image-editor-error"} role={"alert"}>
              {m.error}
            </p>
          )}
          <div class={"image-editor-tool-options"}>
            {m.tool === "crop" && (
              <div
                class={"image-editor-aspect-pills"}
                role={"group"}
                aria-label={"Crop aspect ratio"}
              >
                {list(crops, (v) => (
                  <button
                    type={"button"}
                    class={"aspect-pill"}
                    aria-pressed={String(edit.crop === v)}
                    onClick={() => {
                      dispatch(Msg.create.Crop({ value: v }));
                    }}
                  >
                    {cropLabel(v)}
                  </button>
                ))}
              </div>
            )}
            {m.tool === "adjust" && (
              <div class={"image-editor-aspect-pills"}>
                {list(adjustments, (v) => (
                  <button
                    type={"button"}
                    class={"aspect-pill"}
                    aria-pressed={String(m.adjustment === v)}
                    onClick={() => {
                      dispatch(Msg.create.Adjustment({ value: v }));
                    }}
                  >
                    {v[0]!.toUpperCase() + v.slice(1)}
                  </button>
                ))}
              </div>
            )}
            {m.tool === "adjust" && (
              <div class={"image-editor-slider-row"}>
                <input
                  type={"range"}
                  aria-label={m.adjustment}
                  min={"0"}
                  max={"200"}
                  step={"1"}
                  value={String(edit.adjustments[m.adjustment])}
                  onPointerDown={() => {
                    dispatch(Msg.create.Gesture({ begin: true }));
                  }}
                  onChange={() => {
                    dispatch(Msg.create.Gesture({ begin: false }));
                  }}
                  onInput={(event) => {
                    const { value } = event.currentTarget;
                    dispatch(Msg.create.Slider({ value: Number(value) }));
                  }}
                />
                <output>{edit.adjustments[m.adjustment] + "%"}</output>
              </div>
            )}
            {m.tool === "draw" && (
              <div class={"image-editor-slider-row"}>
                <input
                  type={"color"}
                  aria-label={"Brush color"}
                  value={m.color}
                  onInput={(event) => {
                    const { value } = event.currentTarget;
                    dispatch(Msg.create.Color({ value }));
                  }}
                />
                <input
                  type={"range"}
                  aria-label={"Brush size"}
                  min={"0.003"}
                  max={"0.06"}
                  step={"0.001"}
                  value={String(m.width)}
                  onInput={(event) => {
                    const { value } = event.currentTarget;
                    dispatch(Msg.create.Brush({ width: Number(value) }));
                  }}
                />
                <span
                  class={"image-editor-brush-sample"}
                  style={{
                    background: m.color,
                    width: Math.max(4, m.width * 400) + "px",
                    height: Math.max(4, m.width * 400) + "px",
                  }}
                />
              </div>
            )}
          </div>
          <footer>
            <button
              type={"button"}
              class={"image-editor-edge"}
              onClick={() => {
                dispatch(Msg.create.Close());
              }}
            >
              Cancel
            </button>
            <div class={"image-editor-tools"} role={"group"} aria-label={"Image tools"}>
              {button("Crop", "crop", () => Msg.create.Tool({ value: "crop" }), {
                "aria-pressed": m.tool === "crop",
              })}
              {m.tool === "crop" && button("Rotate right", "rotate-cw", () => Msg.create.Rotate())}
              {m.tool === "crop" &&
                button("Flip horizontally", "flip-horizontal-2", () => Msg.create.Flip(), {
                  "aria-pressed": edit.adjustments.flip,
                })}
              {button("Draw", "pencil", () => Msg.create.Tool({ value: "draw" }), {
                "aria-pressed": m.tool === "draw",
              })}
              {button(
                "Adjust image",
                "sliders-horizontal",
                () => Msg.create.Tool({ value: "adjust" }),
                {
                  "aria-pressed": m.tool === "adjust",
                },
              )}
            </div>
            <button
              type={"button"}
              class={"image-editor-edge primary"}
              disabled={m.busy || !!m.error}
              onClick={() => {
                dispatch(Msg.create.Apply());
              }}
            >
              {m.busy ? "Saving…" : "Done"}
            </button>
          </footer>
        </section>
      </dialog>
    );
  }),
);
