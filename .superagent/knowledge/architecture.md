# Portable Architecture

The active host LLM starts from `.superagent/AGENTS.md` and reads relevant material in this folder.
It also reads the target workspace's own rules. Copying `.superagent/` does not require this
framework repository's root development instructions or host-specific adapters.

```text
Target workspace root
└── .superagent/
    ├── AGENTS.md
    ├── guide.md
    ├── agents/
    ├── workflows/
    ├── prompts/
    ├── knowledge/
    ├── memory/
    ├── config/
    ├── runtime/
    └── dashboard/
```

The host LLM—not an execution engine—performs workflow steps. The Python standard-library helper
supports local session state, plans, progress, and the dashboard. It does not execute workflow steps
or force host compliance. The package requires Python 3.9+ and shell access for helper features.

## Plan and approval boundary

Start the dashboard before planning. Read-only inspection may identify exact scope. Until the user
accepts the exact plan revision, do not proceed with the task (including read-only review) and do
not run tests, builds, formatters, package managers, generators, or commands that may write target
paths; caches and generated files count as writes.

The plan contains strategy, ordered tasks as `{id, description}` objects, affected paths with
purposes, expected results, and checks. It requires at least one task, one expected result, and one
check; the file list may be empty. Task IDs are unique safe IDs and lifecycle-event `task_id`s must
match them exactly. Task-started, task-completed, and workflow-completed events include the
currently approved plan revision; prior-revision events are ignored. Editing or changing scope
invalidates prior acceptance. Rejection or timeout blocks work. If dashboard review is unavailable,
show the full plan in chat and wait; do not simulate a dashboard decision.

The dashboard editor uses labeled fields for strategy, task IDs/descriptions, files/purposes,
expected results, and checks; browser users do not edit raw JSON. CLI plan input remains JSON.
Before each target edit/batch, re-check current revision and approval. Pause and obtain approval
again if either changed. This check is cooperative, not atomic enforcement.

Session state, startup data, logs, and default reports remain internal under `.superagent/`. Other
file changes require the approved plan.

This is not a sandbox or universal enforcement mechanism. Report 100% completion only for
verifiable success.

## Dashboard access

Local macOS and Linux use requires Python 3.9+, shell access, process permission, and browser
support. The listener remains on `127.0.0.1`. Startup prints the URL and one-time token to
stdout/the terminal, creates private current-user-owned `.superagent/state/` (mode `0700` where
supported), and stores no credentials. Host tools may capture output in transcripts; treat it as
sensitive and do not promise it is absent from chat logs. If output is not private, use a private
foreground terminal. Background children receive the token on stdin. Reuse requires the
prior token via `start --token-stdin`; choose `start --port N` on collision and
`start --token-stdin --port N` to reuse there. If lost, stop the old server and restart.

Codespaces browser access requires private port forwarding and per-instance authentication. Derive
the exact forwarded HTTPS host from `CODESPACE_NAME` and
`GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN` when available, or configure `dashboard.codespaces_host`.
API reads and writes require an authenticated session and exact origin. Do not write tokens to
URLs, logs, or source control, or deliberately repeat/share them in chat. If startup, forwarding,
or authentication fails, explain the limitation and use chat for plan review.

Native Windows dashboard/plan storage is unsupported. Secure descriptor-relative plan storage is
unavailable, so helper startup fails closed with `Secure plan storage unavailable`. Recommend VS
Code Remote WSL with Python and shell access, or chat-only plan review if the host can reliably wait
for an explicit decision. If it cannot, remain blocked.

## Progress integrity

Use the plan's task IDs and currently approved revision in `task_started`, `task_completed`, and
`workflow_completed` events. After a plan revision changes, do not reuse old progress as completion
for the new plan. Check current approval immediately before each target edit/batch. Host
instruction-following and these checks are cooperative and cannot eliminate races.
