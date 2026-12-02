import {
  visibleBlocks,
  controls,
  ref,
  type KitBlock,
  type ActionRef,
} from "../server/rocket/blocks.ts";
import { rocketBlocks } from "./rocket-blocks.ts";
type Value = string | string[];
type State = Record<string, Record<string, Value>>;
type Pointer = ActionRef & { mid: string; viewId?: string };
type Pending = { pointer: Pointer; value: Value; element: KitBlock };
type Picker = {
  pointer: Pointer;
  query: string;
  options: { value: string; label: string }[];
  selected: string[];
  multiple: boolean;
};
type Request = (
  mid: string,
  input: object,
  operation?: "action" | "options" | "view",
) => Promise<KitBlock>;
const emptyState = (): State => Object.create(null);
const label = (value: any, fallback = "") =>
  typeof value === "string"
    ? value
    : typeof value?.text === "string"
      ? value.text
      : typeof value?.text?.text === "string"
        ? value.text.text
        : fallback;
export class RocketInteractions {
  pending?: Pending;
  surface?: KitBlock;
  picker?: Picker;
  private mid = "";
  private appId = "";
  private state: State = emptyState();
  private generation = 0;
  private searchRevision = 0;
  private errors = "";
  private inputTimer?: ReturnType<typeof setTimeout>;
  busy = false;
  private readonly lookup: (id: string) => any;
  private readonly request: Request;
  private readonly draw: () => void;
  constructor(lookup: (id: string) => any, request: Request, draw: () => void) {
    this.lookup = lookup;
    this.request = request;
    this.draw = draw;
  }
  clear() {
    this.generation++;
    clearTimeout(this.inputTimer);
    this.errors = "";
    this.pending = undefined;
    this.surface = undefined;
    this.picker = undefined;
    this.state = emptyState();
    this.busy = false;
  }
  private find(p: Pointer) {
    const blocks = visibleBlocks(p.viewId ? this.surface?.blocks : this.lookup(p.mid)?.raw?.blocks);
    for (const b of blocks) {
      const items = p.viewId && b.type === "input" && b.element ? [b.element] : controls(b);
      for (const e of items) {
        const element = p.viewId ? { appId: this.appId, blockId: b.blockId ?? "default", ...e } : e;
        const id = ref(element);
        if (id && id.appId === p.appId && id.blockId === p.blockId && id.actionId === p.actionId)
          return { element, input: b.type === "input" };
      }
    }
  }
  private accept(result: KitBlock) {
    if (result.type === "errors") {
      const error =
        Object.values(result.errors || {})
          .flatMap((x) => (typeof x === "object" && x ? Object.values(x) : [x]))
          .filter((x) => typeof x === "string")
          .join("; ") || "Rocket.Chat app rejected this form";
      if (!this.surface) throw Error(error);
      this.errors = error;
      return;
    }
    this.errors = "";
    if (["modal.close", "contextual_bar.close", "banner.close"].includes(result.type)) {
      this.surface = undefined;
      return;
    }
    if (
      [
        "modal.open",
        "modal.update",
        "contextual_bar.open",
        "contextual_bar.update",
        "banner.open",
        "banner.update",
      ].includes(result.type)
    ) {
      const view = result.view || result;
      if (view.id !== this.surface?.id) {
        this.state = emptyState();
        for (const b of visibleBlocks(view.blocks)) {
          if (b.type !== "input" || !b.element) continue;
          const el = b.element,
            value =
              el.initialValue ??
              el.initialTime ??
              el.initialDate ??
              el.initialOption?.value ??
              el.initialOptions?.map((o: any) => o.value);
          if (value === undefined || !el.actionId) continue;
          const group = (this.state[el.blockId ?? b.blockId ?? "default"] ??= Object.create(null));
          group[el.actionId] = typeof value === "number" ? String(value) : value;
        }
      }
      this.surface = { ...view, url: undefined };
    }
  }
  private async execute(task: () => Promise<void>) {
    if (this.busy) return;
    const at = this.generation;
    this.busy = true;
    try {
      await task();
    } finally {
      if (at === this.generation) {
        this.busy = false;
        this.draw();
      }
    }
  }
  async activate(serialized: string, value: Value, confirmed = false) {
    const p: Pointer = JSON.parse(serialized),
      found = this.find(p);
    if (!found || this.busy) return;
    const { element, input } = found;
    if (element.confirm && !confirmed) {
      this.pending = { pointer: p, value, element };
      this.draw();
      return;
    }
    this.pending = undefined;
    if (p.viewId && input) {
      const group = (this.state[p.blockId] ??= Object.create(null));
      if (["checkbox", "toggle_switch"].includes(element.type) && typeof value === "string") {
        const prior = group[p.actionId] ?? element.initialOptions?.map((o: any) => o.value);
        const previous: string[] = Array.isArray(prior) ? prior : [];
        group[p.actionId] = previous.includes(value)
          ? previous.filter((v: string) => v !== value)
          : [...previous, value];
      } else group[p.actionId] = value;
      if (
        !element.dispatchActionConfig?.includes("on_item_selected") &&
        !element.dispatchActionConfig?.includes("on_character_entered")
      )
        return;
    }
    const at = this.generation;
    await this.execute(async () => {
      const { mid, ...key } = p;
      const result = await this.request(
        mid,
        p.viewId ? { ...key, value, confirmed, operation: "action" } : { ...key, value, confirmed },
        p.viewId ? "view" : "action",
      );
      if (at !== this.generation) return;
      this.mid = mid;
      this.appId = p.appId;
      this.accept(result);
      if (confirmed && element.url) {
        const url = new URL(element.url);
        if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
          this.surface = { ...this.surface, url: url.href };
      }
    });
  }
  confirm() {
    const p = this.pending;
    if (p) return this.activate(JSON.stringify(p.pointer), p.value, true);
  }
  async dismiss() {
    if (this.picker) {
      this.picker = undefined;
      this.searchRevision++;
      this.draw();
      return;
    }
    if (this.pending) {
      this.pending = undefined;
      this.draw();
      return;
    }
    await this.finish("close");
  }
  async finish(operation: "submit" | "close") {
    const current = this.surface;
    if (!current?.id) {
      this.clear();
      this.draw();
      return;
    }
    const at = this.generation;
    await this.execute(async () => {
      const result = await this.request(
        this.mid,
        { viewId: current.id, appId: this.appId, operation, state: this.state },
        "view",
      );
      if (at !== this.generation) return;
      this.accept(result);
      if (!result.type || result.type.endsWith(".close")) this.clear();
      this.draw();
    });
  }
  scheduleFilter(query: string, report: (e: unknown) => void) {
    clearTimeout(this.inputTimer);
    this.inputTimer = setTimeout(() => void this.filter(query).catch(report), 200);
  }
  characterInput(serialized: string, value: string, report: (e: unknown) => void) {
    const p: Pointer = JSON.parse(serialized),
      el = this.find(p)?.element;
    if (!p.viewId || el?.type !== "plain_text_input") return;
    const group = (this.state[p.blockId] ??= Object.create(null));
    group[p.actionId] = value;
    if (el.dispatchActionConfig?.includes("on_character_entered")) {
      clearTimeout(this.inputTimer);
      this.inputTimer = setTimeout(() => void this.activate(serialized, value).catch(report), 700);
    }
  }
  async openPicker(serialized: string) {
    const p: Pointer = JSON.parse(serialized),
      found = this.find(p);
    if (!found) return;
    const initial = this.state[p.blockId]?.[p.actionId] ?? found.element.initialValue ?? [];
    this.picker = {
      pointer: p,
      query: "",
      options: [],
      multiple: found.element.type.startsWith("multi_"),
      selected: Array.isArray(initial) ? [...initial] : [initial],
    };
    this.draw();
    await this.filter("");
  }
  async filter(query: string) {
    const picker = this.picker;
    if (!picker) return;
    const rev = ++this.searchRevision;
    picker.query = query;
    const { mid, ...pointer } = picker.pointer;
    const data = await this.request(mid, { ...pointer, query }, "options");
    if (this.picker !== picker || rev !== this.searchRevision) return;
    picker.options = data.options;
    this.draw();
  }
  async pick(value?: string) {
    const picker = this.picker;
    if (!picker) return;
    if (value !== undefined && picker.multiple) {
      picker.selected = picker.selected.includes(value)
        ? picker.selected.filter((v) => v !== value)
        : [...picker.selected, value];
      this.draw();
      return;
    }
    this.picker = undefined;
    await this.activate(JSON.stringify(picker.pointer), value ?? picker.selected);
    this.draw();
  }
  view(h: any) {
    const confirmation = this.pending?.element.confirm,
      view = this.surface,
      picker = this.picker;
    if (!confirmation && !view && !picker) return false;
    const btn = (name: string, text: string, value = "") =>
      h.button
        .attr("type", "button")
        .attr("data-action", name)
        .attr("data-value", value)
        .children(text);
    const title = picker
      ? label(this.find(picker.pointer)?.element.placeholder, "Select")
      : label(confirmation?.title || view?.title, "Rocket.Chat");
    return h.dialog
      .class("recipient-dialog rocket-dialog")
      .attr("aria-label", title)
      .children(
        h.h2.children(title),
        this.errors && h.p.attr("role", "alert").children(this.errors),
        picker
          ? h.div
              .class("rocket-directory")
              .children(
                h.input
                  .attr("name", "rocket-directory")
                  .attr("aria-label", "Search")
                  .attr("placeholder", "Search")
                  .attr("value", picker.query),
                ...picker.options.map((o) =>
                  btn("rocket-pick", o.label, o.value).attr(
                    "aria-pressed",
                    String(picker.selected.includes(o.value)),
                  ),
                ),
              )
          : false,
        !picker && confirmation ? h.p.children(label(confirmation.text)) : false,
        ...(!picker && !confirmation && view
          ? rocketBlocks(h, view.blocks, this.mid, {
              id: view.id,
              appId: this.appId,
              state: this.state,
            })
          : []),
        !picker &&
          !confirmation &&
          view?.url &&
          h.a
            .attr("href", view.url)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children("Open link"),
        h.footer.children(
          btn("rocket-dismiss", label(confirmation?.deny || view?.close, "Close")),
          picker?.multiple && btn("rocket-picked", "Done"),
          !picker && confirmation && btn("rocket-confirm", label(confirmation.confirm, "Confirm")),
          !picker &&
            !confirmation &&
            view?.submit &&
            btn("rocket-submit", label(view.submit, "Submit")),
        ),
      );
  }
}
