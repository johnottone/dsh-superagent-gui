# Architecture

```text
Target workspace root
└── .superagent/
    ├── AGENTS.md              generic entry point
    ├── guide.md               copyable user guide
    ├── agents/                reusable host-LLM roles
    ├── workflows/             eight host-orchestrated workflows
    ├── prompts/               shared contract and report formats
    ├── knowledge/             reusable context
    ├── config/
    ├── runtime/               Python standard-library helper
    └── dashboard/             browser interface
```

`.superagent/` is the complete copyable package. A user must explicitly prompt the host to read
`.superagent/AGENTS.md`; a bare task prompt is not a reliable entry. The framework repository's root
`AGENTS.md` is maintainer guidance only and is neither copied nor required.

The host LLM—not an execution engine—performs workflow steps. The Python helper provides internal
session state, revisioned plans, progress, and the dashboard. It does not execute workflow steps,
edit project source, or force host compliance.

## Plan and work boundaries

Start the dashboard before planning. Read-only inspection may identify the exact plan scope, but no
task work proceeds until the user accepts the exact plan revision, including read-only review. Do
not run tests, builds, formatters, package managers, generators, or any command that may write
target paths before acceptance; caches and generated files count as writes.

The plan records a strategy, ordered tasks (`id` plus `description`), affected file paths and
purposes, expected results, and checks. Task IDs are unique safe IDs and must match lifecycle-event
`task_id`s. Task-started, task-completed, and workflow-completed events include the current approved
plan revision; earlier-revision events are ignored. Editing or changing scope invalidates prior
acceptance. Rejection or timeout blocks execution. When dashboard review is unavailable, show the
full plan in chat and wait; do not simulate a dashboard decision. Dashboard editing uses labeled
fields; raw JSON is only for CLI plan input. Re-check the current revision and approval before each
target edit/batch, pausing and seeking approval if it changes. This is cooperative, not atomic.
Each plan must include at least one task, expected result, and check; its file list can be empty.

Startup/session state and progress logs stay internal under `.superagent/`; default reports go in
`.superagent/reports/`. All other file writes must be in the approved plan.

## Dashboard startup and limitations

The helper uses Python 3.9+ and the standard library. Local macOS and Linux dashboard access
depends on Python installation, shell/process permission, and browser support. The listener binds
only to `127.0.0.1`. Native Windows dashboard/plan storage is unsupported: secure
descriptor-relative plan storage is unavailable and startup fails closed with
`Secure plan storage unavailable`. Recommend VS Code Remote WSL with Python and shell access, or
chat-only plan review if the host can reliably wait for explicit approval.

Codespaces browser access requires an exact `dashboard.codespaces_host` forwarded HTTPS hostname
(for example `myspace-3082.app.github.dev`), private port forwarding, and per-instance
authentication. When available, derive the host from `CODESPACE_NAME` and
`GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN`; otherwise configure the exact
`dashboard.codespaces_host`. API reads and writes require an
authenticated session and exact origin. Startup prints the URL and one-time token to stdout/the
terminal; host tools may capture output in transcripts, so treat it as sensitive and do not promise
it is absent from chat logs. Do not deliberately repeat/share tokens in chat or write them to URLs,
events, or service logs. If tool output is not private, use a private foreground terminal. Startup creates private
current-user-owned `.superagent/state/` (mode `0700` where supported) and stores no credentials. A
background child receives its token over stdin. Reuse requires the prior token via
`start --token-stdin`; use `start --port N` on collision and `start --token-stdin --port N` to
reuse there. If lost, stop the service and restart. If startup, forwarding, or authentication
fails, report it and fall back to chat for plan review.

Agent instruction-following and host capabilities vary. Approval is cooperative, not a sandbox;
there is no universal compliance guarantee. Report 100% success only when every result is
verifiable.
