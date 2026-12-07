# Single-folder package checklist

This checklist is the intended user-facing contract for the `.superagent/` package.

- [x] Make `.superagent/AGENTS.md` the self-contained generic entry point.
- [x] Keep the detailed user guide at `.superagent/guide.md`; install only `.superagent/`.
- [x] Provide a manual copy flow and optional installer that refuses an existing target folder.
- [x] Remove dependencies on framework-root instructions and host-specific adapters.
- [x] Require the initial prompt to explicitly ask the host to read `.superagent/AGENTS.md`.
- [x] Require dashboard startup before plan preparation and user acceptance before any workflow,
  including read-only review.
- [x] Restrict preacceptance operations to read-only inspection; tests/builds/generators that may
  write paths or caches must wait until acceptance.
- [x] Include strategy, tasks with unique safe IDs/descriptions, affected paths and purposes,
  expected results, and checks in each plan.
- [x] Require one or more tasks, expected results, and checks; allow an empty file list for
  read-only plans.
- [x] Match task lifecycle-event IDs to plan task IDs; plan edits and scope changes require
  reapproval.
- [x] Include the currently approved revision on task-started, task-completed, and
  workflow-completed events; discard stale-revision progress.
- [x] Re-check the approved revision before each target edit/batch and pause for reapproval if it
  changes; document that the check is cooperative, not atomic.
- [x] Block on rejection or timeout; use chat for the exact plan if authenticated dashboard review
  is unavailable, without simulating a dashboard decision.
- [x] Keep session startup/logs internal and place default reports under `.superagent/reports/`.
- [x] Document Python standard-library helper, macOS/Linux access requirements, and native
  Windows unsupported status with WSL/chat fallback.
- [x] Document private, authenticated Codespaces HTTPS forwarding and token handling.
- [x] Keep per-instance tokens in memory and authenticate service reuse with the prior token;
  document that stdout may be captured by host transcripts and must be treated as sensitive.
- [x] Avoid claiming universal agent compliance; claim 100% only with verifiable success.

## Plan CLI

Use the installed helper's current CLI contract as documented in `.superagent/guide.md`:
`plan publish`, `plan show`, and `plan await`. A revised plan returned during wait must be read and
assessed before awaiting that revision. Do not proceed while a revision is unapproved.

## Environment limitations

Native Windows dashboard/plan storage is unsupported. Secure descriptor-relative plan storage is
unavailable, and the helper fails closed at startup with `Secure plan storage unavailable`.
Recommend VS Code Remote WSL with Python and shell access, or chat-only plan review. Real Codespaces forwarding and browser behavior also
require environment testing. Do not claim either behavior was tested without evidence. If dashboard
startup, token access, browser forwarding, or process persistence is unavailable, explain the
limitation and use chat approval; if explicit approval cannot be obtained, remain blocked.
