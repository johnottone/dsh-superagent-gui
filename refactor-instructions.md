Use this prompt in GitHub Copilot Agent Mode or Claude Code:

Analyze this repository and refactor it so that dsh-superagent-gui can operate in BOTH of the following modes:

MODE 1 - Workspace Agent Folder

Allow the framework to exist as a folder inside any local project opened in VS Code.

Example:

project-root/
├── .superagent/
│   ├── agents/
│   ├── workflows/
│   ├── prompts/
│   ├── knowledge/
│   └── memory/
├── src/
├── tests/
└── docs/

In this mode there should be NO standalone GUI, NO web server requirement, and NO separate application process.

The agent definitions, workflows, prompts, and reusable knowledge should be stored as markdown, yaml, or json files.

Claude Code, GitHub Copilot Agent Mode, Cursor, Cline, Roo Code, and similar coding agents should be able to read these files directly from the workspace and execute the workflows against the rest of the repository.

Convert as much existing logic as possible from:
- agents.js
- engine.js
- prompts.js
- sources.js
- store.js

into filesystem-based agent definitions and workflow files.

The LLM should become the orchestrator instead of Node.js.

---

MODE 2 - Repository Extension Mode

Allow the framework to be committed directly into any Git repository.

Example:

repo/
├── .github/
│   └── copilot-instructions.md
├── .superagent/
│   ├── agents/
│   ├── workflows/
│   ├── prompts/
│   ├── memory/
│   └── config/
├── src/
└── tests/

GitHub Copilot Agent Mode should be able to use the framework directly from files within the repository.

Support:
- Claude Code
- GitHub Copilot Agent Mode
- Cursor
- Cline
- Roo Code

without requiring any custom server.

---

Architecture Requirements

1. Remove all unnecessary runtime dependencies.
2. Eliminate server.js entirely if possible.
3. Eliminate web UI dependencies.
4. Preserve all agent capabilities.
5. Preserve workflow orchestration capability.
6. Preserve prompt templating capability.
7. Preserve reusable memory/context capability.
8. Store agent behavior in markdown files instead of JavaScript when possible.
9. Retain JavaScript only where execution logic is unavoidable.
10. Keep the framework self-contained in a single directory.

---

Deliverables

1. New directory structure.
2. Migration strategy.
3. List of files that can be removed.
4. List of files that must remain.
5. Refactored architecture diagram.
6. Example AGENTS.md.
7. Example workflow definitions.
8. Example Copilot integration files.
9. Example Claude Code integration files.
10. Complete code changes necessary to implement the redesign.

Perform the actual refactor, not just an analysis. Generate all required files and modify the existing codebase accordingly.


If you want a stronger version, I'd add this final instruction:

Prefer a "prompt-driven framework" architecture over a "runtime-driven framework" architecture. Move behavior from code into files whenever possible. The ideal result is that a user can clone any repository, open it in VS Code, and tell Claude Code or GitHub Copilot:

"Use the Architect agent"
"Run the Bug Fix workflow"
"Perform a full code review"

without starting any additional process, server, GUI, MCP server, or Node.js application.


This wording will push Copilot toward converting dsh-superagent-gui's current runtime-centric design into a portable .superagent folder that can live inside any repository and be consumed directly by coding agents.
