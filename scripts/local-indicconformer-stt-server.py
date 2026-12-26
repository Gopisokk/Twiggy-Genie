"""
EXPERIMENTAL / OPTIONAL Hindi-specific STT server using AI4Bharat IndicConformerASR.

NOT enabled by default and NOT verified in this environment without Hugging Face
gated-repo access (HF_TOKEN), PyTorch, and AI4Bharat's model weights.

Why optional / experimental:
  - License: MIT (model repo on Hugging Face is gated; accept terms & pass HF_TOKEN)
  - Input: expects 16 kHz mono WAV audio
  - Strength: native Hindi Devanagari ASR
  - Limitation: standard IndicConformer is primarily monolingual per target language
    and generally weaker than Whisper Large v3 Turbo on mid-sentence Hinglish
    code-switching (English + Hindi in one sentence).

Contract matches scripts/local-stt-server.py & OpenAI audio/transcriptions so it
can be pointed to via STT_API_URL=http://127.0.0.1:8788/audio/transcriptions.

Install (separate venv recommended):
  pip install torch torchaudio transformers huggingface_hub
  huggingface-cli login
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from email.parser import BytesParser
from email.policy import default as email_default_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("INDIC_STT_HOST", "127.0.0.1")
PORT = int(os.environ.get("INDIC_STT_PORT", "8788"))
MODEL_ID = os.environ.get(
    "INDIC_CONFORMER_MODEL",
    "ai4bharat/indic-conformer-600m-multilingual",
)
MAX_BYTES = 5 * 1024 * 1024
MAX_DURATION_S = 60.0

_model = None
_torch = None
_torchaudio = None
_infer_lock = threading.Lock()


def _load_model() -> None:
    global _model, _torch, _torchaudio  # noqa: PLW0603
    import torch  # type: ignore[import-not-found]
    import torchaudio  # type: ignore[import-not-found]
    from transformers import AutoModel  # type: ignore[import-not-found]

    _torch = torch
    _torchaudio = torchaudio
    print(f"[indicconformer] Loading '{MODEL_ID}' (HF_TOKEN required if gated)...", flush=True)
    _model = AutoModel.from_pretrained(MODEL_ID, trust_remote_code=True)
    _model.eval()
    print(f"[indicconformer] Ready on http://{HOST}:{PORT}", flush=True)


def _parse_multipart(content_type: str, body: bytes) -> tuple[dict[str, str], bytes | None]:
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1")
    msg = BytesParser(policy=email_default_policy).parsebytes(header + body)
    fields: dict[str, str] = {}
    file_bytes: bytes | None = None
    if not msg.is_multipart():
        return fields, None
    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        if part.get_filename() or name == "file":
            file_bytes = payload
        else:
            fields[name] = payload.decode("utf-8", errors="replace").strip()
    return fields, file_bytes


class IndicHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/") == "/health":
            self._send_json(
                200,
                {
                    "status": "ok" if _model is not None else "unavailable",
                    "provider": "local-indicconformer-experimental",
                    "model": MODEL_ID,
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

        if _model is None or _torch is None or _torchaudio is None:
            self._send_json(503, {"error": "model_not_loaded"})
            return

        content_type = self.headers.get("Content-Type", "")
        content_length = int(self.headers.get("Content-Length", "0"))
        if content_length <= 0 or content_length > MAX_BYTES:
            self._send_json(400, {"error": "invalid_payload_size"})
            return

        body = self.rfile.read(content_length)
        fields, file_bytes = _parse_multipart(content_type, body)
        if not file_bytes:
            self._send_json(400, {"error": "missing_file"})
            return

        lang = "hi" if fields.get("language", "hi").lower().startswith("hi") else "en"
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
                tmp.write(file_bytes)
                tmp_path = tmp.name

            wav, sr = _torchaudio.load(tmp_path)
            if wav.shape[0] > 1:
                wav = _torch.mean(wav, dim=0, keepdim=True)
            if sr != 16000:
                wav = _torchaudio.functional.resample(wav, sr, 16000)
                sr = 16000
            duration_s = float(wav.shape[-1]) / float(sr)
            if duration_s > MAX_DURATION_S:
                self._send_json(400, {"error": "duration_exceeded"})
                return

            with _infer_lock, _torch.inference_mode():
                transcript = _model(wav, lang, "ctc")

            self._send_json(
                200,
                {
                    "text": str(transcript).strip(),
                    "language": lang,
                    "duration_seconds": round(duration_s, 2),
                },
            )
        except Exception as exc:  # noqa: BLE001
            self._send_json(500, {"error": "transcription_failed", "message": str(exc)[:240]})
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


def main() -> None:
    _load_model()
    server = ThreadingHTTPServer((HOST, PORT), IndicHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("[indicconformer] Shutting down...", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
