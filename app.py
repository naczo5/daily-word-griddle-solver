#!/usr/bin/env python3
"""Zero-dependency HTTP server for the Daily Word Griddle Solver web UI."""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import mimetypes
import re
import sys
import tempfile
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT_DIR = Path(__file__).resolve().parent
WEB_DIR = ROOT_DIR / "web"
DATA_DIR = ROOT_DIR / "data"

sys.path.insert(0, str(ROOT_DIR))
from scripts.decode_lxd import decode_lxd
from solver.engine import SCRABBLE_VALUES, WWF_VALUES, list_dictionaries, solve_puzzle
from solver.screenshot_parser import parse_screenshot

MAX_BODY_BYTES = 20 * 1024 * 1024  # 20 MB
MAX_UPLOAD_BYTES = 16 * 1024 * 1024  # 16 MB decoded
ALLOWED_DICT_EXTS = {".txt", ".lxd"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write(f"[http] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _check_origin(self) -> None:
        origin = self.headers.get("Origin")
        if not origin:
            return
        parsed_origin = urlparse(origin)
        host = self.headers.get("Host", "")
        if parsed_origin.netloc and host and parsed_origin.netloc != host:
            raise ValueError("Cross-origin POST requests are not allowed.")

    def _read_json(self) -> dict:
        self._check_origin()
        length_raw = self.headers.get("Content-Length", "0")
        try:
            length = int(length_raw)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header.") from exc
        if length <= 0 or length > MAX_BODY_BYTES:
            raise ValueError("Invalid or oversized request body.")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON request body must be an object.")
        return data

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/meta":
            self._send_json(200, {
                "dictionaries": list_dictionaries(),
                "presets": {
                    "wwf": WWF_VALUES,
                    "scrabble": SCRABBLE_VALUES,
                },
                "example": {
                    "name": "GRUDZIEŃ 22, 2026 (Target: 102)",
                    "rows": 4,
                    "cols": 4,
                    "multipliers": [
                        ["", "2W", "", "3L"],
                        ["", "", "2L", ""],
                        ["", "", "", ""],
                        ["", "3L", "", ""],
                    ],
                    "rack": "KILTSHOEUA",
                    "value_preset": "wwf",
                    "dict_id": "csw24",
                },
            })
            return

        # Serve static assets from web/
        rel = "index.html" if path == "/" else path.lstrip("/")
        web_root = WEB_DIR.resolve()
        target = (web_root / rel).resolve()
        if not target.is_relative_to(web_root) or not target.is_file():
            self._send_json(404, {"error": "Not found"})
            return

        mime, _ = mimetypes.guess_type(str(target))
        content = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", f"{mime or 'application/octet-stream'}; charset=utf-8" if (mime or "").startswith("text/") or mime == "application/javascript" else (mime or "application/octet-stream"))
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        try:
            if path == "/api/solve":
                body = self._read_json()
                result = solve_puzzle(
                    multipliers=body["multipliers"],
                    rack=body["rack"],
                    dict_id=body.get("dict_id", "csw24"),
                    tile_values=body.get("tile_values"),
                    value_preset=body.get("value_preset", "wwf"),
                    min_word_len=int(body.get("min_word_len", 2)),
                    require_connected=bool(body.get("require_connected", True)),
                    require_all_tiles=bool(body.get("require_all_tiles", False)),
                    all_tiles_bonus=int(body.get("all_tiles_bonus", 0)),
                    word_mult_mode=body.get("word_mult_mode", "multiplicative"),
                    top_k=int(body.get("top_k", 5)),
                    time_limit_ms=int(body.get("time_limit_ms", 15000)),
                )
                self._send_json(200, result)
                return

            if path == "/api/parse":
                body = self._read_json()
                data_url = str(body.get("image", ""))
                if not data_url:
                    raise ValueError("Missing image data.")
                b64 = data_url.split(",", 1)[1] if "," in data_url else data_url
                try:
                    img_bytes = base64.b64decode(b64, validate=True)
                except (binascii.Error, ValueError) as exc:
                    raise ValueError("Invalid base64 image data.") from exc
                if len(img_bytes) > MAX_UPLOAD_BYTES:
                    raise ValueError("Image exceeds 16 MB limit.")
                rows = max(2, min(8, int(body.get("rows", 4))))
                cols = max(2, min(8, int(body.get("cols", 4))))
                result = parse_screenshot(img_bytes, rows=rows, cols=cols)
                self._send_json(200, result)
                return

            if path == "/api/upload-dict":
                body = self._read_json()
                orig_name = Path(str(body.get("filename", ""))).name
                ext = Path(orig_name).suffix.lower()
                if ext not in ALLOWED_DICT_EXTS:
                    raise ValueError("Only .txt and .lxd dictionary files are supported.")
                data_b64 = str(body.get("data", ""))
                b64 = data_b64.split(",", 1)[1] if "," in data_b64 else data_b64
                try:
                    raw = base64.b64decode(b64, validate=True)
                except (binascii.Error, ValueError) as exc:
                    raise ValueError("Invalid base64 file data.") from exc
                if not raw or len(raw) > MAX_UPLOAD_BYTES:
                    raise ValueError("Dictionary file must be between 1 byte and 16 MB.")

                safe_stem = re.sub(r"[^A-Za-z0-9_-]+", "_", Path(orig_name).stem).strip("._-")[:64] or "custom"
                custom_dir = DATA_DIR / "custom"
                custom_dir.mkdir(parents=True, exist_ok=True)
                out_path = custom_dir / f"{safe_stem}.txt"

                if ext == ".lxd":
                    with tempfile.NamedTemporaryFile(suffix=".lxd", dir=custom_dir) as tmp_lxd:
                        tmp_lxd.write(raw)
                        tmp_lxd.flush()
                        _meta, words = decode_lxd(tmp_lxd.name)
                    if not words:
                        raise ValueError("No valid A-Z words found in uploaded .lxd file.")
                    out_path.write_text("\n".join(words) + "\n", encoding="utf-8")
                    count = len(words)
                else:
                    text = raw.decode("utf-8", errors="ignore")
                    words = sorted({
                        w.strip().upper()
                        for w in text.splitlines()
                        if w.strip().isalpha() and w.strip().isascii()
                    })
                    if not words:
                        raise ValueError("No valid A-Z words found in uploaded file.")
                    out_path.write_text("\n".join(words) + "\n", encoding="utf-8")
                    count = len(words)

                self._send_json(200, {
                    "id": out_path.name,
                    "words": count,
                    "dictionaries": list_dictionaries(),
                })
                return

            self._send_json(404, {"error": "Not found"})
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
        except Exception:
            traceback.print_exc()
            self._send_json(500, {"error": "Internal server error. Check server logs for details."})


def main() -> None:
    parser = argparse.ArgumentParser(description="Daily Word Griddle Solver Web UI")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Daily Word Griddle Solver running at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")


if __name__ == "__main__":
    main()
