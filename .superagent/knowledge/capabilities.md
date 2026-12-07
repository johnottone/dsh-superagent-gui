# Capabilities and Boundaries

## Host agents

The framework does not spawn or authenticate agent CLIs and has no workflow execution engine. It
can be used by a compatible workspace agent that can read `.superagent/AGENTS.md` and access the
workspace. The host LLM supplies model access and tools, interprets workflow files, and performs
the work. Python standard-library helpers support local session state, plans, progress, and the
dashboard.

Start the dashboard before preparing the plan. Read-only inspection may establish exact scope, but
the user must approve the exact plan before proceeding with any workflow, including read-only
reviews. Before acceptance, do not run tests, builds, formatters, package managers, generators, or
any command that might write target paths, caches, or generated files. Plans contain tasks with
unique safe IDs and descriptions, at least one expected result and check; the file list may be
empty. Task-event IDs must match plan IDs.

Include the current approved plan revision on task-started, task-completed, and workflow-completed
events; stale revisions do not count toward current progress. Re-check the revision and approval
before every target edit/batch; pause and reapprove if they change. This is cooperative, not atomic
enforcement. Dashboard editing uses labeled fields; raw JSON is needed only for CLI plan input.

Use repository-provided permissions and sandbox controls. Plan approval is cooperative, not an
operating-system boundary. If the host cannot follow the gate or cannot wait for an explicit
decision, do not claim the requested workflow was gated. Never promise universal agent compliance.

## Workspaces and delivery

The coding agent edits only paths covered by an approved plan. Review the diff and run checks only
after approval. Do not merge, push, or discard work without separate explicit authorization.

## Suggestions and repeated monitoring

The `scan-suggestions` workflow performs an on-demand scan for actionable agent comments and
reported check failures. It does not poll repositories, run scheduled checks, or act autonomously
in the background. A person reviews suggestions and separately approves any exact implementation
plan before further work.

## Dashboard privacy and reachability

On local macOS/Linux, access requires Python 3.9+, shell/process permission, and host browser
support; the listener binds only to `127.0.0.1`. Codespaces access requires a private forwarded
port, exact HTTPS host from `CODESPACE_NAME` and
`GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN` or `dashboard.codespaces_host`, and per-instance
authentication. API reads and writes require an authenticated session and the exact origin.

Startup displays a one-time token on stdout/in the terminal; tokens stay in memory and must not be
written to URLs, source control, or logs, or deliberately repeated/shared in chat. Host tools may
capture output in transcripts; treat it as sensitive and do not promise it is absent from chat logs.
If tool output is not private, use the foreground dashboard in a private terminal. Startup creates private current-user-owned
`.superagent/state/` (mode `0700` where supported) and stores no credentials. Background services
receive tokens over stdin; reuse requires the prior token via `start --token-stdin`, with
`start --port N` available on collision. If lost, stop and restart the service.

Native Windows dashboard/plan storage is unsupported; the helper fails closed with
`Secure plan storage unavailable`. Recommend VS Code Remote WSL with Python and shell access, or
chat-only plan review. If the host cannot reliably wait for explicit approval, remain blocked.

## Reporting

Session state, startup data, and progress logs stay internal under `.superagent/`. Keep default
reports in `.superagent/reports/`; a report elsewhere must be included in the approved plan. Report
actual checks and usage only. Never claim 100% completion without verifiable evidence.
