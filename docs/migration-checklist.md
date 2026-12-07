# Refactor and operating-contract checklist

This checklist describes the current design and its documented limits. Workflow definitions and
host instructions express intended behavior; they do not prove that a host agent has performed it.

- [x] Define agent roles, prompts, knowledge, and eight workflows as workspace files.
- [x] Establish the active host LLM as the workflow orchestrator; the runtime does not execute
  workflow definitions or coding-agent work.
- [x] Provide a Python standard-library CLI for validation, event logging, approval waits, and the
  dashboard.
- [x] Enable dashboard startup by default and require idempotent startup before every named agent
  and workflow invocation,
  failure reporting, and foreground manual fallback.
- [x] Document append-only events and approval denial/timeout handling.
- [x] Provide workspace instructions for GitHub Copilot, Claude Code, Cursor, Cline, Roo Code, and
  generic compatible agents.
- [x] Document all eight workflows with sample requests, configuration, lifecycle commands, host
  requirements, and Codespaces/GitHub reachability and privacy limitations.
- [x] Clarify that Scan Suggestions is on-demand; dashboard startup is its sole allowed background
  process and does not authorize watchers or background scans.

## Architecture boundary

The host LLM uses its own tools to carry out workflow steps. The CLI does not spawn coding agents,
modify project source, schedule or poll tasks, guarantee event completeness, enforce approvals on
the host, or deliver changes. Shell access and persistent-process support may be unavailable, and
host instructions may not be followed. Document actual host limitations and verification results.
