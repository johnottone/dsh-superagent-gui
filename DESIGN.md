# DSH Superagent design

## Operating model

The active host LLM orchestrates repository work by reading `AGENTS.md`, host-specific instructions,
`.superagent/agents/`, `.superagent/workflows/`, `.superagent/prompts/`, knowledge, memory, and
configuration. Workflow YAML records instructions and completion expectations; it is not executable
by the runtime. The host chooses and runs tools, edits files, verifies results, and reports what it
actually did. The framework cannot guarantee that a host follows every instruction or completes
every step.

Before every named agent invocation and every named workflow invocation, host instructions run
`python3 .superagent/runtime/cli.py start`. This idempotently starts or reuses the configured
loopback dashboard (default `127.0.0.1:3082`), restarting it if it stopped between invocations, and
returns. If this fails or the host does not support
persistent local processes, report the failure and offer the foreground fallback
`python3 .superagent/runtime/cli.py dashboard --no-open`. The CLI also validates configuration,
appends structured events, waits for approvals, and serves the dashboard; it does not run agents or
workflow steps.

## Events and approval

Lifecycle events are an append-only JSONL stream in `.superagent/events/events.jsonl`. The host
should call `python3 .superagent/runtime/cli.py emit ...` around workflow/task steps and for
applicable changes, warnings, errors, approvals, and actual token usage. For gated delivery, the
host emits a uniquely named `human_approval_required` request and calls
`python3 .superagent/runtime/cli.py await-approval --workflow-id <id> --approval <name>`. This
blocks until a matching dashboard decision or timeout. Denial exits with status 2; timeout or a
missing request is an error. Never proceed with a gated action after denial or timeout.

The dashboard is a local observer and approval surface. It streams event updates and accepts
approval decisions, but does not execute the approved action. The service binds to loopback. GitHub
web cannot access a developer's localhost. Codespaces forwarded HTTPS URLs are rejected by the
dashboard's localhost Host/origin rules. For desktop loopback access, use
`gh codespace ports forward 3082:3082` (GitHub CLI syntax: `<remote-port>:<local-port>`) and open
`http://127.0.0.1:3082` on the desktop. Keep forwarding private. The host may not permit shell
commands, persistent processes, or port forwarding; in those cases report the limitation.

## Safety and scope

- The dashboard startup service is the only background process permitted by Scan Suggestions; that
  workflow still does not start watchers, polling, schedules, or background scans.
- The coding agent's own sandbox and permissions determine actual filesystem/tool boundaries. This
  framework does not isolate a host agent.
- No commit, push, merge, or destructive cleanup occurs without explicit human authorization.
- Approval is not enforced by an automation engine. The host must wait for the CLI result and stop
  after denial or timeout.

See `guide.md` for setup, all eight workflows, example requests and configuration, and host
limitations. See `docs/file-inventory.md` for the file disposition.
