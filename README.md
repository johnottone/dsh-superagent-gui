# DSH Superagent

DSH Superagent is a portable, agent-neutral workflow package. To use it in another workspace, copy
only `.superagent/`; its `.superagent/AGENTS.md` is the generic entry point. The host agent
orchestrates work using its own tools. The Python standard-library helper supports session state,
plans, progress, and a local dashboard; it does not execute workflow steps or guarantee host
compliance.

## Install in another workspace

Copy the complete `.superagent/` directory into the workspace root, or use the optional safe
installer:

```bash
python3 .superagent/runtime/cli.py install /path/to/target
```

The installer copies only `.superagent/` and refuses to replace an existing target
`.superagent/`. Manual folder copy is also valid; copy into a workspace without an existing
`.superagent/` rather than merging or overwriting it. Installation does not require or copy this
repository's root `AGENTS.md`, README, or host-specific adapters.

Open the target workspace with a compatible agent and begin with this explicit prompt:

> Read `.superagent/AGENTS.md` and use Superagent to [task].

A bare task prompt does not select the package; the user prompt must explicitly direct the agent to
read `.superagent/AGENTS.md`. The agent must also read and honor the target workspace's own rules.

The helper requires Python 3.9+ and shell access; it uses the standard library only. Local startup
also depends on host process and browser support. No host universally guarantees instruction
following, dashboard availability, or workflow completion.

## Plan-first workflow

The agent starts the dashboard before planning, then uses read-only inspection to define scope.
Before acceptance, it must not run tests, builds, formatters, package managers, generators, or any
command that may write target paths; caches and generated files count as writes. It then presents a
complete plan and waits for explicit approval before proceeding, even for read-only tasks. The
editable plan identifies the strategy, uniquely safe-ID'd tasks, affected files and each purpose,
anticipated results, and checks. Lifecycle events use the matching plan task ID as `task_id`, and
task-started, task-completed, and workflow-completed events include the currently approved plan
revision. Earlier-revision events do not count for a revised plan. Each approval is bound to one
exact revision; edits or scope changes require a newly reviewed and approved revision. Rejection or
timeout blocks proceeding. Re-check the current plan revision and approval before each target edit
or batch; pause and obtain approval again if either changes. This is cooperative, not atomic
enforcement. Dashboard editing uses labeled fields; raw JSON is needed only for CLI plan input.
Each plan needs at least one task, expected result, and check; the file list may be empty.

When dashboard review is unavailable, the agent presents the exact plan in chat and waits for an
explicit decision. It must not simulate or claim a dashboard approval for a chat decision. Session
startup and logs stay internal under `.superagent/`; default reports go in
`.superagent/reports/`. Any report or other file outside `.superagent/` must appear in the approved
plan. Plan review is a cooperative contract, not an operating-system sandbox.

See [`.superagent/guide.md`](.superagent/guide.md) for all eight workflow examples, helper plan
commands, local/Codespaces access requirements, the native Windows limitation, authentication, and
limitations.

## Plan commands

Start the helper before planning:

```bash
python3 .superagent/runtime/cli.py start
```

On supported systems, startup prints the local URL and a one-time login token to the terminal.
Do not repeat/share the token in chat or put it in logs, URLs, or repository files. Host tools may
capture command output in transcripts; treat it as sensitive and do not promise it is absent from
chat logs. If tool output is not private, run the foreground dashboard from a private terminal. A
running service can be identified/reused only with its token using `start --token-stdin`; if the token was lost, stop the
old service and restart it. Startup creates private, current-user-owned `.superagent/state/` (mode
`0700` where supported) and stores no credentials there. See the guide for Codespaces forwarding
and authentication details. Use `start --port N` to choose another port on collision; authenticated
reuse there uses `start --token-stdin --port N`.

Publish a JSON plan from stdin or a file, inspect it, and wait on the exact revision:

```text
python3 .superagent/runtime/cli.py plan publish --workflow-id ID --file -
python3 .superagent/runtime/cli.py plan show --workflow-id ID
python3 .superagent/runtime/cli.py plan await --workflow-id ID --revision N [--timeout-seconds N]
```

For `plan await`, exit `0` is approved, `2` rejected, `3` revised, and `1` timeout/error. On a
revision change, reread and reassess the plan before awaiting the new revision. For full details and
the chat fallback, see [plan review and approval](.superagent/guide.md#plan-review-approval-and-scope).

## Repository development

The root `AGENTS.md` is for development of this framework repository only and is not part of the
installed package. Generic target-workspace instructions live in `.superagent/AGENTS.md`.

## Repository layout

- `.superagent/AGENTS.md`: copyable generic entry instructions.
- `.superagent/guide.md`: installation, plan approval, environment, and workflow guide.
- `.superagent/agents/`, `workflows/`, `prompts/`, and `knowledge/`: reusable host-agent materials.
- `.superagent/runtime/`: Python standard-library helper.
- `.superagent/dashboard/`: browser dashboard assets.
- `docs/`, `DESIGN.md`, and `refactor-instructions.md`: framework-maintainer documentation.

## Validation

```bash
python3 .superagent/runtime/cli.py validate
python3 -m unittest discover -s test -p 'test_*.py'
```
