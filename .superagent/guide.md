# Superagent guide

Superagent is a portable set of workflow instructions, role prompts, knowledge, and a Python
standard-library helper. A compatible host agent performs the work with its own tools; the helper
does not run agents or workflows and cannot enforce the host's behavior.

## Copy and start

Copy the complete `.superagent/` directory into the root of a workspace. Manual folder copy is
supported. The optional installer also copies only this folder and refuses to replace an existing
`.superagent/`:

```bash
python3 .superagent/runtime/cli.py install /path/to/target
```

The folder contains its generic entry instructions, workflows, prompts, helper, and dashboard.
Do not copy this framework repository's root development instructions or host-specific adapter
files. Installation does not require the framework repository's root `AGENTS.md`. Read the target
workspace's own rules as well; those rules and higher-priority host instructions remain
authoritative.

Start with this explicit entry prompt, substituting the task:

> Read `.superagent/AGENTS.md` and use Superagent to [task].

For example:

> Read `.superagent/AGENTS.md` and use Superagent to fix the incorrect date calculation, adding a
> focused regression test.

An unspecified bare task prompt does not select this framework: the first prompt must explicitly
tell the host to read `.superagent/AGENTS.md`. The host must be able to read workspace files.
Dashboard and event helpers use Python 3.9+ and the standard library. Automatic startup also
depends on the host's ability to run a local process and open or reach a browser. These capabilities
are host-dependent, and agent instruction-following cannot be universally guaranteed.

## Plan, review, approval, and scope

Start the dashboard before preparing the plan so its live strategy and task list can be reviewed.
Use read-only inspection to identify the exact scope. Before acceptance, do not run tests, builds,
formatters, package managers, generators, or any command that may write target paths; caches and
generated files count as writes. Then publish a complete plan containing strategy, ordered tasks,
anticipated results, checks, and every affected file path with its purpose. Give each task a unique
safe `id` and descriptive text. For a task with no file changes, use an empty file list. The
dashboard editor provides labeled fields for the strategy, task IDs/descriptions, files/purposes,
expected results, and checks; browser users do not need to edit raw JSON. CLI plan input remains
JSON. A valid plan needs at least one task, one expected result, and one check; `files` may be an
empty array for a task with no file changes. Proceed
with the task only after explicit approval of that exact plan revision, even for read-only review.
A task request is not a substitute for plan approval.

When the dashboard plan review is available, use it to inspect/edit the plan and approve or reject
that revision. A plan edit makes any earlier approval stale. If the CLI reports a revised plan,
read it, assess the changed content, and wait on that new revision; do not proceed in the meantime.
On scope change, stop, update the plan, and obtain approval for the new revision. A rejection or
timeout means do not proceed. Keep separate sensitive actions (such as committing, pushing,
merging, or destructive cleanup) behind their own explicit authorization.

If the dashboard is unavailable, inaccessible, or cannot complete an authenticated decision, use
chat: show the same exact plan, including every path and purpose, and wait for the user's explicit
approval. If the user approves in chat, do not simulate or claim a dashboard approval. If no
explicit approval arrives, remain blocked.

Session startup state and progress logs stay inside `.superagent/`. Put generated reports in
`.superagent/reports/` by default. Include planned report files in the plan. A report requested
elsewhere is a target-workspace write and must be named in the reviewed plan with its purpose. The
initial request alone does not authorize an unlisted file.

### Plan CLI

The helper accepts a JSON plan with this structure:

```json
{
  "strategy": "Short approach",
  "tasks": [
    { "id": "inspect", "description": "Inspect the relevant code" },
    { "id": "implement", "description": "Implement the approved changes" }
  ],
  "files": [
    { "path": "src/example.py", "purpose": "Implement the requested behavior" }
  ],
  "expected_results": ["The requested behavior works"],
  "checks": ["Run the focused test suite"]
}
```

Start the dashboard before publishing, then use the installed helper's plan commands:

```text
python3 .superagent/runtime/cli.py plan publish --workflow-id ID --file -
python3 .superagent/runtime/cli.py plan show --workflow-id ID
python3 .superagent/runtime/cli.py plan await --workflow-id ID --revision N [--timeout-seconds N]
```

`plan publish` reads JSON from standard input with `--file -` or from the file path supplied to
`--file`. `plan show` displays the current plan and revision. `plan await` waits for a decision on
the specified revision and returns its record: exit `0` means approved, `2` means rejected, `3`
means the plan was revised, and `1` means timeout or error. On exit `3`, show/assess the new plan
and await its new revision before proceeding. Never treat timeout or rejection as consent.
Plan records preserve durable revision and decision history, including exact plan snapshots, in
`.superagent/state/`; use the dashboard's Plan history display to review them.

Task IDs must be unique, match the helper's safe-ID format, and be reused unchanged as `task_id`
for lifecycle events referring to those tasks. Include `--plan-revision N` on every `task_started`,
`task_completed`, and `workflow_completed` event, where `N` is the currently approved revision:

```text
python3 .superagent/runtime/cli.py emit task_started --workflow-id ID --plan-revision N --task-id TASK_ID
python3 .superagent/runtime/cli.py emit task_completed --workflow-id ID --plan-revision N --task-id TASK_ID
python3 .superagent/runtime/cli.py emit workflow_completed --workflow-id ID --plan-revision N
```

The dashboard ignores task and workflow-completion events from earlier or different plan revisions;
do not carry old completion into a revised plan. After approval of a revision change, emit
subsequent lifecycle events with the new approved revision and matching planned task IDs.

Before each target edit or batch of edits, check `plan show` (or the current dashboard plan) again
and confirm the same revision is still approved. If using chat fallback, confirm the most recent
exact plan in the conversation remains explicitly approved. If the revision or decision changed
mid-run, stop, read and assess the new plan, and wait for its explicit approval before any further
target writes. This is a cooperative check, not an atomic lock: the plan may change between
checking and editing, so it does not create an operating-system enforcement guarantee.

When dashboard review is unavailable, obtain an explicit chat decision on the exact plan instead.
Do not fake a dashboard decision or claim the CLI recorded a chat approval.

This is an agent contract, not an operating-system sandbox. Host agents may not follow instructions
exactly, may lack file or shell access, or may not support approval UI. Be candid about those
limitations. Report 100% completion only when every requested result has been verifiably achieved;
otherwise identify blocked, partial, failed, or unverified work.

## Workflows and examples

Select the closest workflow under `.superagent/workflows/`; use its role, relevant prompts, and
knowledge. If no workflow fits, adapt one without widening the user's request. For every example,
start the dashboard, present the exact plan, and wait for explicit acceptance before proceeding,
including on read-only tasks.

| Workflow | Example request | Intended outcome |
| --- | --- | --- |
| Bug Fix (`bug-fix`) | “Use Superagent to reproduce the empty-settings crash, propose the exact test and fix files, and wait for my plan approval before editing.” | Establish the defect, plan a focused regression test and root-cause fix, then verify the approved changes. |
| Feature (`feature`) | “Use Superagent to add CSV export to the report page. Show me the exact files and checks in the plan before changing anything.” | Inspect existing behavior, plan a scoped feature, implement only the approved paths, and verify. |
| Refactor (`refactor`) | “Use Superagent to extract date formatting into a shared helper without changing output; get my approval of the file plan first.” | Characterize behavior, plan the structure-only change, preserve compatibility, and verify. |
| Code Review (`code-review`) | “Use Superagent to review my current diff. Keep it read-only and save the report under `.superagent/reports/`.” | Review the authorized diff and report evidence-backed findings; do not edit target files. |
| Security Review (`security-review`) | “Use Superagent to defensively review the local upload handler. Report reachable, evidence-backed findings only.” | Trace authorized local code paths and report actionable findings without targeting external systems. |
| Review and Delivery (`review-delivery`) | “Use Superagent to inspect and verify the completed change. Do not commit, push, or merge unless I separately authorize that exact action.” | Review and report the work; any delivery action still needs its separate explicit authorization. |
| Scan Suggestions (`scan-suggestions`) | “Use Superagent to scan the requested source comments and documented failing checks. Report candidates only; do not edit files.” | Perform an on-demand, read-only scan and present suggestions without autonomous follow-up. |
| Conflict Resolution (`conflict-resolution`) | “Use Superagent to resolve the two named conflicts, preserving both sides. Show me the exact file plan before editing.” | Inspect both sides, identify decisions needing human input, then resolve only approved paths. |

## Dashboard and environment access

The helper uses Python and the standard library. On supported local macOS/Linux systems, the
host needs Python 3.9+, shell permission, and permission to run a local process. Native Windows
limitations are described below. Use the installed
helper's documented startup procedure; do not assume every host permits persistent processes or
browser access. If a host cannot run Python/shell, start a process, or use the dashboard, explain
what is unavailable and continue with the chat-based plan and explicit approval contract where the
host can do so. If the host cannot reliably wait for approval, do not perform target writes.

On supported local systems, `python3 .superagent/runtime/cli.py start` prints the local URL and a
one-time per-instance login token to stdout/the terminal. The token stays in memory; do not put it
in events, logs, repository files, or URLs, and do not repeat or deliberately share it in chat.
Host tools may capture command output in chat or tool transcripts; treat captured output as
sensitive and do not promise it cannot appear in retained transcripts. If tool output is not
private or its retention is unclear, have a person run the foreground fallback
`python3 .superagent/runtime/cli.py dashboard --no-open` in a private terminal and use the token
there. The foreground fallback also displays the token; running it through a host tool may capture
that output.
Startup creates private `.superagent/state/` (mode `0700` where supported) owned by the current
user; it writes no credentials and fails closed if state ownership or permissions are unsafe.
An already-running service must be authenticated before it can be identified or reused:
`python3 .superagent/runtime/cli.py start --token-stdin` reads its previous token from standard
input. If a port is occupied, choose another with `python3 .superagent/runtime/cli.py start --port N`;
reuse with a chosen port using
`python3 .superagent/runtime/cli.py start --token-stdin --port N`. If a port is occupied and no
valid token is provided, startup fails clearly instead of claiming reuse. If the token is lost,
stop the old service and start a new one. Do not expose the token through shell history or
command-line arguments.

In Codespaces, the service listens only on `127.0.0.1`; browser access uses the forwarded HTTPS
hostname. When available, startup derives the exact host from `CODESPACE_NAME` and
`GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN`; otherwise configure `dashboard.codespaces_host` as an
exact host such as `myspace-3082.app.github.dev` without scheme or port. Startup prints the URL and
one-time token to stdout/the terminal; the token is never placed in the URL, event, or log. Host
tools may capture stdout, so treat it as sensitive and do not repeat or deliberately share the
token in chat. If output is not private, use a private foreground terminal instead. A background
service receives its token over stdin from the parent, which displays it once. An already-running
service can be reused only after authentication with the prior token via `start --token-stdin`; if
the token is lost, stop that instance and restart it. Keep the forwarded port private. Do not
expose a public port or assume private forwarding alone is authentication. Forwarding and
browser-origin behavior depend on the Codespaces and host-agent environment. If authenticated
forwarded access is unavailable, use the chat fallback.

The configured Codespaces hostname must be the exact forwarded `*.app.github.dev` hostname, not a
URL. Browser login validates that exact HTTPS origin and uses a CSRF-protected JSON request; all
dashboard API reads (including progress streaming) and writes require the authenticated session.
The login request is `POST /api/login` with the exact `Origin`, `Content-Type: application/json`,
`X-Superagent-CSRF: 1`, and a JSON token; use its returned session cookie for `/api/health` and
other API reads. Static dashboard assets may be public, but all API reads (including SSE) and
writes are authenticated. Do not write the token to an event, log, URL, or source file, or
deliberately repeat/share it in chat. Host tool transcripts may capture its terminal output; treat
that output as sensitive and do not promise it is absent from chat logs.

Native Windows dashboard/plan storage is unsupported: secure descriptor-relative storage is
unavailable, so the helper fails closed at startup with `Secure plan storage unavailable`. Do not
claim native Windows dashboard or plan approval support. Recommended option: use VS Code Remote WSL
with Python 3.9+ and shell access, then access the service from that Linux environment. Otherwise,
use chat-only plan review and approval if the host can reliably wait for the user's explicit
decision; if it cannot, remain blocked. Host process and browser access still vary.

The dashboard visualizes progress and provides the plan decision surface; it is not an executor,
sandbox, or guarantee that an agent honored approval. Startup and event logs remain internal under
`.superagent/`. Do not include secrets or sensitive personal data in them.

## Progress and reporting

Use the helper's documented lifecycle-event interface when available. Record what actually
happened: startup limitations, plan revision/decision, tasks, changed files, checks, errors, and
completion. Do not invent token usage, events, approval, test results, or success. Progress logs are
internal only and do not authorize any additional files or actions.

The helper and dashboard can record workflow intent but cannot universally compel an agent to comply.
