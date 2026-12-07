# Portable workspace framework requirements

This document records the intended operating model for DSH Superagent.

## Workspace installation

The framework must be installable as a `.superagent/` folder in any local project opened by a
compatible coding agent. Agent roles, workflow descriptions, prompts, knowledge, and configuration
are workspace files. Include `AGENTS.md` and the instruction files recognized by the host. A host
LLM reads these files and orchestrates work using its own tools.

Supported integrations include GitHub Copilot in VS Code, Claude Code, Cursor, Cline, Roo Code, and
other agents that can read workspace instructions. Python 3.9 or newer and shell-command support
are required for runtime helpers. Dashboard startup additionally needs permission to keep a local
process running. No package installation is required.

The default configuration expects every path listed under `integrations` to be installed. Copy all
listed host-instruction files, or update the `integrations` object to match the files present in the
workspace.

## Runtime and dashboard contract

The Python standard-library CLI at `.superagent/runtime/cli.py` supports validation, event logging,
approval waits, and the dashboard. It does not execute workflow files, launch a coding agent, edit
project source, or schedule tasks.

Before every named agent invocation and every named workflow invocation, instructions require
`python3 .superagent/runtime/cli.py start`. This idempotently starts or reuses the dashboard on
`127.0.0.1:3082`, restarting it if needed, and returns. If startup fails or a host cannot persist a
service, report the failure
and offer the foreground fallback `python3 .superagent/runtime/cli.py dashboard --no-open`.
Lifecycle events use `python3 .superagent/runtime/cli.py emit ...`. Approval waits block; the host
must stop after denial or timeout.

The host may lack shell, process, or port-forwarding support and may not follow instructions. Do not
promise automatic execution or complete event capture. GitHub web cannot reach a developer's
localhost. Codespaces forwarded HTTPS URLs are rejected by localhost Host/origin rules. For desktop
loopback access, use `gh codespace ports forward 3082:3082` (GitHub CLI syntax:
`<remote-port>:<local-port>`) and browse to `http://127.0.0.1:3082`; forwarding is not guaranteed
and must remain private.

## Workflow behavior

Keep all eight workflows host-orchestrated and explicitly request-driven. The Scan Suggestions
workflow is on-demand and read-only; dashboard startup is the only background-process exception,
not permission for watchers, polling, or background scans. Any delivery action requires explicit
human approval, and denial or timeout always blocks it.

See `guide.md` for detailed installation, workflow requests, configuration, lifecycle and
approval commands, and environment limitations.
