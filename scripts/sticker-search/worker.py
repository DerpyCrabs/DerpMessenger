"""Private, sequential stdin/stdout model worker. Telegram and SQLite writes stay in Node."""
import base64
import csv
import gzip
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import select

import psutil
import pynvml as nv

GIB = 1024**3


def pressure(cpu, cores, gpu, ram, vram, cold):
    # Budget two CPU threads, a short GPU burst and peak loading allocations.
    if cpu + 200 / cores > 90:
        return "CPU"
    if gpu + 25 > 90:
        return "GPU"
    if ram.available - (10 if cold else 1) * GIB < ram.total * 0.1:
        return "RAM"
    if vram.free - (9 if cold else 2) * GIB < vram.total * 0.1:
        return "VRAM"
    return None


def check(cold):
    return pressure(psutil.cpu_percent(interval=0.1), psutil.cpu_count(),
                    nv.nvmlDeviceGetUtilizationRates(device).gpu, psutil.virtual_memory(),
                    nv.nvmlDeviceGetMemoryInfo(device), cold)


def frames(raw, mime):
    from PIL import Image
    if mime == "application/x-tgsticker":
        from rlottie_python import LottieAnimation
        data = gzip.GzipFile(fileobj=io.BytesIO(raw)).read(2_000_001)
        if len(data) > 2_000_000:
            raise ValueError("Oversized animation")
        animation = LottieAnimation.from_data(data.decode())
        count = animation.lottie_animation_get_totalframe()
        return [animation.render_pillow_frame(int(count * t), width=384, height=384)
                for t in (0.15, 0.5, 0.85)]
    if mime.startswith("video/"):
        import av
        with av.open(io.BytesIO(raw), format="webm") as video:
            stream = video.streams.video[0]
            stream.thread_count = 1
            if max(stream.width, stream.height) > 1024:
                raise ValueError("Oversized video")
            images = []
            for n, frame in enumerate(video.decode(stream)):
                if n >= 120:
                    break
                if n % 3 == 0:
                    images.append(frame.to_image())
            return [images[int(len(images) * t)] for t in (0.15, 0.5, 0.85)]
    image = Image.open(io.BytesIO(raw))
    if max(image.size) > 2048:
        raise ValueError("Oversized sticker")
    return [image]


def square(image, size):
    from PIL import Image
    image = image.convert("RGBA")
    image.thumbnail((size, size), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (size, size), "white")
    canvas.paste(image, ((size-image.width)//2, (size-image.height)//2), image)
    return canvas


class Models:
    def __init__(self, path):
        import numpy as np
        import torch
        import onnxruntime as ort
        from transformers import Qwen3VLModel, Qwen3VLProcessor, Qwen3VLPreTrainedModel

        class Embedder(Qwen3VLPreTrainedModel):
            def __init__(self, config):
                super().__init__(config)
                self.model = Qwen3VLModel(config)
                self.post_init()

        self.np, self.torch, self.path = np, torch, path
        torch.set_num_threads(2)
        torch.cuda.set_per_process_memory_fraction(
            min(1.0, 6 * GIB / torch.cuda.get_device_properties(0).total_memory), 0)
        self.processor = Qwen3VLProcessor.from_pretrained(path/"qwen", local_files_only=True)
        encoder, info = Embedder.from_pretrained(
            path/"qwen", dtype=torch.bfloat16, local_files_only=True, output_loading_info=True)
        if any(info.values()):
            raise RuntimeError("Embedding checkpoint does not match model")
        self.model = encoder.model.eval().to("cuda:0")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        opts.inter_op_num_threads = 1
        ort.preload_dlls()
        self.tagger = ort.InferenceSession(
            str(path/"wd/model.onnx"), opts, providers=[
                ("CUDAExecutionProvider", {"gpu_mem_limit": 2 * GIB, "arena_extend_strategy": "kSameAsRequested"}),
                "CPUExecutionProvider",
            ])
        with open(path/"wd/selected_tags.csv", encoding="utf-8") as file:
            self.tags = list(csv.DictReader(file))
        self.ids = []
        self.adult = []
        self.last = 0
        self.matrix = np.empty((0, 2048), dtype=np.float32)

    def embed(self, text=None, images=None):
        torch = self.torch
        with torch.inference_mode():
            content = [{"type": "image"} for _ in images] if images else [{"type": "text", "text": text}]
            messages = [
                {"role": "system", "content": [{"type": "text", "text":
                    "Retrieve stickers matching the described scene, emotion, gesture or text."
                    if text else "Represent the user's input."}]},
                {"role": "user", "content": content},
            ]
            prompt = self.processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
            data = self.processor(text=[prompt], images=images, return_tensors="pt").to("cuda:0")
            vec = self.model(**data, use_cache=False).last_hidden_state[0, -1].float()
            return torch.nn.functional.normalize(vec, dim=0).cpu().numpy()

    def index(self, msg):
        np = self.np
        samples = frames(base64.b64decode(msg["data"]), msg["mime"])
        primary = square(samples[len(samples)//2], 448)
        vector = self.embed(images=[square(img, 320) for img in samples])
        tensor = np.asarray(primary, dtype=np.float32)[None, :, :, ::-1].copy()
        scores = self.tagger.run(None, {self.tagger.get_inputs()[0].name: tensor})[0][0]
        ranked = sorted(zip(scores, self.tags), key=lambda pair: -pair[0])
        rating = next(t["name"] for _, t in ranked if t["category"] == "9")
        tags = [t["name"].replace("_", " ") for score, t in ranked
                if t["category"] in ("0", "4") and score >= (0.7 if t["category"] == "4" else 0.35)]
        image = io.BytesIO()
        primary.save(image, format="PNG")
        ocr = subprocess.run(["tesseract", "stdin", "stdout", "--tessdata-dir",
                              str(self.path/"tessdata"), "-l", "rus+eng", "--psm", "11"],
                             input=image.getvalue(), capture_output=True, timeout=8, check=True)
        return {"embedding": base64.b64encode(vector.astype("<f2")).decode(),
                "tags": tags[:48], "rating": rating, "ocr": ocr.stdout.decode().strip()[:512]}

    def search(self, msg):
        # Only the local process reads vectors. Fetch new rows incrementally, not on every keystroke.
        np = self.np
        query = self.embed(text=msg["query"])
        db = sqlite3.connect(Path(sys.argv[2]).as_uri()+"?mode=ro", uri=True, timeout=1)
        try:
            rows = db.execute("SELECT seq,document_id,embedding,rating FROM sticker_embeddings "
                              "WHERE version=? AND seq>? ORDER BY seq", (msg["version"], self.last)).fetchall()
        finally:
            db.close()
        if rows:
            size = len(self.ids) + len(rows)
            if size > len(self.matrix):
                matrix = np.empty((max(size, 1024, len(self.matrix)*2), 2048), dtype=np.float32)
                matrix[:len(self.ids)] = self.matrix[:len(self.ids)]
                self.matrix = matrix
            for seq, key, blob, rating in rows:
                self.matrix[len(self.ids)] = np.frombuffer(blob, dtype="<f2")
                self.ids.append(key)
                self.adult.append(rating in ("explicit", "questionable"))
                self.last = seq
        scores = self.matrix[:len(self.ids)] @ query
        order = np.argsort(-scores)
        if msg.get("adultOnly"):
            order = order[np.asarray(self.adult, dtype=bool)[order]]
        return {"results": [[self.ids[i], float(scores[i])] for i in order[:100]]}


if __name__ == "__main__":
    os.nice(10)
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[::2][:2])
    nv.nvmlInit()
    device = nv.nvmlDeviceGetHandleByIndex(0)
    models = None
    while True:
        # Keep checking headroom even while waiting for Telegram or idling after a search.
        if not select.select([sys.stdin], [], [], 2)[0]:
            if models is not None and check(False):
                break
            continue
        line = sys.stdin.readline()
        if not line:
            break
        try:
            msg = json.loads(line)
            reason = check(models is None)
            if reason:
                print(json.dumps({"paused": reason}), flush=True)
                break
            if models is None:
                models = Models(Path(sys.argv[1]))
                reason = check(False)
                if reason:
                    print(json.dumps({"paused": reason}), flush=True)
                    break
            if msg["op"] == "probe":
                result = {"ready": True}
            elif msg["op"] == "search":
                result = models.search(msg)
            else:
                result = models.index(msg)
            print(json.dumps(result, allow_nan=False), flush=True)
        except Exception as exc:
            print(json.dumps({"error": type(exc).__name__}), flush=True)
            if models is None:
                raise
