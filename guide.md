# DSH Superagent workspace guide

DSH Superagent is a set of instructions and workflow descriptions consumed by a host language model.
The host LLM—not a script or workflow engine—interprets the request, follows the selected workflow,
uses its own workspace tools, and reports what it actually did. The Python standard-library runtime
only validates configuration, appends events, waits for approval decisions, and serves the dashboard.
It does not interpret workflow YAML, invoke an agent, edit files, run tests, or deliver changes.

## Requirements and installation

The host needs Python 3.9 or newer (`Path.is_relative_to` sets the minimum) and shell-command support
for CLI logging and the automatic dashboard startup contract. Starting the dashboard also requires
permission to create a local process that
continues after the startup command returns. Host agents may restrict shell commands, process
creation, localhost services, or port forwarding; they may also fail to follow instructions. This
framework cannot guarantee workflow execution, complete event logging, or persistent dashboard
availability.

To install into any workspace:

1. Copy the complete `.superagent/` directory, including `runtime/` and `dashboard/`, into the
   workspace root.
2. Copy `AGENTS.md` and the instruction file(s) recognized by the host. Configuration validation
   expects every path listed under `integrations` in `.superagent/config/config.yaml` to exist.
   Either copy all listed integration files or update `integrations` to match the files you install.
   Keep paths relative to the workspace root. Merge instructions with existing workspace files
   rather than overwriting them; preserve existing project rules and configuration.
3. Keep `.superagent/config/config.yaml` valid JSON (which is also valid YAML 1.2). Do not install
   packages; the CLI uses Python's standard library.
4. Open the workspace with a compatible agent and ask it to use a named agent or workflow.

| Environment | Setup and limitations |
| --- | --- |
| GitHub Copilot in VS Code | Include `.github/copilot-instructions.md` and `AGENTS.md`; work in Agent mode with shell access. |
| VS Code with another compatible agent | Include `AGENTS.md` plus that extension's workspace instruction file. The extension must permit Python/shell use for CLI features. |
| Claude Code | Include `CLAUDE.md` and `AGENTS.md`. |
| Cursor | Include `.cursor/rules/superagent.mdc` and `AGENTS.md`. |
| Cline | Include `.clinerules` and `AGENTS.md`. |
| Roo Code | Include `.roorules`, `.roo/rules.md`, and `AGENTS.md`. |
| GitHub Codespaces | Use the VS Code workspace integration above. The dashboard binds inside the Codespace to loopback. Directly opening the Codespaces forwarded HTTPS URL is not supported: its forwarded host/origin is rejected by the dashboard's localhost Host/origin rules. For a desktop browser, use the GitHub CLI to forward the remote port to local loopback, for example `gh codespace ports forward 3082:3082`, then open `http://127.0.0.1:3082` on the desktop. Current GitHub CLI syntax is `<remote-port>:<local-port>` (the same-port example avoids ambiguity); use the configured remote port and your chosen local port. Forwarding must be supported/configured and is not guaranteed by this project. Keep the port private; do not bind it to all interfaces or publish the HTTPS URL. |
| GitHub.com web interface | Workspace files can be reviewed as repository content, but a GitHub web page cannot access a developer's `localhost`. A remote/web agent also cannot be assumed to run the local CLI or see a local dashboard. Use an environment that has the workspace, Python, shell/process support, and any needed port forwarding. |

Do not expose a forwarded dashboard port publicly. It displays repository activity and allows approval
decisions. Events can contain paths and messages; never include secrets or personal data. If a
desktop loopback forward is unavailable, the dashboard may not be reachable from the host's browser.

## Dashboard startup contract

Dashboard startup is enabled by default (`dashboard.enabled` is `true`). Before every named agent
invocation and every named workflow invocation, the host instructions require this idempotent call:

```bash
python3 .superagent/runtime/cli.py start
```

It starts or reuses the configured dashboard service for this workspace, normally at
`http://127.0.0.1:3082`, then returns. If the service stopped since an earlier invocation, the
next call starts it again. It does not execute workflow steps. If it reports an error,
the agent must tell the user, include the available failure detail, and offer the manual foreground
fallback before continuing:

```bash
python3 .superagent/runtime/cli.py dashboard --no-open
```

Run the fallback in a terminal and keep it open. It prints the local URL and remains in the
foreground; stop it with Ctrl+C. If the host cannot run this command or keep the process alive, say
so clearly. Do not silently claim the dashboard is active. The dashboard service is the only
background process permitted by the Scan Suggestions workflow; that exception does not authorize
watchers, polling, scheduled jobs, or background scans.

## Configuration example

The installed `.superagent/config/config.yaml` is JSON-formatted. A minimal dashboard/events
configuration looks like this:

```json
{
  "dashboard": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 3082,
    "refresh_ms": 500,
    "event_history": 1000
  },
  "events": {
    "enabled": true,
    "path": ".superagent/events/events.jsonl",
    "max_record_bytes": 16384,
    "max_history": 10000
  }
}
```

This is an excerpt, not a replacement for the complete configuration: retain its `schema_version`,
agent/workflow/prompt paths, integrations, and other settings. The dashboard server is loopback-only.
Choose a different port only when necessary and update port-forwarding settings separately in the
host environment. Keep the event log inside the repository and ignored by version control.

## The eight workflows

Workflow files describe process and expectations; the host LLM must do the work using available
workspace tools. A request to “run” one is a request to the host agent, not a command that starts an
automation engine.

| Workflow | Example request | Intended result |
| --- | --- | --- |
| Bug Fix (`bug-fix`) | “Run the Bug Fix workflow for the crash when an empty settings file is loaded. Reproduce it, add a focused regression test, fix it, and report checks.” | Understand and reproduce the defect, add a regression test, fix the root cause, and verify. |
| Feature (`feature`) | “Run the Feature workflow to add an optional CSV export to the report page. Keep the current API compatible.” | Inspect, design, implement with focused tests, verify, and summarize. |
| Refactor (`refactor`) | “Run the Refactor workflow to extract the date formatting logic into a shared helper without changing output.” | Characterize existing behavior, refactor only the requested structure, and verify compatibility. |
| Security Review (`security-review`) | “Run a Security Review of the local upload handler and its validation paths. Report only reachable, evidence-backed findings.” | Trace authorized code paths, safely verify candidates, and report actionable findings. It does not target external systems. |
| Code Review (`code-review`) | “Run a Code Review of my current diff. Put actionable findings first with file and line.” | Review the requested scope and report high-confidence defects, or say no findings and list checks actually run. |
| Review and Delivery (`review-delivery`) | “Run Review and Delivery for the finished change. Verify it and request approval before creating a commit; do not push or merge.” | Inspect the complete diff, verify it, request approval for one precisely named delivery action, wait, then perform only the approved action. |
| Scan Suggestions (`scan-suggestions`) | “Run Scan Suggestions on tracked source comments and the checks identified in the repository instructions. Report candidates only; do not modify files.” | On-demand, read-only assessment of explicit agent comments and reported failing checks. No autonomous implementation. |
| Conflict Resolution (`conflict-resolution`) | “Run Conflict Resolution on the two conflicted files. Preserve both sides' intent and ask me if a decision is required.” | Read both sides, resolve conflicts, and verify. Ask one concrete question when preserving intent requires a human decision. |

For any request, give the host the desired scope and constraints explicitly. The host should load
`AGENTS.md`, the relevant role, workflow, and prompt files; it may be unable to follow every
instruction or use an unavailable tool. Review the actual diff and results rather than assuming a
workflow was completed because it was requested.

## Lifecycle and approval commands

The active host agent should emit lifecycle events as it progresses. Use a unique, command-safe
workflow ID and emit `workflow_started`, `task_started` and `task_completed` around every listed
step, then exactly one terminal event (`workflow_completed` or `workflow_failed`). Include
`agent_started`/`agent_completed`, `file_modified`, `warning`, `error`, and `token_usage` when
applicable. Token counts and costs must be actual host/provider values or clearly configured
estimates; do not invent them.

Example:

```bash
python3 .superagent/runtime/cli.py emit workflow_started \
  --workflow-id feature-2026-12-07 --agent architect \
  --message "Add CSV export"
python3 .superagent/runtime/cli.py emit task_started \
  --workflow-id feature-2026-12-07 --task-id inspect --agent architect
python3 .superagent/runtime/cli.py emit task_completed \
  --workflow-id feature-2026-12-07 --task-id inspect --agent architect
python3 .superagent/runtime/cli.py emit file_modified \
  --workflow-id feature-2026-12-07 --file src/export.py
python3 .superagent/runtime/cli.py emit workflow_completed \
  --workflow-id feature-2026-12-07 --agent architect
```

For a protected delivery step, first emit a uniquely named approval request that states the exact
action. The dashboard is the human decision surface:

```bash
python3 .superagent/runtime/cli.py emit human_approval_required \
  --workflow-id delivery-2026-12-07 --approval create-commit \
  --message "Approve creating a commit for the reviewed changes"
python3 .superagent/runtime/cli.py await-approval \
  --workflow-id delivery-2026-12-07 --approval create-commit
```

`await-approval` blocks until a matching dashboard decision is recorded; its default timeout is
600 seconds. A grant returns success, a denial returns status 2, and timeout or a missing request
returns an error. On denial or timeout, stop the gated action, report the outcome, and do not retry
or substitute a different action. If a dashboard decision cannot be made, the action remains
blocked. A human grant applies only to the exact action described in that request.

Do not bypass host permissions or simulate a successful event when CLI execution fails. Report
logging failures and continue only if the underlying task is otherwise allowed. No event stream,
workflow definition, or dashboard makes the host agent reliably follow instructions; there is no
guarantee of automatic scheduling, polling, completion, approval enforcement, or delivery.
