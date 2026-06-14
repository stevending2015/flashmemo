#!/usr/bin/env python3
"""
FlashMemo ASR Worker — runs on host (Debian), loads SenseVoice once,
serves transcription requests from the container on localhost:5231.
"""
import json
import subprocess
import sys
import tempfile
import os
from http.server import HTTPServer, BaseHTTPRequestHandler

# ---- Config ----
SHERPA_BIN = "/opt/memos/tools/bin/sherpa-onnx-offline"
FFMPEG_BIN = "/opt/memos/tools/bin/ffmpeg"
TOKENS = "/opt/memos/tools/models/sensevoice-small/tokens.txt"
SENSEVOICE_MODEL = "/opt/memos/tools/models/sensevoice-small/model.int8.onnx"
PORT = 5231

class ASRHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            status = {}
            for name, path in [("sherpa-onnx", SHERPA_BIN), ("ffmpeg", FFMPEG_BIN),
                                ("model", SENSEVOICE_MODEL), ("tokens", TOKENS)]:
                status[name] = "ok" if os.path.exists(path) else "not found"
            self.send_json(status)
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path != "/transcribe":
            self.send_error(404)
            return

        content_length = int(self.headers.get("Content-Length", 0))
        if content_length == 0:
            self.send_json({"error": "no audio data"}, 400)
            return
        if content_length > 10 * 1024 * 1024:  # 10MB max
            self.send_json({"error": "audio too large (max 10MB)"}, 413)
            return

        audio_data = self.rfile.read(content_length)

        # Save to temp file
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
            f.write(audio_data)
            wav_path = f.name

        try:
            result = subprocess.run(
                [SHERPA_BIN, f"--tokens={TOKENS}",
                 f"--sense-voice-model={SENSEVOICE_MODEL}",
                 "--num-threads=1", wav_path],
                capture_output=True, text=True, timeout=120
            )
            output = result.stdout.strip()
            if result.returncode != 0 or not output:
                self.send_json({"error": "ASR failed", "stderr": result.stderr[:500]}, 500)
                return

            # Parse SenseVoice JSON output
            parsed = json.loads(output)
            self.send_json({"text": parsed.get("text", ""), "lang": parsed.get("lang", "").strip("<>|")})
        except json.JSONDecodeError:
            self.send_json({"text": output, "lang": "zh"})
        except subprocess.TimeoutExpired:
            self.send_json({"error": "ASR timeout"}, 504)
        except Exception as e:
            self.send_json({"error": str(e)}, 500)
        finally:
            os.unlink(wav_path)

    def send_json(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        print(f"[ASR] {args[0]}", flush=True)

if __name__ == "__main__":
    # Quick health check on startup
    if not os.path.exists(SHERPA_BIN):
        print(f"FATAL: sherpa-onnx binary not found at {SHERPA_BIN}", file=sys.stderr)
        sys.exit(1)
    if not os.path.exists(SENSEVOICE_MODEL):
        print(f"FATAL: model not found at {SENSEVOICE_MODEL}", file=sys.stderr)
        sys.exit(1)

    server = HTTPServer(("127.0.0.1", PORT), ASRHandler)
    print(f"FlashMemo ASR Worker listening on 127.0.0.1:{PORT}", flush=True)
    server.serve_forever()
