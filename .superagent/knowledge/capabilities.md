# Capabilities and Boundaries

## Coding agents

The framework does not spawn or authenticate agent CLIs and has no workflow execution engine. It is
consumed in a workspace by GitHub Copilot in VS Code, Claude Code, Cursor, Cline, Roo Code, or
another compatible agent. The host LLM supplies model access and tools, interprets workflow files,
and performs the work. The Python standard-library CLI supports configuration validation, event
logging, approval waits, and the dashboard only.

Host instructions require `python3 .superagent/runtime/cli.py start` before every named agent or
workflow invocation. This idempotently starts or reuses the dashboard on `127.0.0.1:3082`,
restarting it if it stopped between invocations. If
shell or persistent-process support is unavailable, the host should report that and offer the
foreground fallback `python3 .superagent/runtime/cli.py dashboard --no-open`. Host instructions
may not be followed; this framework cannot guarantee workflow execution, complete event logging,
or a persistent dashboard.

Use repository-provided permissions and sandbox controls. If the host cannot enforce a requested
read-only or workspace-only boundary, state the limitation and do not claim that it is enforced.

## Workspaces and delivery

The coding agent edits the open workspace. Review its diff and run checks before accepting changes.
For isolated review, use an existing Git branch or worktree only when it is safe and supported by the
host editor. Do not merge, push, create a pull request, or discard work without explicit approval.

## Suggestions and repeated monitoring

The `scan-suggestions` workflow performs an on-demand scan for actionable `@agent` comments and
reported check failures. It does not poll repositories, run scheduled checks, or act autonomously
in the background. The dashboard service started by the named-workflow startup contract is the
only background-process exception; no watcher or scan is started in the background. A person
reviews suggestions before starting work.

## Dashboard privacy and reachability

The dashboard binds to loopback. GitHub.com cannot access a developer's localhost. Codespaces
forwarded HTTPS host URLs are rejected by the dashboard's localhost Host/origin rules. For desktop
loopback access, use `gh codespace ports forward 3082:3082` (GitHub CLI syntax:
`<remote-port>:<local-port>`) and open `http://127.0.0.1:3082` on the desktop. Forwarding is
environment-dependent and not guaranteed by this framework. Keep any forwarded dashboard private.

## Reporting

The workflow event stream records task progress and explicitly reported token/cost measurements.
When the provider does not expose usage or cost, leave those values unreported; never estimate them
from output length.
