# DSH Superagent

DSH Superagent is a file-driven agent framework for Claude Code, GitHub Copilot Agent Mode, Cursor,
Cline, Roo Code, and compatible workspace agents. Agent roles, workflows, prompts, knowledge,
configuration, and memory are Markdown, YAML, and JSON. The coding agent is the orchestrator.

The workflow framework does not need a server or a separate application process. A live dashboard is
included for following work; it reads the append-only event stream and runs as a separately launched,
loopback-only local server.

## Use in a workspace

Copy `.superagent/` and the integration files you use into any repository:

```text
project-root/
├── AGENTS.md
├── CLAUDE.md
├── .github/copilot-instructions.md
├── .cursor/rules/superagent.mdc
├── .clinerules
├── .roorules
├── .superagent/
│   ├── agents/
│   ├── workflows/
│   ├── prompts/
│   ├── knowledge/
│   ├── memory/
│   ├── config/
│   ├── events/
│   ├── dashboard/
│   └── runtime/
└── src/
```

Ask your coding agent:

- "Use the Architect agent."
- "Run the Bug Fix workflow."
- "Perform a security review."
- "Run a full code review."

The agent reads `AGENTS.md`, the relevant `.superagent/agents/*.md` definition, and the requested
`.superagent/workflows/*.yaml` file. No installation or server is required for agent work.

## Follow progress in the dashboard

Requires Node.js 22.12 or newer; there are no npm dependencies. Start the dashboard in its own
terminal while your coding agent works:

```bash
npm run superagent -- dashboard --enable
```

The command starts the local server, opens the dashboard in your browser, and prints its URL. Keep
the terminal running while you follow progress. Use `--no-open` to print the URL without opening a
browser, or `--port 0` to choose an available port. The server binds to `127.0.0.1`; workflow
execution does not depend on it.

The dashboard shows active workflow/task progress, the active agent, changed files, warnings, errors,
human approval requests, token usage, configured cost estimates, and an event timeline. Approval
buttons append a decision to the stream. A workflow waiting for approval can observe it with:

```bash
npm run superagent -- await-approval --workflow-id <id> --approval <name>
```

Dashboard startup is disabled by default in `.superagent/config/config.yaml`. `--enable` enables it
for that invocation; setting `dashboard.enabled` to `true` enables normal dashboard startup. The
dashboard and event log contain repository activity and remain local. The JSONL event file is ignored
by Git; do not put secrets or personal data in event messages.

## Workflow events

Named workflows emit JSON Lines into `.superagent/events/events.jsonl`. For example:

```bash
npm run superagent -- emit workflow_started --workflow-id bug-fix-2026-12-06 --agent bug-fixer --message "Fixing the reported regression"
npm run superagent -- emit task_started --workflow-id bug-fix-2026-12-06 --task-id reproduce --agent bug-fixer
npm run superagent -- emit task_completed --workflow-id bug-fix-2026-12-06 --task-id reproduce
npm run superagent -- emit workflow_completed --workflow-id bug-fix-2026-12-06
```

Emit task start/completion events for every workflow step, and report changed files, warnings, errors,
approval requests, and actual token usage when available. Model prices can be configured under
`models.pricing_usd_per_million_tokens`; without provider usage or configured prices, the dashboard
shows cost as unavailable instead of inventing an estimate.

## Integrations

| Coding agent | Workspace instructions |
| --- | --- |
| Claude Code | `CLAUDE.md` |
| GitHub Copilot Agent Mode | `.github/copilot-instructions.md` |
| Cursor | `.cursor/rules/superagent.mdc` |
| Cline | `.clinerules` |
| Roo Code | `.roorules` and `.roo/rules.md` |
| Generic workspace agents | `AGENTS.md` |

## Structure and configuration

- `.superagent/agents/`: Architect, Coder, Bug Fixer, Code Reviewer, Security Reviewer.
- `.superagent/workflows/`: bug fix, feature, refactor, security review, code review, review/delivery,
  suggestions scan, and conflict resolution.
- `.superagent/prompts/`: shared work, assessment, and report contracts.
- `.superagent/prompts/template-guide.md`: literal prompt interpolation rules and supported section syntax.
- `.superagent/config/config.yaml`: valid JSON syntax (also valid YAML 1.2) so it can be read with
  Node's built-in JSON parser and no YAML dependency.
- `.superagent/events/`: append-only structured event stream (created on first event).
- `.superagent/dashboard/`: vanilla HTML, CSS, and JavaScript live dashboard.
- `.superagent/runtime/`: dependency-free event, dashboard, approval, and validation commands.

The configuration covers agents, workflows, prompts, memory, models and pricing, dashboard, event
storage, integrations, Git delivery, reviews, file scopes, and knowledge sources.

## Validation and development

```bash
npm test
npm run superagent -- validate
```

The suite uses Node's built-in test runner and tests event validation/persistence, configured cost
estimates, dashboard assets, live SSE updates, approval handling, local-origin protections, and
workflow/configuration completeness. No runtime dependencies or build tools are installed.

See `docs/architecture.md`, `docs/migration-checklist.md`, and `docs/file-inventory.md`. License: MIT,
see [LICENSE](LICENSE).
