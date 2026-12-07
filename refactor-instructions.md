# Portable workspace framework requirements

This document records the intended operating model for DSH Superagent. The only copied package is
`.superagent/`; its `.superagent/AGENTS.md` is the generic entry point. The framework repository's
root `AGENTS.md` is maintainer guidance only and must not be required or copied into a target.
Manual folder copy and the optional safe `install` helper are supported; installation refuses to
replace a target `.superagent/`.

## Entry and workflow contract

- The initial user prompt must explicitly say: `Read .superagent/AGENTS.md and use Superagent to
  [task].` A bare task prompt is not a reliable package entry point.
- Read the target workspace's rules; they remain authoritative.
- Start the Python helper/dashboard before preparing the plan.
- Until acceptance, permit read-only inspection only; do not run tests/builds or commands that may
  write target paths, caches, or generated files.
- Present a full editable plan—strategy, tasks with unique safe IDs/descriptions, affected paths and
  purposes, expected results, and checks—and wait for the user to approve that exact revision before
  proceeding, including read-only workflows.
- Plan edits or scope changes invalidate prior approval. Rejection or timeout blocks further work.
- Re-check current plan revision and approval before each target edit/batch; pause and obtain
  approval again if changed. This is cooperative, not atomic enforcement.
- If authenticated dashboard review is unavailable, show the exact plan in chat and wait for an
  explicit decision. Do not fake or claim a dashboard decision.
- Keep startup/session state and progress logs internal under `.superagent/`; put default reports
  in `.superagent/reports/`. Other file paths need to be planned and approved.
- Use the exact ID of each planned task as the lifecycle event's `task_id`. Include the current
  approved revision on task-started, task-completed, and workflow-completed events; stale-revision
  events do not count.
- Dashboard editing uses labeled fields; raw JSON is needed only for CLI plan input.
- Describe only verified results. Never promise universal agent compliance or claim 100% without
  verifiable success.

## Helper and access

The helper uses Python 3.9+ and the standard library. The runtime does not execute workflow files,
launch agents, or force approval behavior. Local dashboard use depends on shell, process, and browser
permissions. The listener is loopback-only. Native Windows dashboard/plan storage is unsupported:
startup fails closed with `Secure plan storage unavailable`. Recommend VS Code Remote WSL with
Python and shell access, or chat-only plan review if the host can reliably wait for an explicit
user decision.

For Codespaces browser access, derive the exact forwarded HTTPS hostname from
`CODESPACE_NAME` and `GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN` when available, or set
`dashboard.codespaces_host`; keep the port private and require per-instance authentication. All API
reads and writes require an authenticated session and exact origin. Tokens
remain in memory and must not be written to URLs, events, or service logs. Host tools may capture
stdout in transcripts; treat it as sensitive and do not promise it is absent from chat logs.
Do not deliberately repeat/share tokens in chat; use a private foreground terminal when output is
not private. Pass background tokens only through
stdin for one-time terminal display; fail explicitly if authenticated reuse is unavailable. Startup
creates private current-user-owned `.superagent/state/` (mode `0700` where supported) and writes no
credentials. Reuse requires the prior token via `start --token-stdin`; use `start --port N` on
collision and `start --token-stdin --port N` for authenticated reuse there. If lost, stop and
restart. If startup, authentication, process persistence, or forwarding is unavailable, explain
the limitation and fall back to chat approval; if the host cannot wait for an explicit decision,
remain blocked.

The CLI plan interface is `plan publish`, `plan show`, and `plan await`; see `.superagent/guide.md`
for exact syntax, revision handling, and exit statuses. Do not invent unsupported commands.

## Workflow behavior

Keep all eight workflows host-orchestrated and user-requested. Scan Suggestions is on-demand and
read-only. Every workflow starts with the plan review/approval gate, whether it later changes files
or not. Separate sensitive actions (commit, push, merge, destructive cleanup) require their own
explicit authorization.

## Scope of this framework change

The generic entry, guide, prompts, roles, knowledge, and workflow definitions live under
`.superagent/`. Framework development documentation may live at the repository root or under
`docs/`, but is not part of the target installation. Do not add or require host-specific adapters.
