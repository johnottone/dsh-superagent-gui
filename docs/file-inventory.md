# File inventory and responsibilities

The current repository is a portable prompt/workflow package with a small local Python CLI and
dashboard. This inventory explains current responsibilities; it does not claim that workflow
specifications run automatically.

## Host instructions and documentation

| Path | Responsibility |
| --- | --- |
| `AGENTS.md` | Generic host-agent contract and named-task dashboard startup. |
| `CLAUDE.md` | Claude Code workspace instructions. |
| `.github/copilot-instructions.md` | GitHub Copilot workspace instructions. |
| `.cursor/rules/superagent.mdc` | Cursor workspace instructions. |
| `.clinerules`, `.roorules`, `.roo/rules.md` | Cline and Roo workspace instructions. |
| `README.md`, `DESIGN.md`, `docs/` | Installation, architecture, lifecycle, limitations, and workflow usage. |
| `refactor-instructions.md` | Portable workspace installation and architecture requirements. |

## `.superagent/`

| Path | Responsibility |
| --- | --- |
| `agents/*.md` | Reusable host-LLM roles; the host performs the work. |
| `workflows/*.yaml` | Eight workflow instructions and completion expectations; not executable jobs. |
| `prompts/*.md` | Shared host contract, task prompt, assessment, template, and report formats. |
| `knowledge/*.md`, `memory/README.md` | Reusable context and memory policy. |
| `config/config.yaml` | JSON-formatted paths, host integrations, event settings, and dashboard defaults. |
| `runtime/cli.py` | Python standard-library commands for validation, startup, event logging, approvals, and dashboard serving. |
| `runtime/events.py`, `runtime/dashboard_server.py` | Event validation/persistence and the local dashboard service. |
| `dashboard/index.html`, `dashboard/styles.css`, `dashboard/app.js` | Browser interface for local event progress and approval decisions. |

## Runtime boundaries

The host LLM orchestrates named workflows. The CLI does not start agents, interpret workflow files,
edit project files, run tests, schedule work, or perform Git delivery. The dashboard service is
started or reused by `python3 .superagent/runtime/cli.py start` before every named agent or workflow
invocation, when the host permits it. The JSONL event stream is local and append-only. See `guide.md` for startup
fallback, workflow requests, event commands, approval handling, and privacy limitations.

## Historical design conversion

The former desktop-oriented application and background work manager were replaced by workspace
instructions, host-consumed workflow definitions, local lifecycle events, and a progress dashboard.
The host editor owns the workspace and the active LLM owns orchestration. The local dashboard is a
visualization and approval surface, not a workflow engine or delivery service.
