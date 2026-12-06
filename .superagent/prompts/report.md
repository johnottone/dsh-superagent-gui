# Report Format

When a workflow requires structured output, use:

```json
{
  "status": "ready|question|blocked|failed|dropped",
  "summary": "...",
  "question": "...",
  "options": ["..."],
  "changes": "...",
  "tests": "...",
  "risks": "..."
}
```
