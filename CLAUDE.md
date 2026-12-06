# Claude Code Integration

Read `AGENTS.md` first. Use `.superagent/agents/` and `.superagent/workflows/` directly, and follow
`.superagent/prompts/shared.md`, `.superagent/prompts/work.md`, and its template guide. Requests for "Use the Architect agent", "Run the Bug Fix workflow",
or "Perform a full code review" map to the corresponding agent or workflow file.

The dashboard is available at `.superagent/dashboard/` and can be launched with
`npm run superagent -- dashboard --enable`. Do not start it as part of normal agent work.
