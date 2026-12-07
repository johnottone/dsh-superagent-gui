# Framework repository development instructions

This file applies only when developing this framework repository. It is not the generic
instruction entry point for installed Superagent workspaces and must not be copied during
installation. The optional installer and manual copy flow install `.superagent/` only.

For the portable, host-neutral agent contract, see `.superagent/AGENTS.md`. For framework setup and
workflow usage, see `.superagent/guide.md`.

## Repository changes

- Read the applicable design and documentation before changing the framework.
- Keep generic user-facing instructions inside `.superagent/`; keep this repository's development
  rules at the root.
- Do not add host-specific instruction adapters to the package. Users start with the explicit
  prompt: `Read .superagent/AGENTS.md and use Superagent to [task].`
- Keep Python as the helper runtime and use only its standard library.
- Treat plan approval as a cooperative host-agent contract, not an enforceable sandbox.
- Verify changes with focused tests and report only checks actually run.
- Do not commit or push unless explicitly requested.
