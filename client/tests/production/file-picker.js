// Supply the test PNG at the native file-chooser boundary. The editor, encoder
// and upload run in the same app served to users.
export function installFileFixture(frame) {
  const win = frame.contentWindow;
  const original = win.HTMLInputElement.prototype.click;
  win.HTMLInputElement.prototype.click = function () {
    if (this.type !== "file") return original.call(this);
    const input = this;
    const canvas = win.document.createElement("canvas");
    canvas.width = 96;
    canvas.height = 48;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#25486d";
    ctx.fillRect(0, 0, 96, 48);
    ctx.fillStyle = "#e1b58b";
    ctx.fillRect(0, 0, 32, 24);
    canvas.toBlob((blob) => {
      const file = new win.File([blob], "editor-check.png", { type: "image/png" });
      Object.defineProperty(input, "files", { configurable: true, value: [file] });
      input.dispatchEvent(new win.Event("change", { bubbles: true }));
      delete input.files;
    }, "image/png");
  };
}
