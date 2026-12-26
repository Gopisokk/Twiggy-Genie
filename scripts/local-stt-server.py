"""
Local, free, offline OpenAI-compatible Speech-to-Text server for Twiggy Genie.

Uses faster-whisper (CTranslate2 CPU int8 + bundled PyAV audio decoding — no
system ffmpeg or paid API key required). Supports English (en), Hindi (hi /
Devanagari), and code-switched Hinglish verbatim via task="transcribe".

Usage (after installing faster-whisper in .venv-stt):
  .venv-stt/Scripts/python.exe scripts/local-stt-server.py

Environment variables:
  LOCAL_STT_HOST   Default: 127.0.0.1 (loopback only)
  LOCAL_STT_PORT   Default: 8787
  WHISPER_MODEL    Default: small (options: tiny, base, small, medium)
  WHISPER_THREADS  Default: 4
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from email.parser import BytesParser
from email.policy import default as email_default_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from faster_whisper import WhisperModel

HOST = os.environ.get("LOCAL_STT_HOST", "127.0.0.1")
PORT = int(os.environ.get("LOCAL_STT_PORT", "8787"))
MODEL_NAME = os.environ.get("WHISPER_MODEL", "small")
CPU_THREADS = int(os.environ.get("WHISPER_THREADS", "4"))

MAX_DURATION_SECONDS = float(os.environ.get("MAX_STT_DURATION_SECONDS", "60"))

INITIAL_PROMPT_EN = (
    "Twiggy Genie food order in English. "
    "Common words: paneer, biryani, masala dosa, idli, vada, chaat, "
    "vegetarian, jain, egg, chicken, peanut, dairy, soy, gluten, rupees, order."
)
INITIAL_PROMPT_HINGLISH = (
    "Twiggy Genie mixed Hindi-English Hinglish food order. "
    "Examples: mujhe spicy paneer चाहिए under 300 rupees, bina moongfali, "
    "do masala dosa, veg biryani, jain thali, dairy free, 30 min mein."
)
INITIAL_PROMPT_HI = (
    "ट्विगी जीनी फूड ऑर्डर। पनीर, बिरयानी, मसाला डोसा, इडली, वड़ा, चाट, "
    "शाकाहारी, जैन, अंडा, चिकन, मूंगफली, डेयरी, सोया, तीखा, रुपये, ऑर्डर।"
)

print(
    f"[local-stt] Loading faster-whisper model='{MODEL_NAME}' (cpu, int8, threads={CPU_THREADS})...",
    flush=True,
)
_model = WhisperModel(
    MODEL_NAME,
    device="cpu",
    compute_type="int8",
    cpu_threads=CPU_THREADS,
)
_infer_lock = threading.Lock()
print(f"[local-stt] Ready on http://{HOST}:{PORT}", flush=True)


def _parse_multipart(content_type: str, body: bytes) -> tuple[dict[str, str], bytes | None, str]:
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    msg = BytesParser(policy=email_default_policy).parsebytes(header + body)
    fields: dict[str, str] = {}
    file_bytes: bytes | None = None
    filename = "audio.webm"

    if not msg.is_multipart():
        return fields, None, filename

    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        part_filename = part.get_filename()
        if part_filename or name == "file":
            file_bytes = payload
            if part_filename:
                filename = part_filename
        else:
            fields[name] = payload.decode("utf-8", errors="replace").strip()

    return fields, file_bytes, filename


class SttRequestHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, fmt: str, *args) -> None:  # noqa: A002
        print(f"[local-stt] {self.address_string()} - {fmt % args}", flush=True)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") == "/health":
            self._send_json(
                200,
                {
                    "status": "ok",
                    "provider": "local-faster-whisper",
                    "model": MODEL_NAME,
                    "device": "cpu",
                },
            )
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?")[0].rstrip("/") not in (
            "/audio/transcriptions",
            "/v1/audio/transcriptions",
        ):
            self._send_json(404, {"error": "not_found"})
            return

        content_type = self.headers.get("Content-Type", "")
        if "multipart/form-data" not in content_type.lower():
            self._send_json(400, {"error": "Expected multipart/form-data upload"})
            return

        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0 or content_length > 10 * 1024 * 1024:
            self._send_json(400, {"error": "Invalid audio payload size (max 10 MB)"})
            return

        body = self.rfile.read(content_length)
        fields, file_bytes, filename = _parse_multipart(content_type, body)
        if not file_bytes:
            self._send_json(400, {"error": "Missing audio file field 'file'"})
            return

        raw_lang = fields.get("language", "").strip().lower()
        language = raw_lang if raw_lang in ("en", "hi") else None
        prompt = fields.get("prompt") or (
            INITIAL_PROMPT_HI
            if language == "hi"
            else INITIAL_PROMPT_EN
            if language == "en"
            else INITIAL_PROMPT_HINGLISH
        )

        ext = os.path.splitext(filename)[1] or ".webm"
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
                tmp.write(file_bytes)
                tmp_path = tmp.name

            with _infer_lock:
                segments, info = _model.transcribe(
                    tmp_path,
                    language=language,
                    task="transcribe",  # Preserve Hindi Devanagari verbatim; never translate
                    beam_size=2,
                    condition_on_previous_text=False,
                    no_speech_threshold=0.6,
                    repetition_penalty=1.05,
                    vad_filter=True,
                    initial_prompt=prompt,
                )
                duration_s = float(getattr(info, "duration", 0.0) or 0.0)
                if duration_s > MAX_DURATION_SECONDS:
                    self._send_json(
                        400,
                        {
                            "error": "duration_exceeded",
                            "message": f"Audio duration ({round(duration_s, 1)}s) exceeds max {int(MAX_DURATION_SECONDS)}s.",
                        },
                    )
                    return
                text = " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()

            self._send_json(
                200,
                {
                    "text": text,
                    "language": info.language,
                    "language_probability": round(float(info.language_probability), 3),
                    "duration_seconds": round(duration_s, 2),
                },
            )
        except Exception as exc:  # noqa: BLE001
            self._send_json(
                500,
                {"error": "transcription_failed", "message": str(exc)[:240]},
            )
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), SttRequestHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("[local-stt] Shutting down...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
