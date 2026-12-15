"""Tiny local HTTP server that speaks with the Yu Perennia bot's own Kokoro setup.

Started hidden by Miku Companion with the bot's .venv python:
    python kokoro_server.py <bot_dir> <port>

It imports the bot's src/voice/kokoro_engine.py (same model files in <bot_dir>/models/kokoro, same
voice-spec syntax: blends, @speed, ^pitch) and reads the voice list + default voice from the bot's
config/commands/tts_config.yaml. Nothing in the bot folder is modified.

GET /voices            -> {"default": "<spec>", "voices": [{"key","label","id"}...]}
GET /tts?text=..&voice=<spec, optional>  -> audio/wav
GET /health            -> ok (after the model is loaded)

Requests are served in parallel: the bot's engine allows one synthesis at a time (a global lock), so this server
keeps its own small pool of model instances (the engine's loaded one first, more created on demand up to
MAX_WORKERS). Text-to-phoneme (espeak) isn't thread-safe and is serialized; the ONNX inference runs concurrently.
If the engine's internals ever change, it falls back to the engine's own synthesize_to_file.
"""
import io
import json
import os
import queue
import sys
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BOT_DIR = Path(sys.argv[1]).resolve()
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8358
sys.path.insert(0, str(BOT_DIR / "src"))
os.environ.setdefault("KOKORO_MODEL_DIR", str(BOT_DIR / "models" / "kokoro"))

from voice import kokoro_engine  # noqa: E402  (the bot's own engine)

PREFIX = "kokoro:"


def load_voices():
    import yaml

    cfg_path = BOT_DIR / "config" / "commands" / "tts_config.yaml"
    try:
        cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    except Exception:
        cfg = {}
    voices = []
    for key, v in (cfg.get("voices") or {}).items():
        vid = str((v or {}).get("id", ""))
        if vid.startswith(PREFIX):
            voices.append({"key": key, "label": v.get("label", key), "id": vid[len(PREFIX):]})
    default_key = (cfg.get("settings") or {}).get("default-voice")
    default = next((v["id"] for v in voices if v["key"] == default_key), None)
    if not default:
        default = voices[0]["id"] if voices else "af_heart"
    return {"default": default, "default_key": default_key, "voices": voices}


VOICES = load_voices()
kokoro_engine.preload()  # load the model before reporting healthy

MAX_WORKERS = 5
_pool = queue.LifoQueue()
_made = 0
_made_lock = threading.Lock()
_phoneme_lock = threading.Lock()


def _new_instance(first):
    if first:
        return kokoro_engine._load()  # the instance the engine already loaded
    import onnxruntime as ort
    from kokoro_onnx import Kokoro

    sess = ort.InferenceSession(
        str(kokoro_engine.MODEL_DIR / kokoro_engine.MODEL_FILE), providers=["CPUExecutionProvider"]
    )
    return Kokoro.from_session(sess, str(kokoro_engine.MODEL_DIR / kokoro_engine.VOICES_FILE))


def _take():
    global _made
    try:
        return _pool.get_nowait()
    except queue.Empty:
        pass
    with _made_lock:
        if _made < MAX_WORKERS:
            _made += 1
            return _new_instance(_made == 1)
    return _pool.get()


def synth_wav(text, spec):
    """WAV bytes for `text`, same voice-spec handling as the engine's synthesize_to_file, but concurrent."""
    import numpy as np

    try:
        pairs, speed, pitch = kokoro_engine._parse(spec)
    except AttributeError:
        return None
    lang = "en-gb" if pairs[0][0].startswith("b") else "en-us"
    synth_speed = min(max(speed / pitch, 0.5), 2.0)  # see synthesize_to_file: pitch via sample rate
    k = _take()
    try:
        with _phoneme_lock:
            phonemes = k.tokenizer.phonemize(text, lang)
        samples, rate = k.create(phonemes, voice=kokoro_engine._style(k, pairs), speed=synth_speed, lang=lang, is_phonemes=True)
    finally:
        _pool.put(k)
    pcm = (np.clip(np.asarray(samples, dtype="float32"), -1.0, 1.0) * 32767).astype("<i2")
    if pcm.size == 0:
        raise RuntimeError("Kokoro returned no audio")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(int(rate * pitch))
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlparse(self.path)
        q = parse_qs(url.query)
        try:
            if url.path == "/health":
                return self._send(200, b"ok", "text/plain")
            if url.path == "/voices":
                return self._send(200, json.dumps(VOICES).encode(), "application/json")
            if url.path == "/tts":
                text = (q.get("text") or [""])[0].strip()
                spec = (q.get("voice") or [""])[0].strip() or VOICES["default"]
                if not text:
                    return self._send(400, b"empty text", "text/plain")
                data = None
                try:
                    data = synth_wav(text, spec)
                except AttributeError:
                    data = None  # engine internals changed: use its public function instead
                if data is None:
                    path = kokoro_engine.synthesize_to_file(text, spec)
                    try:
                        data = Path(path).read_bytes()
                    finally:
                        try:
                            os.remove(path)
                        except OSError:
                            pass
                return self._send(200, data, "audio/wav")
            self._send(404, b"not found", "text/plain")
        except Exception as e:
            self._send(500, f"{type(e).__name__}: {e}".encode(), "text/plain")


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
