# Portable Architecture

Coding agents act as the orchestrator and read this structure directly:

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
    └── config/config.yaml
```

No HTTP server or Node.js process is required. JavaScript is unnecessary for normal framework execution.
