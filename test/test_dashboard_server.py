import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / ".superagent" / "runtime"
sys.path.insert(0, str(RUNTIME))

from dashboard_server import DashboardStartupError, create_dashboard_server  # noqa: E402
from events import append_event, read_events  # noqa: E402


class DashboardServerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(
            prefix=".dashboard-test-", dir=Path(__file__).parent
        )
        self.root = Path(self.temporary.name).resolve()
        (self.root / ".superagent" / "config").mkdir(parents=True)
        self.config = {
            "dashboard": {
                "enabled": True,
                "host": "127.0.0.1",
                "port": 0,
                "refresh_ms": 250,
                "event_history": 100,
            },
            "events": {
                "enabled": True,
                "path": ".superagent/events/events.jsonl",
                "max_record_bytes": 16384,
                "max_history": 1000,
            },
        }
        config_path = self.root / ".superagent" / "config" / "config.yaml"
        config_path.write_text(json.dumps(self.config), encoding="utf-8")
        self.server = create_dashboard_server(self.root, self.config, 0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def request(self, path, *, method="GET", headers=None, body=None):
        request = Request(
            f"{self.base}{path}",
            data=body,
            headers=headers or {},
            method=method,
        )
        try:
            response = urlopen(request, timeout=3)
        except Exception as error:
            if hasattr(error, "code"):
                return error.code, error.headers, error.read()
            raise
        with response:
            return response.status, response.headers, response.read()

    def test_assets_events_and_health_api(self):
        status, headers, body = self.request("/")
        self.assertEqual(status, 200)
        self.assertIn("default-src 'none'", headers["Content-Security-Policy"])
        self.assertIn(b"Workflow dashboard", body)

        status, _headers, body = self.request("/api/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"status": "ok", "root": str(self.root)})

        event = append_event(self.root, "workflow_started", {"workflow_id": "test-flow"})
        status, _headers, body = self.request("/api/events")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["events"], [event])

    def test_approval_is_same_origin_and_records_a_human_event(self):
        payload = json.dumps({
            "workflow_id": "review-flow",
            "approval": "publish",
            "decision": "granted",
        }).encode()
        headers = {"Content-Type": "application/json", "Origin": self.base}
        status, _headers, body = self.request(
            "/api/approvals", method="POST", headers=headers, body=payload
        )
        self.assertEqual(status, 201)
        created = json.loads(body)["event"]
        self.assertEqual(created["event"], "human_approval_granted")
        self.assertEqual(read_events(self.root), [created])

        headers["Origin"] = "https://attacker.example"
        status, _headers, _body = self.request(
            "/api/approvals", method="POST", headers=headers, body=payload
        )
        self.assertEqual(status, 403)
        self.assertEqual(read_events(self.root), [created])

    def test_host_validation_and_approval_input_validation(self):
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=3
        )
        connection.request("GET", "/api/health", headers={"Host": "attacker.example"})
        response = connection.getresponse()
        self.assertEqual(response.status, 403)
        response.read()
        connection.close()

        status, _headers, body = self.request(
            "/api/approvals",
            method="POST",
            headers={"Content-Type": "application/json"},
            body=b'{"decision":"invalid"}',
        )
        self.assertEqual(status, 400)
        self.assertIn(b"decision must be granted or denied", body)

        status, _headers, _body = self.request(
            "/api/approvals",
            method="POST",
            headers={"Content-Type": "text/plain"},
            body=b"{}",
        )
        self.assertEqual(status, 415)

    def test_stream_sends_initial_snapshot_and_live_updates(self):
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=3
        )
        connection.request("GET", "/api/stream")
        response = connection.getresponse()
        self.assertEqual(response.status, 200)
        self.assertEqual(response.readline(), b"retry: 1500\n")
        self.assertEqual(response.readline(), b"\n")
        self.assertEqual(response.readline(), b"event: snapshot\n")
        snapshot_line = response.readline().decode("utf-8")
        snapshot = json.loads(snapshot_line.removeprefix("data: ").strip())
        self.assertEqual(snapshot["events"], [])
        response.readline()

        event = append_event(self.root, "workflow_started", {"workflow_id": "live"})
        self.assertEqual(response.readline(), b"event: update\n")
        update_line = response.readline().decode("utf-8")
        update = json.loads(update_line.removeprefix("data: ").strip())
        self.assertEqual(update["events"], [event])
        connection.close()

    def test_disabled_dashboard_fails_before_startup(self):
        config = {**self.config, "dashboard": {**self.config["dashboard"], "enabled": False}}
        with self.assertRaisesRegex(DashboardStartupError, "Dashboard is disabled"):
            create_dashboard_server(self.root, config, 0)


if __name__ == "__main__":
    unittest.main()
