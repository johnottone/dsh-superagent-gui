# Report Format

Save reports under `.superagent/reports/` by default. A report outside `.superagent/` is a
target-workspace write and must be listed with its purpose in an explicitly approved plan.

When a workflow requires structured output, use:

```json
{
  "status": "ready|question|blocked|failed|partial|dropped",
  "summary": "...",
  "question": "...",
  "options": ["..."],
  "changes": "...",
  "tests": "...",
  "risks": "..."
}
```

Use `ready` only when the requested result is verifiably complete. Use `partial`, `blocked`,
`failed`, or `question` honestly when applicable; never claim 100% success without verifiable
evidence.
