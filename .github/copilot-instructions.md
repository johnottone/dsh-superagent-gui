# GitHub Copilot Agent Instructions

Follow `AGENTS.md` before work. The host LLM orchestrates named agents and workflows; the CLI does
not execute workflow steps. Before every named agent invocation and every named workflow
invocation, run:

```bash
python3 .superagent/runtime/cli.py start
```

It idempotently starts or reuses the dashboard on `127.0.0.1:3082`, restarting it if it stopped
between invocations. If startup fails or persistent local
processes are unavailable, report the failure and offer the manual foreground fallback
`python3 .superagent/runtime/cli.py dashboard --no-open`; keep its terminal open. Then read
`.superagent/prompts/shared.md`, `.superagent/prompts/work.md`, and
`.superagent/prompts/template-guide.md`, load the requested agent/workflow, and read relevant
knowledge and memory. Emit events with `python3 .superagent/runtime/cli.py emit ...`. Never continue
a gated action after approval denial or timeout. Host permissions and instruction-following vary;
report limitations rather than claiming guaranteed automation.

GitHub.com cannot access a developer's localhost. Codespaces forwarded HTTPS URLs are rejected by
localhost Host/origin rules. For desktop loopback access, use
`gh codespace ports forward 3082:3082` (CLI order: `<remote-port>:<local-port>`) and open
`http://127.0.0.1:3082`; forwarding is not guaranteed and must remain private.
