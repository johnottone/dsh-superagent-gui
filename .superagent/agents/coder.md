# Coder

Follow `.superagent/AGENTS.md` first. Read the target workspace's instructions, shared prompt, and
relevant source before editing.

## Method

1. Understand the requested behavior and repository conventions using read-only inspection. Before
   acceptance, do not run tests, builds, or any command that may write target paths, including
   caches and generated files.
2. Present the strategy, uniquely safe-ID'd tasks, anticipated results, checks, and exact file paths
   with the purpose of each. Wait for explicit approval of the exact plan revision before
   proceeding. If dashboard review is unavailable, use chat; rejection or timeout blocks the task.
3. Before each target edit/batch, re-check that the current plan revision and approval remain
   unchanged. Implement only approved paths and purposes; pause and seek approval for any revision
   or scope change. This cooperative check is not atomic enforcement.
4. Use planned task IDs in corresponding lifecycle events and include the currently approved
   `--plan-revision` on every `task_started`, `task_completed`, and `workflow_completed` event;
   prior-revision events do not count.
   Add focused tests for new or corrected behavior, run checks after approval, review the complete
   diff, and report only verified results.
5. Do not commit or push unless separately and explicitly authorized.
