"""Standard-library HTTP server for the Superagent workflow dashboard."""

from __future__ import annotations

import json
import re
import secrets
import socket
import threading
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

try:
    from .events import append_event, read_events
    from . import plans
except ImportError:
    from events import append_event, read_events
    import plans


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
_CODESPACES_HOST = re.compile(r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.app\.github\.dev$")
_MAX_BODY_BYTES = 256 * 1024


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

        def _send(self, status: int, body: bytes, content_type: str, headers=None):
            self.send_response(status)
            for name, value in _SECURITY_HEADERS.items():
                self.send_header(name, value)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            if self.close_connection:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _send_json(self, status: int, value, headers=None):
            self._send(status, _json_bytes(value), "application/json; charset=utf-8", headers)

        def _origin(self):
            if len(self.headers.get_all("Host", [])) != 1:
                return None
            host = self.headers["Host"]
            port = self.server.server_address[1]
            local_hosts = (f"127.0.0.1:{port}", f"localhost:{port}")
            if port == 80:
                local_hosts += ("127.0.0.1", "localhost")
            if host in local_hosts:
                return f"http://{host}"
            if self.server.codespaces_host and host == self.server.codespaces_host:
                return f"https://{host}"
            return None

        def _authenticated(self, origin):
            try:
                cookie = SimpleCookie()
                cookie.load(self.headers.get("Cookie", ""))
                session = cookie["superagent_session"].value
            except (KeyError, ValueError):
                return False
            with self.server.sessions_lock:
                return self.server.sessions.get(session) == origin

        def _body(self):
            if self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1:
                self.close_connection = True
                raise ValueError("A single Content-Length is required.")
            if self.headers.get("Content-Type", "").lower().split(";", 1)[0].strip() != "application/json":
                raise ValueError("Content-Type must be application/json.")
            try:
                length = int(self.headers["Content-Length"])
                if length < 0 or length > _MAX_BODY_BYTES:
                    self.close_connection = True
                    raise ValueError("Request body exceeds size limit.")
                raw = self.rfile.read(length)
                if len(raw) != length:
                    raise ValueError("Incomplete request body.")
                body = json.loads(raw.decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("Request body must be an object.")
                return body
            except (UnicodeDecodeError, json.JSONDecodeError) as error:
                raise ValueError("Request body must be valid JSON.") from error

        def _route(self):
            origin = self._origin()
            if origin is None:
                self.close_connection = True
                self._send_json(403, {"error": "Unrecognized dashboard host."})
                return
            origins = self.headers.get_all("Origin", [])
            if len(origins) > 1 or (origins and origins[0] != origin):
                self.close_connection = True
                self._send_json(403, {"error": "Cross-origin requests are not accepted."})
                return
            try:
                url = urlsplit(self.path)
            except ValueError:
                self._send_json(400, {"error": "Invalid request URL."})
                return
            if self.command == "POST":
                if origins != [origin] or self.headers.get("X-Superagent-CSRF") != "1":
                    self.close_connection = True
                    self._send_json(403, {"error": "Same-origin CSRF protection required."})
                    return
                if url.path != "/api/login" and not self._authenticated(origin):
                    self.close_connection = True
                    self._send_json(401, {"error": "Authentication required."})
                    return
                try:
                    body = self._body()
                    if url.path == "/api/login":
                        token = body.get("token")
                        if not isinstance(token, str) or not secrets.compare_digest(token, self.server.auth_token):
                            self._send_json(401, {"error": "Invalid token."})
                            return
                        session = secrets.token_urlsafe(32)
                        with self.server.sessions_lock:
                            self.server.sessions[session] = origin
                        cookie = f"superagent_session={session}; Path=/; HttpOnly; SameSite=Strict"
                        if origin.startswith("https://"):
                            cookie += "; Secure"
                        self._send_json(200, {"status": "ok"}, {"Set-Cookie": cookie})
                    elif url.path == "/api/approvals":
                        self._approval(body)
                    elif url.path == "/api/plans/save":
                        record = plans.update_plan(root, body.get("workflow_id"), body.get("revision"), body.get("plan"))
                        self._send_json(200, {"plan": record})
                    elif url.path == "/api/plans/decision":
                        record = plans.decide_plan(root, body.get("workflow_id"), body.get("revision"), body.get("decision"))
                        self._send_json(200, {"plan": record})
                    else:
                        self._send_json(404, {"error": "Not found."})
                except plans.PlanConflict as error:
                    self._send_json(409, {"error": str(error)})
                except (ValueError, TypeError) as error:
                    self.close_connection = True
                    self._send_json(400, {"error": str(error)})
                except OSError:
                    self._send_json(500, {"error": "Dashboard state unavailable."})
                return
            if self.command != "GET":
                self._send_json(405, {"error": "Only GET is supported."})
                return
            if url.path.startswith("/api/") and not self._authenticated(origin):
                self._send_json(401, {"error": "Authentication required."})
                return
            if url.path == "/api/plans":
                try:
                    self._send_json(200, {"plans": plans.list_plans(root)})
                except (OSError, ValueError, RuntimeError):
                    self._send_json(500, {"error": "Dashboard state unavailable."})
                return
            if url.path == "/api/events":
                try:
                    limit = _limit_from_request(url.query, event_history)
                    self._send_json(200, {"events": read_events(root, limit=limit)})
                except (OSError, ValueError, KeyError, TypeError) as error:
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

        def _approval(self, body):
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
            except (ValueError, TypeError) as error:
                self._send_json(400, {"error": str(error)})
            except (OSError, KeyError) as error:
                self._send_json(500, {"error": f"Could not record approval: {error}"})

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
            except (ValueError, KeyError, TypeError) as error:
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
    try:
        plans.ensure_plan_storage(root)
    except (OSError, ValueError, RuntimeError) as error:
        raise DashboardStartupError(f"Secure plan storage unavailable: {error}") from error
    configured_port = (config.get("dashboard") or {}).get("port", 0)
    codespaces_host = (config.get("dashboard") or {}).get("codespaces_host")
    if codespaces_host is not None and (not isinstance(codespaces_host, str) or not _CODESPACES_HOST.fullmatch(codespaces_host)):
        raise DashboardStartupError("codespaces_host must be an exact lowercase app.github.dev hostname.")
    bind_port = configured_port if port is None else port
    if not isinstance(bind_port, int) or isinstance(bind_port, bool) or not 0 <= bind_port <= 65535:
        raise DashboardStartupError("Dashboard port must be 0-65535.")

    class LoopbackServer(ThreadingHTTPServer):
        address_family = socket.AF_INET
        daemon_threads = True
        allow_reuse_address = True

        def __init__(self):
            self.dashboard_stopping = threading.Event()
            self.codespaces_host = codespaces_host
            self.auth_token = secrets.token_urlsafe(32)
            self.sessions = {}
            self.sessions_lock = threading.Lock()
            super().__init__(("127.0.0.1", bind_port), _handler_for(root, config))

        def shutdown(self):
            self.dashboard_stopping.set()
            return super().shutdown()

    try:
        return LoopbackServer()
    except (OSError, ValueError, RuntimeError) as error:
        raise DashboardStartupError(f"Could not start dashboard server: {error}") from error


__all__ = ["DashboardStartupError", "create_dashboard_server"]
