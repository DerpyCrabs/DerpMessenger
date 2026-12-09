#!/usr/bin/env python3
"""Persistent JSON-lines voice transcription worker powered by faster-whisper.

Uses deepdml/faster-whisper-large-v3-turbo-ct2 by default:
- CUDA (int8_float16): ~1.3-1.8 GB VRAM (well under 6 GB), fast inference.
- Automatic CPU fallback (int8): ~1.2-1.5 GB RAM when CUDA is unavailable.
- Strong Russian and multilingual accuracy with punctuation and Silero VAD.
"""

from __future__ import annotations

import ctypes
import glob
import json
import os
import site
import subprocess
import sys
import time
import traceback

import numpy as np


def _preload_nvidia_libs() -> None:
    """Preload pip-installed CUDA/cuDNN shared libraries so CTranslate2 finds them."""
    search_roots = []
    try:
        search_roots.extend(site.getsitepackages())
    except Exception:
        pass
    try:
        user_site = site.getusersitepackages()
        if user_site:
            search_roots.append(user_site)
    except Exception:
        pass

    patterns = [
        "nvidia/cublas/lib/libcublas*.so.*",
        "nvidia/cudnn/lib/libcudnn*.so.*",
        "nvidia/cuda_nvrtc/lib/libnvrtc*.so.*",
    ]
    loaded = set()
    for root in search_roots:
        for pattern in patterns:
            for path in sorted(glob.glob(os.path.join(root, pattern))):
                if path in loaded or not os.path.isfile(path):
                    continue
                try:
                    ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
                    loaded.add(path)
                except OSError:
                    pass


def _log(msg: str) -> None:
    sys.stderr.write(f"[voice-transcribe-worker] {msg}\n")
    sys.stderr.flush()


def _send(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _decode_audio_ffmpeg(audio_path: str) -> np.ndarray:
    """Decode any audio/video container to 16kHz mono float32 PCM via ffmpeg."""
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-threads",
        "0",
        "-i",
        audio_path,
        "-f",
        "s16le",
        "-ac",
        "1",
        "-acodec",
        "pcm_s16le",
        "-ar",
        "16000",
        "-",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg decode failed (exit {proc.returncode}): {err}")
    return np.frombuffer(proc.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def _load_model():
    _preload_nvidia_libs()
    from faster_whisper import WhisperModel

    model_name = os.environ.get("DERP_TRANSCRIBE_MODEL") or "deepdml/faster-whisper-large-v3-turbo-ct2"
    requested_device = (os.environ.get("DERP_TRANSCRIBE_DEVICE") or "auto").strip().lower()
    requested_compute = (os.environ.get("DERP_TRANSCRIBE_COMPUTE_TYPE") or "auto").strip().lower()
    cpu_threads = int(os.environ.get("DERP_TRANSCRIBE_CPU_THREADS") or min(8, os.cpu_count() or 4))

    def try_load(device: str, compute_type: str):
        t0 = time.monotonic()
        kwargs = {
            "device": device,
            "compute_type": compute_type,
        }
        if device == "cpu":
            kwargs["cpu_threads"] = max(1, cpu_threads)
        model = WhisperModel(model_name, **kwargs)
        elapsed = round(time.monotonic() - t0, 2)
        _log(f"loaded model={model_name} device={device} compute_type={compute_type} in {elapsed}s")
        return model, model_name, device, compute_type

    if requested_device == "cpu":
        compute = "int8" if requested_compute == "auto" else requested_compute
        return try_load("cpu", compute)

    if requested_device == "cuda":
        compute = "int8_float16" if requested_compute == "auto" else requested_compute
        return try_load("cuda", compute)

    # Auto mode: prefer CUDA int8_float16 (<= 2 GB VRAM), fall back gracefully to CPU int8.
    cuda_compute = "int8_float16" if requested_compute == "auto" else requested_compute
    try:
        return try_load("cuda", cuda_compute)
    except Exception as exc:
        _log(f"CUDA unavailable ({exc}); falling back to CPU int8")
        cpu_compute = "int8" if requested_compute == "auto" else requested_compute
        return try_load("cpu", cpu_compute)


def main() -> int:
    default_language = (os.environ.get("DERP_TRANSCRIBE_LANGUAGE") or "").strip() or None
    model = None
    model_name = ""
    active_device = ""
    active_compute = ""

    def ensure_model():
        nonlocal model, model_name, active_device, active_compute
        if model is None:
            model, model_name, active_device, active_compute = _load_model()
        return model

    _send({"ready": True})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")
            if cmd == "shutdown":
                _send({"id": req_id, "ok": True})
                return 0
            if cmd == "ping":
                ensure_model()
                _send(
                    {
                        "id": req_id,
                        "ok": True,
                        "model": model_name,
                        "device": active_device,
                        "computeType": active_compute,
                    }
                )
                continue

            audio_path = req.get("audioPath") or req.get("audio_path")
            if not audio_path or not isinstance(audio_path, str):
                _send({"id": req_id, "ok": False, "error": "Missing audioPath"})
                continue
            if not os.path.isfile(audio_path):
                _send({"id": req_id, "ok": False, "error": f"Audio file not found: {audio_path}"})
                continue

            language = req.get("language")
            if isinstance(language, str):
                language = language.strip() or None
            else:
                language = None
            lang_arg = language or default_language

            whisper = ensure_model()
            t0 = time.monotonic()
            audio = _decode_audio_ffmpeg(audio_path)
            segments, info = whisper.transcribe(
                audio,
                language=lang_arg,
                beam_size=5,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 500},
                condition_on_previous_text=True,
            )
            parts = []
            for segment in segments:
                piece = (segment.text or "").strip()
                if piece:
                    parts.append(piece)
            text = " ".join(parts).strip()
            elapsed_ms = int((time.monotonic() - t0) * 1000)

            _send(
                {
                    "id": req_id,
                    "ok": True,
                    "text": text,
                    "language": getattr(info, "language", None) or lang_arg or "",
                    "languageProbability": round(float(getattr(info, "language_probability", 0.0) or 0.0), 3),
                    "duration": round(float(getattr(info, "duration", 0.0) or 0.0), 2),
                    "model": model_name,
                    "device": active_device,
                    "ms": elapsed_ms,
                }
            )
        except Exception as exc:
            _log(traceback.format_exc())
            _send({"id": req_id, "ok": False, "error": str(exc) or "Transcription failed"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
