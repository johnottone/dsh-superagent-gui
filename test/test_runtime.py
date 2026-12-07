import contextlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import urllib.request

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / ".superagent/runtime"))
import cli
from events import append_event, create_event, read_events


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix=".runtime-test-", dir=REPO / "test")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        shutil.copytree(REPO / ".superagent", self.root / ".superagent",
                        ignore=shutil.ignore_patterns("events", "__pycache__"))
        self.config_path = self.root / ".superagent/config/config.yaml"
        self.config = json.loads(self.config_path.read_text())
        self.config["dashboard"]["enabled"] = True
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.config["dashboard"]["port"] = sock.getsockname()[1]
        self.write_config()

    def write_config(self):
        self.config_path.write_text(json.dumps(self.config))

    def test_event_validation_cost_and_bad_log(self):
        with self.assertRaisesRegex(ValueError, "task_id"):
            create_event("task_started", {"workflow_id": "w"})
        with self.assertRaisesRegex(ValueError, "tokens_input"):
            create_event("token_usage", {"workflow_id": "w", "agent": "a", "tokens_input": -1})
        self.config["models"]["pricing_usd_per_million_tokens"]["model"] = {"input": 2, "output": 8}
        self.write_config()
        event = append_event(self.root, "token_usage", {
            "workflow_id": "w", "agent": "a", "model": "model",
            "tokens_input": 200, "tokens_output": 100,
        })
        self.assertAlmostEqual(event["cost_usd"], 0.0012)
        self.assertEqual(event["cost_basis"], "configured_estimate")
        self.assertEqual(read_events(self.root), [event])
        log = self.root / self.config["events"]["path"]
        with log.open("a") as output:
            output.write('{"event":"workflow_started","id":"broken"}\n')
        with self.assertRaisesRegex(ValueError, "Invalid event log"):
            read_events(self.root)

    def test_rejects_linked_event_file(self):
        log = self.root / self.config["events"]["path"]
        log.parent.mkdir(parents=True)
        target = self.root / "other"
        target.write_text("unchanged")
        log.symlink_to(target)
        with self.assertRaisesRegex(ValueError, "non-linked file"):
            append_event(self.root, "workflow_started", {"workflow_id": "w"})
        self.assertEqual(target.read_text(), "unchanged")

    def test_start_reuse_events_and_decision_without_node(self):
        processes = []
        original_popen = subprocess.Popen

        def capture(*args, **kwargs):
            process = original_popen(*args, **kwargs)
            processes.append(process)
            return process

        def stop():
            for process in processes:
                if process.poll() is None:
                    process.terminate()
                process.wait(timeout=5)

        self.addCleanup(stop)
        # A PATH with no executables verifies that the complete helper flow needs only Python.
        with mock.patch.object(cli, "ROOT", self.root), mock.patch.object(cli.subprocess, "Popen", side_effect=capture), \
             mock.patch.dict(os.environ, {"PATH": str(self.root / "empty-path")}), contextlib.redirect_stdout(io.StringIO()):
            cli.start_dashboard()
            cli.start_dashboard()
            self.assertEqual(len(processes), 1)
            url = f'http://127.0.0.1:{self.config["dashboard"]["port"]}'
            with urllib.request.urlopen(url + "/api/health") as response:
                self.assertEqual(json.load(response)["root"], str(self.root))
            append_event(self.root, "workflow_started", {"workflow_id": "delivery", "agent": "coder"})
            append_event(self.root, "task_started", {"workflow_id": "delivery", "task_id": "review"})
            append_event(self.root, "human_approval_required", {"workflow_id": "delivery", "approval": "publish"})
            data = json.dumps({"workflow_id": "delivery", "approval": "publish", "decision": "granted"}).encode()
            request = urllib.request.Request(url + "/api/approvals", data=data,
                                             headers={"Content-Type": "application/json", "Origin": url})
            with urllib.request.urlopen(request) as response:
                self.assertEqual(response.status, 201)
            self.assertEqual(cli.await_approval("delivery", "publish", 1, 100)["event"], "human_approval_granted")
            append_event(self.root, "task_completed", {"workflow_id": "delivery", "task_id": "review"})
            append_event(self.root, "workflow_completed", {"workflow_id": "delivery"})
            self.assertEqual(read_events(self.root)[-1]["event"], "workflow_completed")

    def test_start_reports_port_conflict(self):
        with socket.socket() as sock, mock.patch.object(cli, "ROOT", self.root):
            sock.bind(("127.0.0.1", self.config["dashboard"]["port"]))
            sock.listen()
            with self.assertRaisesRegex(RuntimeError, "failed to start"):
                cli.start_dashboard()

    def test_repeated_approval_requires_new_decision(self):
        fields = {"workflow_id": "w", "approval": "publish"}
        append_event(self.root, "human_approval_required", fields)
        append_event(self.root, "human_approval_granted", fields)
        append_event(self.root, "human_approval_required", fields)
        with mock.patch.object(cli, "ROOT", self.root):
            with self.assertRaisesRegex(ValueError, "Timed out"):
                cli.await_approval("w", "publish", 1, 100)

    def test_validate_workspace_with_only_its_configured_integration(self):
        shutil.copy(REPO / "AGENTS.md", self.root)
        self.config["integrations"] = {"generic": "AGENTS.md"}
        self.write_config()
        with mock.patch.object(cli, "ROOT", self.root), contextlib.redirect_stdout(io.StringIO()):
            cli.validate()

    def test_all_workflow_lifecycles_via_cli_without_node(self):
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        (bin_dir / "python3").symlink_to(sys.executable)
        env = dict(os.environ, PATH=str(bin_dir))
        script = str(self.root / ".superagent/runtime/cli.py")

        def run(*args):
            return subprocess.run(["python3", script, *args], env=env, cwd=self.root,
                                  text=True, capture_output=True, check=True)

        for name, relative in self.config["workflows"].items():
            definition = (self.root / relative).read_text()
            steps = re.findall(r"^\s+- id:\s*([\w-]+)\s*$", definition, re.M)
            self.assertTrue(steps, name)
            run("emit", "workflow_started", "--workflow-id", name)
            for step in steps:
                run("emit", "task_started", "--workflow-id", name, "--task-id", step)
                run("emit", "task_completed", "--workflow-id", name, "--task-id", step)
            run("emit", "workflow_completed", "--workflow-id", name)
        events = read_events(self.root)
        self.assertEqual(len([event for event in events if event["event"] == "workflow_completed"]),
                         len(self.config["workflows"]))


if __name__ == "__main__":
    unittest.main()
