# File inventory and responsibilities

## Framework repository only

| Path | Responsibility |
| --- | --- |
| `AGENTS.md` | Framework development instructions; not copied and not required by target workspaces. |
| `README.md`, `DESIGN.md`, `docs/` | Maintainer-facing architecture, installation, and usage documentation. |
| `refactor-instructions.md` | Portable package and operating-contract requirements. |
| `guide.md` | Convenience pointer to `.superagent/guide.md`; not part of installation. |

No host-specific adapter files are shipped or required. Users begin by explicitly asking a
compatible agent to read `.superagent/AGENTS.md`.

## Copyable `.superagent/` package

| Path | Responsibility |
| --- | --- |
| `AGENTS.md` | Agent-neutral entry instructions, plan-first gate, and host fallback. |
| `guide.md` | Copy/install steps, plan CLI, examples for all workflows, environment and limitations. |
| `agents/*.md` | Reusable host-LLM roles adapted to the approval and scope contract. |
| `workflows/*.yaml` | Eight host-orchestrated workflow specifications; not executable jobs. |
| `prompts/*.md` | Shared work, assessment, template, and report instructions. |
| `knowledge/*.md`, `memory/README.md` | Reusable context and memory policy. |
| `config/` | Helper and dashboard defaults. |
| `runtime/` | Python standard-library helper for session state, plans, progress, and dashboard. |
| `dashboard/` | Browser interface for plans and progress. |

Startup/session state, logs, and default reports remain internal under `.superagent/`.

## Runtime boundaries

The host LLM orchestrates workflows. The CLI does not start coding agents or force their behavior.
Before proceeding with any workflow, including read-only review, the agent must present and wait for
approval of the exact plan revision. Before acceptance, only read-only scope inspection is allowed;
commands that may write target paths (including caches/generated files) are prohibited. The
dashboard is an approval/progress surface, not a sandbox. See `.superagent/guide.md` for install,
plan commands, authentication, and chat fallback.
