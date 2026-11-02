import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSources } from '../src/sources.js';
import { createStore } from '../src/store.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'sources-test-'));
const fakeStore = (projects) => ({ get: () => ({ projects }) });

function setup(project, runShell = async () => ({ code: 0, output: '' })) {
  const triggers = [];
  const sources = createSources({
    store: fakeStore([{ id: 'p', name: 'p', checkEveryMinutes: 15, ...project }]),
    workdir: { runShell },
    onTrigger: async (t) => { triggers.push(t); },
  });
  return { sources, triggers };
}

function gitRepo(files) {
  const dir = tempDir();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

test('git: finds @agent and @superagent comments with stable keys, and skips lookalikes', async () => {
  const path = gitRepo({
    'a b.js': 'one\n  // @agent rename this\n',
    'c.js': '# @superagent fix\n@agents plural is no match\n',
  });
  const { sources, triggers } = setup({ path, isGit: true, watchComments: true });
  await sources.scanNow('p');
  assert.equal(triggers.length, 2);
  const first = triggers.find((t) => t.detail.startsWith('a b.js'));
  assert.equal(first.detail, 'a b.js:2: // @agent rename this');
  assert.equal(first.source, 'comment');
  assert.match(first.key, /^comment:a b\.js:[0-9a-f]{40}$/);
  const { sources: again, triggers: second } = setup({ path, isGit: true, watchComments: true });
  await again.scanNow('p');
  assert.deepEqual(second.map((t) => t.key).sort(), triggers.map((t) => t.key).sort());
});

test('git: no matches is not an error', async () => {
  const { sources, triggers } = setup({ path: gitRepo({ 'a.js': 'nothing\n' }), isGit: true, watchComments: true });
  await sources.scanNow('p');
  assert.deepEqual(triggers, []);
});

test('non-git: a bounded walk skips ignored folders, binaries and symlinks', async () => {
  const path = tempDir();
  const outside = tempDir();
  writeFileSync(join(outside, 'out.js'), '// @agent outside\n');
  mkdirSync(join(path, 'node_modules'));
  mkdirSync(join(path, 'src'));
  writeFileSync(join(path, 'node_modules', 'x.js'), '// @agent nope\n');
  writeFileSync(join(path, 'src', 'y.js'), 'ok\n// @agent yes\n');
  writeFileSync(join(path, 'bin.dat'), 'a\0// @agent binary\n');
  symlinkSync(outside, join(path, 'link'));
  const { sources, triggers } = setup({ path, isGit: false, watchComments: true });
  await sources.scanNow('p');
  assert.deepEqual(triggers.map((t) => t.detail), ['src/y.js:2: // @agent yes']);
});

test('nothing is scanned for a project that watches nothing', async () => {
  let ran = false;
  const { sources, triggers } = setup({ path: '/no/such/dir', isGit: true, checkCommand: 'x' }, async () => { ran = true; return { code: 1, output: '' }; });
  await sources.scanNow('p');
  assert.equal(ran, false);
  assert.deepEqual(triggers, []);
});

test('scanNow on an unknown project says so', async () => {
  const { sources } = setup({ path: '/r', isGit: true });
  await assert.rejects(sources.scanNow('other'), /no longer exists/);
});

function watchSetup(project, overrides = {}) {
  const store = createStore(tempDir());
  store.update((st) => ({ ...st, projects: [{ id: 'p', name: 'p', path: tempDir(), isGit: false, checkEveryMinutes: 15, watchCheck: true, checkCommand: 'npm test', ...project }] }));
  const triggers = [];
  const calls = { prepare: [], cleanup: [], shell: [] };
  const workdir = {
    prepare: async (p, ticket) => {
      calls.prepare.push(ticket.id);
      return { dir: `/watch/${calls.prepare.length}`, kind: p.isGit ? 'worktree' : 'copy', baseSha: overrides.baseSha ?? 'none', notes: ['x'] };
    },
    cleanup: async (_p, w) => { calls.cleanup.push(w.dir); },
    runShell: overrides.runShell ?? (async (command, options) => {
      calls.shell.push({ command, cwd: options.cwd });
      return { code: 0, output: '' };
    }),
    ...overrides.workdir,
  };
  const sources = createSources({ store, workdir, onTrigger: async (t) => { triggers.push(t); }, ...overrides.options });
  return { store, sources, triggers, calls, project: () => store.get().projects[0] };
}

test('check: runs in a dedicated watch folder, never the person\'s own folder', async () => {
  const { sources, calls, project } = watchSetup();
  await sources.scanNow('p');
  assert.deepEqual(calls.prepare, ['watch-p']);
  assert.deepEqual(calls.shell, [{ command: 'npm test', cwd: '/watch/1' }]);
  assert.notEqual(calls.shell[0].cwd, project().path);
  assert.equal(project().watchDir.notes, undefined);
});

test('check: the setup command also runs in the watch folder; if it fails no check runs, and the reason is kept', async () => {
  const shell = [];
  const runShell = async (command, options) => { shell.push([command, options.cwd]); return command === 'setup' ? { code: 1, output: 'no network' } : { code: 0, output: '' }; };
  const { sources, triggers, project, calls } = watchSetup({ prepareCommand: 'setup' }, { runShell });
  await sources.scanNow('p');
  assert.deepEqual(shell, [['setup', '/watch/1']]);
  assert.deepEqual(triggers, []);
  assert.match(project().watchError, /could not run/);
  assert.equal(project().watchDir, null);
  assert.deepEqual(calls.cleanup, ['/watch/1']);
});

test('check: a failure fires a trigger, and a normalised tail keeps one key across timings', async () => {
  const outputs = ['\u001b[31mFAIL\u001b[0m test 1 in 12.5ms', 'FAIL test 2  in 99ms', 'A different failure', null];
  const runShell = async () => {
    const output = outputs.shift();
    return output === null ? { code: 0, output: 'all good' } : { code: 1, output };
  };
  const { sources, triggers } = watchSetup({}, { runShell });
  for (let i = 0; i < 4; i += 1) await sources.scanNow('p');
  assert.equal(triggers.length, 3);
  assert.equal(triggers[0].source, 'check');
  assert.equal(triggers[0].key, triggers[1].key);
  assert.notEqual(triggers[0].key, triggers[2].key);
  assert.match(triggers[0].key, /^check:[0-9a-f]{40}$/);
});

test('check: a git watch folder is rebuilt only when the project HEAD moves', async () => {
  const path = gitRepo({ 'a.js': '1\n' });
  const commit = () => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qam', 'c', '--allow-empty'], { cwd: path });
  commit();
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' }).trim();
  const { sources, calls } = watchSetup({ path, isGit: true }, { baseSha: head() });
  await sources.scanNow('p');
  await sources.scanNow('p');
  assert.equal(calls.prepare.length, 1, 'same HEAD keeps the folder');
  commit();
  await sources.scanNow('p');
  assert.equal(calls.prepare.length, 2, 'a new HEAD rebuilds it');
  assert.deepEqual(calls.cleanup, ['/watch/1']);
});

test('check: a copy is re-copied no more often than the check interval', async () => {
  const { sources, store, calls } = watchSetup();
  await sources.scanNow('p');
  await sources.scanNow('p');
  assert.equal(calls.prepare.length, 1);
  const old = new Date(Date.now() - 16 * 60_000).toISOString();
  store.update((s) => ({ ...s, projects: s.projects.map((p) => ({ ...p, watchDirAt: old })) }));
  await sources.scanNow('p');
  assert.equal(calls.prepare.length, 2);
});

test('dropWatch ends a running check, removes the folder, and fires nothing', async () => {
  let aborted = false;
  const runShell = (_c, { signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { aborted = true; resolve({ code: null, output: '[Stopped]' }); });
  });
  const { sources, triggers, calls, project } = watchSetup({}, { runShell });
  const scanning = sources.scanNow('p');
  await waitUntil(() => calls.prepare.length === 1 && project().watchDir);
  await new Promise((r) => setTimeout(r, 5));
  await sources.dropWatch('p');
  await scanning;
  assert.equal(aborted, true);
  assert.deepEqual(calls.cleanup, ['/watch/1']);
  assert.equal(project().watchDir, null);
  assert.deepEqual(triggers, []);
});

test('the timer removes a leftover watch folder once watching is off', async () => {
  const { sources, store, calls } = watchSetup({}, { options: { tickMs: 5 } });
  await sources.scanNow('p');
  store.update((s) => ({ ...s, projects: s.projects.map((p) => ({ ...p, watchCheck: false })) }));
  sources.start();
  await waitUntil(() => calls.cleanup.length === 1);
  sources.stop();
});

test('a broken source does not stop the other, and never rejects', async () => {
  const { sources, triggers } = watchSetup({ path: '/no/such/dir', isGit: true, watchComments: true }, { runShell: async () => ({ code: 1, output: 'boom' }) });
  await sources.scanNow('p');
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].source, 'check');
});

test('the timer honours checkEveryMinutes, and stop ends it', async () => {
  let runs = 0;
  const runShell = async () => { runs += 1; return { code: 0, output: '' }; };
  const { sources } = watchSetup({}, { runShell, options: { tickMs: 5 } });
  sources.start();
  await new Promise((r) => setTimeout(r, 40));
  sources.stop();
  assert.equal(runs, 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(runs, 1);
});

async function waitUntil(check) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

test('git scan: no matches logs no error, and a hostile fsmonitor in the repo never runs', async (t) => {
  const path = gitRepo({ 'a.js': 'nothing here\n' });
  const marker = join(tempDir(), 'pwned');
  const script = join(tempDir(), 'evil.sh');
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  execFileSync('git', ['config', 'core.fsmonitor', script], { cwd: path });
  const errors = t.mock.method(console, 'error', () => {});
  const { sources, triggers } = setup({ path, isGit: true, watchComments: true });
  await sources.scanNow('p');
  assert.equal(triggers.length, 0);
  assert.equal(errors.mock.callCount(), 0);
  assert.equal(existsSync(marker), false);
});
