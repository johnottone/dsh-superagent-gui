import contextlib
import http.cookiejar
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
from plans import create_plan, update_plan, decide_plan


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
        with self.assertRaisesRegex(ValueError, "plan_revision"):
            create_event("task_started", {"workflow_id": "w", "task_id": "a", "plan_revision": 0})
        self.config["models"]["pricing_usd_per_million_tokens"]["model"] = {"input": 2, "output": 8}
        self.write_config()
        event = append_event(self.root, "token_usage", {
            "workflow_id": "w", "agent": "a", "model": "model",
            "tokens_input": 200, "tokens_output": 100,
        })
        self.assertAlmostEqual(event["cost_usd"], 0.0012)
        self.assertEqual(event["cost_basis"], "configured_estimate")
        self.assertEqual(read_events(self.root), [event])
        task = append_event(self.root, "task_started", {"workflow_id": "w", "task_id": "a", "plan_revision": 2})
        self.assertEqual(read_events(self.root)[-1], task)
        log = self.root / self.config["events"]["path"]
        with log.open("a") as output:
            output.write('{"event":"workflow_started","id":"broken"}\n')
        with self.assertRaisesRegex(ValueError, "Invalid event log"):
            read_events(self.root)

    def test_rejects_linked_event_file(self):
        log = self.root / self.config["events"]["path"]
        log.parent.mkdir(parents=True)
        target = self.root / ".superagent/other"
        target.write_text("unchanged")
        log.symlink_to(target)
        with self.assertRaisesRegex(ValueError, "non-linked file"):
            append_event(self.root, "workflow_started", {"workflow_id": "w"})
        self.assertEqual(target.read_text(), "unchanged")

    def test_start_reuse_events_and_decision_with_python_only(self):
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
        output = io.StringIO()
        with mock.patch.object(cli, "ROOT", self.root), mock.patch.object(cli.subprocess, "Popen", side_effect=capture), \
             mock.patch.dict(os.environ, {"PATH": str(self.root / "empty-path")}), contextlib.redirect_stdout(output):
            cli.start_dashboard()
            token = re.search(r"shown only once\): (\S+)", output.getvalue()).group(1)
            cli.start_dashboard(token)
            self.assertEqual(len(processes), 1)
            url = f'http://127.0.0.1:{self.config["dashboard"]["port"]}'
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                                 urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
            login = urllib.request.Request(url + "/api/login", data=json.dumps({"token": token}).encode(),
                                           headers={"Content-Type": "application/json", "Origin": url,
                                                    "X-Superagent-CSRF": "1"})
            with opener.open(login) as response:
                self.assertEqual(response.status, 200)
            with opener.open(url + "/api/health") as response:
                self.assertEqual(json.load(response)["root"], str(self.root))
            append_event(self.root, "workflow_started", {"workflow_id": "delivery", "agent": "coder"})
            append_event(self.root, "task_started", {"workflow_id": "delivery", "task_id": "review"})
            append_event(self.root, "human_approval_required", {"workflow_id": "delivery", "approval": "publish"})
            data = json.dumps({"workflow_id": "delivery", "approval": "publish", "decision": "granted"}).encode()
            request = urllib.request.Request(url + "/api/approvals", data=data,
                                             headers={"Content-Type": "application/json", "Origin": url,
                                                      "X-Superagent-CSRF": "1"})
            with opener.open(request) as response:
                self.assertEqual(response.status, 201)
            self.assertEqual(cli.await_approval("delivery", "publish", 1, 100)["event"], "human_approval_granted")
            append_event(self.root, "task_completed", {"workflow_id": "delivery", "task_id": "review"})
            append_event(self.root, "workflow_completed", {"workflow_id": "delivery"})
            self.assertEqual(read_events(self.root)[-1]["event"], "workflow_completed")
            self.assertNotIn(token, (self.root / ".superagent/events/dashboard.log").read_text())
            state = self.root / ".superagent/state"
            if state.exists():
                for path in state.rglob("*"):
                    if path.is_file():
                        self.assertNotIn(token.encode(), path.read_bytes())

    def test_start_reports_port_conflict(self):
        with socket.socket() as sock, mock.patch.object(cli, "ROOT", self.root):
            sock.bind(("127.0.0.1", self.config["dashboard"]["port"]))
            sock.listen()
            with self.assertRaisesRegex(RuntimeError, "already in use"):
                cli.start_dashboard()

    def test_repeated_approval_requires_new_decision(self):
        fields = {"workflow_id": "w", "approval": "publish"}
        append_event(self.root, "human_approval_required", fields)
        append_event(self.root, "human_approval_granted", fields)
        append_event(self.root, "human_approval_required", fields)
        with mock.patch.object(cli, "ROOT", self.root):
            with self.assertRaisesRegex(ValueError, "Timed out"):
                cli.await_approval("w", "publish", 1, 100)

    def test_validate_workspace_with_only_the_package(self):
        with mock.patch.object(cli, "ROOT", self.root), contextlib.redirect_stdout(io.StringIO()):
            cli.validate()

    def test_install_preserves_workspace_and_refuses_existing_package(self):
        destination = self.root / "target"
        destination.mkdir()
        (destination / "AGENTS.md").write_text("existing rules")
        (destination / ".github").mkdir()
        (destination / ".github/copilot-instructions.md").write_text("existing copilot instructions")
        with contextlib.redirect_stdout(io.StringIO()):
            cli.install(destination)
        self.assertEqual((destination / "AGENTS.md").read_text(), "existing rules")
        self.assertEqual((destination / ".github/copilot-instructions.md").read_text(), "existing copilot instructions")
        self.assertTrue((destination / ".superagent/AGENTS.md").is_file())
        self.assertFalse((destination / ".superagent/events").exists())
        with self.assertRaises(FileExistsError):
            cli.install(destination)
        with mock.patch.object(cli, "ROOT", destination), contextlib.redirect_stdout(io.StringIO()):
            cli.validate()

    @unittest.skipUnless(shutil.which("git"), "Git is not installed")
    def test_git_workspace_install_keeps_runtime_artifacts_ignored(self):
        destination = self.root / "git-workspace"
        destination.mkdir()
        subprocess.run(["git", "init", "-q", str(destination)], check=True)
        (destination / "project.txt").write_text("existing work")
        with contextlib.redirect_stdout(io.StringIO()):
            cli.install(destination)
        append_event(destination, "workflow_started", {"workflow_id": "test-run"})
        result = subprocess.run(["git", "status", "--short", "--untracked-files=all"],
                                cwd=destination, text=True, capture_output=True, check=True)
        self.assertIn("?? project.txt", result.stdout)
        self.assertIn("?? .superagent/config/config.yaml", result.stdout)
        self.assertNotIn(".superagent/events/", result.stdout)
        self.assertFalse((destination / ".gitignore").exists())

    def test_event_log_cannot_be_configured_outside_package(self):
        self.config["events"]["path"] = "external/events.jsonl"
        self.write_config()
        with self.assertRaisesRegex(ValueError, "inside .superagent"):
            append_event(self.root, "workflow_started", {"workflow_id": "w"})
        self.assertFalse((self.root / "external").exists())

    def test_cli_plan_publication_show_and_timeout(self):
        script = str(self.root / ".superagent/runtime/cli.py")
        plan = {
            "strategy": "Inspect and document the workspace",
            "tasks": [{"id": "inspect", "description": "Inspect project files"}],
            "files": [{"path": "docs/report.md", "purpose": "Record findings"}],
            "expected_results": ["Evidence-backed report"],
            "checks": ["Review report against source"],
        }
        publish = subprocess.run([sys.executable, script, "plan", "publish", "--workflow-id", "analysis"],
                                 input=json.dumps(plan), text=True, capture_output=True, cwd=self.root)
        self.assertEqual(publish.returncode, 0, publish.stderr)
        record = json.loads(publish.stdout)
        self.assertEqual(record["plan"], plan)
        self.assertEqual(record["revision"], 1)
        show = subprocess.run([sys.executable, script, "plan", "show", "--workflow-id", "analysis"],
                              text=True, capture_output=True, cwd=self.root, check=True)
        self.assertEqual(json.loads(show.stdout), record)
        wait = subprocess.run([sys.executable, script, "plan", "await", "--workflow-id", "analysis",
                               "--revision", "1", "--timeout-seconds", "1"],
                              text=True, capture_output=True, cwd=self.root)
        self.assertEqual(wait.returncode, 1)
        self.assertIn("Timed out", wait.stderr)

    def test_cli_plan_wait_rejects_stale_and_denied_revisions(self):
        plan = {"strategy": "Inspect", "tasks": [{"id": "inspect", "description": "Inspect"}],
                "files": [], "expected_results": ["Findings"], "checks": ["Review findings"]}
        create_plan(self.root, "review", plan)
        update_plan(self.root, "review", 1, {**plan, "strategy": "Inspect carefully"})
        script = str(self.root / ".superagent/runtime/cli.py")

        def wait(revision):
            return subprocess.run([sys.executable, script, "plan", "await", "--workflow-id", "review",
                                   "--revision", str(revision), "--timeout-seconds", "1"],
                                  text=True, capture_output=True, cwd=self.root)

        stale = wait(1)
        self.assertEqual(stale.returncode, 3)
        self.assertEqual(json.loads(stale.stdout)["revision"], 2)
        decide_plan(self.root, "review", 2, "rejected")
        denied = wait(2)
        self.assertEqual(denied.returncode, 2)
        self.assertEqual(json.loads(denied.stdout)["decision"], "rejected")

    def test_all_workflow_lifecycles_via_python_only(self):
        env = dict(os.environ, PATH=str(self.root / "empty-path"))
        script = str(self.root / ".superagent/runtime/cli.py")

        def run(*args):
            return subprocess.run([sys.executable, script, *args], env=env, cwd=self.root,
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
