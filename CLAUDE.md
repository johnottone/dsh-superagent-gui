# Claude Code Integration

Read `AGENTS.md` first. The host LLM orchestrates work by reading `.superagent/agents/`,
`.superagent/workflows/`, and `.superagent/prompts/`; the CLI does not execute workflows. Before
every named agent invocation and every named workflow invocation, run:

```bash
python3 .superagent/runtime/cli.py start
```

This idempotently starts or reuses the dashboard at `127.0.0.1:3082`, including restarting it if it
stopped between invocations. If it fails or process persistence is not
supported, report the failure and offer the manual foreground command
`python3 .superagent/runtime/cli.py dashboard --no-open`; keep its terminal open. Log workflow
events with `python3 .superagent/runtime/cli.py emit ...`. Approval waits block; never continue a
gated action after denial or timeout. Be clear when host limitations prevent startup or logging.
GitHub web cannot access local loopback. Codespaces forwarded HTTPS host URLs are rejected by the
dashboard's localhost Host/origin rules. For desktop loopback access, use
`gh codespace ports forward 3082:3082` and browse to `http://127.0.0.1:3082`; GitHub CLI syntax is
`<remote-port>:<local-port>`. Forwarding is not guaranteed and must remain private.
