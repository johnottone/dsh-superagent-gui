#!/usr/bin/env python3
"""Superagent's dependency-free workspace commands."""

import argparse
import http.cookiejar
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

from events import EVENT_TYPES, append_event, event_path, load_config, read_events

ROOT = Path(__file__).resolve().parents[2]


def install(workspace):
    destination = Path(workspace).resolve(strict=True)
    if not destination.is_dir():
        raise ValueError("Installation destination must be an existing directory.")
    source = ROOT / ".superagent"
    target = destination / ".superagent"
    if target.exists() or target.is_symlink():
        raise FileExistsError(f"Refusing to overwrite existing {target}.")
    if destination.is_relative_to(source):
        raise ValueError("Installation destination cannot be inside the source package.")
    ignored = {"events", "state", "reports", "__pycache__"}

    def ignore(directory, names):
        skip = {name for name in names if name in ignored or name.endswith((".pyc", ".pyo"))}
        for name in set(names) - skip:
            if (Path(directory) / name).is_symlink():
                raise ValueError(f"Refusing to copy linked package path: {Path(directory) / name}")
        return skip

    shutil.copytree(source, target, ignore=ignore)
    print(f"Installed Superagent in {target}")


def validate():
    config = load_config(ROOT)
    required = {
        ".superagent/AGENTS.md", ".superagent/guide.md", ".superagent/.gitignore",
        ".superagent/config/config.yaml", ".superagent/dashboard/index.html",
        ".superagent/dashboard/app.js", ".superagent/dashboard/styles.css",
        ".superagent/runtime/cli.py", ".superagent/runtime/events.py",
        ".superagent/runtime/dashboard_server.py", ".superagent/runtime/plans.py",
        ".superagent/knowledge/architecture.md", ".superagent/knowledge/capabilities.md",
        ".superagent/memory/README.md",
    }
    for area in ("agents", "workflows", "prompts", "memory", "models", "dashboard",
                 "events", "git", "reviews", "file_scopes", "knowledge_sources"):
        if area not in config or not isinstance(config[area], (dict, list)):
            raise ValueError(f'Configuration is missing the "{area}" section.')
    required.update(agent["definition"] for agent in config["agents"].values())
    required.update(config["workflows"].values())
    required.update(config["prompts"].values())
    contents = {}
    for relative in required:
        file = (ROOT / relative).resolve()
        if not file.is_relative_to(ROOT / ".superagent") or file == ROOT / ".superagent":
            raise ValueError(f"Configured path escapes .superagent: {relative}")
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
    if not events.get("enabled") or not isinstance(event_path, str) or Path(event_path).is_absolute() or not (ROOT / event_path).resolve().is_relative_to(ROOT / ".superagent") or (ROOT / event_path).resolve() == ROOT / ".superagent":
        raise ValueError("Event recording must use a path inside .superagent.")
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


def health(port, token):
    base = f"http://127.0.0.1:{port}"
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                             urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        request = urllib.request.Request(
            base + "/api/login", data=json.dumps({"token": token}).encode(),
            headers={"Content-Type": "application/json", "Origin": base, "X-Superagent-CSRF": "1"})
        with opener.open(request, timeout=0.5):
            pass
        with opener.open(base + "/api/health", timeout=0.5) as response:
            return json.load(response).get("root") == str(ROOT)
    except (OSError, ValueError, urllib.error.URLError):
        return False


def dashboard_config(config, port):
    config = dict(config)
    config["dashboard"] = dict(config["dashboard"])
    name = os.environ.get("CODESPACE_NAME")
    domain = os.environ.get("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN")
    if name and domain and port and not config["dashboard"].get("codespaces_host"):
        config["dashboard"]["codespaces_host"] = f"{name}-{port}.{domain}"
    return config


def start_dashboard(reuse_token=None, port_override=None):
    config = load_config(ROOT)
    if not config["dashboard"]["enabled"]:
        raise ValueError("Dashboard is disabled in .superagent/config/config.yaml.")
    port = config["dashboard"]["port"] if port_override is None else port_override
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("Automatic dashboard startup requires a configured port from 1 to 65535.")
    url = f"http://127.0.0.1:{port}"
    if reuse_token:
        if not health(port, reuse_token):
            raise RuntimeError("Could not authenticate an existing dashboard for this workspace.")
        print(f"Dashboard already running at {url}; use your existing login token.")
        return
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        if probe.connect_ex(("127.0.0.1", port)) == 0:
            raise RuntimeError(f"Port {port} is already in use. To reuse an existing dashboard, "
                               "run start --token-stdin and supply its login token, or stop the other service.")
    token = secrets.token_urlsafe(32)
    log = event_path(ROOT, ".superagent/events/dashboard.log", create_parent=True)
    fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "ab", buffering=0) as output:
        info = os.fstat(output.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Dashboard log must be a regular, non-linked file.")
        process_options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS}
                           if os.name == "nt" else {"start_new_session": True})
        process = subprocess.Popen([sys.executable, str(ROOT / ".superagent/runtime/cli.py"),
                                    "dashboard", "--no-open", "--token-stdin", "--port", str(port)],
                                   cwd=ROOT, stdin=subprocess.PIPE, stdout=output, stderr=output,
                                   **process_options)
        try:
            process.stdin.write((token + "\n").encode())
            process.stdin.close()
        except OSError:
            process.terminate()
            process.wait(timeout=5)
            raise
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if health(port, token):
            print(f"Dashboard listening at {url}")
            host = dashboard_config(config, port)["dashboard"].get("codespaces_host")
            if host:
                print(f"Codespaces URL (keep port private): https://{host}")
            print(f"Dashboard login token (save securely; shown only once): {token}")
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
    start = commands.add_parser("start")
    start.add_argument("--token-stdin", action="store_true", help="Authenticate and reuse a running dashboard")
    start.add_argument("--port", type=int, help="Override the configured dashboard port")
    installer = commands.add_parser("install")
    installer.add_argument("workspace")
    dashboard = commands.add_parser("dashboard")
    dashboard.add_argument("--enable", action="store_true")
    dashboard.add_argument("--port", type=int)
    dashboard.add_argument("--no-open", action="store_true")
    dashboard.add_argument("--token-stdin", action="store_true", help=argparse.SUPPRESS)
    emit = commands.add_parser("emit")
    emit.add_argument("event", choices=EVENT_TYPES)
    for field in ("workflow-id", "task-id", "agent", "message", "file", "approval", "status", "level", "model"):
        emit.add_argument("--" + field)
    for field in ("tokens-input", "tokens-output", "duration-ms", "plan-revision"):
        emit.add_argument("--" + field, type=int)
    emit.add_argument("--cost-usd", type=float)
    approval = commands.add_parser("await-approval")
    approval.add_argument("--workflow-id", required=True)
    approval.add_argument("--approval", required=True)
    approval.add_argument("--timeout-seconds", type=int, default=600)
    approval.add_argument("--poll-ms", type=int, default=1000)
    plan = commands.add_parser("plan")
    plan_commands = plan.add_subparsers(dest="plan_command", required=True)
    publish = plan_commands.add_parser("publish")
    publish.add_argument("--workflow-id", required=True)
    publish.add_argument("--file", default="-", help="Plan JSON file, or - for standard input")
    show = plan_commands.add_parser("show")
    show.add_argument("--workflow-id", required=True)
    wait = plan_commands.add_parser("await")
    wait.add_argument("--workflow-id", required=True)
    wait.add_argument("--revision", type=int, required=True)
    wait.add_argument("--timeout-seconds", type=int, default=600)
    args = parser.parse_args()
    if args.command == "validate":
        validate()
    elif args.command == "install":
        install(args.workspace)
    elif args.command == "start":
        token = sys.stdin.readline().strip() if args.token_stdin else None
        if args.token_stdin and not token:
            raise ValueError("A dashboard login token is required on standard input.")
        start_dashboard(token, args.port)
    elif args.command == "emit":
        fields = {k: v for k, v in vars(args).items() if k not in ("command", "event") and v is not None}
        print(json.dumps(append_event(ROOT, args.event, fields)))
    elif args.command == "await-approval":
        result = await_approval(args.workflow_id, args.approval, args.timeout_seconds, args.poll_ms)
        print(json.dumps(result))
        return 2 if result["event"] == "human_approval_denied" else 0
    elif args.command == "plan":
        from plans import create_plan, get_plan, wait_for_decision
        if args.plan_command == "publish":
            if args.file == "-":
                value = json.load(sys.stdin)
            else:
                with Path(args.file).open(encoding="utf-8") as file:
                    value = json.load(file)
            result = create_plan(ROOT, args.workflow_id, value)
        elif args.plan_command == "show":
            result = get_plan(ROOT, args.workflow_id)
        else:
            if args.revision < 1 or not 1 <= args.timeout_seconds <= 86400:
                raise ValueError("Revision must be positive and timeout-seconds must be 1-86400.")
            result = wait_for_decision(ROOT, args.workflow_id, args.revision, args.timeout_seconds)
            if result is None:
                raise ValueError("Timed out waiting for plan approval.")
        print(json.dumps(result))
        if args.plan_command == "await":
            if result["revision"] != args.revision:
                return 3
            return 0 if result["decision"] == "approved" else 2
    elif args.command == "dashboard":
        from dashboard_server import create_dashboard_server
        config = load_config(ROOT)
        if not config["dashboard"]["enabled"] and not args.enable:
            raise ValueError("Dashboard is disabled; pass --enable or enable it in the configuration.")
        config["dashboard"]["enabled"] = True
        port = config["dashboard"]["port"] if args.port is None else args.port
        if not 0 <= port <= 65535:
            raise ValueError("Dashboard port must be 0-65535.")
        config = dashboard_config(config, port)
        server = create_dashboard_server(ROOT, config, port)
        if args.token_stdin:
            token = sys.stdin.readline().strip()
            if not token:
                server.server_close()
                raise ValueError("Dashboard login token was not supplied.")
            server.auth_token = token
        url = f"http://127.0.0.1:{server.server_address[1]}"
        print(f"Dashboard listening at {url}", flush=True)
        if not args.token_stdin:
            print(f"Dashboard login token (save securely; shown only once): {server.auth_token}", flush=True)
        if server.codespaces_host:
            print(f"Codespaces URL (keep port private): https://{server.codespaces_host}", flush=True)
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
