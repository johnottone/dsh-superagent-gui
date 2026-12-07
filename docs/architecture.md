# Architecture

```text
GitHub Copilot / Claude Code / Cursor / Cline / Roo / compatible workspace agent
                               |
               AGENTS.md and host integration files
                               |
                               v
  .superagent/agents + workflows + prompts + knowledge + memory + config
                               |
                    host LLM orchestrates work
                      /                 \
            workspace tools          Python stdlib CLI
          edits, tests, reports      validate / events /
                                      approvals / dashboard
                                             |
                           append-only .superagent/events/events.jsonl
                                             |
                         local dashboard on 127.0.0.1:3082
```

Workflow files describe behavior and steps for the host LLM; no script executes them. The Python
standard-library CLI is a helper for configuration validation, event append/reading, waiting for
approval decisions, and hosting the dashboard. It does not invoke an agent, edit source, run tests,
schedule work, or perform delivery.

## Dashboard startup and limitations

Dashboard startup is enabled by default. Before every named agent invocation and every named
workflow invocation, the host instructions require:

```bash
python3 .superagent/runtime/cli.py start
```

This idempotently starts or reuses the configured dashboard, restarting it if needed, and returns.
If startup fails or local process persistence is unavailable, the host must report the problem and
offer the foreground fallback:

```bash
python3 .superagent/runtime/cli.py dashboard --no-open
```

Keep the foreground process running. The server binds to loopback; a GitHub web page cannot reach a
developer's localhost. Codespaces forwarded HTTPS URLs are rejected by the dashboard's localhost
Host/origin rules. For desktop loopback access, use `gh codespace ports forward 3082:3082` (GitHub
CLI syntax is `<remote-port>:<local-port>`) and open `http://127.0.0.1:3082` on the desktop.
Forwarding must be configured by the user, is not guaranteed, and should remain private. Hosts may prohibit shell commands,
persistent processes, or port forwarding; they may also fail to follow instructions. There is no
guarantee that a requested workflow runs, every event is recorded, or the dashboard stays available.

## Workspaces and installation

Copy `.superagent/` and the relevant host integration file(s) into the workspace root. Configuration
validation expects all files listed under `integrations` in `config.yaml`; copy all listed files or
edit that setting to match. Python 3.9 or newer and shell access are needed for runtime helpers;
package installation is not required. Generic agents can use `AGENTS.md`; host-specific setup and
example requests for all eight workflows are in the root `guide.md`.

## Events and approval

The host emits events with
`python3 .superagent/runtime/cli.py emit <event> --workflow-id <id> ...`. The JSONL stream is
append-only. A gated workflow emits `human_approval_required`, then blocks using
`python3 .superagent/runtime/cli.py await-approval --workflow-id <id> --approval <name>`. Denial
returns status 2; timeout or a missing request is an error. The host must not perform the gated
action without a grant. The dashboard records the human decision but does not perform that action.

## Removed components

The file-by-file disposition for the former application tree is in `file-inventory.md`. The former
agent runner, process manager, workbench, and application API are absent. Browser-side JavaScript
remains in the local dashboard because it renders the interface.
