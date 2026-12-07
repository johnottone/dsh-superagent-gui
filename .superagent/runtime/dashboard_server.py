"""Standard-library HTTP server for the Superagent workflow dashboard."""

from __future__ import annotations

import json
import re
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

try:
    from .events import append_event, read_events
except ImportError:
    from events import append_event, read_events


_DASHBOARD_DIR = Path(__file__).resolve().parent.parent / "dashboard"
_PUBLIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
}
_SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
        "base-uri 'none'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}
_LOOPBACK_HOST = re.compile(r"^(localhost|127\.0\.0\.1)(:\d{1,5})?$")
_MAX_BODY_BYTES = 4096


class DashboardStartupError(RuntimeError):
    """Raised when dashboard configuration prevents server startup."""


def _load_config(root: Path) -> dict:
    config_path = root / ".superagent" / "config" / "config.yaml"
    with config_path.open("r", encoding="utf-8") as config_file:
        config = json.load(config_file)
    if not isinstance(config, dict):
        raise ValueError("Dashboard configuration must be a JSON object.")
    return config


def _json_bytes(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _limit_from_request(query: str, default: int) -> int:
    values = parse_qs(query, keep_blank_values=True).get("limit")
    if not values:
        return default
    value = values[-1]
    try:
        return int(value)
    except ValueError as error:
        raise ValueError("Event limit must be from 1 to 10000.") from error


def _handler_for(root: Path, config: dict):
    dashboard = config.get("dashboard") or {}
    event_history = dashboard.get("event_history", 1000)
    refresh_ms = max(250, dashboard.get("refresh_ms", 500))

    class DashboardHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "SuperagentDashboard"

        def log_message(self, _format, *_args):
            return

        def _send(self, status: int, body: bytes, content_type: str):
            self.send_response(status)
            for name, value in _SECURITY_HEADERS.items():
                self.send_header(name, value)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, status: int, value):
            self._send(status, _json_bytes(value), "application/json; charset=utf-8")

        def _route(self):
            if not _LOOPBACK_HOST.fullmatch(self.headers.get("Host", "")):
                self._send_json(403, {"error": "Dashboard accepts loopback Host headers only."})
                return
            try:
                url = urlsplit(self.path)
            except ValueError:
                self._send_json(400, {"error": "Invalid request URL."})
                return
            if self.command == "POST" and url.path == "/api/approvals":
                self._approval()
                return
            if self.command != "GET":
                self._send_json(405, {"error": "Only GET is supported."})
                return
            if url.path == "/api/events":
                try:
                    limit = _limit_from_request(url.query, event_history)
                    self._send_json(200, {"events": read_events(root, limit=limit)})
                except Exception as error:
                    self._send_json(500, {"error": str(error)})
                return
            if url.path == "/api/health":
                self._send_json(200, {"status": "ok", "root": str(root)})
                return
            if url.path == "/api/stream":
                self._stream()
                return
            asset = _PUBLIC_FILES.get(url.path)
            if not asset:
                self._send_json(404, {"error": "Not found."})
                return
            try:
                body = (_DASHBOARD_DIR / asset[0]).read_bytes()
                self._send(200, body, asset[1])
            except OSError as error:
                self._send_json(500, {"error": f"Could not read dashboard asset: {error}"})

        def _approval(self):
            origin = self.headers.get("Origin")
            host = self.headers.get("Host", "")
            if origin and origin != f"http://{host}":
                self._send_json(403, {"error": "Cross-origin requests are not accepted."})
                return
            content_type = self.headers.get("Content-Type", "").lower()
            if not content_type.startswith("application/json"):
                self._send_json(415, {"error": "Content-Type must be application/json."})
                return
            if self.headers.get("Transfer-Encoding"):
                self.close_connection = True
                self._send_json(400, {"error": "Request body must be valid JSON."})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length < 0:
                    raise ValueError
                if length > _MAX_BODY_BYTES:
                    self.close_connection = True
                    raise ValueError("Request body exceeds 4 KB.")
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError("Request body must be valid JSON.")
                body = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._send_json(400, {"error": "Request body must be valid JSON."})
                return
            except ValueError as error:
                message = str(error) or "Request body must be valid JSON."
                self._send_json(400, {"error": message})
                return
            try:
                decision = body.get("decision") if isinstance(body, dict) else None
                if decision not in ("granted", "denied"):
                    raise ValueError("decision must be granted or denied.")
                approval = body.get("approval")
                event = append_event(root, f"human_approval_{decision}", {
                    "workflow_id": body.get("workflow_id"),
                    "approval": approval,
                    "message": f"{'Approved' if decision == 'granted' else 'Denied'}: {approval}",
                })
                self._send_json(201, {"event": event})
            except Exception as error:
                self._send_json(400, {"error": str(error)})

        def _stream(self):
            self.send_response(200)
            for name, value in _SECURITY_HEADERS.items():
                self.send_header(name, value)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            def write_event(name: str, value):
                self.wfile.write(f"event: {name}\ndata: ".encode("utf-8"))
                self.wfile.write(_json_bytes(value))
                self.wfile.write(b"\n\n")
                self.wfile.flush()

            try:
                self.wfile.write(b"retry: 1500\n\n")
                current = read_events(root, limit=event_history)
                write_event("snapshot", {"events": current})
                known_ids = {event["id"] for event in current}
                while not self.server.dashboard_stopping.is_set():
                    time.sleep(refresh_ms / 1000)
                    latest = read_events(root, limit=event_history)
                    fresh = [event for event in latest if event.get("id") not in known_ids]
                    if not fresh:
                        continue
                    known_ids.update(event["id"] for event in fresh)
                    if len(known_ids) > event_history * 2:
                        known_ids = {event["id"] for event in latest}
                    write_event("update", {"events": fresh})
            except (BrokenPipeError, ConnectionResetError, OSError):
                return
            except Exception as error:
                try:
                    write_event("stream-error", {"message": str(error)})
                except OSError:
                    return

        def do_GET(self):
            self._route()

        def do_POST(self):
            self._route()

        def do_HEAD(self):
            self._route()

    return DashboardHandler


def create_dashboard_server(root, config=None, port=None):
    """Create, but do not start, a loopback-only dashboard HTTP server.

    The returned ``ThreadingHTTPServer`` follows the standard-library lifecycle:
    inspect ``server_address``, call ``serve_forever()``, then ``shutdown()`` and
    ``server_close()``. Its handler serves the dashboard API and static assets.
    """
    root = Path(root).resolve(strict=True)
    config = config if config is not None else _load_config(root)
    if (config.get("dashboard") or {}).get("enabled") is not True:
        raise DashboardStartupError(
            "Dashboard is disabled. Set dashboard.enabled to true in "
            ".superagent/config/config.yaml."
        )
    configured_port = (config.get("dashboard") or {}).get("port", 0)
    bind_port = configured_port if port is None else port
    if not isinstance(bind_port, int) or isinstance(bind_port, bool) or not 0 <= bind_port <= 65535:
        raise DashboardStartupError("Dashboard port must be 0-65535.")

    class LoopbackServer(ThreadingHTTPServer):
        address_family = socket.AF_INET
        daemon_threads = True
        allow_reuse_address = True

        def __init__(self):
            self.dashboard_stopping = threading.Event()
            super().__init__(("127.0.0.1", bind_port), _handler_for(root, config))

        def shutdown(self):
            self.dashboard_stopping.set()
            return super().shutdown()

    try:
        return LoopbackServer()
    except OSError as error:
        raise DashboardStartupError(f"Could not start dashboard server: {error}") from error


__all__ = ["DashboardStartupError", "create_dashboard_server"]
