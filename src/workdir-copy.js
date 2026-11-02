// The copy flow, for folders that cannot have a worktree: a private copy with a baseline commit,
// and an all-or-nothing apply back to the person's folder.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { access, constants, copyFile, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { git, nulList, tryGit } from './git.js';

const SKIP_NAMES = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.cache']);
const MAX_COPY_BYTES = 2 * 1024 ** 3;
const MAX_COPY_FILES = 50_000;
const IDENTITY = ['-c', 'user.name=Superagent', '-c', 'user.email=superagent@localhost'];
export const PRIVATE_COMMIT = [...IDENTITY, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify'];
export { IDENTITY };
export const THEIRS_DIR = '.superagent-theirs';
const NOTE_SCAN_DIRS = 20_000;
const NOTE_MAX_NAMES = 5;

const conflictFile = (workdir) => `${workdir.baselineFile}.conflict`;
export async function readConflict(workdir) {
  const raw = await readFile(conflictFile(workdir), 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return '{"files":{}}';
    throw err;
  });
  return JSON.parse(raw);
}
export const writeConflict = (workdir, record) => writeFile(conflictFile(workdir), JSON.stringify(record));

export async function signature(path) {
  const info = await lstat(path).catch(() => null);
  return info && `${info.mode}:${info.size}:${info.mtimeMs}`;
}

export async function realish(path) {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await realish(parent), basename(path));
  }
}

export function isInside(root, path) {
  const rel = relative(root, path);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export const refuse = (reason, message, files = [], detail = '') => ({ ok: false, reason, files, message, detail });

function symlinkStaysInside(root, full, target) {
  const resolved = resolve(dirname(full), target);
  return !isAbsolute(target) && (resolved === root || isInside(root, resolved));
}

// Walks without following symlinks and checks the limits before anything is copied.
async function scanTree(root) {
  const entries = [];
  const stack = [''];
  let bytes = 0;
  let files = 0;
  while (stack.length) {
    const rel = stack.pop();
    for (const item of await readdir(join(root, rel), { withFileTypes: true })) {
      if (SKIP_NAMES.has(item.name)) continue;
      const child = join(rel, item.name);
      if (item.isDirectory()) {
        stack.push(child);
        entries.push({ rel: child, type: 'dir' });
      } else if (item.isSymbolicLink()) {
        const target = await readlink(join(root, child));
        if (symlinkStaysInside(root, join(root, child), target)) entries.push({ rel: child, type: 'link', target });
      } else if (item.isFile()) {
        bytes += (await lstat(join(root, child))).size;
        files += 1;
        if (files > MAX_COPY_FILES) throw new Error(`This folder has more than ${MAX_COPY_FILES.toLocaleString('en-US')} files, which is too many to copy. Choose a smaller folder, or make it a git repository.`);
        if (bytes > MAX_COPY_BYTES) throw new Error('This folder is larger than 2 GB, which is too big to copy. Choose a smaller folder, or make it a git repository.');
        entries.push({ rel: child, type: 'file' });
      }
    }
  }
  return entries;
}

async function copyEntry(source, dest, entry) {
  const to = join(dest, entry.rel);
  try {
    if (entry.type === 'dir') await mkdir(to, { recursive: true });
    else if (entry.type === 'link') await symlink(entry.target, to);
    else await copyFile(join(source, entry.rel), to);
  } catch (err) {
    throw new Error(`Could not copy ${entry.rel}: ${err.message}. Fix the file's permissions, or remove it, then try again.`);
  }
}

export async function prepareCopy(project, dir) {
  const entries = await scanTree(project.path);
  await mkdir(dir, { recursive: true });
  // Parents come before their children, because scanTree pushes each dir before reading it.
  for (const entry of entries) await copyEntry(project.path, dir, entry);
  await git(dir, ['init', '-q', '--object-format=sha1', '-b', 'superagent-baseline']);
  await git(dir, ['config', 'core.autocrlf', 'false']);
  await mkdir(join(dir, '.git', 'info'), { recursive: true });
  await writeFile(join(dir, '.git', 'info', 'exclude'), [...SKIP_NAMES, THEIRS_DIR].filter((n) => n !== '.git').map((n) => `${n}/\n`).join(''));
  await git(dir, ['add', '-A']);
  await git(dir, [...PRIVATE_COMMIT, '--allow-empty', '-m', 'Superagent baseline']);
  return { kind: 'copy', branch: null, base: null, baseSha: (await git(dir, ['rev-parse', 'HEAD'])).trim(), notes: [] };
}

function hashStream(stream, prefix) {
  return new Promise((done, fail) => {
    const hash = createHash('sha1').update(prefix);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', fail);
    stream.on('end', () => done(hash.digest('hex')));
  });
}

// The git blob id of a path, without following symlinks. Null when missing.
async function blobId(path) {
  const info = await lstat(path).catch(() => null);
  if (!info) return null;
  if (info.isDirectory()) return 'directory';
  if (info.isSymbolicLink()) {
    const target = Buffer.from(await readlink(path));
    return createHash('sha1').update(`blob ${target.length}\0`).update(target).digest('hex');
  }
  return hashStream(createReadStream(path), `blob ${info.size}\0`);
}

export async function treeChanges(dir, from) {
  const parts = nulList(await git(dir, ['diff-tree', '-r', '-z', '--no-renames', from, 'HEAD']));
  const none = /^0+$/;
  return parts.flatMap((part, i) => {
    if (i % 2) return [];
    const [, newMode, oldId, newId] = part.slice(1).split(' ');
    return [{ path: parts[i + 1], newMode, oldId: none.test(oldId) ? null : oldId, newId: none.test(newId) ? null : newId }];
  });
}

export async function escapesProject(root, dir, change) {
  const segments = change.path.split('/');
  if (isAbsolute(change.path) || segments.some((s) => s === '..' || s.toLowerCase() === '.git')) return true;
  if (change.newMode === '160000') return true;
  for (let i = 1; i < segments.length; i += 1) {
    const info = await lstat(join(root, ...segments.slice(0, i))).catch(() => null);
    if (info?.isSymbolicLink()) return true;
  }
  if (change.newMode !== '120000') return false;
  return !symlinkStaysInside(root, join(root, change.path), await readlink(join(dir, change.path)));
}

export const copyNode = async (from, to) => {
  const info = await lstat(from);
  if (info.isSymbolicLink()) await symlink(await readlink(from), to);
  else await copyFile(from, to);
};

// The nearest real folder on the way to a path. Temp files go there, because a parent
// that does not exist yet is only created during the commit step.
async function nearestDir(root, target) {
  for (let dir = dirname(target); dir !== root; dir = dirname(dir)) {
    const info = await lstat(dir).catch(() => null);
    if (info?.isDirectory()) return dir;
  }
  return root;
}

// Step 1: nothing in the project changes yet, apart from temp files beside the targets.
async function stage(root, dir, changes, temps, progress) {
  const staged = [];
  for (const change of changes) {
    progress.path = change.path;
    const target = join(root, change.path);
    if (!change.newId) {
      await access(dirname(target), constants.W_OK);
      staged.push({ ...change, target, temp: null });
    } else {
      const temp = join(await nearestDir(root, target), `.superagent-${randomBytes(6).toString('hex')}`);
      temps.push(temp);
      await copyNode(join(dir, change.path), temp);
      staged.push({ ...change, target, temp });
    }
  }
  return staged;
}

// Step 2: keep every original, in the state folder, for rollback and for a person to undo from.
async function backUp(staged, backupDir) {
  const originals = new Set();
  for (const change of staged) {
    // A folder that becomes a file has its own files backed up one by one.
    const info = await lstat(change.target).catch(() => null);
    if (!info || info.isDirectory()) continue;
    const saved = join(backupDir, 'files', change.path);
    await mkdir(dirname(saved), { recursive: true });
    await copyNode(change.target, saved);
    originals.add(change.path);
  }
  const replacedOrDeleted = [...originals];
  const created = staged.filter((c) => !originals.has(c.path)).map((c) => c.path);
  await mkdir(backupDir, { recursive: true });
  await writeFile(join(backupDir, 'manifest.json'), JSON.stringify({ replacedOrDeleted, created }, null, 2));
  return originals;
}

async function restoreFrom(saved, target) {
  await rm(target, { force: true });
  await copyNode(saved, target);
}

async function pruneEmptyParents(root, target, undo) {
  for (let parent = dirname(target); isInside(root, parent); parent = dirname(parent)) {
    const { mode } = await stat(parent);
    const removed = await rmdir(parent).then(() => true, () => false); // Not empty: stop here.
    if (!removed) return;
    undo.push(() => mkdir(parent, { mode }));
  }
}

async function makeParents(root, target, undo) {
  const missing = [];
  for (let dir = dirname(target); dir !== root && !(await lstat(dir).catch(() => null)); dir = dirname(dir)) missing.unshift(dir);
  for (const dir of missing) {
    await mkdir(dir);
    undo.push(() => rmdir(dir));
  }
}

// The person may edit a file during a long Apply. Their edit must not be overwritten: refuse, and roll everything back.
// ponytail: a write in the instant between this look and the rename is still lost to the backup. Upgrade: file locks, which no editor honours.
async function assertUnchanged(change) {
  if (change.seenId === undefined || change.seenId === 'directory') return;
  if ((await blobId(change.target)) !== change.seenId) throw Object.assign(new Error(`${change.path} changed during Apply`), { code: 'PROJECT_CHANGED' });
}

// Step 3: every action pushes its own undo. Deletions go first, so a file can become a folder.
async function commit(root, staged, originals, backupDir, undo, progress) {
  const saved = (change) => join(backupDir, 'files', change.path);
  for (const change of staged.filter((c) => !c.newId)) {
    progress.path = change.path;
    if (!originals.has(change.path)) continue;
    await assertUnchanged(change);
    await rm(change.target);
    undo.push(() => restoreFrom(saved(change), change.target));
    await pruneEmptyParents(root, change.target, undo);
  }
  for (const change of staged.filter((c) => c.newId)) {
    progress.path = change.path;
    await assertUnchanged(change);
    await makeParents(root, change.target, undo);
    await rename(change.temp, change.target);
    undo.push(() => (originals.has(change.path) ? restoreFrom(saved(change), change.target) : rm(change.target, { force: true })));
  }
}

async function rollBack(undo) {
  const errors = [];
  for (const step of [...undo].reverse()) {
    await step().catch((err) => errors.push(err.message));
  }
  return errors;
}

export async function writeAllOrNothing(root, dir, changes, backupDir) {
  const temps = [];
  const undo = [];
  const progress = { path: changes[0].path };
  try {
    const staged = await stage(root, dir, changes, temps, progress);
    const originals = await backUp(staged, backupDir);
    await commit(root, staged, originals, backupDir, undo, progress);
    return null;
  } catch (err) {
    const errors = await rollBack(undo);
    const detail = [err.message, ...errors].join('\n');
    if (errors.length) {
      return { ...refuse('failed', `The update failed and some files could not be put back. Your files as they were are in ${backupDir}.`, [progress.path], detail), backupDir };
    }
    await rm(backupDir, { recursive: true, force: true }).catch((e) => console.error(`Could not remove ${backupDir}: ${e.message}`));
    if (err.code === 'PROJECT_CHANGED') return refuse('conflict', `${progress.path} changed in your folder while this was being applied, so nothing was changed. Try again.`, [progress.path], detail);
    return refuse('failed', `Nothing was changed: ${progress.path} could not be updated. Check that you can write to that folder, then try again.`, [progress.path], detail);
  } finally {
    await Promise.all(temps.map((temp) => rm(temp, { force: true }).catch((e) => console.error(`Could not remove ${temp}: ${e.message}`))));
  }
}

// A file merged by the agent is compared with the project version it merged, not the original.
export async function conflictingPaths(root, changes, overrides = {}) {
  const conflicts = [];
  for (const change of changes) {
    const current = await blobId(join(root, change.path));
    const base = change.path in overrides ? overrides[change.path].theirs : change.oldId;
    // A folder that the same change empties may become a file. Anything else left in it fails the rename, which rolls back.
    const emptied = current === 'directory' && changes.some((c) => !c.newId && c.path.startsWith(`${change.path}/`));
    if (!emptied && current !== base && current !== change.newId) conflicts.push({ path: change.path, current });
  }
  return conflicts;
}

async function checkChanges(root, dir, changes, overrides) {
  const escaping = [];
  for (const change of changes) if (await escapesProject(root, dir, change)) escaping.push(change.path);
  if (escaping.length) return refuse('conflict', 'These changes point outside the project, so nothing was changed.', escaping);
  const conflicts = await conflictingPaths(root, changes, overrides);
  if (conflicts.length) return refuse('conflict', 'These files changed in your folder after the work started, so nothing was changed. Ask the agent to resolve it.', conflicts.map((c) => c.path));
  return null;
}

export async function applyCopy(project, workdir, snapshot) {
  const root = project.path;
  if (!existsSync(root)) return refuse('moved', 'Your project folder has moved or is gone. Put it back, then try again.', [], `Missing: ${root}`);
  const shot = await snapshot(workdir, 'Superagent final changes');
  if (shot.unresolved) return refuse('conflict', 'These files still need merging by the agent, so nothing was changed.', shot.unresolved);
  const changes = await treeChanges(workdir.dir, workdir.baseSha);
  const refused = await checkChanges(root, workdir.dir, changes, (await readConflict(workdir)).files);
  if (refused) return refused;
  const pending = [];
  for (const change of changes) {
    const modeOnly = change.oldId === change.newId;
    const seenId = await blobId(join(root, change.path));
    if (modeOnly || seenId !== change.newId) pending.push({ ...change, seenId });
  }
  if (!pending.length) return { ok: true, summary: `${root} already has these changes.` };
  // Beside the work root, not inside the ticket's folder, so that it outlives cleanup.
  const workRoot = workdir.workRoot ?? dirname(dirname(workdir.dir));
  const backupDir = join(dirname(workRoot), 'backups', `${basename(dirname(workdir.dir))}-${Date.now()}`);
  const failed = await writeAllOrNothing(root, workdir.dir, pending, backupDir);
  if (failed) return failed;
  return { ok: true, backupDir, summary: `Applied ${pending.length} change${pending.length === 1 ? '' : 's'} to ${root}. Your files as they were are saved in ${backupDir}.` };
}

// What a worktree does not bring along: untracked nested repositories, and ignored .env files.
async function nestedRepos(root) {
  const known = (await git(root, ['ls-files', '--stage', '-z'])).split('\0').filter((row) => row.startsWith('160000 ')).map((row) => row.split('\t')[1]);
  const found = [];
  const queue = [''];
  for (let visited = 0; queue.length && visited < NOTE_SCAN_DIRS; visited += 1) {
    const rel = queue.shift();
    const items = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
    if (rel && items.some((item) => item.name === '.git')) {
      if (!known.includes(rel)) found.push(rel);
      continue;
    }
    for (const item of items) if (item.isDirectory() && !SKIP_NAMES.has(item.name)) queue.push(join(rel, item.name));
  }
  return { found: found.sort(), truncated: queue.length > 0 };
}

async function ignoredEnvFiles(root) {
  const names = (await readdir(root, { withFileTypes: true })).filter((item) => item.isFile() && item.name.startsWith('.env')).map((item) => item.name);
  if (!names.length) return [];
  return nulList((await tryGit(root, ['check-ignore', '-z', '--stdin'], { input: `${names.join('\0')}\0` })) ?? '');
}

export async function worktreeNotes(root) {
  const { found: repos, truncated } = await nestedRepos(root);
  const envs = await ignoredEnvFiles(root);
  const dirty = Boolean((await tryGit(root, ['status', '--porcelain']))?.trim());
  const more = repos.length > NOTE_MAX_NAMES ? `, and ${repos.length - NOTE_MAX_NAMES} more` : '';
  return [
    ...(dirty ? ["Your project has uncommitted changes. The agent starts from your last commit, so it won't see them. Commit them first if it needs them."] : []),
    ...(truncated ? [`This project has many folders, so only the first ${NOTE_SCAN_DIRS} were checked for separate git repositories.`] : []),
    ...(repos.length ? [`These folders are separate git repositories inside your project, so the agent will not see them: ${repos.slice(0, NOTE_MAX_NAMES).join(', ')}${more}.`] : []),
    ...(envs.length ? [`Git ignores ${envs.join(', ')}, so the agent's private copy does not have it. To use one, add this to the setup command: cp "$SUPERAGENT_PROJECT/${envs[0]}" .`] : []),
  ];
}
