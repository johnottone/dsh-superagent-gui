// Per-ticket work folders: git worktrees, or private copies for folders that cannot have one.
// Layout: <workRoot>/<ticket.id>/repo is the folder the agent works in, and
// <workRoot>/<ticket.id>/baseline.json sits beside it, out of the agent's way.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnGroup } from './agents.js';
import { SAFE_PUSH, git, hardenedEnv, nulList, submoduleChanges, tryGit, withDiffSafety } from './git.js';
import { effectiveBase, isMerging, prepareConflict, stillUnresolved } from './workdir-conflict.js';
import { IDENTITY, PRIVATE_COMMIT, applyCopy, isInside, prepareCopy, realish, refuse, signature, worktreeNotes } from './workdir-copy.js';

const PATCH_CAP = 200 * 1024;
const SHELL_OUTPUT_CAP = 64 * 1024;
const SHELL_TIMEOUT_MS = 30 * 60 * 1000;
const SUBMODULE_TIMEOUT_MS = 10 * 60 * 1000;
const PUSH_TIMEOUT_MS = 10 * 60 * 1000;
const SUBMODULE_MESSAGE = 'Changes inside submodules cannot be delivered automatically, so nothing was changed. Open the work folder to deliver them yourself, or ask the agent to undo them.';

const SUGGESTIONS = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile', 'pnpm test'],
  ['yarn.lock', 'yarn install --frozen-lockfile', 'yarn test'],
  ['bun.lock', 'bun install --frozen-lockfile', 'bun test'],
  ['bun.lockb', 'bun install --frozen-lockfile', 'bun test'],
  ['package-lock.json', 'npm ci', 'npm test'],
  ['package.json', 'npm install', 'npm test'],
  ['uv.lock', 'uv sync', 'uv run pytest'],
  ['requirements.txt', 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt', '.venv/bin/python -m pytest'],
  ['pyproject.toml', 'python3 -m venv .venv && .venv/bin/pip install -e .', '.venv/bin/python -m pytest'],
  ['Cargo.toml', 'cargo fetch', 'cargo test'],
  ['go.mod', 'go mod download', 'go test ./...'],
  ['Makefile', '', 'make test'],
];

function suggestCommands(path) {
  const match = SUGGESTIONS.find(([file]) => existsSync(join(path, file)));
  return { prepareCommand: match?.[1] ?? '', checkCommand: match?.[2] ?? '' };
}

export async function inspectProject(projectPath) {
  const path = resolve(projectPath);
  const info = await stat(path).catch(() => null);
  if (!info) throw new Error(`The folder ${path} does not exist. Check the path and try again.`);
  if (!info.isDirectory()) throw new Error(`${path} is a file, not a folder. Choose a folder instead.`);
  const top = await tryGit(path, ['rev-parse', '--show-toplevel']);
  // A subfolder of a bigger repo gets the copy flow, so the agent stays in the chosen folder.
  const isGit = top !== null && (await realish(top.trim())) === (await realish(path));
  const shared = { path, name: basename(path), isGit, suggested: suggestCommands(path) };
  if (!isGit) return { ...shared, branch: null, remote: null, hasGithubRemote: false, dirty: false };
  const branch = (await tryGit(path, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || null;
  const remote = (await tryGit(path, ['remote', 'get-url', 'origin']))?.trim() || null;
  const dirty = (await git(path, ['status', '--porcelain'])).length > 0;
  return { ...shared, branch, remote, hasGithubRemote: /github\.com[:/]/.test(remote ?? ''), dirty };
}

async function freeBranch(cwd, ticket) {
  const slug = String(ticket.shortName ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'ticket';
  const branch = `superagent/${slug}`;
  const taken = await tryGit(cwd, ['show-ref', '--verify', '-q', `refs/heads/${branch}`]);
  return taken === null ? branch : `${branch}-${ticket.id.slice(0, 8)}`;
}

const LOCAL_URL = /^\S+\s+(\/|\.\.?\/|file:)/;

// A submodule is optional for the agent's work, so a failure becomes a note and not a failed ticket.
async function initSubmodules(dir) {
  if (!existsSync(join(dir, '.gitmodules'))) return [];
  try {
    const urls = (await tryGit(dir, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.url$'])) ?? '';
    // Git refuses local-path submodules by default, so allow them only when this repo actually has one.
    const local = urls.split('\n').some((line) => LOCAL_URL.test(line));
    const allow = local ? ['-c', 'protocol.file.allow=always'] : [];
    await git(dir, [...allow, 'submodule', 'update', '--init', '--recursive'], { timeoutMs: SUBMODULE_TIMEOUT_MS });
    return [];
  } catch (err) {
    console.error(`Submodule setup failed in ${dir}: ${err.message}`);
    return ['Some submodules could not be set up, so the agent is working without them.'];
  }
}

async function prepareWorktree(project, ticket, dir) {
  const baseSha = (await git(project.path, ['rev-parse', 'HEAD'])).trim();
  const current = (await tryGit(project.path, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim();
  const branch = await freeBranch(project.path, ticket);
  await git(project.path, ['worktree', 'add', '-q', '-b', branch, dir, baseSha]);
  return { kind: 'worktree', branch, base: current || baseSha, baseSha, notes: [...(await initSubmodules(dir)), ...(await worktreeNotes(project.path))] };
}

export async function prepare(project, ticket, { workRoot }) {
  if (!/^[\w-]+$/.test(String(ticket.id))) throw new Error(`Invalid ticket id "${ticket.id}".`);
  const holder = join(resolve(workRoot), ticket.id);
  if (existsSync(holder)) throw new Error(`A work folder already exists at ${holder}. Discard the ticket's old work first.`);
  const dir = join(holder, 'repo');
  const baselineFile = join(holder, 'baseline.json');
  await mkdir(holder, { recursive: true });
  try {
    const useWorktree = project.isGit && (await tryGit(project.path, ['rev-parse', '--verify', '-q', 'HEAD'])) !== null;
    const made = useWorktree ? await prepareWorktree(project, ticket, dir) : await prepareCopy(project, dir);
    await writeFile(baselineFile, '{}');
    return { ...made, dir, baselineFile, workRoot: resolve(workRoot) };
  } catch (err) {
    await rm(holder, { recursive: true, force: true });
    throw err;
  }
}

// Extension to the contract: call after prepareCommand and before the agent runs. Whatever the
// command changed is left out of snapshots and diffs, unless the agent changes that file again.
export async function captureBaseline(workdir) {
  const status = await git(workdir.dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']);
  const paths = nulList(status).map((entry) => entry.slice(3));
  const pairs = await Promise.all(paths.map(async (path) => [path, await signature(join(workdir.dir, path))]));
  await writeFile(workdir.baselineFile, JSON.stringify(Object.fromEntries(pairs)));
  return { files: paths.length };
}

async function unchangedBaselinePaths(workdir) {
  const raw = await readFile(workdir.baselineFile, 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '{}';
    throw err;
  });
  const entries = Object.entries(JSON.parse(raw));
  const checks = await Promise.all(entries.map(async ([path, sig]) => ((await signature(join(workdir.dir, path))) === sig ? path : null)));
  return checks.filter(Boolean);
}

async function stageAll(workdir, env) {
  await git(workdir.dir, ['add', '-A'], { env });
  const excluded = await unchangedBaselinePaths(workdir);
  if (!excluded.length) return;
  const reset = ['--literal-pathspecs', 'reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'];
  await git(workdir.dir, reset, { env, input: `${excluded.join('\0')}\0` });
}

const headOf = async (workdir) => (await git(workdir.dir, ['rev-parse', 'HEAD'])).trim();

async function commitAll(workdir, message) {
  await stageAll(workdir);
  // A merge in progress always ends in a merge commit, even if the tree happens to be unchanged.
  const same = !(await isMerging(workdir.dir)) && (await tryGit(workdir.dir, ['diff', '--cached', '--quiet'])) !== null;
  if (same) return { committed: false, sha: await headOf(workdir) };
  await git(workdir.dir, [...PRIVATE_COMMIT, '-m', message]);
  return { committed: true, sha: await headOf(workdir) };
}

export async function snapshot(workdir, message) {
  const unresolved = await stillUnresolved(workdir);
  if (unresolved.length) return { committed: false, unresolved, sha: await headOf(workdir) };
  return commitAll(workdir, message);
}

export function prepareConflictResolution(project, workdir) {
  return prepareConflict(project, workdir, commitAll);
}

// Splits streamed `git diff` output per file. Patch content lines always start with
// " ", "+", "-" or "\", so a line that starts with "diff --git " is always a file header.
async function collectPatches(dir, args, extraEnv) {
  const env = await hardenedEnv(dir, extraEnv);
  return new Promise((done, fail) => {
    const child = spawn('git', withDiffSafety(args), { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const patches = [];
    let pending = '';
    let errors = '';
    const take = (line) => {
      if (line.startsWith('diff --git ')) patches.push({ text: '', truncated: false });
      const current = patches.at(-1);
      if (!current) return;
      if (current.text.length + line.length > PATCH_CAP) patches[patches.length - 1] = { ...current, truncated: true };
      else current.text += line;
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const parts = (pending + chunk).split(/(?<=\n)/);
      pending = parts.at(-1).endsWith('\n') ? '' : parts.pop();
      parts.forEach(take);
      if (pending.length > PATCH_CAP) {
        take(pending);
        pending = '';
      }
    });
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('error', fail);
    child.on('close', (code) => {
      if (code !== 0) return fail(new Error(`Could not read the changes: ${errors.trim()}`));
      if (pending) take(pending);
      done(patches);
    });
  });
}

function parseNumstat(text) {
  return nulList(text).map((row) => {
    const [additions, deletions, ...rest] = row.split('\t');
    const binary = additions === '-';
    return { path: rest.join('\t'), additions: binary ? 0 : Number(additions), deletions: binary ? 0 : Number(deletions), binary };
  });
}

function buildDiff(numstat, statusText, patches) {
  const parts = nulList(statusText);
  const statusOf = new Map(parts.flatMap((part, i) => (i % 2 ? [[part, parts[i - 1]]] : [])));
  const files = numstat.map((file, i) => {
    const patch = patches[i] ?? { text: '', truncated: false };
    const text = patch.truncated ? `${patch.text}\n[Patch truncated: it is over 200 KB]\n` : patch.text;
    return { ...file, status: statusOf.get(file.path) ?? 'M', patch: text, truncated: patch.truncated };
  });
  const sum = (key) => files.reduce((total, file) => total + file[key], 0);
  return {
    stat: { files: files.length, additions: sum('additions'), deletions: sum('deletions') },
    files,
    truncated: files.some((file) => file.truncated),
  };
}

export async function diff(workdir) {
  // A temporary index shows uncommitted and untracked files without touching the real one.
  const tempIndex = `${workdir.baselineFile}.index-${randomBytes(6).toString('hex')}`;
  const env = { GIT_INDEX_FILE: tempIndex };
  const options = ['--cached', '--no-renames', '--no-color'];
  try {
    const realIndex = (await git(workdir.dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
    await copyFile(realIndex, tempIndex);
    await stageAll(workdir, env);
    const base = await effectiveBase(workdir);
    const [numstat, statusText, patches, submodules] = await Promise.all([
      git(workdir.dir, ['diff', ...options, '--numstat', '-z', base], { env }),
      git(workdir.dir, ['diff', ...options, '--name-status', '-z', base], { env }),
      collectPatches(workdir.dir, ['diff', ...options, base], env),
      submoduleChanges(workdir.dir, base, env),
    ]);
    return { ...buildDiff(parseNumstat(numstat), statusText, patches), submodules };
  } finally {
    await rm(tempIndex, { force: true });
  }
}

async function mergeArgs(path, branch, into) {
  const hasIdentity = (await tryGit(path, ['config', 'user.email']))?.trim();
  return [...(hasIdentity ? [] : IDENTITY), 'merge', '--no-ff', '--no-edit', '-m', `Merge ${branch} into ${into}`, branch];
}

async function mergeFailure(path, branch, into, err) {
  const detail = `Merging ${branch} into ${into}: ${err.message}`;
  if ((await tryGit(path, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'])) === null) {
    const files = [...err.message.matchAll(/^\t(.+)$/gm)].map((m) => m[1]);
    if (files.length) return refuse('dirty', 'Files in your project are in the way of these changes. Move or commit them, then try again.', files, detail);
    return refuse('failed', 'Git could not merge these changes, so nothing was changed.', [], detail);
  }
  const files = nulList(await git(path, ['diff', '--name-only', '--diff-filter=U', '-z']));
  await git(path, ['merge', '--abort']);
  return refuse('conflict', 'These changes overlap with newer edits in your project, so nothing was changed. Ask the agent to resolve it.', files, detail);
}

async function refuseMerge(path, branch, expectedBranch) {
  if (!existsSync(path)) return { refused: refuse('moved', 'Your project folder has moved or is gone. Put it back, then try again.', [], `Missing: ${path}`) };
  const into = (await tryGit(path, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim();
  if (!into) return { refused: refuse('moved', 'Your project is not on a branch right now. Switch to one, then try again.', [], 'Detached HEAD, or a rebase in progress.') };
  if (expectedBranch && expectedBranch !== into) {
    return { refused: { ...refuse('moved', 'Your project switched to a different branch since you looked at this. Check the branch, then try again.', [], `Expected ${expectedBranch}, found ${into}.`), currentBranch: into } };
  }
  if ((await tryGit(path, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])) === null) {
    return { refused: refuse('moved', "The agent's saved work is no longer in your project. Retry the request to redo it.", [], `Branch ${branch} does not exist.`) };
  }
  if ((await tryGit(path, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'])) !== null) {
    return { refused: refuse('dirty', 'Your project is in the middle of another merge. Finish it, then try again.', [], 'MERGE_HEAD exists.') };
  }
  const dirty = nulList(await git(path, ['status', '--porcelain', '-z', '--untracked-files=no'])).map((entry) => entry.slice(3));
  if (dirty.length) return { refused: refuse('dirty', 'Your project has uncommitted changes. Commit or stash them, then try again.', dirty, `Uncommitted changes on ${into}.`) };
  return { into };
}

// Nothing in the project changes before these pass. Only the private work folder is committed.
async function refuseWork(workdir) {
  const shot = await snapshot(workdir, 'Superagent final changes');
  if (shot.unresolved) return refuse('conflict', 'These files still need merging by the agent, so nothing was changed.', shot.unresolved);
  const submodules = await submoduleChanges(workdir.dir, await effectiveBase(workdir));
  return submodules.length ? refuse('submodule', SUBMODULE_MESSAGE, submodules) : null;
}

async function applyWorktree(project, workdir, expectedBranch) {
  const { path } = project;
  const { branch } = workdir;
  const { refused, into } = await refuseMerge(path, branch, expectedBranch);
  if (refused) return refused;
  const blocked = await refuseWork(workdir);
  if (blocked) return blocked;
  // The snapshot can take a while, and the person may switch branches meanwhile. Look again right before merging.
  // ponytail: git has no compare-and-swap for "merge into HEAD", so a switch in the last milliseconds is still possible.
  const recheck = await refuseMerge(path, branch, into);
  if (recheck.refused) return recheck.refused;
  const ahead = Number((await git(path, ['rev-list', '--count', `${into}..${branch}`])).trim());
  if (!ahead) return { ok: true, branch: into, summary: `${into} already has everything from ${branch}.` };
  try {
    await git(path, await mergeArgs(path, branch, into));
  } catch (err) {
    return mergeFailure(path, branch, into, err);
  }
  return { ok: true, branch: into, summary: `Merged ${branch} into ${into}.` };
}

export function applyToProject(project, workdir, { expectedBranch } = {}) {
  return workdir.kind === 'worktree' ? applyWorktree(project, workdir, expectedBranch) : applyCopy(project, workdir, snapshot);
}

// gh runs git commands of its own in the project, so it gets the same hardened environment.
async function runGh(cwd, args) {
  const env = await hardenedEnv(cwd);
  return new Promise((done, fail) => {
    execFile('gh', args, { cwd, env }, (err, stdout, stderr) => (err ? fail(Object.assign(err, { stderr })) : done(stdout)));
  });
}

async function checkGh(cwd) {
  await runGh(cwd, ['--version']).catch((err) => {
    if (err.code === 'ENOENT') throw new Error('The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, run "gh auth login", then try again.');
    throw new Error(`The GitHub CLI (gh) did not run: ${err.message}`);
  });
  await runGh(cwd, ['auth', 'status']).catch(() => {
    throw new Error('The GitHub CLI (gh) is not signed in. Run "gh auth login", then try again.');
  });
}

export async function openPullRequest(project, workdir, { title, body }) {
  if (workdir.kind !== 'worktree') throw new Error('This folder is not a git repository with a remote, so a pull request is not possible. Apply the changes to the folder instead.');
  await checkGh(project.path);
  const blocked = await refuseWork(workdir);
  if (blocked) throw new Error(blocked.message);
  await git(project.path, [...SAFE_PUSH, '-u', 'origin', workdir.branch], { timeoutMs: PUSH_TIMEOUT_MS }).catch((err) => {
    throw new Error(`Could not push ${workdir.branch} to origin: ${err.message}. Check your access to the remote, then try again.`);
  });
  const base = workdir.base && workdir.base !== workdir.baseSha ? [`--base=${workdir.base}`] : [];
  const output = await runGh(project.path, ['pr', 'create', `--head=${workdir.branch}`, ...base, `--title=${title}`, `--body=${body ?? ''}`]).catch((err) => {
    throw new Error(`The pull request was not created: ${String(err.stderr || err.message).trim()}`);
  });
  return { url: output.trim().split('\n').at(-1) };
}

export async function cleanup(project, workdir, { workRoot = workdir.workRoot } = {}) {
  if (!workRoot) throw new Error('Refusing to delete a work folder without knowing the work root.');
  const holder = dirname(resolve(workdir.dir));
  const root = await realish(resolve(workRoot));
  if (!isInside(root, await realish(holder))) throw new Error(`Refusing to delete ${workdir.dir}: it is not inside ${workRoot}.`);
  const warnings = [];
  const attempt = (args) => git(project.path, args).catch((err) => warnings.push(err.message));
  const projectThere = existsSync(project.path);
  if (workdir.kind === 'worktree' && projectThere) await attempt(['worktree', 'remove', '--force', workdir.dir]);
  await rm(holder, { recursive: true, force: true });
  if (workdir.kind === 'worktree' && projectThere) {
    await attempt(['worktree', 'prune']);
    await attempt(['branch', '-D', workdir.branch]);
  }
  return { warnings };
}

export async function runShell(command, { cwd, env, timeoutMs = SHELL_TIMEOUT_MS, signal, onSpawn } = {}) {
  let tail = Buffer.alloc(0);
  const collect = (chunk) => {
    const joined = Buffer.concat([tail, chunk]);
    tail = joined.length > SHELL_OUTPUT_CAP ? joined.subarray(-SHELL_OUTPUT_CAP) : joined;
  };
  const result = await spawnGroup('sh', ['-c', command], { cwd, env, signal, timeoutMs, onSpawn, onStdout: collect, onStderr: collect });
  const output = tail.toString();
  if (result.spawnError) return { code: 127, output: `Could not run the command in ${cwd}: ${result.spawnError.message}` };
  if (result.aborted) return { code: null, output: `${output}\n[Stopped]`.trimStart() };
  if (result.timedOut) return { code: null, output: `${output}\n[Stopped: over the ${Math.round(timeoutMs / 60000)} minute limit]`.trimStart() };
  return { code: result.code, output };
}
