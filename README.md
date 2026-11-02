# DSH Superagent GUI

Point it at a folder on your computer, type what you want done, and a coding agent does the work in a separate copy. You review the result and decide whether it goes into your folder. Everything runs in a small web page on your own machine.

It uses an agent command-line tool you already have: Claude Code, Codex, DSH, Kimi, OpenCode, Gemini, or your own command.

## Quick start

You need:

- [Node.js](https://nodejs.org) 22.12 or newer.
- [Git](https://git-scm.com), even for folders that are not Git projects. The app tells you if it is missing.
- At least one agent tool, installed and signed in.

1. Clone or download this repository.
2. In its folder, run `node bin/superagent.js`.
3. Your browser opens. Choose a folder and type a request.

On a Mac you can double-click `Superagent.command` instead of step 2. If macOS blocks it because it was downloaded, allow it in System Settings, under Privacy & Security.

The terminal shows a link that signs you in. Keep it private.

No install step and no dependencies. Add `--port 4000` to pick a port, `--no-open` to skip opening the browser, or a folder path to add that folder straight away. Your data lives in `~/.dsh-superagent-gui`, or wherever `SUPERAGENT_HOME` points.

## What agents can do on your machine

Agents run as you, with your permissions, and each request works in its own private copy of your folder (a Git worktree, or a plain copy if the folder is not a Git project).

**Careful** depends on the agent tool:

- **Claude Code:** edits only in the private copy. It can also run your check and setup commands if they are plain commands (no pipes or `&&`), and no other commands. Its own permission system enforces this. It can still read any file your account can, so review the changes before you merge or open a pull request.
- **Codex:** can run commands, but its operating-system sandbox limits writes to the private copy and blocks the network.
- **Kimi, Gemini, OpenCode, DSH and custom commands:** these can't be restricted. They can run any command as you, even under Careful.

**Full** lets Claude Code, Kimi, Gemini, OpenCode, DSH and custom commands run any command as you. That includes installing packages, using the network, and reading or deleting anything your account can. Codex stays in its sandbox under Full, with the network turned on.

Careful guards against mistakes, not against a hostile project. Check and setup commands run project code in your shell, without any sandbox, and the agent can edit that code. Use this only on projects you trust.

Superagent itself turns off hooks and filters from a project's `.git` config when it runs Git. Your files change only when you press Merge or Apply, though a Git project gets a temporary branch and worktree entry in its `.git` folder while a request is open (removed on Merge or Discard; a pull request keeps its branch). The agent starts from your last commit, so it doesn't see uncommitted changes, and the app tells you when you have some. and Apply on a folder that is not a Git project writes a backup first.

## Good to know

- Files that Git ignores, such as `.env`, are not in the private copy of a Git project. To bring one in, set the setup command to `cp "$SUPERAGENT_PROJECT/.env" .`
- Changes inside a Git submodule are not delivered automatically. The app warns you, and they stay in the private copy for you to keep with Open folder.
- A separate Git repository inside your Git project is not in the private copy, so the agent won't see it. The app notes which ones.

## Which agents were tested live

Checked with real runs on macOS on 2026-11-01. Agents marked "not confirmed" are wired up from their `--help`, so they may work, but no full run has succeeded here.

| Agent | Real run | Can be restricted |
| --- | --- | --- |
| Claude Code | Full request to merge | Yes: its permissions limit edits to the private copy |
| Codex | Full request to apply | Yes: its OS sandbox limits writes and blocks the network |
| Kimi Code | Short prompt and resume only | No |
| DSH | Not confirmed: out of quota | No |
| OpenCode | Not confirmed: server error, then a hang | No |
| Gemini CLI | Not confirmed: sign-in failed | No |

## Where this comes from

This is a port of the research prototype [DSH Superagent](https://github.com/deepseek-ai/dsh-superagent-prototype), under its MIT license. It is **not an official DeepSeek product** and is not affiliated with or endorsed by DeepSeek.

Left out on purpose: Feishu, bot accounts, GitHub polling, GitHub review-thread following, long-lived background sessions, the cordis plugin packaging, and the prompt history screen.

## Supported platforms

macOS and Linux are tested at most. Windows is untested.

## Development

`npm test` runs the test suite with Node's built-in test runner. License: MIT, see [LICENSE](LICENSE).
