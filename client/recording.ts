export type RecordingKind = "voice" | "round-video";

export function canRecordVoice() {
  return typeof navigator.mediaDevices?.getUserMedia === "function" &&
    (typeof MediaRecorder !== "undefined" ||
      (typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined"));
}

export function wavFile(chunks: Int16Array<ArrayBuffer>[], rate: number) {
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const header = new DataView(new ArrayBuffer(44));
  const tag = (offset: number, name: string) => {
    for (let i = 0; i < name.length; i++) header.setUint8(offset + i, name.charCodeAt(i));
  };
  tag(0, "RIFF");
  header.setUint32(4, size + 36, true);
  tag(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  tag(36, "data");
  header.setUint32(40, size, true);
  return new File([header, ...chunks], "voice-" + Date.now() + ".wav", { type: "audio/wav" });
}

export class Recording {
  private pending = 0;
  private stream?: MediaStream;
  private context?: AudioContext;
  private stopCapture?: () => void;
  private drainTimer?: ReturnType<typeof setTimeout>;
  get active() { return !!this.stopCapture; }

  async start(kind: RecordingKind, finish: (file: File) => void, fail: (error: unknown) => void) {
    this.cancel();
    const version = this.pending;
    const complete = (file?: File) => {
      if (version !== this.pending) return;
      this.stopCapture = undefined;
      this.cancel();
      if (file?.size) finish(file);
      else fail(new Error("No audio or video was recorded. Check your input device and try again."));
    };
    try {
      // Resume during the user gesture, before awaiting the permission prompt.
      const context = kind === "voice" && typeof MediaRecorder === "undefined"
        ? new AudioContext() : undefined;
      this.context = context;
      if (context) void context.resume().catch(() => complete());
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: kind === "round-video"
          ? { width: { ideal: 480 }, height: { ideal: 480 }, aspectRatio: { ideal: 1 }, facingMode: "user" }
          : false,
      });
      if (version !== this.pending) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      this.stream = stream;
      if (context) {
        await context.audioWorklet.addModule(new URL("./voice-capture.js?no-inline", import.meta.url).href);
        if (version !== this.pending) return;
        const node = new AudioWorkletNode(context, "voice-capture", { channelCount: 1, channelCountMode: "explicit" });
        const chunks: Int16Array<ArrayBuffer>[] = [];
        const flush = () => complete(chunks.length ? wavFile(chunks, context.sampleRate) : undefined);
        node.port.onmessage = ({ data }) => {
          if (version !== this.pending) return;
          if (data === null) flush();
          else chunks.push(data);
        };
        node.onprocessorerror = () => complete();
        context.createMediaStreamSource(stream).connect(node).connect(context.destination);
        this.stopCapture = () => {
          // Release the microphone even if the audio thread is suspended during stop.
          this.stream = undefined;
          stream.getTracks().forEach(track => track.stop());
          if (version !== this.pending) return;
          this.drainTimer = setTimeout(flush, 1500);
          node.port.postMessage("stop");
        };
        for (const track of stream.getTracks()) track.addEventListener("ended", () => {
          if (version === this.pending) this.stop();
        });
        return;
      }
      const types = kind === "voice"
        ? ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4"]
        : ["video/mp4", "video/webm;codecs=vp8,opus", "video/webm"];
      const mimeType = types.find(type => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const chunks: Blob[] = [];
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onerror = () => complete();
      recorder.onstop = () => {
        if (version !== this.pending) return;
        const type = recorder.mimeType.split(";")[0] || chunks[0]?.type || "";
        const extension = type.split("/")[1] || "webm";
        complete(new File(chunks, kind + "-" + Date.now() + "." + extension, { type }));
      };
      recorder.start(1000);
      this.stopCapture = () => { if (recorder.state === "recording") recorder.stop(); };
    } catch (error) {
      if (version !== this.pending) return;
      this.cancel();
      throw error;
    }
  }

  stop() {
    if (!this.stopCapture) return;
    const stop = this.stopCapture;
    this.stopCapture = undefined;
    stop();
  }

  cancel() {
    this.pending++;
    clearTimeout(this.drainTimer);
    this.stopCapture?.();
    this.stopCapture = undefined;
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = undefined;
    void this.context?.close().catch(() => {});
    this.context = undefined;
  }
}
