import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { applyToProject, captureBaseline, cleanup, diff, inspectProject, openPullRequest, prepare, runShell, snapshot } from '../src/workdir.js';
import { fingerprint, fresh, lstatExists, makeFolder, makeRepo, realGit, run, setUp, commitAll, ticket, top } from './fixtures/workdir-helpers.js';

describe('inspectProject', () => {
  it('reports git state and suggestions', async () => {
    const project = makeRepo({ 'a.txt': 'x', 'pnpm-lock.yaml': '', 'package.json': '{}' });
    run(project.path, 'remote', 'add', 'origin', 'git@github.com:o/r.git');
    writeFileSync(join(project.path, 'new.txt'), 'x');
    const info = await inspectProject(project.path);
    assert.equal(info.isGit, true);
    assert.equal(info.branch, 'main');
    assert.equal(info.hasGithubRemote, true);
    assert.equal(info.dirty, true);
    assert.equal(info.suggested.prepareCommand, 'pnpm install --frozen-lockfile');
    assert.equal(info.suggested.checkCommand, 'pnpm test');
  });

  it('handles a plain folder, a subfolder of a repo, and bad paths', async () => {
    const plain = await inspectProject(makeFolder({ 'Cargo.toml': '' }).path);
    assert.equal(plain.isGit, false);
    assert.equal(plain.suggested.checkCommand, 'cargo test');
    const sub = makeRepo({ 'sub/x.txt': 'x' });
    assert.equal((await inspectProject(join(sub.path, 'sub'))).isGit, false);
    await assert.rejects(inspectProject(join(top, 'missing')), /does not exist/);
    await assert.rejects(inspectProject(join(sub.path, 'a.txt').replace('a.txt', 'sub/x.txt')), /not a folder/);
  });
});

describe('git worktree flow', () => {
  it('prepare, snapshot, diff and merge', async () => {
    const project = makeRepo({ 'a.txt': 'one\n', 'gone.txt': 'bye\n' });
    const workdir = await setUp(project);
    assert.equal(workdir.kind, 'worktree');
    assert.equal(workdir.branch, 'superagent/fix-it');
    assert.equal(workdir.base, 'main');
    assert.equal(workdir.baseSha, run(project.path, 'rev-parse', 'HEAD').trim());
    writeFileSync(join(workdir.dir, 'a.txt'), 'one\ntwo\n');
    rmSync(join(workdir.dir, 'gone.txt'));
    const shot = await snapshot(workdir, 'work');
    assert.equal(shot.committed, true);
    assert.equal(shot.sha, run(workdir.dir, 'rev-parse', 'HEAD').trim());
    assert.equal((await snapshot(workdir, 'again')).committed, false);
    const changes = await diff(workdir);
    assert.deepEqual(changes.stat, { files: 2, additions: 1, deletions: 1 });
    assert.deepEqual(changes.files.map((f) => [f.path, f.status]), [['a.txt', 'M'], ['gone.txt', 'D']]);
    assert.match(changes.files[0].patch, /^diff --git[\s\S]*\+two/);
    assert.equal(readFileSync(join(project.path, 'a.txt'), 'utf8'), 'one\n');
    const applied = await applyToProject(project, workdir);
    assert.equal(applied.ok, true);
    assert.match(applied.summary, /into main/);
    assert.equal(readFileSync(join(project.path, 'a.txt'), 'utf8'), 'one\ntwo\n');
    assert.equal(existsSync(join(project.path, 'gone.txt')), false);
    assert.equal(run(project.path, 'rev-list', '--parents', '-n1', 'HEAD').trim().split(' ').length, 3, 'a merge commit');
    assert.equal(run(project.path, 'status', '--porcelain'), '');
  });

  it('merge conflict aborts and leaves the project byte-identical and clean', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'a.txt'), 'agent\n');
    writeFileSync(join(project.path, 'a.txt'), 'person\n');
    commitAll(project.path, 'person');
    const before = fingerprint(project.path);
    const head = run(project.path, 'rev-parse', 'HEAD');
    const result = await applyToProject(project, workdir);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'conflict');
    assert.deepEqual(result.files, ['a.txt']);
    assert.deepEqual(fingerprint(project.path), before);
    assert.equal(run(project.path, 'rev-parse', 'HEAD'), head);
    assert.equal(run(project.path, 'status', '--porcelain'), '');
    assert.equal(existsSync(join(project.path, '.git', 'MERGE_HEAD')), false);
  });

  it('merges into the current branch when the person moved to another one', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'b.txt'), 'b\n');
    run(project.path, 'checkout', '-qb', 'other');
    const result = await applyToProject(project, workdir);
    assert.equal(result.ok, true);
    assert.match(result.summary, /into other/);
    assert.equal(existsSync(join(project.path, 'b.txt')), true);
    assert.equal(run(project.path, 'branch', '--show-current').trim(), 'other');
    assert.notEqual(run(project.path, 'rev-parse', 'main'), run(project.path, 'rev-parse', 'other'));
  });

  it('refuses a dirty project, a detached HEAD, and a missing branch', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'b.txt'), 'b\n');
    writeFileSync(join(project.path, 'a.txt'), 'uncommitted\n');
    const dirty = await applyToProject(project, workdir);
    assert.deepEqual([dirty.reason, dirty.files], ['dirty', ['a.txt']]);
    assert.equal(readFileSync(join(project.path, 'a.txt'), 'utf8'), 'uncommitted\n');
    run(project.path, 'checkout', '-q', '--', 'a.txt');
    run(project.path, 'checkout', '-q', '--detach');
    assert.equal((await applyToProject(project, workdir)).reason, 'moved');
    run(project.path, 'checkout', '-q', 'main');
    assert.equal((await applyToProject(project, { ...workdir, branch: 'superagent/none' })).reason, 'moved');
  });

  it('an untracked file in the way is refused without changing anything', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'b.txt'), 'agent\n');
    writeFileSync(join(project.path, 'b.txt'), 'mine\n');
    const result = await applyToProject(project, workdir);
    assert.deepEqual([result.ok, result.reason, result.files], [false, 'dirty', ['b.txt']]);
    assert.equal(readFileSync(join(project.path, 'b.txt'), 'utf8'), 'mine\n');
  });

  it('does not abort a merge the person already had in progress', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'b.txt'), 'b\n');
    run(project.path, 'checkout', '-qb', 'side');
    writeFileSync(join(project.path, 'a.txt'), 'side\n');
    commitAll(project.path);
    run(project.path, 'checkout', '-q', 'main');
    writeFileSync(join(project.path, 'a.txt'), 'main\n');
    commitAll(project.path);
    assert.throws(() => run(project.path, 'merge', 'side'));
    const result = await applyToProject(project, workdir);
    assert.equal(result.reason, 'dirty');
    assert.equal(existsSync(join(project.path, '.git', 'MERGE_HEAD')), true);
  });

  it('diff includes uncommitted and untracked files without touching the real index', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'a.txt'), 'changed\n');
    writeFileSync(join(workdir.dir, 'untracked.txt'), 'new\n');
    const changes = await diff(workdir);
    assert.deepEqual(changes.files.map((f) => [f.path, f.status]), [['a.txt', 'M'], ['untracked.txt', 'A']]);
    assert.equal(run(workdir.dir, 'diff', '--cached', '--name-only'), '');
    assert.deepEqual(readdirSync(join(workdir.dir, '..')).sort(), ['baseline.json', 'repo']);
  });

  it('diff combines committed and later uncommitted work', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'first.txt'), '1\n');
    await snapshot(workdir, 'first');
    writeFileSync(join(workdir.dir, 'second.txt'), '2\n');
    assert.deepEqual((await diff(workdir)).files.map((f) => f.path), ['first.txt', 'second.txt']);
  });

  it('handles binary files and patch truncation', async () => {
    const project = makeRepo({ 'a.txt': 'x\n', 'img.bin': Buffer.from([0, 1, 2, 0, 255]) });
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'img.bin'), Buffer.from([0, 9, 9, 0, 254, 253]));
    writeFileSync(join(workdir.dir, 'big.txt'), 'line of text\n'.repeat(30_000));
    const changes = await diff(workdir);
    const bin = changes.files.find((f) => f.path === 'img.bin');
    assert.deepEqual([bin.additions, bin.deletions, bin.binary], [0, 0, true]);
    assert.match(bin.patch, /Binary files/);
    const big = changes.files.find((f) => f.path === 'big.txt');
    assert.equal(big.additions, 30_000);
    assert.ok(big.patch.length < 210 * 1024);
    assert.match(big.patch, /truncated/);
    assert.equal(changes.truncated, true);
    await applyToProject(project, workdir);
    assert.deepEqual(readFileSync(join(project.path, 'img.bin')), Buffer.from([0, 9, 9, 0, 254, 253]));
  });

  it('a line that looks like a header inside a file does not split the patch', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'x.patch'), 'diff --git a/fake b/fake\nmore\n');
    writeFileSync(join(workdir.dir, 'y.txt'), 'y\n');
    const { files } = await diff(workdir);
    assert.deepEqual(files.map((f) => f.path), ['x.patch', 'y.txt']);
    assert.match(files[0].patch, /\+diff --git a\/fake/);
    assert.match(files[1].patch, /\+y/);
  });

  it('prepareCommand files stay out of snapshots and the diff, unless the agent changes them', async () => {
    const project = makeRepo({ 'a.txt': 'x\n', 'lock.txt': 'v1\n' });
    const workdir = await setUp(project);
    const { code } = await runShell('mkdir -p gen && echo made > gen/out.js && echo cache > cache.tmp && echo v2 > lock.txt', { cwd: workdir.dir });
    assert.equal(code, 0);
    assert.deepEqual(await captureBaseline(workdir), { files: 3 });
    assert.equal((await snapshot(workdir, 'nothing yet')).committed, false);
    assert.equal((await diff(workdir)).stat.files, 0);
    writeFileSync(join(workdir.dir, 'real.txt'), 'real\n');
    await new Promise((r) => setTimeout(r, 5));
    writeFileSync(join(workdir.dir, 'cache.tmp'), 'agent edit, new size\n');
    assert.deepEqual((await diff(workdir)).files.map((f) => f.path), ['cache.tmp', 'real.txt']);
    await snapshot(workdir, 'work');
    assert.deepEqual(run(workdir.dir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['cache.tmp', 'real.txt']);
    await applyToProject(project, workdir);
    assert.equal(existsSync(join(project.path, 'gen')), false);
    assert.equal(readFileSync(join(project.path, 'lock.txt'), 'utf8'), 'v1\n');
    assert.equal(existsSync(join(project.path, 'real.txt')), true);
  });

  it('file names with spaces, unicode, brackets and tabs', async () => {
    const names = ['with space.txt', 'ünï-çødé 日本.txt', 'dir name/[x]*.txt', 'tab\there.txt'];
    const project = makeRepo();
    const workdir = await setUp(project);
    mkdirSync(join(workdir.dir, 'dir name'));
    for (const name of names) writeFileSync(join(workdir.dir, name), 'x\n');
    await captureBaseline(workdir);
    assert.equal((await diff(workdir)).stat.files, 0);
    await writeFileSync(workdir.baselineFile, '{}');
    const { files } = await diff(workdir);
    assert.deepEqual(files.map((f) => f.path).sort(), [...names].sort());
    assert.ok(files.every((f) => f.status === 'A' && f.additions === 1 && f.patch));
    assert.equal((await applyToProject(project, workdir)).ok, true);
    for (const name of names) assert.equal(existsSync(join(project.path, name)), true, name);
  });

  it('picks a free branch name, and sanitises the short name', async () => {
    const project = makeRepo();
    const first = await setUp(project, 'same');
    const second = await setUp(project, 'same');
    assert.notEqual(first.branch, second.branch);
    const odd = await setUp(project, '../../é weird..name');
    assert.match(odd.branch, /^superagent\/[A-Za-z0-9_-]+$/);
    await assert.rejects(prepare(project, { id: '../evil', shortName: 'x' }, { workRoot: fresh() }), /Invalid ticket id/);
    const workRoot = fresh('work');
    const t = ticket();
    await prepare(project, t, { workRoot });
    await assert.rejects(prepare(project, t, { workRoot }), /already exists/);
    assert.equal(existsSync(join(workRoot, t.id, 'repo')), true, 'the refused retry kept the old work');
  });

  it('cleanup removes the worktree and branch, and refuses a dir outside workRoot', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    const outsider = fresh('outside');
    writeFileSync(join(outsider, 'keep.txt'), 'x');
    await assert.rejects(cleanup(project, { ...workdir, dir: join(outsider, 'repo') }), /Refusing/);
    await assert.rejects(cleanup(project, { ...workdir, dir: join(workdir.workRoot, 'repo') }), /Refusing/, 'the root itself');
    await assert.rejects(cleanup(project, { ...workdir, dir: join(workdir.workRoot, '..', 'x', 'repo') }), /Refusing/);
    await assert.rejects(cleanup(project, { ...workdir, workRoot: undefined }), /Refusing/);
    assert.equal(existsSync(join(outsider, 'keep.txt')), true);
    const linked = join(workdir.workRoot, 'link');
    symlinkSync(outsider, linked);
    await assert.rejects(cleanup(project, { ...workdir, dir: join(linked, 'repo') }), /Refusing/, 'a symlink out');
    assert.equal(existsSync(workdir.dir), true);
    assert.deepEqual((await cleanup(project, workdir)).warnings, []);
    assert.equal(existsSync(join(workdir.dir, '..')), false);
    assert.equal(run(project.path, 'branch', '--list', workdir.branch), '');
    assert.ok(!run(project.path, 'worktree', 'list').includes(workdir.dir));
    await cleanup(project, workdir);
  });
});

describe('things a worktree does not bring along', () => {
  it('names nested repositories at any depth, outside skipped folders', async () => {
    const project = makeRepo({ 'a.txt': 'x\n', '.gitignore': 'tools/\n' });
    for (const nested of ['tools/inner', 'p/q/r/deep', 'node_modules/dep', 'p/q/r/s/too-deep']) {
      mkdirSync(join(project.path, nested), { recursive: true });
      run(join(project.path, nested), 'init', '-q');
    }
    const { notes } = await setUp(project);
    const repos = notes.find((note) => /separate git repositories/.test(note));
    assert.match(repos, /tools\/inner/);
    assert.match(repos, /p\/q\/r\/deep/);
    assert.match(repos, /p\/q\/r\/s\/too-deep/);
    assert.doesNotMatch(repos, /node_modules/);
  });

  it('explains ignored .env files, and how to bring them in', async () => {
    const project = makeRepo({ 'a.txt': 'x\n', '.gitignore': '.env*\n' });
    writeFileSync(join(project.path, '.env'), 'SECRET=1\n');
    writeFileSync(join(project.path, '.env.local'), 'SECRET=2\n');
    const wd = await setUp(project);
    assert.equal(wd.notes.length, 1);
    assert.match(wd.notes[0], /\.env/);
    assert.ok(wd.notes[0].includes('cp "$SUPERAGENT_PROJECT/.env" .'));
    assert.doesNotMatch(wd.notes[0], /SECRET/);
    assert.equal(existsSync(join(wd.dir, '.env')), false);
  });

  it('says nothing for a tracked .env, a registered submodule, or a plain repo', async () => {
    assert.deepEqual((await setUp(makeRepo({ 'a.txt': 'x\n', '.env': 'public\n' }))).notes, []);
    const sub = makeRepo();
    const project = makeRepo();
    run(project.path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub.path, 'vendor/lib');
    commitAll(project.path);
    assert.deepEqual((await setUp(project)).notes, []);
  });

  it('a copy has no such notes, since it does copy ignored files', async () => {
    const project = makeFolder({ 'a.txt': 'x\n', '.gitignore': '.env\n', '.env': 'x\n' });
    assert.deepEqual((await setUp(project)).notes, []);
  });
});

describe('openPullRequest', () => {
  function withPath(extra) {
    const bin = fresh('bin');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    for (const [name, body] of Object.entries(extra)) {
      writeFileSync(join(bin, name), body);
      chmodSync(join(bin, name), 0o755);
    }
    return `${bin}:/bin`;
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

  function repoWithRemote() {
    const project = makeRepo();
    const bare = fresh('bare');
    run(bare, 'init', '-q', '--bare');
    run(project.path, 'remote', 'add', 'origin', bare);
    return { project, bare };
  }

  it('gives a friendly error when gh is missing, before pushing anything', async () => {
    const { project, bare } = repoWithRemote();
    const workdir = await setUp(project);
    await underPath(withPath({}), () => assert.rejects(openPullRequest(project, workdir, { title: 't', body: 'b' }), /gh\) is not installed.*cli\.github\.com/));
    assert.equal(run(bare, 'branch', '--list'), '');
  });

  it('gives a friendly error when gh is not signed in', async () => {
    const { project } = repoWithRemote();
    const workdir = await setUp(project);
    const gh = '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\nexit 1\n';
    await underPath(withPath({ gh }), () => assert.rejects(openPullRequest(project, workdir, { title: 't', body: 'b' }), /not signed in.*gh auth login/));
  });

  it('pushes the branch, passes arguments safely, and returns the URL', async () => {
    const { project, bare } = repoWithRemote();
    const workdir = await setUp(project);
    writeFileSync(join(workdir.dir, 'b.txt'), 'b\n');
    const args = join(fresh('log'), 'args');
    const gh = `#!/bin/sh\nif [ "$1" = "pr" ]; then printf '%s\\n' "$@" > "${args}"; echo notice; echo https://github.com/o/r/pull/7; fi\nexit 0\n`;
    const result = await underPath(withPath({ gh }), () => openPullRequest(project, workdir, { title: '--evil title', body: 'a body' }));
    assert.deepEqual(result, { url: 'https://github.com/o/r/pull/7' });
    assert.match(run(bare, 'branch', '--list'), /superagent\/fix-it/);
    assert.equal(run(bare, 'show', `${workdir.branch}:b.txt`), 'b\n');
    const logged = readFileSync(args, 'utf8');
    assert.match(logged, /^--title=--evil title$/m);
    assert.match(logged, /^--base=main$/m);
  });

  it('gives a friendly error when the push fails, and refuses a copy', async () => {
    const project = makeRepo();
    const workdir = await setUp(project);
    await underPath(withPath({ gh: '#!/bin/sh\nexit 0\n' }), () => assert.rejects(openPullRequest(project, workdir, { title: 't' }), /Could not push/));
    const folder = makeFolder();
    await assert.rejects(openPullRequest(folder, await setUp(folder), { title: 't' }), /not a git repository/);
  });
});

describe('runShell', () => {
  it('returns code and merged output', async () => {
    assert.deepEqual(await runShell('echo out; echo err >&2; exit 4', { cwd: top }), { code: 4, output: 'out\nerr\n' });
    assert.equal((await runShell('echo "$MY_VAR"', { cwd: top, env: { MY_VAR: 'v' } })).output, 'v\n');
  });

  it('caps output to the last 64 KB', async () => {
    const { code, output } = await runShell('head -c 300000 /dev/zero | tr "\\0" x; echo END', { cwd: top });
    assert.equal(code, 0);
    assert.equal(Buffer.byteLength(output), 64 * 1024);
    assert.ok(output.endsWith('END\n'));
  });

  it('honours timeout and abort, and kills children', async () => {
    const timed = await runShell('sleep 300', { cwd: top, timeoutMs: 100 });
    assert.equal(timed.code, null);
    assert.match(timed.output, /limit/);
    const controller = new AbortController();
    const running = runShell('echo started; sleep 300', { cwd: top, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const stopped = await running;
    assert.equal(stopped.code, null);
    assert.match(stopped.output, /started\n[\s\S]*Stopped/);
  });

  it('reports a missing cwd as a failed command, not a rejection', async () => {
    const result = await runShell('echo hi', { cwd: join(top, 'nope') });
    assert.equal(result.code, 127);
    assert.match(result.output, /Could not run/);
  });
});
