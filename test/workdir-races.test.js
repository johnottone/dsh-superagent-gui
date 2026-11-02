// A person keeps working while a delivery runs. These open the race windows on purpose.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as copy from '../src/workdir-copy.js';
import { applyToProject, prepare, snapshot } from '../src/workdir.js';
import { fresh, makeFolder, makeRepo, run, setUp } from './fixtures/workdir-helpers.js';

// A git that switches the project's branch the moment the host's snapshot commits.
function gitThatSwitchesBranch(projectPath, real) {
  const bin = mkdtempSync(join(tmpdir(), 'race-bin-'));
  const flag = join(bin, 'armed');
  writeFileSync(flag, '');
  const script = `#!/bin/sh
"${real}" "$@"
code=$?
case " $* " in
  *" commit "*) if [ -f "${flag}" ]; then rm -f "${flag}"; "${real}" -C "${projectPath}" checkout -q other; fi ;;
esac
exit $code
`;
  writeFileSync(join(bin, 'git'), script);
  chmodSync(join(bin, 'git'), 0o755);
  return bin;
}

describe('delivery races', () => {
  it('worktree: a branch switch during the snapshot is refused, and nothing lands on either branch', async () => {
    const project = makeRepo();
    run(project.path, 'branch', 'other');
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'agent.txt'), 'agent\n');
    const real = run(project.path, '--exec-path').trim() + '/git';
    const saved = process.env.PATH;
    process.env.PATH = `${gitThatSwitchesBranch(project.path, real)}:${saved}`;
    let result;
    try {
      result = await applyToProject(project, workdir, { expectedBranch: 'main' });
    } finally {
      process.env.PATH = saved;
    }
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'moved');
    assert.equal(result.currentBranch, 'other');
    assert.equal(run(project.path, 'symbolic-ref', '--short', 'HEAD').trim(), 'other');
    for (const branch of ['main', 'other']) assert.throws(() => run(project.path, 'cat-file', '-e', `${branch}:agent.txt`));
  });

  it('copy: an edit made after the check is kept, and every other file is rolled back', async () => {
    const project = makeFolder({ 'a.txt': 'one\n', 'b.txt': 'two\n', 'z.txt': 'three\n' });
    const workdir = await prepare(project, { id: 'race1', shortName: 'race' }, { workRoot: fresh('work') });
    writeFileSync(join(workdir.dir, 'a.txt'), 'agent a\n');
    writeFileSync(join(workdir.dir, 'z.txt'), 'agent z\n');
    await snapshot(workdir, 'work');
    const changes = await copy.treeChanges(workdir.dir, workdir.baseSha);
    const seen = changes.map((c) => ({ ...c, seenId: c.oldId }));
    writeFileSync(join(project.path, 'z.txt'), 'the person typed this\n');
    const result = await copy.writeAllOrNothing(project.path, workdir.dir, seen, join(fresh('backups'), 'b'));
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'conflict');
    assert.match(result.message, /z\.txt changed in your folder/);
    assert.equal(readFileSync(join(project.path, 'z.txt'), 'utf8'), 'the person typed this\n');
    assert.equal(readFileSync(join(project.path, 'a.txt'), 'utf8'), 'one\n');
  });

  it('notes uncommitted changes when a request starts', async () => {
    const project = makeRepo();
    writeFileSync(join(project.path, 'draft.txt'), 'mine\n');
    const workdir = await setUp(project);
    assert.ok(workdir.notes.some((note) => /uncommitted changes/.test(note)));
  });
});
