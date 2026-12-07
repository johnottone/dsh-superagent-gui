# Portable Architecture

The active host LLM orchestrates work by reading this structure directly. Before every named agent
invocation and every named workflow invocation, host instructions ask it to start the dashboard with
`python3 .superagent/runtime/cli.py start`:

```text
Repository root
├── AGENTS.md
├── CLAUDE.md
├── .github/copilot-instructions.md
└── .superagent/
    ├── agents/
    ├── workflows/
    ├── prompts/
    ├── knowledge/
    ├── memory/
    ├── config/config.yaml
    ├── runtime/cli.py
    └── dashboard/
```

The host LLM—not an execution engine—performs workflow steps. The Python standard-library CLI
validates configuration, appends workflow events, waits for approvals, and serves the local
dashboard. The dashboard starts or reuses at `127.0.0.1:3082` when enabled in config. Browser-side
JavaScript renders the dashboard; no package installation is required. Shell and persistent-process
support may be unavailable, and a host may not follow these instructions.
