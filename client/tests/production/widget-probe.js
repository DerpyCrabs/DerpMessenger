// DerpDesign's selector protocol stops at shadow boundaries. These transparent
// markers publish the real buttons' coordinates; pointer events pass through
// to the untouched sandbox renderer underneath.
export function observeWidget(frame) {
  let documentBeforeReload;
  const platform = frame.contentWindow.navigator;
  Object.defineProperties(platform, {
    setAppBadge: { configurable: true, value: async count => { frame.dataset.appBadge = String(count); } },
    clearAppBadge: { configurable: true, value: async () => { frame.dataset.appBadge = "0"; } },
  });
  frame.contentWindow.addEventListener("keydown", event => {
    if (event.key === "F7" && event.target.name === "message") {
      event.preventDefault();
      const timeline = frame.contentDocument.querySelector(".timeline");
      timeline.scrollTop = 0;
    }
    if (event.key === "F8" && event.target.name === "message") {
      event.preventDefault();
      for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
        const enter = new frame.contentWindow.KeyboardEvent("keydown", {
          key: "Enter", bubbles: true, cancelable: true,
        });
        for (const [name, value] of Object.entries(composition))
          Object.defineProperty(enter, name, { value });
        event.target.dispatchEvent(enter);
      }
      frame.dataset.compositionDraft = event.target.value;
    }
    // Reproduce a focus transfer between the edit shortcut and its deferred frame.
    if (event.key === "F6" && event.target.name === "message") {
      event.preventDefault();
      event.target.dispatchEvent(new frame.contentWindow.KeyboardEvent("keydown", {
        key: "ArrowUp", bubbles: true, cancelable: true,
      }));
      queueMicrotask(() => {
        frame.contentDocument.querySelector('input[name="search"]')?.focus();
        frame.contentWindow.requestAnimationFrame(() => { frame.dataset.focusFrame = "done"; });
      });
    }
    if (event.key === "F5") {
      event.preventDefault();
      documentBeforeReload = frame.contentDocument;
      delete frame.dataset.reloaded;
      frame.contentWindow.location.reload();
    }
  });
  const markers = new Map();
  let previousExtra;
  let previousTop;
  function inspect() {
    const doc = frame.contentDocument;
    if (!doc?.documentElement) return;
    if (documentBeforeReload && doc !== documentBeforeReload && doc.querySelector(".workspace"))
      frame.dataset.reloaded = "true";
    // Opening More changes the menu height. Wait for its new position before clicking.
    const extra = doc.querySelector(".live-message-menu .message-extra[open]");
    const top = extra?.getBoundingClientRect().top;
    if (extra && previousExtra === extra && previousTop === top) extra.dataset.settled = "true";
    previousExtra = extra;
    previousTop = top;
    const widget = doc.querySelector(".widget-shadow")?.shadowRoot;
    const output = doc.documentElement.dataset;
    const search = doc.querySelector('input[name="search"]');
    if (search) frame.dataset.searchValue = search.value;
    const badge = doc.querySelector('[aria-label="Alice Fixture, Telegram"] .unread-count.muted');
    if (badge) {
      const style = frame.contentWindow.getComputedStyle(badge);
      const luminance = color => {
        const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => {
          const v = value / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const a = luminance(style.color), b = luminance(style.backgroundColor);
      frame.dataset.readableBadge = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5
        ? badge.closest(".workspace").dataset.theme : "";
    } else delete frame.dataset.readableBadge;
    const compactRoom = doc.querySelector(".avatar-list .room:has(.room-attention)");
    if (compactRoom) {
      const attention = compactRoom.querySelector(".room-attention").getBoundingClientRect();
      const brand = compactRoom.querySelector(".source-mark")?.getBoundingClientRect();
      frame.dataset.attentionClear = String(attention.width > 0 && (!brand || brand.bottom <= attention.top));
    } else delete frame.dataset.attentionClear;
    const jump = doc.querySelector(".jump-latest");
    const timeline = doc.querySelector(".timeline");
    const field = doc.querySelector(".composer textarea");
    if (field) frame.dataset.composerValue = field.value;
    else delete frame.dataset.composerValue;
    if (jump && timeline && field) {
      const css = frame.contentWindow.getComputedStyle(field);
      const send = field.form.querySelector('[type=submit], [data-action="start-recording"][data-value="voice"]').getBoundingClientRect();
      const form = field.form.getBoundingClientRect();
      frame.dataset.draftLayout = field.clientHeight === parseFloat(css.minHeight) ? "single" :
        field.scrollHeight > field.clientHeight && css.overflowY === "auto" ? "scroll" : "grown";
      frame.dataset.draftFits = String(field.getBoundingClientRect().width < form.width &&
        send.left >= form.left && send.right <= form.right && send.width > 0 &&
        doc.documentElement.scrollWidth === doc.documentElement.clientWidth);
      const bounds = jump.getBoundingClientRect();
      frame.dataset.jumpAboveDraft = String(field.clientHeight >= 60 && bounds.height > 0 &&
        bounds.bottom <= timeline.getBoundingClientRect().bottom && bounds.top >= timeline.getBoundingClientRect().top);
      frame.dataset.atLatest = String(timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 1);
    }
    if (widget) output.widgetText = widget.textContent;
    else delete output.widgetText;
    for (const [id, title] of [
      ["add", "Add"],
      ["query", "Ask bot"],
    ]) {
      const target = [...(widget?.querySelectorAll("button") || [])].find(
        (b) => b.textContent.trim() === title,
      );
      let marker = markers.get(id);
      if (!target) {
        marker?.remove();
        markers.delete(id);
        continue;
      }
      if (!marker) {
        marker = doc.createElement("span");
        marker.dataset.widgetButton = id;
        marker.setAttribute("aria-hidden", "true");
        marker.style.cssText = "position:fixed;pointer-events:none;opacity:0";
        doc.querySelector(".widget-dialog").append(marker);
        markers.set(id, marker);
      }
      const r = target.getBoundingClientRect();
      Object.assign(marker.style, {
        left: r.x + "px",
        top: r.y + "px",
        width: r.width + "px",
        height: r.height + "px",
      });
    }
  }
  const timer = setInterval(inspect, 80);
  frame.ownerDocument.defaultView.addEventListener("pagehide", () => clearInterval(timer), {
    once: true,
  });
}
