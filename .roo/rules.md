# Roo Code

Read `AGENTS.md`. The host LLM orchestrates `.superagent/agents/` and `.superagent/workflows/`; the
CLI does not execute workflows. Before every named agent invocation and every named workflow
invocation, run `python3 .superagent/runtime/cli.py start`. It idempotently starts or reuses the
dashboard at `127.0.0.1:3082`, restarting it if needed. Report startup failures or unsupported
persistent processes and offer the manual
foreground fallback `python3 .superagent/runtime/cli.py dashboard --no-open`; keep that terminal
open. Follow the shared/work prompts and emit events with
`python3 .superagent/runtime/cli.py emit ...`. Never continue a gated action after approval denial
or timeout. Report host limitations. GitHub web cannot access localhost. Codespaces forwarded HTTPS
URLs are rejected by localhost Host/origin rules. For desktop loopback access, use
`gh codespace ports forward 3082:3082` (CLI order: `<remote-port>:<local-port>`) and open
`http://127.0.0.1:3082`; forwarding is not guaranteed and must remain private.
