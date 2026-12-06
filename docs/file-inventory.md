# Original File Inventory and Disposition

This inventory classifies every file tracked in the original application revision. Categories mean:

- **KEEP**: still used directly.
- **REMOVE**: obsolete application-specific runtime or test artifact, deleted.
- **REPLACE**: new implementation supersedes it.
- **CONVERT**: behavior or intent moved to agent/workflow/config/prompt files; the old executable
  implementation is removed. Conversion does not claim that background automation survives.

## Root files

| Original path | Decision | Replacement or reason |
| --- | --- | --- |
| `.gitignore` | REPLACE | Ignores dependencies, generated event JSONL, logs, and editor artifacts. |
| `DESIGN.md` | REPLACE | Documents the file-driven and event/dashboard boundaries. |
| `LICENSE` | KEEP | Project license. |
| `README.md` | REPLACE | Workspace/repository use, dashboard launch, events, configuration, and validation. |
| `Superagent.command` | REMOVE | Desktop GUI launcher is obsolete. |
| `package.json` | REPLACE | No dependencies; exposes the optional helper CLI and tests. |
| `pandacode-run.sh` | REMOVE | Prototype-specific launcher. |
| `refactor-instructions.md` | KEEP | Original requested refactor specification. |

## Entrypoints and server

| Original path | Decision | Replacement or reason |
| --- | --- | --- |
| `bin/superagent.js` | REMOVE | Replaced by the narrow `.superagent/runtime/cli.js` helper; no agent runner. |
| `src/server.js` | REMOVE | Old authenticated application API removed. |

## Agent, orchestration, prompt, source, and state runtime

| Original path | Decision | Replacement or reason |
| --- | --- | --- |
| `src/agents.js` | CONVERT | Agent role definitions live in `.superagent/agents/`; active host supplies provider/model. |
| `src/engine.js` | CONVERT | Lifecycle and orchestration intent live in workflow YAML; LLM orchestrates. |
| `src/engine/agent-list.js` | REMOVE | No runtime agent process detection or selection. |
| `src/engine/delivery.js` | CONVERT | Review/delivery workflow requires explicit human approval; no automatic merge/PR. |
| `src/engine/project-ops.js` | REMOVE | No project registry or background engine. |
| `src/engine/projects.js` | REMOVE | Current workspace is supplied by the editor/host agent. |
| `src/engine/recovery.js` | CONVERT | Context resumption is governed by host conversation and memory files. |
| `src/engine/runner.js` | CONVERT | Work/test/report stages are represented in workflow files; process spawning removed. |
| `src/engine/stage.js` | CONVERT | Workflow/task state is derived from structured lifecycle events. |
| `src/engine/text.js` | CONVERT | Reporting and status guidance moved into prompt files. |
| `src/engine/tickets.js` | CONVERT | Task identity/progress are workflow IDs and JSONL events, not persistent tickets. |
| `src/engine/triggers.js` | CONVERT | Manual suggestions/approval workflow replaces autonomous triggering. |
| `src/engine/watch-folder.js` | REMOVE | No periodic watcher or worktree manager. |
| `src/git.js` | REMOVE | No autonomous Git operations or mutation wrapper. |
| `src/process.js` | REMOVE | No agent subprocess manager. |
| `src/prompts.js` | CONVERT | Reusable prompts are Markdown in `.superagent/prompts/`. |
| `src/sources.js` | CONVERT | On-demand scan workflow replaces periodic comment/check polling. |
| `src/store.js` | REPLACE | Append-only `.superagent/events/events.jsonl`; no ticket database. |
| `src/workdir-conflict.js` | CONVERT | Explicit conflict-resolution workflow. |
| `src/workdir-copy.js` | REMOVE | Host editor owns the workspace; no copy/apply engine. |
| `src/workdir.js` | CONVERT | Workspace safety and optional human-managed worktree guidance in knowledge/workflows. |

## Original browser application

| Original path | Decision | Replacement or reason |
| --- | --- | --- |
| `public/actions.js` | REMOVE | GUI ticket actions removed. |
| `public/api.js` | REMOVE | Old application API client removed. |
| `public/app.js` | REMOVE | Old workbench UI removed. |
| `public/data.js` | REMOVE | Old client state removed. |
| `public/dom.js` | REMOVE | Old UI helpers removed. |
| `public/favicon.svg` | REMOVE | Old application branding asset removed. |
| `public/icons.js` | REMOVE | Old application icons removed. |
| `public/index.html` | REPLACE | New progress dashboard at `.superagent/dashboard/index.html`. |
| `public/liveness.js` | REMOVE | Old application health UI removed. |
| `public/parts.js` | REMOVE | Old UI composition removed. |
| `public/style.css` | REPLACE | New dashboard styles at `.superagent/dashboard/styles.css`. |
| `public/ui.js` | REMOVE | Old ticket-management view removed. |
| `public/view-diff.js` | REMOVE | No app-managed ticket diff view. |
| `public/view-home.js` | REMOVE | Old project/home view removed. |
| `public/view-settings.js` | REMOVE | Framework configuration is file-driven. |
| `public/view-setup.js` | REMOVE | No setup wizard. |
| `public/view-ticket.js` | REMOVE | No GUI ticket runtime. |

## Original tests and fixtures

| Original path | Decision | Replacement or reason |
| --- | --- | --- |
| `test/agents-streams.test.js` | REMOVE | Tested removed provider CLI adapters. |
| `test/agents.test.js` | REMOVE | Tested removed provider CLI adapters. |
| `test/bin.test.js` | REMOVE | Tested removed GUI launcher. |
| `test/e2e.test.js` | REMOVE | Tested removed workbench lifecycle. |
| `test/engine-conflict.test.js` | REMOVE | Engine no longer owns conflict resolution. |
| `test/engine-harness.js` | REMOVE | Harness depended on removed engine. |
| `test/engine-lifecycle.test.js` | REMOVE | Engine lifecycle replaced by host-agent workflows. |
| `test/engine-recovery.test.js` | REMOVE | Persistent ticket recovery removed. |
| `test/engine-suggestions.test.js` | REMOVE | Trigger runtime removed. |
| `test/engine.test.js` | REMOVE | Engine runtime removed. |
| `test/fixtures/claude-stream.jsonl` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/codex-stream-failed.jsonl` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/codex-stream.jsonl` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/dsh-stream-failed.txt` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/fake-agent.js` | REMOVE | No agent process launcher. |
| `test/fixtures/gemini-stream-failed.txt` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/kimi-stream.jsonl` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/opencode-stream-failed.jsonl` | REMOVE | Provider output fixtures no longer used. |
| `test/fixtures/workdir-helpers.js` | REMOVE | Workdir runtime removed. |
| `test/process.test.js` | REMOVE | Process runner removed. |
| `test/prompts.test.js` | REMOVE | Runtime prompt builder removed; framework tests cover required prompt files. |
| `test/server-routes.test.js` | REMOVE | Old app API removed; dashboard routes are tested separately. |
| `test/server-security.test.js` | REMOVE | Old application server removed; dashboard security is tested separately. |
| `test/sources.test.js` | REMOVE | Background source polling removed. |
| `test/store.test.js` | REMOVE | Persistent store removed; append-only event log is tested. |
| `test/workdir-conflict.test.js` | REMOVE | Workdir manager removed. |
| `test/workdir-copy.test.js` | REMOVE | Workdir manager removed. |
| `test/workdir-races.test.js` | REMOVE | Workdir manager removed. |
| `test/workdir-security.test.js` | REMOVE | Workdir manager removed. |
| `test/workdir.test.js` | REMOVE | Workdir manager removed. |

## Added/retained implementation

The new runtime is limited to `.superagent/runtime/{cli,events,dashboard-server}.js`; the required
dashboard is `.superagent/dashboard/{index.html,app.js,styles.css}`. Agent/workflow definitions,
configuration, integrations, documentation, and replacement tests are all individually reviewed in
the current tree.
