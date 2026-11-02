import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as workdir from '../src/workdir.js';
import { commitAll, fingerprint, fresh, makeFolder, makeRepo, run, setUp } from './fixtures/workdir-helpers.js';

const { applyToProject, diff, snapshot } = workdir;
const read = (...parts) => readFileSync(join(...parts), 'utf8');

async function conflictedWorktree() {
  const project = makeRepo({ 'a.txt': 'base\n', 'other.txt': 'other\n' });
  const wd = await setUp(project);
  writeFileSync(join(wd.dir, 'a.txt'), 'agent line\n');
  writeFileSync(join(project.path, 'a.txt'), 'person line\n');
  writeFileSync(join(project.path, 'person-only.txt'), 'from the person\n');
  commitAll(project.path, 'person');
  assert.equal((await applyToProject(project, wd)).reason, 'conflict');
  return { project, wd };
}

describe('conflict resolution in a worktree', () => {
  it('brings the newer project changes in, with markers, and names the files', async () => {
    const { project, wd } = await conflictedWorktree();
    const prepared = await workdir.prepareConflictResolution(project, wd);
    assert.deepEqual(prepared.files, ['a.txt']);
    assert.match(prepared.instructions, /a\.txt/);
    assert.match(read(wd.dir, 'a.txt'), /<<<<<<<[\s\S]*agent line[\s\S]*person line[\s\S]*>>>>>>>/);
    assert.equal(read(wd.dir, 'person-only.txt'), 'from the person\n');
    assert.equal(run(project.path, 'status', '--porcelain'), '', 'the project itself is untouched');
  });

  it('unresolved markers block a snapshot', async () => {
    const { project, wd } = await conflictedWorktree();
    await workdir.prepareConflictResolution(project, wd);
    const head = run(wd.dir, 'rev-parse', 'HEAD');
    const shot = await snapshot(wd, 'too early');
    assert.equal(shot.committed, false);
    assert.deepEqual(shot.unresolved, ['a.txt']);
    assert.equal(run(wd.dir, 'rev-parse', 'HEAD'), head);
    assert.match(run(wd.dir, 'diff', '--name-only', '--diff-filter=U'), /a\.txt/, 'still unmerged');
    const refused = await applyToProject(project, wd);
    assert.deepEqual([refused.ok, refused.reason, refused.files], [false, 'conflict', ['a.txt']]);
    assert.equal(run(project.path, 'status', '--porcelain'), '');
  });

  it('a resolved run makes a real merge commit, and apply lands both sides', async () => {
    const { project, wd } = await conflictedWorktree();
    await workdir.prepareConflictResolution(project, wd);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent line\nperson line\n');
    const shot = await snapshot(wd, 'resolved');
    assert.equal(shot.committed, true);
    assert.equal(shot.unresolved, undefined);
    assert.equal(run(wd.dir, 'rev-list', '--parents', '-n1', 'HEAD').trim().split(' ').length, 3, 'two parents');
    const changes = await diff(wd);
    assert.deepEqual(changes.files.map((f) => f.path), ['a.txt'], "the person's own new file is not shown as the agent's");
    assert.match(changes.files[0].patch, /\+agent line/);
    const result = await applyToProject(project, wd);
    assert.equal(result.ok, true, result.message);
    assert.equal(read(project.path, 'a.txt'), 'agent line\nperson line\n');
    assert.equal(read(project.path, 'person-only.txt'), 'from the person\n');
    assert.equal(run(project.path, 'status', '--porcelain'), '');
  });

  it('the diff is also right while the merge is in progress', async () => {
    const { project, wd } = await conflictedWorktree();
    await workdir.prepareConflictResolution(project, wd);
    const changes = await diff(wd);
    assert.deepEqual(changes.files.map((f) => f.path), ['a.txt']);
  });

  it('a modify and delete conflict without markers still needs the agent to act', async () => {
    const project = makeRepo({ 'gone.txt': 'base\n', 'k.txt': 'k\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'gone.txt'), 'agent edit\n');
    rmSync(join(project.path, 'gone.txt'));
    commitAll(project.path, 'person deleted it');
    const prepared = await workdir.prepareConflictResolution(project, wd);
    assert.deepEqual(prepared.files, ['gone.txt']);
    assert.deepEqual((await snapshot(wd, 'early')).unresolved, ['gone.txt']);
    rmSync(join(wd.dir, 'gone.txt'));
    assert.equal((await snapshot(wd, 'decided')).committed, true);
    assert.equal((await applyToProject(project, wd)).ok, true);
    assert.equal(existsSync(join(project.path, 'gone.txt')), false);
  });

  it('with no overlap, the merge finishes at once and there is nothing to resolve', async () => {
    const project = makeRepo({ 'a.txt': 'a\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'mine.txt'), 'mine\n');
    writeFileSync(join(project.path, 'theirs.txt'), 'theirs\n');
    commitAll(project.path);
    const prepared = await workdir.prepareConflictResolution(project, wd);
    assert.deepEqual(prepared.files, []);
    assert.equal(read(wd.dir, 'theirs.txt'), 'theirs\n');
    assert.deepEqual((await diff(wd)).files.map((f) => f.path), ['mine.txt']);
    assert.equal(run(wd.dir, 'status', '--porcelain'), '');
    assert.equal((await applyToProject(project, wd)).ok, true);
  });

  it('asking twice during a merge gives the same answer', async () => {
    const { project, wd } = await conflictedWorktree();
    await workdir.prepareConflictResolution(project, wd);
    assert.deepEqual((await workdir.prepareConflictResolution(project, wd)).files, ['a.txt']);
  });

  it('files left by the setup command stay out of the merge commit', async () => {
    const project = makeRepo({ 'a.txt': 'base\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'cache.tmp'), 'setup output\n');
    await workdir.captureBaseline(wd);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent\n');
    writeFileSync(join(project.path, 'a.txt'), 'person\n');
    commitAll(project.path);
    await workdir.prepareConflictResolution(project, wd);
    writeFileSync(join(wd.dir, 'a.txt'), 'both\n');
    assert.equal((await snapshot(wd, 'resolved')).committed, true);
    assert.equal(run(wd.dir, 'ls-files', 'cache.tmp'), '');
    assert.equal((await applyToProject(project, wd)).ok, true);
    assert.equal(existsSync(join(project.path, 'cache.tmp')), false);
  });
});

describe('conflict resolution in a copy', () => {
  async function conflictedCopy() {
    const project = makeFolder({ 'a.txt': 'base\n', 'sub/b.txt': 'b\n', 'calm.txt': 'calm\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent line\n');
    writeFileSync(join(wd.dir, 'sub', 'b.txt'), 'agent b\n');
    writeFileSync(join(wd.dir, 'calm.txt'), 'agent calm\n');
    writeFileSync(join(project.path, 'a.txt'), 'person line\n');
    writeFileSync(join(project.path, 'sub', 'b.txt'), 'person b\n');
    assert.equal((await applyToProject(project, wd)).reason, 'conflict');
    return { project, wd };
  }

  it("puts the project's version beside the agent's, out of snapshots", async () => {
    const { project, wd } = await conflictedCopy();
    const prepared = await workdir.prepareConflictResolution(project, wd);
    assert.deepEqual([...prepared.files].sort(), ['a.txt', 'sub/b.txt']);
    assert.match(prepared.instructions, /\.superagent-theirs/);
    assert.equal(read(wd.dir, '.superagent-theirs', 'a.txt'), 'person line\n');
    assert.equal(read(wd.dir, '.superagent-theirs', 'sub', 'b.txt'), 'person b\n');
    assert.ok(!(await diff(wd)).files.some((f) => f.path.includes('.superagent-theirs')));
  });

  it('an unmerged file blocks the snapshot and the apply', async () => {
    const { project, wd } = await conflictedCopy();
    await workdir.prepareConflictResolution(project, wd);
    const before = fingerprint(project.path);
    assert.deepEqual([...(await snapshot(wd, 'early')).unresolved].sort(), ['a.txt', 'sub/b.txt']);
    writeFileSync(join(wd.dir, 'a.txt'), 'merged\n');
    const refused = await applyToProject(project, wd);
    assert.deepEqual([refused.ok, refused.reason, refused.files], [false, 'conflict', ['sub/b.txt']]);
    assert.deepEqual(fingerprint(project.path), before);
  });

  it('leftover markers also block', async () => {
    const { project, wd } = await conflictedCopy();
    await workdir.prepareConflictResolution(project, wd);
    writeFileSync(join(wd.dir, 'sub', 'b.txt'), 'merged\n');
    writeFileSync(join(wd.dir, 'a.txt'), '<<<<<<< mine\nagent\n=======\nperson\n>>>>>>> theirs\n');
    assert.deepEqual((await snapshot(wd, 'early')).unresolved, ['a.txt']);
  });

  it('applies once merged, without the helper folder', async () => {
    const { project, wd } = await conflictedCopy();
    await workdir.prepareConflictResolution(project, wd);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent line\nperson line\n');
    writeFileSync(join(wd.dir, 'sub', 'b.txt'), 'agent b\nperson b\n');
    const result = await applyToProject(project, wd);
    assert.equal(result.ok, true, result.message);
    assert.equal(read(project.path, 'a.txt'), 'agent line\nperson line\n');
    assert.equal(read(project.path, 'sub', 'b.txt'), 'agent b\nperson b\n');
    assert.equal(read(project.path, 'calm.txt'), 'agent calm\n');
    assert.equal(existsSync(join(project.path, '.superagent-theirs')), false);
  });

  it('is refused again if the project changes after the merge, and only for that file', async () => {
    const { project, wd } = await conflictedCopy();
    await workdir.prepareConflictResolution(project, wd);
    writeFileSync(join(wd.dir, 'a.txt'), 'merged a\n');
    writeFileSync(join(wd.dir, 'sub', 'b.txt'), 'merged b\n');
    writeFileSync(join(project.path, 'a.txt'), 'person again\n');
    const before = fingerprint(project.path);
    const refused = await applyToProject(project, wd);
    assert.deepEqual([refused.reason, refused.files], ['conflict', ['a.txt']]);
    assert.deepEqual(fingerprint(project.path), before);
    const again = await workdir.prepareConflictResolution(project, wd);
    assert.deepEqual(again.files, ['a.txt']);
    assert.equal(read(wd.dir, '.superagent-theirs', 'a.txt'), 'person again\n');
    writeFileSync(join(wd.dir, 'a.txt'), 'merged a again\n');
    assert.equal((await applyToProject(project, wd)).ok, true);
    assert.equal(read(project.path, 'a.txt'), 'merged a again\n');
  });

  it('with no conflict, there is nothing to resolve', async () => {
    const project = makeFolder();
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent\n');
    assert.deepEqual((await workdir.prepareConflictResolution(project, wd)).files, []);
    assert.equal(existsSync(join(wd.dir, '.superagent-theirs')), false);
    assert.equal((await applyToProject(project, wd)).ok, true);
  });

  it('refuses to read through a project symlink that leads outside', async () => {
    const outside = fresh('outside');
    writeFileSync(join(outside, 'x.txt'), 'secret\n');
    const project = makeFolder();
    const wd = await setUp(project);
    mkdirSync(join(wd.dir, 'esc'));
    writeFileSync(join(wd.dir, 'esc', 'x.txt'), 'agent\n');
    symlinkSync(outside, join(project.path, 'esc'));
    await assert.rejects(workdir.prepareConflictResolution(project, wd), /outside the project/);
    assert.equal(existsSync(join(wd.dir, '.superagent-theirs')), false);
  });
});

describe('which branch a merge lands on', () => {
  it('refuses when the current branch is not the one expected', async () => {
    const project = makeRepo();
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'b.txt'), 'b\n');
    run(project.path, 'checkout', '-qb', 'other');
    const head = run(project.path, 'rev-parse', 'HEAD');
    const result = await applyToProject(project, wd, { expectedBranch: 'main' });
    assert.deepEqual([result.ok, result.reason, result.currentBranch], [false, 'moved', 'other']);
    assert.doesNotMatch(result.message, /\bother\b|superagent\//);
    assert.equal(run(project.path, 'rev-parse', 'HEAD'), head);
    assert.equal(existsSync(join(project.path, 'b.txt')), false);
  });

  it('returns the actual branch on success, with or without an expectation', async () => {
    const project = makeRepo();
    const first = await setUp(project);
    writeFileSync(join(first.dir, 'b.txt'), 'b\n');
    assert.equal((await applyToProject(project, first, { expectedBranch: 'main' })).branch, 'main');
    const second = await setUp(project);
    writeFileSync(join(second.dir, 'c.txt'), 'c\n');
    run(project.path, 'checkout', '-qb', 'other');
    assert.equal((await applyToProject(project, second)).branch, 'other');
    const third = await setUp(project);
    assert.equal((await applyToProject(project, third)).branch, 'other', 'also when nothing needed merging');
  });
});
