import http.client
import json
import os
import multiprocessing
import sys
import tempfile
import threading
import unittest
from unittest import mock
from pathlib import Path
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / ".superagent" / "runtime"
sys.path.insert(0, str(RUNTIME))

from dashboard_server import DashboardStartupError, create_dashboard_server  # noqa: E402
from events import append_event, read_events  # noqa: E402
import plans  # noqa: E402
from plans import create_plan, get_plan, update_plan, decide_plan, wait_for_decision, PlanConflict  # noqa: E402


PLAN = {"strategy": "Implement safely", "tasks": [{"id": "implement", "description": "Implement"}], "files": [
    {"path": "src/main.py", "purpose": "Add feature"}], "expected_results": ["Works"], "checks": ["Run tests"]}


def race_decision(root, queue):
    try:
        decide_plan(root, "race", 1, "approved")
        queue.put("approved")
    except PlanConflict:
        queue.put("conflict")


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
        status, headers, _ = self.request("/api/login", method="POST",
            headers={"Content-Type": "application/json", "Origin": self.base, "X-Superagent-CSRF": "1"},
            body=json.dumps({"token": self.server.auth_token}).encode())
        self.assertEqual(status, 200)
        self.cookie = headers["Set-Cookie"].split(";", 1)[0]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def request(self, path, *, method="GET", headers=None, body=None):
        headers = dict(headers or {})
        if hasattr(self, "cookie"):
            headers.setdefault("Cookie", self.cookie)
        request = Request(
            f"{self.base}{path}",
            data=body,
            headers=headers,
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
        headers = {"Content-Type": "application/json", "Origin": self.base, "X-Superagent-CSRF": "1"}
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
            headers={"Content-Type": "application/json", "Origin": self.base, "X-Superagent-CSRF": "1"},
            body=b'{"decision":"invalid"}',
        )
        self.assertEqual(status, 400)
        self.assertIn(b"decision must be granted or denied", body)

        status, _headers, _body = self.request(
            "/api/approvals",
            method="POST",
            headers={"Content-Type": "text/plain", "Origin": self.base, "X-Superagent-CSRF": "1"},
            body=b"{}",
        )
        self.assertEqual(status, 400)

    def test_stream_sends_initial_snapshot_and_live_updates(self):
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=3
        )
        connection.request("GET", "/api/stream", headers={"Cookie": self.cookie})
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

    def test_authentication_and_csrf(self):
        status, _, _ = self.request("/api/events", headers={"Cookie": ""})
        self.assertEqual(status, 401)
        status, _, _ = self.request("/api/stream", headers={"Cookie": ""})
        self.assertEqual(status, 401)
        status, headers, _ = self.request("/api/login", method="POST", headers={
            "Origin": self.base, "Content-Type": "application/json", "X-Superagent-CSRF": "1"},
            body=b'{"token":"wrong"}')
        self.assertEqual(status, 401)
        self.assertNotIn("Set-Cookie", headers)
        status, _, _ = self.request("/api/approvals", method="POST", headers={
            "Origin": self.base, "Content-Type": "application/json"}, body=b'{}')
        self.assertEqual(status, 403)
        status, _, _ = self.request("/api/approvals", method="POST", headers={
            "Content-Type": "application/json", "X-Superagent-CSRF": "1"}, body=b'{}')
        self.assertEqual(status, 403)
        self.assertNotIn(self.server.auth_token, repr(list(self.root.rglob("*"))))
        self.assertEqual(list((self.root / ".superagent" / "state").iterdir()), [])

    def test_forwarded_host_and_secure_cookie(self):
        self.server.codespaces_host = "myspace-3082.app.github.dev"
        host = self.server.codespaces_host
        headers = {"Host": host, "Origin": f"https://{host}", "Content-Type": "application/json",
                   "X-Superagent-CSRF": "1"}
        status, response_headers, _ = self.request("/api/login", method="POST", headers=headers,
            body=json.dumps({"token": self.server.auth_token}).encode())
        self.assertEqual(status, 200)
        self.assertIn("HttpOnly", response_headers["Set-Cookie"])
        self.assertIn("SameSite=Strict", response_headers["Set-Cookie"])
        self.assertIn("Secure", response_headers["Set-Cookie"])
        headers["Host"] = "evil.app.github.dev"
        status, _, _ = self.request("/api/login", method="POST", headers=headers, body=b'{}')
        self.assertEqual(status, 403)
        headers["Host"] = host
        headers["Origin"] = f"http://{host}"
        status, _, _ = self.request("/api/login", method="POST", headers=headers, body=b'{}')
        self.assertEqual(status, 403)
        config = {**self.config, "dashboard": {**self.config["dashboard"], "codespaces_host": "*.app.github.dev"}}
        with self.assertRaises(DashboardStartupError):
            create_dashboard_server(self.root, config, 0)

    def test_plan_revision_and_http_decision(self):
        record = create_plan(self.root, "flow/a", PLAN)
        self.assertEqual(record["revision"], 1)
        headers = {"Origin": self.base, "Content-Type": "application/json", "X-Superagent-CSRF": "1"}
        def post(path, payload):
            return self.request(path, method="POST", headers=headers, body=json.dumps(payload).encode())
        status, _, body = self.request("/api/plans")
        self.assertEqual(json.loads(body)["plans"], [record])
        payload = {"workflow_id": "flow/a", "revision": 1, "decision": "approved"}
        self.assertEqual(post("/api/plans/decision", payload)[0], 200)
        self.assertEqual(post("/api/plans/decision", payload)[0], 409)
        edited = {**PLAN, "strategy": "Revised"}
        status, _, body = post("/api/plans/save", {"workflow_id": "flow/a", "revision": 1, "plan": edited})
        self.assertEqual(status, 200)
        self.assertIsNone(json.loads(body)["plan"]["decision"])
        self.assertEqual(post("/api/plans/decision", payload)[0], 409)
        self.assertEqual(wait_for_decision(self.root, "flow/a", 1)["revision"], 2)
        self.assertIsNone(wait_for_decision(self.root, "flow/a", 2, timeout=0))
        payload.update(revision=2, decision="rejected")
        self.assertEqual(post("/api/plans/decision", payload)[0], 200)
        self.assertEqual(wait_for_decision(self.root, "flow/a", 2)["decision"], "rejected")
        stored = get_plan(self.root, "flow/a")
        self.assertEqual(stored["plan"], edited)
        self.assertEqual([(entry["revision"], entry["decision"]) for entry in stored["history"]],
                         [(1, "approved"), (2, "rejected")])
        self.assertEqual(stored["history"][0]["plan"], PLAN)
        self.assertEqual(stored["history"][1]["plan"], edited)

    def test_plan_task_ids_are_valid_and_unique(self):
        for tasks in (
            [],
            ["old style"],
            [{"id": "../ok?", "description": "invalid ID"}],
            [{"id": "same", "description": "one"}, {"id": "same", "description": "two"}],
            [{"id": "good", "description": ""}],
        ):
            with self.subTest(tasks=tasks), self.assertRaises(ValueError):
                create_plan(self.root, "bad", {**PLAN, "tasks": tasks})
        original = create_plan(self.root, "valid", PLAN)
        with self.assertRaises(ValueError):
            update_plan(self.root, "valid", 1, {**PLAN, "tasks": []})
        self.assertEqual(get_plan(self.root, "valid"), original)

    def test_plan_requires_results_and_checks_but_allows_no_files(self):
        for field in ("expected_results", "checks"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                create_plan(self.root, "invalid", {**PLAN, field: []})
        record = create_plan(self.root, "read-only", {**PLAN, "files": []})
        self.assertEqual(record["plan"]["files"], [])
        for field in ("expected_results", "checks"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                update_plan(self.root, "read-only", 1, {**PLAN, field: []})
        self.assertEqual(get_plan(self.root, "read-only"), record)

    def test_concurrent_process_decisions_and_symlink_rejection(self):
        create_plan(self.root, "race", PLAN)
        context = multiprocessing.get_context("spawn")
        queue = context.Queue()
        processes = [context.Process(target=race_decision, args=(self.root, queue)) for _ in range(2)]
        for process in processes:
            process.start()
        for process in processes:
            process.join(5)
            self.assertEqual(process.exitcode, 0)
        self.assertEqual(sorted(queue.get(timeout=1) for _ in processes), ["approved", "conflict"])
        state = self.root / ".superagent" / "state"
        target = self.root / "outside"
        target.write_text("unchanged")
        name = next(state.glob("plan-*.json"))
        name.unlink()
        name.symlink_to(target)
        with self.assertRaises(OSError):
            get_plan(self.root, "race")
        self.assertEqual(target.read_text(), "unchanged")

    def test_state_directory_symlink_and_insecure_mode_are_rejected(self):
        state = self.root / ".superagent" / "state"
        state.chmod(0o755)
        with self.assertRaises(ValueError):
            create_plan(self.root, "unsafe", PLAN)
        state.chmod(0o700)
        state.rmdir()
        outside = self.root / "outside"
        outside.mkdir()
        state.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError):
            create_plan(self.root, "unsafe", PLAN)
        self.assertEqual(list(outside.iterdir()), [])

    def test_storage_fails_closed_without_secure_locking(self):
        with mock.patch.object(plans, "fcntl", None), \
             mock.patch.object(plans.os, "open") as opened:
            with mock.patch.object(plans.os, "supports_dir_fd", {opened}):
                with self.assertRaisesRegex(RuntimeError, "Secure plan storage is unavailable"):
                    plans.ensure_plan_storage(self.root)
            opened.assert_not_called()

    def test_storage_fails_closed_without_descriptor_relative_open(self):
        with mock.patch.object(plans.os, "supports_dir_fd", set()), \
             mock.patch.object(plans.os, "open") as opened:
            with self.assertRaisesRegex(RuntimeError, "Secure plan storage is unavailable"):
                plans.ensure_plan_storage(self.root)
            opened.assert_not_called()


if __name__ == "__main__":
    unittest.main()
