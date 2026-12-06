# DSH Superagent design

## Operating model

The active coding agent is the workflow orchestrator. Root integration instructions lead to
`.superagent/agents/`, `.superagent/workflows/`, `.superagent/prompts/`, `.superagent/knowledge/`,
`.superagent/memory/`, and `.superagent/config/config.yaml`. Normal agent work uses the open workspace
and does not require the dashboard server or a separate application process.

The required dashboard is a local observer. The event CLI appends structured JSONL records; the
loopback-only dashboard server streams those records to a vanilla browser client and accepts explicit
approval decisions. Starting this server is an independent action, never a workflow prerequisite.

## Execution and safety

- No installed npm package or build step is required.
- Optional runtime helpers use Node.js built-ins only.
- Event records are validated, append-only, and stored at `.superagent/events/events.jsonl`; Git
  ignores that generated file.
- Dashboard binds only to `127.0.0.1`, restricts request hosts and origins, serves three known assets,
  and only accepts a bounded approval JSON body.
- The dashboard is not an agent runner, code editor, scheduler, or Git delivery service.
- The coding agent's own sandbox and permissions determine actual filesystem/tool boundaries. This
  framework does not claim to isolate a coding agent process.
- No commit, push, merge, or destructive cleanup occurs without explicit human authorization.

## Migration from the desktop application

Agent definitions and prompt composition were converted to reusable Markdown. Ticket lifecycle and
source-discovery intent were converted to agent-executable workflow definitions. Persistent ticket
state was replaced with an append-only progress event stream. The former HTTP API and workbench GUI
were removed; the new dashboard is intentionally read-only except for approval decisions.

See `docs/file-inventory.md` for the file-by-file disposition, and
`docs/migration-checklist.md` for acceptance criteria and verification.
