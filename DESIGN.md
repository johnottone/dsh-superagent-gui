# DSH Superagent design

## Packaging and entry point

`.superagent/` is the complete copyable package. Its `.superagent/AGENTS.md` is the generic entry
point; the initial host prompt must explicitly direct the agent to read it. The framework
repository's root `AGENTS.md` is for maintainers only and is neither copied nor required in a target
workspace. The optional installer copies only `.superagent/` and refuses an existing destination
folder; manual folder copy is supported too.

## Operating model

The active host LLM reads target workspace rules, then the relevant roles, workflows, prompts, and
knowledge. Workflow files describe steps; the host performs them using its own tools. The Python
standard-library helper provides internal session state, plan revision/approval, progress, and the
dashboard. It does not execute workflow steps or force an agent to comply.

Start the dashboard before planning. Read-only inspection may define exact scope, but do not run
tests, builds, formatters, package managers, generators, or commands that may write target paths
before acceptance. The user must review/edit and explicitly approve the exact plan revision before
proceeding, including read-only workflows. The plan describes strategy, tasks as unique safe ID and
description pairs, expected results, checks, and affected paths with purpose. Lifecycle `task_id`s
match plan IDs. Task-started, task-completed, and workflow-completed events use the current approved
plan revision; earlier-revision events are ignored. A revision edit invalidates earlier approval;
scope changes require a new accepted plan. Rejection and timeout block proceeding. Re-check the
current revision and approval before each target edit or batch and pause if either changes. This
check is cooperative, not atomic.

When dashboard review is unavailable, present the exact plan in chat and wait for an explicit
decision. A chat decision must not be represented as a dashboard decision. Session startup and
progress logs stay internal under `.superagent/`; default reports go in `.superagent/reports/`.
Writing elsewhere requires approval in the plan.

## Dashboard and environment

Python 3.9+ and shell access are required for helper features; no additional package runtime is
required. Local macOS and Linux use depends on Python installation, host shell/process permissions,
and browser support. The listener remains bound to `127.0.0.1`. Native Windows dashboard/plan
storage is unsupported: descriptor-relative storage is unavailable and startup fails closed with
`Secure plan storage unavailable`. Recommend VS Code Remote WSL with Python and shell access, or
chat-only plan review if the host can reliably wait for explicit approval.

Codespaces browser access requires an exact forwarded HTTPS hostname, private port forwarding, and
per-instance authentication. The host is derived from `CODESPACE_NAME` and
`GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN` when available, or configured as
`dashboard.codespaces_host`. API reads and writes require an authenticated session and exact
origin. Tokens exist only in memory and must not be written to URLs, events, or service logs.
Startup prints the URL and one-time token to stdout/the terminal; host tools may capture it in
transcripts, so treat captured output as sensitive and do not promise it is absent from chat logs.
Do not deliberately repeat/share the token in chat; if tool output is not private, run the
foreground dashboard in a private terminal. Startup creates current-user-owned private state under
`.superagent/state/` (mode `0700` where supported), and stores no credentials. A background child
receives its token over stdin; an existing server is identified/reused only when its previous token
is supplied through `start --token-stdin`. Use `start --port N` on collision and
`start --token-stdin --port N` to reuse there. If that token is lost, stop the service and restart it. If startup,
forwarding, or authentication fails, report it and fall back to chat for plan review.

The dashboard is a review/progress surface, not an executor or sandbox. Host capabilities and
instruction-following vary; universal compliance, automatic startup, and completion cannot be
promised. Report 100% success only when every requested result is verifiable.

See `.superagent/guide.md` for the plan CLI, examples for all eight workflows, and limitations.
