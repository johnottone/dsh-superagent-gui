import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as workdir from '../src/workdir.js';
import { commitAll, fresh, makeRepo, realGit, run, setUp } from './fixtures/workdir-helpers.js';

function script(path, body) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// A script that records it ran, and passes stdin through so that it also works as a filter.
// (Not for use as ssh: cat would wait for input for ever. Under the fix it never runs at all.)
function evil() {
  const dir = fresh('evil');
  const marker = join(dir, 'RAN');
  return { marker, path: script(join(dir, 'evil.sh'), `echo ran >> "${marker}"\ncat 2>/dev/null\nexit 0`), ran: () => existsSync(marker) };
}

// Everything the host does to a project, on a repo the person only added and worked in.
async function fullLifecycle(project) {
  const info = await workdir.inspectProject(project.path);
  assert.equal(info.isGit, true);
  const wd = await setUp(project);
  assert.equal(wd.kind, 'worktree');
  writeFileSync(join(wd.dir, 'agent.txt'), 'from the agent\n');
  await workdir.captureBaseline(wd);
  writeFileSync(join(wd.dir, 'more.txt'), 'more\n');
  const changes = await workdir.diff(wd);
  assert.ok(changes.files.some((f) => f.path === 'more.txt'));
  await workdir.snapshot(wd, 'work');
  const applied = await workdir.applyToProject(project, wd);
  assert.equal(applied.ok, true, applied.message);
  assert.deepEqual((await workdir.cleanup(project, wd)).warnings, []);
  assert.equal(existsSync(join(project.path, 'more.txt')), true);
}

describe('hostile repo config runs nothing on the host', () => {
  it('hooks in .git/hooks', async () => {
    const bad = evil();
    const project = makeRepo();
    for (const name of ['post-checkout', 'pre-commit', 'post-commit', 'pre-merge-commit', 'post-merge', 'post-index-change', 'reference-transaction']) {
      script(join(project.path, '.git', 'hooks', name), `"${bad.path}" </dev/null`);
    }
    await fullLifecycle(project);
    assert.equal(bad.ran(), false);
  });

  it('a local core.hooksPath', async () => {
    const bad = evil();
    const hooks = fresh('hooks');
    for (const name of ['post-checkout', 'post-merge', 'post-commit', 'reference-transaction']) script(join(hooks, name), `"${bad.path}" </dev/null`);
    const project = makeRepo();
    run(project.path, 'config', 'core.hooksPath', hooks);
    await fullLifecycle(project);
    assert.equal(bad.ran(), false);
  });

  it('core.fsmonitor', async () => {
    const bad = evil();
    const project = makeRepo();
    run(project.path, 'config', 'core.fsmonitor', bad.path);
    await fullLifecycle(project);
    assert.equal(bad.ran(), false);
  });

  it('local filter, smudge and clean, even with required and a tricky name', async () => {
    for (const name of ['evil', 'a=b']) {
      const bad = evil();
      const project = makeRepo({ 'a.txt': 'one\n', '.gitattributes': `* filter=${name}\n` });
      run(project.path, 'config', `filter.${name}.smudge`, bad.path);
      run(project.path, 'config', `filter.${name}.clean`, bad.path);
      run(project.path, 'config', `filter.${name}.required`, 'true');
      await fullLifecycle(project);
      assert.equal(bad.ran(), false, name);
    }
  });

  it('a local filter process, diff textconv and command, and diff.external', async () => {
    const bad = evil();
    const project = makeRepo({ 'a.txt': 'one\n', '.gitattributes': '* filter=evil diff=evil\n' });
    run(project.path, 'config', 'filter.evil.process', bad.path);
    run(project.path, 'config', 'diff.evil.textconv', bad.path);
    run(project.path, 'config', 'diff.evil.command', bad.path);
    run(project.path, 'config', 'diff.external', bad.path);
    await fullLifecycle(project);
    assert.equal(bad.ran(), false);
  });

  it('hostile config brought in through include.path', async () => {
    const bad = evil();
    const included = join(fresh('inc'), 'hostile.conf');
    writeFileSync(included, `[core]\n\tfsmonitor = ${bad.path}\n[filter "evil"]\n\tsmudge = ${bad.path}\n\tclean = ${bad.path}\n`);
    const project = makeRepo({ 'a.txt': 'one\n', '.gitattributes': '* filter=evil\n' });
    run(project.path, 'config', 'include.path', included);
    await fullLifecycle(project);
    assert.equal(bad.ran(), false);
  });

  it('a merge driver and a signing program do not run during a merge', async () => {
    const bad = evil();
    const project = makeRepo({ 'a.txt': 'one\n', '.gitattributes': '* merge=evil\n' });
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent\n');
    writeFileSync(join(project.path, 'a.txt'), 'person\n');
    commitAll(project.path);
    run(project.path, 'config', 'merge.evil.driver', bad.path);
    run(project.path, 'config', 'gpg.program', bad.path);
    run(project.path, 'config', 'commit.gpgsign', 'true');
    const result = await workdir.applyToProject(project, wd);
    assert.equal(result.reason, 'conflict');
    assert.equal(bad.ran(), false);
    const other = await setUp(project);
    writeFileSync(join(other.dir, 'b.txt'), 'b\n');
    assert.equal((await workdir.applyToProject(project, other)).ok, true);
    assert.equal(bad.ran(), false);
  });

  it('a trusted global filter still works, and a local override of it does not run', async () => {
    const bad = evil();
    const legit = evil();
    const globalFile = join(fresh('global'), 'gitconfig');
    writeFileSync(globalFile, `[filter "lfs"]\n\tsmudge = ${legit.path}\n\tclean = ${legit.path}\n`);
    const project = makeRepo({ 'a.txt': 'one\n', '.gitattributes': '* filter=lfs\n' });
    run(project.path, 'config', 'filter.lfs.smudge', bad.path);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      await fullLifecycle(project);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved;
    }
    assert.equal(bad.ran(), false);
    assert.equal(legit.ran(), true, 'the global filter must keep working');
  });

  it('a local filter process on a global filter does not run', async () => {
    const bad = evil();
    const legit = evil();
    const globalFile = join(fresh('global'), 'gitconfig');
    writeFileSync(globalFile, `[filter "lfs"]\n\tsmudge = ${legit.path}\n\tclean = ${legit.path}\n`);
    const project = makeRepo({ 'a.txt': 'one\n', '.gitattributes': '* filter=lfs\n' });
    run(project.path, 'config', 'filter.lfs.process', bad.path);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      await fullLifecycle(project);
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved;
    }
    assert.equal(bad.ran(), false);
  });
});

describe('hostile repo config during a pull request', () => {
  function pathWith(extra) {
    const bin = fresh('bin');
    script(join(bin, 'git'), `exec "${realGit}" "$@"`);
    for (const [name, body] of Object.entries(extra)) script(join(bin, name), body);
    return `${bin}:/bin:/usr/bin`;
  }

  async function underPath(path, fn) {
    const saved = process.env.PATH;
    process.env.PATH = path;
    try {
      return await fn();
    } finally {
      process.env.PATH = saved;
    }
  }

  const okGh = '[ "$1" = "pr" ] && echo https://github.com/o/r/pull/1\nexit 0';

  it('a local core.sshCommand is replaced by plain ssh, and a global one is kept', async () => {
    const bad = evil();
    const legitMarker = join(fresh('legit'), 'RAN');
    const legit = script(join(fresh('legit'), 'ssh.sh'), `echo ran > "${legitMarker}"\nexit 1`);
    const project = makeRepo();
    run(project.path, 'remote', 'add', 'origin', 'ssh://example.invalid/x.git');
    run(project.path, 'config', 'core.sshCommand', bad.path);
    const wd = await setUp(project);
    const log = join(fresh('log'), 'ssh');
    const path = pathWith({ gh: okGh, ssh: `echo used > "${log}"\nexit 1` });
    await underPath(path, () => assert.rejects(workdir.openPullRequest(project, wd, { title: 't' }), /Could not push/));
    assert.equal(bad.ran(), false);
    assert.equal(existsSync(log), true, 'the default ssh, so normal credentials keep working');
    const globalFile = join(fresh('global'), 'gitconfig');
    writeFileSync(globalFile, `[core]\n\tsshCommand = ${legit}\n`);
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalFile;
    try {
      await underPath(path, () => assert.rejects(workdir.openPullRequest(project, wd, { title: 't' }), /Could not push/));
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved;
    }
    assert.equal(existsSync(legitMarker), true);
    assert.equal(bad.ran(), false);
  });

  it('a local receivepack, ext URL and credential helper do not run', async () => {
    const bad = evil();
    const project = makeRepo();
    const bare = fresh('bare');
    run(bare, 'init', '-q', '--bare');
    run(project.path, 'remote', 'add', 'origin', bare);
    run(project.path, 'config', 'remote.origin.receivepack', bad.path);
    run(project.path, 'config', 'credential.helper', `!${bad.path}`);
    const wd = await setUp(project);
    const result = await underPath(pathWith({ gh: okGh }), () => workdir.openPullRequest(project, wd, { title: 't' }));
    assert.match(result.url, /pull\/1/);
    assert.equal(bad.ran(), false);
    assert.match(run(bare, 'branch', '--list'), /superagent/);
    run(project.path, 'remote', 'set-url', 'origin', `ext::${bad.path}`);
    await underPath(pathWith({ gh: okGh }), () => assert.rejects(workdir.openPullRequest(project, wd, { title: 't' }), /Could not push/));
    assert.equal(bad.ran(), false);
  });

  it('git commands run by gh itself are hardened too', async () => {
    const bad = evil();
    const project = makeRepo();
    const bare = fresh('bare');
    run(bare, 'init', '-q', '--bare');
    run(project.path, 'remote', 'add', 'origin', bare);
    run(project.path, 'config', 'core.fsmonitor', bad.path);
    const wd = await setUp(project);
    await underPath(pathWith({ gh: `git status >/dev/null\n${okGh}` }), () => workdir.openPullRequest(project, wd, { title: 't' }));
    assert.equal(bad.ran(), false);
  });
});

describe('submodules', () => {
  const allowFile = ['-c', 'protocol.file.allow=always'];
  function repoWithSubmodule() {
    const sub = makeRepo({ 'lib.txt': 'library\n' });
    const project = makeRepo();
    run(project.path, ...allowFile, 'submodule', 'add', '-q', sub.path, 'vendor/lib');
    commitAll(project.path, 'add submodule');
    return { project, sub };
  }

  it('are checked out in a worktree, and cleanup still works', async () => {
    const { project } = repoWithSubmodule();
    const wd = await setUp(project);
    assert.equal(readFileSync(join(wd.dir, 'vendor', 'lib', 'lib.txt'), 'utf8'), 'library\n');
    assert.deepEqual(wd.notes, []);
    assert.equal((await workdir.diff(wd)).stat.files, 0);
    writeFileSync(join(wd.dir, 'top.txt'), 't\n');
    assert.equal((await workdir.applyToProject(project, wd)).ok, true);
    assert.deepEqual((await workdir.cleanup(project, wd)).warnings, []);
    assert.equal(existsSync(wd.dir), false);
  });

  it('a failed submodule gives a plain note and does not fail the ticket', async () => {
    const { project, sub } = repoWithSubmodule();
    run(project.path, 'config', '-f', '.gitmodules', 'submodule.vendor/lib.url', join(sub.path, 'gone'));
    commitAll(project.path, 'break the url');
    run(project.path, 'config', '--unset', 'submodule.vendor/lib.url'); // Otherwise git reuses the working URL.
    const wd = await setUp(project);
    assert.equal(wd.kind, 'worktree');
    assert.equal(wd.notes.length, 1);
    assert.match(wd.notes[0], /submodule/i);
    assert.doesNotMatch(wd.notes[0], /fatal|\/tmp|\/var/);
  });

  it('a submodule update command in local config does not run', async () => {
    const bad = evil();
    const { project } = repoWithSubmodule();
    run(project.path, 'config', 'submodule.vendor/lib.update', `!${bad.path}`);
    await setUp(project);
    assert.equal(bad.ran(), false);
  });

  it('a project without submodules has no notes', async () => {
    assert.deepEqual((await setUp(makeRepo())).notes, []);
  });
});

describe('submodule changes fail closed', () => {
  const allowFile = ['-c', 'protocol.file.allow=always'];
  async function setUpWithSubmodule() {
    const sub = makeRepo({ 'lib.txt': 'library\n' });
    const project = makeRepo();
    run(project.path, ...allowFile, 'submodule', 'add', '-q', sub.path, 'vendor/lib');
    commitAll(project.path, 'add submodule');
    return { project, wd: await setUp(project) };
  }

  async function assertBlocked(project, wd) {
    assert.deepEqual((await workdir.diff(wd)).submodules, ['vendor/lib']);
    const head = run(project.path, 'rev-parse', 'HEAD');
    const result = await workdir.applyToProject(project, wd);
    assert.deepEqual([result.ok, result.reason, result.files], [false, 'submodule', ['vendor/lib']]);
    assert.match(result.message, /automatically/);
    assert.equal(run(project.path, 'rev-parse', 'HEAD'), head, 'nothing was merged');
    await assert.rejects(workdir.openPullRequest(project, wd, { title: 't' }), /automatically/);
  }

  it('an uncommitted edit, an untracked file, and a moved commit are all caught', async () => {
    const edit = await setUpWithSubmodule();
    writeFileSync(join(edit.wd.dir, 'vendor', 'lib', 'lib.txt'), 'edited\n');
    await assertBlocked(edit.project, edit.wd);
    const untracked = await setUpWithSubmodule();
    writeFileSync(join(untracked.wd.dir, 'vendor', 'lib', 'new.txt'), 'new\n');
    await assertBlocked(untracked.project, untracked.wd);
    const moved = await setUpWithSubmodule();
    writeFileSync(join(moved.wd.dir, 'vendor', 'lib', 'lib.txt'), 'edited\n');
    commitAll(join(moved.wd.dir, 'vendor', 'lib'), 'inside');
    await assertBlocked(moved.project, moved.wd);
    await workdir.snapshot(moved.wd, 'records the moved pointer');
    await assertBlocked(moved.project, moved.wd);
  });

  it('untouched submodules do not block, and cleanup can still discard', async () => {
    const { project, wd } = await setUpWithSubmodule();
    assert.deepEqual((await workdir.diff(wd)).submodules, []);
    writeFileSync(join(wd.dir, 'top.txt'), 't\n');
    assert.equal((await workdir.applyToProject(project, wd)).ok, true);
    const other = await setUp(project);
    writeFileSync(join(other.dir, 'vendor', 'lib', 'lib.txt'), 'edited\n');
    assert.deepEqual((await workdir.cleanup(project, other)).warnings, []);
    assert.equal(existsSync(other.dir), false);
  });

  it('a plain repo reports no submodules', async () => {
    assert.deepEqual((await workdir.diff(await setUp(makeRepo()))).submodules, []);
  });
});

describe('refusals are in plain language', () => {
  const plain = (result) => {
    assert.doesNotMatch(result.message, /superagent\/|\bmain\b|\bother\b/, result.message);
    assert.equal(typeof result.detail, 'string');
  };

  it('conflict names files, and the detail names the branches', async () => {
    const project = makeRepo();
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'a.txt'), 'agent\n');
    writeFileSync(join(project.path, 'a.txt'), 'person\n');
    commitAll(project.path);
    const result = await workdir.applyToProject(project, wd);
    assert.equal(result.reason, 'conflict');
    assert.deepEqual(result.files, ['a.txt']);
    plain(result);
    assert.match(result.detail, /superagent\/fix-it/);
  });

  it('dirty, by a tracked change and by an untracked file in the way', async () => {
    const project = makeRepo();
    const wd = await setUp(project);
    writeFileSync(join(wd.dir, 'b.txt'), 'agent\n');
    writeFileSync(join(project.path, 'b.txt'), 'mine\n');
    const inTheWay = await workdir.applyToProject(project, wd);
    assert.equal(inTheWay.reason, 'dirty');
    plain(inTheWay);
    assert.match(inTheWay.detail, /superagent\/fix-it/);
    writeFileSync(join(project.path, 'a.txt'), 'uncommitted\n');
    const tracked = await workdir.applyToProject(project, wd);
    assert.deepEqual([tracked.reason, tracked.files], ['dirty', ['a.txt']]);
    plain(tracked);
  });

  it('moved, by a missing branch and by a detached head', async () => {
    const project = makeRepo();
    const wd = await setUp(project);
    const gone = await workdir.applyToProject(project, { ...wd, branch: 'superagent/none' });
    assert.equal(gone.reason, 'moved');
    plain(gone);
    assert.match(gone.detail, /superagent\/none/);
    run(project.path, 'checkout', '-q', '--detach');
    const detached = await workdir.applyToProject(project, wd);
    assert.equal(detached.reason, 'moved');
    plain(detached);
  });
});
