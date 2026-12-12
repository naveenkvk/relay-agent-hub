#!/usr/bin/env python3
"""Local embedding service for Relay semantic KB search (Phase 10, W-9).

Runs an all-MiniLM sentence-transformer model on the owner's Mac and
answers Relay's embed requests over localhost HTTP. No paid API, no
cloud: the model is downloaded once (free, ~90 MB) and then runs
fully offline. Trialled on a 2014 8 GB MacBook: ~120-133 MiB loaded,
~31 ms per warm query.

Setup (once):
    python3 -m venv ~/.relay-embeddings
    ~/.relay-embeddings/bin/pip install sentence-transformers
Run:
    ~/.relay-embeddings/bin/python scripts/embeddings-service.py
Then point Relay at it in .env (Relay runs in Docker, this runs on
the host, so host.docker.internal reaches it):
    EMBEDDINGS_URL=http://host.docker.internal:11435/embed

Contract:
    POST /embed  {"model": "...", "texts": ["...", ...]}
              -> {"model": "...", "embeddings": [[...], ...]}
    GET  /healthz -> {"ok": true, "model": "..."}

Binds 127.0.0.1 only. The model loads lazily on first request and
stays resident; stop the process to free the memory — Relay falls
back to keyword search while it is down.
"""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_NAME = os.environ.get("EMBEDDINGS_MODEL", "sentence-transformers/all-MiniLM-L6-v2")
PORT = int(os.environ.get("EMBEDDINGS_PORT", "11435"))

_model = None


def model():
    global _model
    if _model is None:
        from sentence_transformers import SentenceTransformer

        _model = SentenceTransformer(MODEL_NAME)
    return _model


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, payload):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            self._send(200, {"ok": True, "model": MODEL_NAME, "loaded": _model is not None})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/embed":
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("content-length", "0"))
            request = json.loads(self.rfile.read(length) or b"{}")
            texts = request["texts"]
            if not isinstance(texts, list) or not all(isinstance(t, str) for t in texts):
                raise ValueError("texts must be a list of strings")
        except Exception as err:  # noqa: BLE001 - report, don't crash the service
            self._send(400, {"error": f"bad request: {err}"})
            return
        vectors = model().encode(texts, normalize_embeddings=True)
        self._send(200, {"model": MODEL_NAME, "embeddings": [v.tolist() for v in vectors]})

    def log_message(self, fmt, *args):  # keep the terminal quiet
        pass


if __name__ == "__main__":
    print(f"embeddings service on http://127.0.0.1:{PORT} (model {MODEL_NAME}, loads on first request)")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
