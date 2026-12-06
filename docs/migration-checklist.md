# Refactor Completion Checklist

The checklist tracks the explicit migration tasks. Completion is contingent on the actual files and
validation evidence, not on documentation status alone.

- [x] **Task 1 - Analyze existing architecture:** reviewed the original tree, entrypoints, execution
  paths, state, prompts, agent adapters, UI, and dependencies; see `architecture.md` and
  `file-inventory.md`.
- [x] **Task 2 - Classify legacy components:** every original tracked path is listed with KEEP, REMOVE,
  REPLACE, or CONVERT disposition in `file-inventory.md`.
- [x] **Task 3 - Remove GUI dependencies:** removed the ticket-management workbench; the required
  progress dashboard is isolated under `.superagent/dashboard/` and runs separately from workflows.
- [x] **Task 4 - Remove server dependencies:** removed the old API/application server; the dashboard
  has a separate loopback-only server which starts only by explicit command/configuration.
- [x] **Task 5 - Extract agents:** Architect, Coder, Bug Fixer, Code Reviewer, and Security Reviewer
  are Markdown files discoverable from configuration.
- [x] **Task 6 - Extract workflows:** bug fix, feature, refactor, security review, code review,
  review/delivery, suggestions scan, and conflict resolution are file-defined YAML workflows.
- [x] **Task 7 - Extract prompts:** shared work, execution, assessment, and report instructions are
  files under `.superagent/prompts/`.
- [x] **Task 8 - Implement configuration:** `config.yaml` covers agents, workflows, prompts, memory,
  models and pricing, dashboard, integrations, Git, reviews, file scopes, and knowledge sources.
- [x] **Task 9 - Implement events:** validated JSONL events cover workflow/task/agent lifecycle,
  changes, warnings/errors, approvals, and token usage.
- [x] **Task 10 - Implement required dashboard:** vanilla HTML/CSS/JavaScript displays progress,
  active agent, files, warnings/errors, approval controls, usage/cost, and an SSE-updated timeline.
- [x] **Task 11 - Claude Code:** `CLAUDE.md` routes requests to the file-defined agents/workflows.
- [x] **Task 12 - GitHub Copilot:** `.github/copilot-instructions.md` routes requests and events.
- [x] **Task 13 - Cursor:** `.cursor/rules/superagent.mdc` provides workspace instructions.
- [x] **Task 14 - Cline:** `.clinerules` provides workspace instructions.
- [x] **Task 15 - Roo Code:** `.roorules` and `.roo/rules.md` provide workspace instructions.
- [x] **Task 16 - Validate complete refactor:** complete test suite, CLI validator, JavaScript syntax
  checks, and live dashboard/event/approval smoke checks before marking complete.

## Architecture boundary

Agent execution intentionally remains in the host coding agent, not in this Node.js runtime. Event
and dashboard helpers do not spawn agents or modify project source. Token cost is estimated only from
explicit provider-reported cost or user-configured per-model token prices; when neither is available,
the dashboard says that cost is not configured.
