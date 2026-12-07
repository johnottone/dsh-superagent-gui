Put `.superagent/` at the **top level of the folder you open** in VS Code or Codespaces. Open an agent chat with workspace-file and terminal access, then paste:

```text
Read .superagent/AGENTS.md and .superagent/guide.md.

Use Superagent to analyze this entire workspace and every project
inside it. Identify each project's purpose, technologies, entry points,
structure, dependencies, relationships, and existing tests. Report
evidence-backed problems and recommended improvements.

Start the dashboard and publish your strategy, task list, expected
results, checks, and planned report paths. Wait for my approval before
performing the analysis.

Save the approved reports under .superagent/reports/workspace-analysis/.
Do not modify existing project files, install dependencies, or commit
or push anything. Keep the dashboard updated as you work, and clearly
report anything you could not inspect or verify.
```

**Then:** open the dashboard URL reported during startup, log in using the token shown in the terminal, review or edit the plan, and approve it. In Codespaces, open the forwarded port from the **Ports** panel and keep it **private**.

No agent-specific configuration files are needed. Dashboard startup requires Python 3.9+ and a host that permits running the helper; otherwise, the agent should explain the limitation and present the plan for your approval in chat.
