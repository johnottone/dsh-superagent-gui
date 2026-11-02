// Bringing newer project changes to the agent, so that it can resolve a conflict in its own folder.
// A sidecar beside baseline.json records what the conflict looked like: { files: { path: { sig, theirs } } }.
// sig is the file as prepared, so a file the agent never touched is not taken as resolved.
// theirs (copy flow only) is the project's blob id, which becomes that file's new baseline for Apply.
import { lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { git, nulList, tryGit } from './git.js';
import { IDENTITY, THEIRS_DIR, conflictingPaths, copyNode, escapesProject, readConflict, signature, treeChanges, writeConflict } from './workdir-copy.js';

const MARKER_SCAN_LIMIT = 50 * 1024 * 1024;

const mergeHead = async (dir) => (await tryGit(dir, ['rev-parse', '--verify', '-q', 'MERGE_HEAD']))?.trim() || null;
const unmergedPaths = async (dir) => nulList(await git(dir, ['diff', '--name-only', '--diff-filter=U', '-z']));

export const isMerging = async (dir) => (await mergeHead(dir)) !== null;

// What the agent's changes should be compared with. After a merge that is the project commit it brought
// in, not the original base; otherwise everything the person did would look like the agent's work.
export async function effectiveBase(workdir) {
  const merging = await mergeHead(workdir.dir);
  if (merging) return merging;
  const line = await tryGit(workdir.dir, ['rev-list', '--first-parent', '--merges', '--parents', '-n1', `${workdir.baseSha}..HEAD`]);
  return line?.trim().split(' ')[2] ?? workdir.baseSha;
}

async function hasMarkers(path) {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.size > MARKER_SCAN_LIMIT) return false;
  const text = (await readFile(path)).toString('latin1');
  return /^<{7}( |\r?$)/m.test(text) && /^>{7}( |\r?$)/m.test(text);
}

// Paths the agent still has to deal with. Both flows use the same two signs: markers remain, or the
// file is exactly as prepared. A file missing at prepare time has nothing for the agent to do.
export async function stillUnresolved(workdir) {
  const { files: recorded } = await readConflict(workdir);
  const paths = workdir.kind === 'worktree' ? await unmergedPaths(workdir.dir) : Object.keys(recorded);
  const open = await Promise.all(paths.map(async (path) => {
    const full = join(workdir.dir, path);
    if (await hasMarkers(full)) return path;
    const sig = recorded[path]?.sig;
    return sig && sig === (await signature(full)) ? path : null;
  }));
  return open.filter(Boolean);
}

async function recordSignatures(workdir, paths, extra = () => ({})) {
  const previous = (await readConflict(workdir)).files;
  const entries = await Promise.all(paths.map(async (path) => [path, { sig: await signature(join(workdir.dir, path)), ...extra(path) }]));
  await writeConflict(workdir, { files: { ...previous, ...Object.fromEntries(entries) } });
}

const NOTHING_TO_RESOLVE = 'No files conflict any more, because the newer project changes merged cleanly. Check that the result still works.';
const listed = (files) => files.join(', ');

async function prepareWorktreeConflict(project, workdir, commitAll) {
  const { dir } = workdir;
  if (!(await isMerging(dir))) {
    await commitAll(workdir, 'Superagent work before merging newer project changes');
    const target = (await git(project.path, ['rev-parse', 'HEAD'])).trim();
    await git(dir, [...IDENTITY, 'merge', '--no-commit', '--no-ff', target]).catch(async (err) => {
      if (!(await isMerging(dir))) throw new Error(`The newer project changes could not be brought into the work folder: ${err.message}`);
    });
  }
  const files = await unmergedPaths(dir);
  if (!files.length) {
    if (await isMerging(dir)) await commitAll(workdir, 'Merge newer project changes');
    return { files, instructions: NOTHING_TO_RESOLVE };
  }
  await recordSignatures(workdir, files);
  return {
    files,
    instructions: `The newer project changes are now merged into this folder, and these files have conflicts: ${listed(files)}. Edit each one so it keeps the intent of both sides and has no conflict markers, rewriting or deleting any file that has no markers, and do not commit.`,
  };
}

// The project's version, for the agent to read. A symlink is saved as text, so it cannot lead anywhere.
async function saveTheirs(root, dir, path, theirs) {
  const helper = join(dir, THEIRS_DIR, path);
  await rm(helper, { recursive: true, force: true });
  if (!theirs || theirs === 'directory') return;
  await mkdir(dirname(helper), { recursive: true });
  const source = join(root, path);
  const info = await lstat(source);
  if (info.isSymbolicLink()) await writeFile(helper, await readlink(source));
  else await copyNode(source, helper);
}

async function prepareCopyConflict(project, workdir, commitAll) {
  const root = project.path;
  const { dir } = workdir;
  await commitAll(workdir, 'Superagent work before merging newer project changes');
  const changes = await treeChanges(dir, workdir.baseSha);
  const conflicts = await conflictingPaths(root, changes, (await readConflict(workdir)).files);
  const files = conflicts.map((c) => c.path);
  if (!files.length) return { files, instructions: NOTHING_TO_RESOLVE };
  for (const change of changes.filter((c) => files.includes(c.path))) {
    if (await escapesProject(root, dir, change)) throw new Error(`${change.path} points outside the project, so it cannot be merged.`);
  }
  for (const { path, current } of conflicts) await saveTheirs(root, dir, path, current);
  const theirsOf = new Map(conflicts.map((c) => [c.path, c.current]));
  await recordSignatures(workdir, files, (path) => ({ theirs: theirsOf.get(path) }));
  return {
    files,
    instructions: `These files also changed in the project: ${listed(files)}. The project's current version of each is in ${THEIRS_DIR}/ (a missing one means it was deleted there), so edit your copies to keep the intent of both sides, and do not change ${THEIRS_DIR} or commit.`,
  };
}

export function prepareConflict(project, workdir, commitAll) {
  return workdir.kind === 'worktree' ? prepareWorktreeConflict(project, workdir, commitAll) : prepareCopyConflict(project, workdir, commitAll);
}
