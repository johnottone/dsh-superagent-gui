#!/usr/bin/env python3
"""Superagent's dependency-free workspace commands."""

import argparse
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

from events import EVENT_TYPES, append_event, event_path, load_config, read_events

ROOT = Path(__file__).resolve().parents[2]


def validate():
    config = load_config(ROOT)
    required = {
        "AGENTS.md",
        ".superagent/config/config.yaml", ".superagent/dashboard/index.html",
        ".superagent/dashboard/app.js", ".superagent/dashboard/styles.css",
        ".superagent/runtime/cli.py", ".superagent/runtime/events.py",
        ".superagent/runtime/dashboard_server.py",
        ".superagent/knowledge/architecture.md", ".superagent/knowledge/capabilities.md",
        ".superagent/memory/README.md",
    }
    for area in ("agents", "workflows", "prompts", "memory", "models", "dashboard",
                 "events", "integrations", "git", "reviews", "file_scopes", "knowledge_sources"):
        if area not in config or not isinstance(config[area], (dict, list)):
            raise ValueError(f'Configuration is missing the "{area}" section.')
    for value in config["integrations"].values():
        required.update(value if isinstance(value, list) else [value])
    required.update(agent["definition"] for agent in config["agents"].values())
    required.update(config["workflows"].values())
    required.update(config["prompts"].values())
    contents = {}
    for relative in required:
        file = (ROOT / relative).resolve()
        if not file.is_relative_to(ROOT) or file == ROOT:
            raise ValueError(f"Configured path escapes workspace: {relative}")
        text = file.read_text(encoding="utf-8")
        if not text.strip():
            raise ValueError(f"Required file is empty: {relative}")
        if not relative.startswith(".superagent/runtime/") and re.search(r"\b(TODO|FIXME|XXX)\b", text):
            raise ValueError(f"Unresolved work marker found in {relative}.")
        contents[relative] = text
    for workflow, relative in config["workflows"].items():
        text = contents[relative]
        agent = re.search(r"^agent:\s*([\w-]+)\s*$", text, re.M)
        if not re.search(r"^name:\s*(.+)$", text, re.M) or not agent or not re.search(r"^\s+- id:\s*([\w-]+)\s*$", text, re.M):
            raise ValueError(f"Workflow {workflow} needs name, agent, and steps.")
        if agent.group(1) not in config["agents"]:
            raise ValueError(f"Workflow {workflow} references an unknown agent.")
        for matches in re.findall(r"events:\s*\[([^\]]+)\]", text):
            for event in matches.split(","):
                if event.strip() not in EVENT_TYPES:
                    raise ValueError(f"Workflow {workflow} references unknown event {event.strip()}.")
    prompt = contents[config["prompts"]["work"]]
    guide = contents[config["prompts"]["template_guide"]]
    if "{{#if" not in guide or "{{#each" not in guide:
        raise ValueError("Prompt template guide must define conditional and list sections.")
    declaration = re.search(r"Supported values are([\s\S]*?)\n\n", prompt)
    if not declaration:
        raise ValueError("Work prompt must explicitly list its supported template variables.")
    allowed = set(re.findall(r"`([a-z][a-z0-9_]*)`", declaration.group(1)))
    pattern = r"\{\{\s*(?:#(if|each)\s+([a-z][a-z0-9_]*)|/(if|each)|([a-z][a-z0-9_]*))\s*\}\}"
    markers = list(re.finditer(pattern, prompt))
    if len(markers) != len(re.findall(r"\{\{[^}]*\}\}", prompt)):
        raise ValueError("Work prompt contains an invalid template marker.")
    stack = []
    for marker in markers:
        opening, variable, closing, simple = marker.groups()
        if (variable or simple) and (variable or simple) not in allowed:
            raise ValueError(f"Unknown work-prompt template variable: {variable or simple}.")
        if opening:
            stack.append(opening)
        if closing and (not stack or stack.pop() != closing):
            raise ValueError(f"Mismatched template section: {closing}.")
    if stack:
        raise ValueError(f"Unclosed template section: {stack[-1]}.")
    for model, rates in config["models"].get("pricing_usd_per_million_tokens", {}).items():
        if any(type(rates.get(k)) not in (int, float) or not math.isfinite(rates[k]) or rates[k] < 0 for k in ("input", "output")):
            raise ValueError(f"Invalid pricing for {model}.")
    dashboard, events = config["dashboard"], config["events"]
    if dashboard.get("host") != "127.0.0.1" or type(dashboard.get("enabled")) is not bool or type(dashboard.get("port")) is not int or not 1 <= dashboard["port"] <= 65535 or type(dashboard.get("refresh_ms")) is not int or dashboard["refresh_ms"] < 250 or type(dashboard.get("event_history")) is not int or not 1 <= dashboard["event_history"] <= 10000:
        raise ValueError("Invalid dashboard configuration.")
    event_path = events.get("path")
    if not events.get("enabled") or not isinstance(event_path, str) or Path(event_path).is_absolute() or not (ROOT / event_path).resolve().is_relative_to(ROOT) or (ROOT / event_path).resolve() == ROOT:
        raise ValueError("Event recording must use a workspace-local path.")
    if type(events.get("max_record_bytes")) is not int or not 512 <= events["max_record_bytes"] <= 1048576 or type(events.get("max_history")) is not int or not 1 <= events["max_history"] <= 10000:
        raise ValueError("Invalid event limits.")
    print(f"Framework valid: {len(required)} files, {len(config['workflows'])} workflows.")


def await_approval(workflow_id, approval, timeout_seconds=600, poll_ms=1000):
    if not 1 <= timeout_seconds <= 86400 or not 100 <= poll_ms <= 60000:
        raise ValueError("timeout-seconds must be 1-86400 and poll-ms must be 100-60000.")
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        events = [event for event in read_events(ROOT, load_config(ROOT)["events"].get("max_history", 10000))
                  if event.get("workflow_id") == workflow_id and event.get("approval") == approval]
        requests = [i for i, event in enumerate(events) if event["event"] == "human_approval_required"]
        if not requests:
            raise ValueError(f'Approval "{approval}" has not been requested for workflow "{workflow_id}".')
        decisions = [event for event in events[requests[-1] + 1:]
                     if event["event"] in ("human_approval_granted", "human_approval_denied")]
        if decisions:
            return decisions[-1]
        time.sleep(poll_ms / 1000)
    raise ValueError(f'Timed out waiting for approval "{approval}" in workflow "{workflow_id}".')


def health(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=0.5) as response:
            return json.load(response).get("root") == str(ROOT)
    except (OSError, ValueError, urllib.error.URLError):
        return False


def start_dashboard():
    config = load_config(ROOT)
    if not config["dashboard"]["enabled"]:
        raise ValueError("Dashboard is disabled in .superagent/config/config.yaml.")
    port = config["dashboard"]["port"]
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Automatic dashboard startup requires a configured port from 1 to 65535.")
    url = f"http://127.0.0.1:{port}"
    if health(port):
        print(f"Dashboard already running at {url}")
        return
    log = event_path(ROOT, ".superagent/events/dashboard.log", create_parent=True)
    fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "ab", buffering=0) as output:
        info = os.fstat(output.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Dashboard log must be a regular, non-linked file.")
        process = subprocess.Popen([sys.executable, str(ROOT / ".superagent/runtime/cli.py"), "dashboard", "--no-open"],
                                   cwd=ROOT, stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                                   start_new_session=True)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if health(port):
            print(f"Dashboard listening at {url}")
            return
        if process.poll() is not None:
            break
        time.sleep(0.1)
    if process.poll() is None:
        process.terminate()
        process.wait(timeout=5)
    detail = log.read_text(encoding="utf-8", errors="replace")[-2000:].strip()
    raise RuntimeError(f"Dashboard failed to start at {url}; see {log}. {detail}")


def main():
    parser = argparse.ArgumentParser(description="Superagent workspace commands")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("validate")
    commands.add_parser("start")
    dashboard = commands.add_parser("dashboard")
    dashboard.add_argument("--enable", action="store_true")
    dashboard.add_argument("--port", type=int)
    dashboard.add_argument("--no-open", action="store_true")
    emit = commands.add_parser("emit")
    emit.add_argument("event", choices=EVENT_TYPES)
    for field in ("workflow-id", "task-id", "agent", "message", "file", "approval", "status", "level", "model"):
        emit.add_argument("--" + field)
    for field in ("tokens-input", "tokens-output", "duration-ms"):
        emit.add_argument("--" + field, type=int)
    emit.add_argument("--cost-usd", type=float)
    approval = commands.add_parser("await-approval")
    approval.add_argument("--workflow-id", required=True)
    approval.add_argument("--approval", required=True)
    approval.add_argument("--timeout-seconds", type=int, default=600)
    approval.add_argument("--poll-ms", type=int, default=1000)
    args = parser.parse_args()
    if args.command == "validate":
        validate()
    elif args.command == "start":
        start_dashboard()
    elif args.command == "emit":
        fields = {k: v for k, v in vars(args).items() if k not in ("command", "event") and v is not None}
        print(json.dumps(append_event(ROOT, args.event, fields)))
    elif args.command == "await-approval":
        result = await_approval(args.workflow_id, args.approval, args.timeout_seconds, args.poll_ms)
        print(json.dumps(result))
        return 2 if result["event"] == "human_approval_denied" else 0
    elif args.command == "dashboard":
        from dashboard_server import create_dashboard_server
        config = load_config(ROOT)
        if not config["dashboard"]["enabled"] and not args.enable:
            raise ValueError("Dashboard is disabled; pass --enable or enable it in the configuration.")
        config["dashboard"]["enabled"] = True
        port = config["dashboard"]["port"] if args.port is None else args.port
        if not 0 <= port <= 65535:
            raise ValueError("Dashboard port must be 0-65535.")
        server = create_dashboard_server(ROOT, config, port)
        url = f"http://127.0.0.1:{server.server_address[1]}"
        print(f"Dashboard listening at {url}", flush=True)
        if not args.no_open and not webbrowser.open(url):
            print(f"Could not open a browser; use {url}", file=sys.stderr, flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, KeyError) as error:
        print(f"Superagent: {error}", file=sys.stderr)
        sys.exit(1)
