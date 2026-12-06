# Architecture

```text
Claude Code / Copilot / Cursor / Cline / Roo / compatible workspace agent
                               |
               AGENTS.md and tool integration files
                               |
                               v
  .superagent/agents + workflows + prompts + knowledge + memory + config
                               |
                LLM orchestrates repository tools
                               |
              edits, tests, reviews, human decisions
                               |
            required workflow events (JSON Lines)
                               |
              .superagent/events/events.jsonl
                               |
           optional-to-start local dashboard observer
                127.0.0.1, vanilla web assets, SSE
```

The directory structure, agent roles, workflow sequencing, prompts, knowledge, and memory are
consumable directly by coding agents. The optional Node.js helpers do not execute coding-agent
workflows. They append and validate events, wait for dashboard decisions, and serve the dashboard
when explicitly started. No HTTP service is required for repository edits, tests, or reviews.

## Modes

### Workspace agent folder

Copy `.superagent/` into a project and add whichever root/tool-specific instruction files the editor
reads. No install or server is needed for agent work. The dashboard can be started separately when a
live view is wanted.

### Repository extension

Commit `.superagent/` and integration instructions to the target repository. Copilot reads
`.github/copilot-instructions.md`; Claude Code reads `CLAUDE.md`; Cursor, Cline, and Roo use their
respective rules files; generic agents use `AGENTS.md`.

## Events and approval

Events have a unique ID, ISO timestamp, event type, workflow ID, and type-specific metadata. The
runtime validates records before appending them. The dashboard returns a bounded event history and
streams new events with Server-Sent Events. Approval decisions are appended back to the same log;
`await-approval` lets a workflow process wait for that explicit decision.

## Migration

1. Convert agent capabilities and shared prompt behavior to Markdown.
2. Convert orchestration stages and their completion conditions to YAML workflows.
3. Replace GUI-owned ticket state with an append-only event stream and memory guidance.
4. Remove the old coding-agent process manager, workdir engine, server API, GUI, and launcher.
5. Add a required progress dashboard, independently launchable and isolated from agent execution.
6. Add validation/tests for configuration, workflow references, event handling, and dashboard paths.

## Removed components

The file-by-file KEEP/REMOVE/REPLACE/CONVERT disposition for all original tracked files is in
`file-inventory.md`. In summary, the former `src/` runtime, standalone `public/` workbench, launcher,
and their engine/server tests were removed. The dashboard now exists under `.superagent/dashboard/`;
event and dashboard support lives under `.superagent/runtime/`.

## Retained components

`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/`, `.clinerules`, `.roorules`,
`.roo/`, `.superagent/`, `docs/`, `LICENSE`, `README.md`, `DESIGN.md`, and `package.json`.
