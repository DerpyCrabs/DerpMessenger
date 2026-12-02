// Message-surface blocks and element values shared by the renderer and request validation.
export type KitBlock = Record<string, any>;
export interface ActionRef {
  appId: string;
  blockId: string;
  actionId: string;
}
export function visibleBlocks(blocks: unknown): KitBlock[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block) => {
    if (!block || typeof block !== "object") return [];
    if (block.type !== "conditional") return [block];
    if (
      block.when &&
      Object.entries(block.when).some(
        ([k, v]) => k !== "engine" || !Array.isArray(v) || !v.includes("rocket.chat"),
      )
    )
      return [];
    return Array.isArray(block.render)
      ? block.render.filter((b: any) => b && b.type !== "conditional")
      : [];
  });
}
export function controls(block: KitBlock): KitBlock[] {
  if (block.type === "actions")
    return Array.isArray(block.elements) ? block.elements.filter(Boolean) : [];
  if (["callout", "section"].includes(block.type) && block.accessory) return [block.accessory];
  return [];
}
export function ref(element: KitBlock): ActionRef | undefined {
  const { appId = "core", blockId, actionId } = element;
  if (
    ![appId, blockId, actionId].every(
      (v) => typeof v === "string" && v.length > 0 && v.length <= 1024,
    )
  )
    return;
  if (!/^[\w-]+$/.test(appId) || ["videoconf-core", "media-call-core"].includes(appId)) return;
  return { appId, blockId, actionId };
}
export function choices(element: KitBlock): KitBlock[] {
  const options = [
    ...(Array.isArray(element.options) ? element.options : []),
    ...(Array.isArray(element.optionGroups)
      ? element.optionGroups.flatMap((g: any) => (Array.isArray(g?.options) ? g.options : []))
      : []),
  ];
  return options.filter((o) => typeof o?.value === "string" && typeof o?.text?.text === "string");
}
export function validValue(el: KitBlock, value: unknown): boolean {
  if (el.type === "button" || el.type === "icon_button") return value === (el.value ?? "");
  const allowed = choices(el).map((o) => o.value);
  if (el.type === "multi_static_select")
    return (
      Array.isArray(value) &&
      (el.maxSelectItems === undefined || value.length <= el.maxSelectItems) &&
      new Set(value).size === value.length &&
      value.every((v) => allowed.includes(v))
    );
  if (typeof value !== "string") return false;
  if (["static_select", "overflow", "checkbox", "radio_button", "toggle_switch"].includes(el.type))
    return allowed.includes(value);
  if (el.type === "time_picker") return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  if (el.type === "datepicker")
    return (
      /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !Number.isNaN(Date.parse(value)) &&
      new Date(value).toISOString().startsWith(value + "T")
    );
  if (el.type === "linear_scale")
    return (
      /^-?\d+$/.test(value) &&
      Number.isSafeInteger(+value) &&
      +value >= (el.minValue ?? 0) &&
      +value <= (el.maxValue ?? 10)
    );
  return false;
}
export function dynamicKind(type: string) {
  const match = /^(?:multi_)?(users|channels|conversations)_select$/.exec(type);
  return match?.[1];
}
