# Capabilities and Boundaries

## Coding agents

The framework does not spawn or authenticate agent CLIs. It is consumed in the active coding-agent
workspace by Claude Code, GitHub Copilot Agent Mode, Cursor, Cline, Roo Code, or another compatible
agent. The host agent supplies model access, tools, approval controls, and any resumable conversation.
The framework's role and workflow definitions are independent of provider-specific command-line flags.

Use repository-provided permissions and sandbox controls. If the host cannot enforce a requested
read-only or workspace-only boundary, state the limitation and do not claim that it is enforced.

## Workspaces and delivery

The coding agent edits the open workspace. Review its diff and run checks before accepting changes.
For isolated review, use an existing Git branch or worktree only when it is safe and supported by the
host editor. Do not merge, push, create a pull request, or discard work without explicit approval.

## Suggestions and repeated monitoring

The `scan-suggestions` workflow performs an on-demand scan for actionable `@agent` comments and
reported check failures. It does not poll repositories, run scheduled checks, or act autonomously in
the background. A person reviews suggestions before starting work.

## Reporting

The workflow event stream records task progress and explicitly reported token/cost measurements.
When the provider does not expose usage or cost, leave those values unreported; never estimate them
from output length.
