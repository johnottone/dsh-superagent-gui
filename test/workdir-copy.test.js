import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as copy from '../src/workdir-copy.js';
import { applyToProject, captureBaseline, cleanup, diff, inspectProject, prepare, runShell } from '../src/workdir.js';
import { fingerprint, fresh, lstatExists, makeFolder, makeRepo, realGit, run, setUp, commitAll, ticket, top } from './fixtures/workdir-helpers.js';

describe('copy flow', () => {
  it('copies, skips the skip list, and applies edits, new files and deletions', async () => {
    const project = makeFolder({ 'a.txt': 'one\n', 'sub/gone.txt': 'bye\n', 'keep/k.txt': 'k\n', 'node_modules/m.js': 'm', 'build/o.js': 'o' });
    const workdir = await setUp(project);
    assert.equal(workdir.kind, 'copy');
    assert.equal(existsSync(join(workdir.dir, 'node_modules')), false);
    assert.equal(existsSync(join(project.path, '.git')), false);
    writeFileSync(join(workdir.dir, 'a.txt'), 'two\n');
    writeFileSync(join(workdir.dir, 'new file.txt'), 'n\n');
    mkdirSync(join(workdir.dir, 'build'));
    writeFileSync(join(workdir.dir, 'build', 'agent.js'), 'artifact');
    rmSync(join(workdir.dir, 'sub', 'gone.txt'));
    const changes = await diff(workdir);
    assert.deepEqual(changes.files.map((f) => [f.path, f.status]), [['a.txt', 'M'], ['new file.txt', 'A'], ['sub/gone.txt', 'D']]);
    const applied = await applyToProject(project, workdir);
    assert.equal(applied.ok, true);
    assert.match(applied.summary, /3 changes/);
    assert.equal(readFileSync(join(project.path, 'a.txt'), 'utf8'), 'two\n');
    assert.equal(readFileSync(join(project.path, 'new file.txt'), 'utf8'), 'n\n');
    assert.equal(existsSync(join(project.path, 'sub')), false, 'the emptied folder is gone');
    assert.equal(existsSync(join(project.path, 'keep', 'k.txt')), true);
    assert.equal(existsSync(join(project.path, 'build', 'o.js')), true);
    assert.equal(existsSync(join(project.path, 'build', 'agent.js')), false);
    assert.equal(existsSync(join(project.path, '.git')), false);
    assert.equal((await applyToProject(project, workdir)).ok, true, 'applying twice is harmless');
  });

  it('keeps executable bits, and binary content', async () => {
    const project = makeFolder({ 'run.sh': '#!/bin/sh\n' });
    chmodSync(join(project.path, 'run.sh'), 0o755);
    const workdir = await setUp(project);
    assert.equal(lstatSync(join(workdir.dir, 'run.sh')).mode & 0o111, 0o111);
    writeFileSync(join(workdir.dir, 'run.sh'), '#!/bin/sh\necho hi\n');
    writeFileSync(join(workdir.dir, 'b.bin'), Buffer.from([0, 200, 0, 255]));
    assert.equal((await applyToProject(project, workdir)).ok, true);
    assert.equal(lstatSync(join(project.path, 'run.sh')).mode & 0o111, 0o111);
    assert.deepEqual(readFileSync(join(project.path, 'b.bin')), Buffer.from([0, 200, 0, 255]));
  });

  it('refuses when a project file changed since the baseline, and writes nothing', async () => {
    const project = makeFolder({ 'a.txt': 'one\n', 'b.txt': 'b\n', 'del.txt': 'd\n' });
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'a.txt'), 'agent\n');
    writeFileSync(join(workdir.dir, 'b.txt'), 'agent b\n');
    rmSync(join(workdir.dir, 'del.txt'));
    writeFileSync(join(workdir.dir, 'made.txt'), 'agent\n');
    writeFileSync(join(project.path, 'a.txt'), 'person\n');
    writeFileSync(join(project.path, 'del.txt'), 'person keeps\n');
    writeFileSync(join(project.path, 'made.txt'), 'person made\n');
    const before = fingerprint(project.path);
    const result = await applyToProject(project, workdir);
    assert.deepEqual([result.ok, result.reason, [...result.files].sort()], [false, 'conflict', ['a.txt', 'del.txt', 'made.txt']]);
    assert.deepEqual(fingerprint(project.path), before);
  });

  it('an unrelated person edit does not block, and a matching edit is not a conflict', async () => {
    const project = makeFolder({ 'a.txt': 'one\n', 'other.txt': 'o\n' });
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'a.txt'), 'same\n');
    writeFileSync(join(project.path, 'a.txt'), 'same\n');
    writeFileSync(join(project.path, 'other.txt'), 'person\n');
    assert.equal((await applyToProject(project, workdir)).ok, true);
    assert.equal(readFileSync(join(project.path, 'other.txt'), 'utf8'), 'person\n');
  });

  it('does not follow symlinks out of the tree when copying', async () => {
    const outside = fresh('outside');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    const project = makeFolder({ 'a.txt': 'one\n', 'real/r.txt': 'r' });
    symlinkSync(outside, join(project.path, 'out-dir'));
    symlinkSync(join(outside, 'secret.txt'), join(project.path, 'out-abs'));
    symlinkSync('../../secret', join(project.path, 'out-rel'));
    symlinkSync('real/r.txt', join(project.path, 'in-rel'));
    symlinkSync('.', join(project.path, 'loop'));
    const workdir = await setUp(project);
    for (const name of ['out-dir', 'out-abs', 'out-rel']) assert.equal(existsSync(join(workdir.dir, name)) || lstatExists(join(workdir.dir, name)), false, name);
    assert.equal(readlinkSync(join(workdir.dir, 'in-rel')), 'real/r.txt');
    assert.equal(lstatSync(join(workdir.dir, 'loop')).isSymbolicLink(), true);
    assert.equal((await applyToProject(project, workdir)).ok, true);
    assert.equal(lstatSync(join(project.path, 'out-dir')).isSymbolicLink(), true, 'the skipped link is not deleted');
  });

  it('rejects a change reaching through a project symlink, or adding an escaping symlink', async () => {
    const outside = fresh('outside');
    const project = makeFolder({ 'a.txt': 'one\n', 'inner/x.txt': 'x' });
    symlinkSync(outside, join(project.path, 'esc'));
    const workdir = await setUp(project);
    mkdirSync(join(workdir.dir, 'esc'));
    writeFileSync(join(workdir.dir, 'esc', 'pwn.txt'), 'pwned');
    writeFileSync(join(workdir.dir, 'a.txt'), 'changed\n');
    const before = fingerprint(project.path);
    const through = await applyToProject(project, workdir);
    assert.deepEqual([through.ok, through.files], [false, ['esc/pwn.txt']]);
    assert.match(through.message, /outside the project/);
    assert.equal(existsSync(join(outside, 'pwn.txt')), false);
    assert.deepEqual(fingerprint(project.path), before);

    const second = makeFolder();
    const other = await setUp(second);
    symlinkSync('/etc/passwd', join(other.dir, 'abs-link'));
    symlinkSync('../../etc', join(other.dir, 'rel-link'));
    const links = await applyToProject(second, other);
    assert.deepEqual([links.ok, [...links.files].sort()], [false, ['abs-link', 'rel-link']]);
    assert.equal(lstatExists(join(second.path, 'abs-link')), false);
  });

  it('applies a symlink that stays inside', async () => {
    const project = makeFolder();
    const workdir = await setUp(project);
    symlinkSync('a.txt', join(workdir.dir, 'alias'));
    assert.equal((await applyToProject(project, workdir)).ok, true);
    assert.equal(readlinkSync(join(project.path, 'alias')), 'a.txt');
  });

  it('refuses a folder over the size limit, leaving nothing behind', async () => {
    const project = makeFolder();
    writeFileSync(join(project.path, 'huge.bin'), '');
    truncateSync(join(project.path, 'huge.bin'), 2 * 1024 ** 3 + 1);
    const workRoot = fresh('work');
    await assert.rejects(prepare(project, ticket(), { workRoot }), /larger than 2 GB/);
    assert.deepEqual(readdirSync(workRoot), []);
  });

  it('refuses a folder over the file limit', async () => {
    const project = makeFolder({});
    for (let i = 0; i <= 50_000; i += 1) writeFileSync(join(project.path, `f${i}`), '');
    await assert.rejects(prepare(project, ticket(), { workRoot: fresh('work') }), /more than 50,000 files/);
    rmSync(project.path, { recursive: true, force: true });
  });

  it('a git repo with no commits uses the copy flow', async () => {
    const path = fresh('empty');
    run(path, 'init', '-q', '-b', 'main');
    writeFileSync(join(path, 'draft.txt'), 'd\n');
    const project = { id: 'p', path, isGit: true };
    assert.equal((await inspectProject(path)).branch, 'main');
    const workdir = await setUp(project);
    assert.equal(workdir.kind, 'copy');
    assert.ok(!run(workdir.dir, 'rev-parse', '--git-dir').includes(path));
    writeFileSync(join(workdir.dir, 'draft.txt'), 'edited\n');
    assert.deepEqual((await diff(workdir)).files.map((f) => f.path), ['draft.txt']);
    assert.equal((await applyToProject(project, workdir)).ok, true);
    assert.equal(readFileSync(join(path, 'draft.txt'), 'utf8'), 'edited\n');
    assert.throws(() => run(path, 'rev-parse', '--verify', 'HEAD'), 'the project still has no commits');
  });

  it('prepareCommand files are excluded in a copy too', async () => {
    const project = makeFolder();
    const workdir = await setUp(project);
    await runShell('echo x > generated.txt', { cwd: workdir.dir });
    await captureBaseline(workdir);
    writeFileSync(join(workdir.dir, 'a.txt'), 'agent\n');
    assert.deepEqual((await diff(workdir)).files.map((f) => f.path), ['a.txt']);
    await applyToProject(project, workdir);
    assert.equal(existsSync(join(project.path, 'generated.txt')), false);
  });

  it('names with spaces and unicode, and a gone folder', async () => {
    const project = makeFolder({ 'ünï 日本/with space.txt': 'x\n' });
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'ünï 日本', 'with space.txt'), 'y\n');
    assert.deepEqual((await diff(workdir)).files.map((f) => f.path), ['ünï 日本/with space.txt']);
    assert.equal((await applyToProject(project, workdir)).ok, true);
    assert.equal(readFileSync(join(project.path, 'ünï 日本', 'with space.txt'), 'utf8'), 'y\n');
    rmSync(project.path, { recursive: true });
    assert.equal((await applyToProject(project, workdir)).reason, 'moved');
  });

  it('cleanup removes the copy, and only inside workRoot', async () => {
    const project = makeFolder();
    const workdir = await setUp(project);
    await assert.rejects(cleanup(project, { ...workdir, dir: join(project.path, 'repo') }), /Refusing/);
    assert.equal(existsSync(join(project.path, 'a.txt')), true);
    await cleanup(project, workdir);
    assert.equal(existsSync(join(workdir.dir, '..')), false);
    assert.equal(existsSync(join(project.path, 'a.txt')), true);
  });
});

describe('copy apply is all or nothing', () => {
  function agentEdits(project, wd) {
    rmSync(join(wd.dir, 'del.txt'));
    writeFileSync(join(wd.dir, 'locked', 'file.txt'), 'agent\n');
    writeFileSync(join(wd.dir, 'new.txt'), 'new\n');
    mkdirSync(join(wd.dir, 'fresh', 'deep'), { recursive: true });
    writeFileSync(join(wd.dir, 'fresh', 'deep', 'x.txt'), 'x\n');
  }

  it('an unwritable folder leaves the project byte-identical', async () => {
    const project = makeFolder({ 'del.txt': 'd\n', 'locked/file.txt': 'original\n', 'a.txt': 'a\n' });
    const wd = await setUp(project);
    agentEdits(project, wd);
    const before = fingerprint(project.path);
    chmodSync(join(project.path, 'locked'), 0o555);
    try {
      const result = await applyToProject(project, wd);
      assert.deepEqual([result.ok, result.reason], [false, 'failed']);
      assert.ok(result.files.includes('locked/file.txt'));
      assert.match(result.message, /Nothing was changed/);
      assert.equal(typeof result.detail, 'string');
      assert.equal(result.backupDir, undefined, 'nothing to undo');
      assert.deepEqual(fingerprint(project.path), before);
    } finally {
      chmodSync(join(project.path, 'locked'), 0o755);
    }
  });

  it('a deletion in an unwritable folder also changes nothing', async () => {
    const project = makeFolder({ 'a.txt': 'a\n', 'locked/gone.txt': 'g\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'a.txt'), 'changed\n');
    rmSync(join(wd.dir, 'locked', 'gone.txt'));
    const before = fingerprint(project.path);
    chmodSync(join(project.path, 'locked'), 0o555);
    try {
      const result = await applyToProject(project, wd);
      assert.equal(result.reason, 'failed');
      assert.deepEqual(fingerprint(project.path), before);
    } finally {
      chmodSync(join(project.path, 'locked'), 0o755);
    }
  });

  it('a failure in the commit step rolls back what was already done', { skip: process.platform !== 'darwin' }, async () => {
    const project = makeFolder({ 'del.txt': 'd\n', 'sub/also.txt': 's\n', 'stuck.txt': 'original\n', 'edit.txt': 'e\n' });
    const wd = await setUp(project);
    rmSync(join(wd.dir, 'del.txt'));
    rmSync(join(wd.dir, 'sub', 'also.txt'));
    writeFileSync(join(wd.dir, 'edit.txt'), 'changed\n');
    writeFileSync(join(wd.dir, 'stuck.txt'), 'agent\n');
    writeFileSync(join(wd.dir, 'zz-new.txt'), 'n\n');
    const before = fingerprint(project.path);
    // An immutable file passes every check beforehand, and fails only when it is replaced.
    execFileSync('chflags', ['uchg', join(project.path, 'stuck.txt')]);
    try {
      const result = await applyToProject(project, wd);
      assert.deepEqual([result.ok, result.reason], [false, 'failed']);
      assert.deepEqual(fingerprint(project.path), before);
      assert.equal(existsSync(join(project.path, 'sub')), true, 'the pruned folder is back');
    } finally {
      execFileSync('chflags', ['nouchg', join(project.path, 'stuck.txt')]);
    }
  });

  it('keeps a backup a person can undo from, which survives cleanup', async () => {
    const project = makeFolder({ 'a.txt': 'original\n', 'sub/gone.txt': 'bye\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'a.txt'), 'changed\n');
    rmSync(join(wd.dir, 'sub', 'gone.txt'));
    writeFileSync(join(wd.dir, 'new.txt'), 'n\n');
    const result = await applyToProject(project, wd);
    assert.equal(result.ok, true);
    assert.ok(result.summary.includes(result.backupDir), 'the summary says where');
    assert.equal(readFileSync(join(result.backupDir, 'files', 'a.txt'), 'utf8'), 'original\n');
    assert.equal(readFileSync(join(result.backupDir, 'files', 'sub', 'gone.txt'), 'utf8'), 'bye\n');
    const manifest = JSON.parse(readFileSync(join(result.backupDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.created, ['new.txt']);
    assert.deepEqual([...manifest.replacedOrDeleted].sort(), ['a.txt', 'sub/gone.txt']);
    await cleanup(project, wd);
    assert.equal(existsSync(join(result.backupDir, 'files', 'a.txt')), true);
    assert.equal(lstatExists(join(project.path, 'new.txt')), true);
  });

  it('leaves no temporary files, and swaps a file for a folder and back', async () => {
    const project = makeFolder({ 'thing': 'a file\n', 'place/inner.txt': 'i\n' });
    const wd = await setUp(project);
    rmSync(join(wd.dir, 'thing'));
    mkdirSync(join(wd.dir, 'thing'));
    writeFileSync(join(wd.dir, 'thing', 'now-a-file.txt'), 'n\n');
    rmSync(join(wd.dir, 'place'), { recursive: true });
    writeFileSync(join(wd.dir, 'place'), 'now a file\n');
    const result = await applyToProject(project, wd);
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(readdirSync(project.path).sort(), ['place', 'thing']);
    assert.equal(readFileSync(join(project.path, 'thing', 'now-a-file.txt'), 'utf8'), 'n\n');
    assert.equal(readFileSync(join(project.path, 'place'), 'utf8'), 'now a file\n');
  });

  it('a mode-only change is applied', async () => {
    const project = makeFolder({ 'run.sh': '#!/bin/sh\n' });
    const wd = await setUp(project);
    chmodSync(join(wd.dir, 'run.sh'), 0o755);
    assert.equal((await applyToProject(project, wd)).ok, true);
    assert.equal(lstatSync(join(project.path, 'run.sh')).mode & 0o111, 0o111);
  });
});

describe('escapesProject', () => {
  const change = (path, newMode = '100644') => ({ path, newMode });
  function folders() {
    const root = fresh('root');
    const dir = fresh('copy');
    return { root, dir };
  }

  it('rejects dot-dot anywhere in the path', async () => {
    const { root, dir } = folders();
    for (const path of ['../evil.txt', 'a/../../evil.txt', 'a/../b.txt', '..']) {
      assert.equal(await copy.escapesProject(root, dir, change(path)), true, path);
    }
  });

  it('allows names that only look like dot-dot', async () => {
    const { root, dir } = folders();
    for (const path of ['..foo', 'a/..b/c.txt', 'foo..', 'normal/file.txt', '.gitignore', '.github/x.yml']) {
      assert.equal(await copy.escapesProject(root, dir, change(path)), false, path);
    }
  });

  it('rejects .git in any letter case, at any depth', async () => {
    const { root, dir } = folders();
    for (const path of ['.git', '.git/config', 'sub/.git/hooks/pre-commit', '.GIT/config', 'a/.Git/x']) {
      assert.equal(await copy.escapesProject(root, dir, change(path)), true, path);
    }
  });

  it('rejects absolute paths', async () => {
    const { root, dir } = folders();
    assert.equal(await copy.escapesProject(root, dir, change('/etc/passwd')), true);
  });

  it('rejects a gitlink', async () => {
    const { root, dir } = folders();
    assert.equal(await copy.escapesProject(root, dir, change('vendor/lib', '160000')), true);
  });

  it('rejects a parent that is a symlink in the project', async () => {
    const { root, dir } = folders();
    symlinkSync(fresh('outside'), join(root, 'link'));
    assert.equal(await copy.escapesProject(root, dir, change('link/x.txt')), true);
    mkdirSync(join(root, 'real'));
    symlinkSync(fresh('outside'), join(root, 'real', 'deep'));
    assert.equal(await copy.escapesProject(root, dir, change('real/deep/y/z.txt')), true);
  });

  it('rejects new symlinks that leave the project, and allows ones that stay', async () => {
    const { root, dir } = folders();
    const cases = { abs: ['/etc/passwd', true], up: ['../outside', true], deepUp: ['a/../../outside', true], here: ['a.txt', false], top: ['.', false] };
    for (const [name, [target, expected]] of Object.entries(cases)) {
      symlinkSync(target, join(dir, name));
      assert.equal(await copy.escapesProject(root, dir, change(name, '120000')), expected, name);
    }
    mkdirSync(join(dir, 'sub'));
    symlinkSync('../../outside', join(dir, 'sub', 'out'));
    symlinkSync('../a.txt', join(dir, 'sub', 'in'));
    assert.equal(await copy.escapesProject(root, dir, change('sub/out', '120000')), true);
    assert.equal(await copy.escapesProject(root, dir, change('sub/in', '120000')), false);
  });
});
