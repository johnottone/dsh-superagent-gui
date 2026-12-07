# DSH Superagent

DSH Superagent is a portable, file-driven workflow guide for GitHub Copilot, Claude Code, Cursor,
Cline, Roo Code, VS Code, and other compatible workspace agents. A host language model reads the
agent roles, prompts, knowledge, and workflow definitions and performs the work with its own tools.
The Python standard-library CLI supports configuration validation, event logging, approval waits,
and the local progress dashboard. It does **not** execute workflows or start coding agents.

## Install in any workspace

Copy `.superagent/`, `AGENTS.md`, and the integration files configured under `integrations` in
`.superagent/config/config.yaml` into any local workspace. Validation requires `AGENTS.md` and each
configured integration file to exist. If you install only some integrations, update the
`integrations` setting to match the files you copied. The runtime requires Python 3.9 or newer and
a host that can run shell commands and, for automatic dashboard startup, keep a local process
running. No package installation is required.

Typical integrations:

| Host | Instruction file |
| --- | --- |
| GitHub Copilot in VS Code | `.github/copilot-instructions.md` |
| Claude Code | `CLAUDE.md` |
| Cursor | `.cursor/rules/superagent.mdc` |
| Cline | `.clinerules` |
| Roo Code | `.roorules` and `.roo/rules.md` |
| Other workspace agents | `AGENTS.md` or the host's equivalent |

Ask the active host agent to perform a named workflow, for example:

- “Use the Architect agent to plan the API change.”
- “Run the Bug Fix workflow for the incorrect date calculation.”
- “Perform a full code review of my current changes.”
- “Run Scan Suggestions and report candidates only.”

See the detailed [workflow guide](guide.md) for all eight workflows, example configuration,
lifecycle events, approvals, and host setup—including GitHub Copilot and Codespaces.

## Automatic dashboard startup

Dashboard startup is enabled by default in `.superagent/config/config.yaml`. Before every named
agent or workflow invocation, the host instructions require the agent to run:

```bash
python3 .superagent/runtime/cli.py start
```

The command idempotently starts or reuses the dashboard at `http://127.0.0.1:3082`, restarting it
if it stopped since an earlier invocation; it returns and does not run the requested workflow. If
startup fails or the host cannot keep a local process running, the agent
must report the failure before continuing and offer this manual foreground fallback:

```bash
python3 .superagent/runtime/cli.py dashboard --no-open
```

Leave that terminal running. This server binds to loopback only. A GitHub web page cannot reach a
developer's `localhost`. Codespaces forwarded HTTPS URLs are rejected by the dashboard's localhost
Host/origin rules. For a desktop browser, use `gh codespace ports forward 3082:3082` (GitHub CLI
syntax is `<remote-port>:<local-port>`) and open `http://127.0.0.1:3082` on the desktop. Forwarding
is not guaranteed; keep it bound to loopback and private, and do not share the forwarded HTTPS URL.
Dashboard events include repository activity: do not put secrets or personal data in event messages.

The host may lack shell access, process support, or permission to keep a local service alive, and
may not follow workspace instructions exactly. In those cases the dashboard may not start and event
logging may be incomplete. This project cannot guarantee that an agent follows the workflow,
creates all expected events, waits for approvals, or performs any requested action.

## Events and approval

Named workflows are performed by the host LLM, not by an automation engine. The model should log
workflow/task progress with the standard-library CLI, for example:

```bash
python3 .superagent/runtime/cli.py emit workflow_started \
  --workflow-id bug-fix-2026-12-06 --agent bug-fixer \
  --message "Fixing the reported regression"
python3 .superagent/runtime/cli.py emit task_started \
  --workflow-id bug-fix-2026-12-06 --task-id reproduce --agent bug-fixer
python3 .superagent/runtime/cli.py emit task_completed \
  --workflow-id bug-fix-2026-12-06 --task-id reproduce
python3 .superagent/runtime/cli.py emit workflow_completed \
  --workflow-id bug-fix-2026-12-06
```

Log each workflow step, changed files, warnings, errors, and actual token usage when available.
`await-approval` blocks until a matching human decision arrives. A denial exits with status 2; timeout
or a missing approval request is an error. Never perform the gated action after denial or timeout.
See the [guide](guide.md#lifecycle-and-approval-commands) for command examples.

The JSON event log at `.superagent/events/events.jsonl` is append-only and ignored by Git. The
dashboard and log stay local unless a user deliberately forwards or shares them. Avoid sensitive
event content.

## Repository layout

- `.superagent/agents/`: five reusable role definitions.
- `.superagent/workflows/`: eight host-orchestrated workflow specifications.
- `.superagent/prompts/`: shared work, assessment, template, and report instructions.
- `.superagent/knowledge/` and `.superagent/memory/`: reusable repository context.
- `.superagent/config/config.yaml`: JSON-formatted configuration (also valid YAML 1.2).
- `.superagent/runtime/`: Python standard-library CLI, event handling, and dashboard server.
- `.superagent/dashboard/`: browser dashboard assets; `app.js` runs in the browser.
- `guide.md`: installation, workflow requests, configuration, commands, and lifecycle guide.

The dashboard visualizes the event stream and accepts explicit approval decisions; it is not an
agent runner, workflow scheduler, code editor, or Git delivery service.

## Validation

```bash
python3 .superagent/runtime/cli.py validate
python3 -m unittest discover -s test -p 'test_*.py'
```
