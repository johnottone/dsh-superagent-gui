// The whole flow with real modules and no model: real git, real processes, and a scripted agent.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as agents from '../src/agents.js';
import { createEngine } from '../src/engine.js';
import * as prompts from '../src/prompts.js';
import { createStore } from '../src/store.js';
import * as workdir from '../src/workdir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-agent.js', import.meta.url));
const SRC = (file) => pathToFileURL(fileURLToPath(new URL(`../src/${file}`, import.meta.url))).href;
const READY = { report: { status: 'ready', summary: 'All done.' } };

// Only the stub CLI, node and git are on PATH, so probing for real agent CLIs is instant and never finds one.
const stubDir = mkdtempSync(join(tmpdir(), 'e2e-bin-'));
const gitDir = dirname(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim());
process.env.PATH = [stubDir, dirname(process.execPath), gitDir, '/usr/bin', '/bin'].join(delimiter);
const stubArgs = join(stubDir, 'claude-args.log');
process.env.STUB_ARGS = stubArgs;

// A stand-in for the claude CLI, so the real adapter's resume path runs without a model.
const stubReport = (status, summary, extra = '') => `<superagent-report>{\\"status\\":\\"${status}\\",\\"summary\\":\\"${summary}\\"${extra}}</superagent-report>`;
writeFileSync(join(stubDir, 'claude'), `#!/bin/sh
[ "$1" = "--version" ] && { echo stub; exit 0; }
echo "$*" >> "$STUB_ARGS"
cat > /dev/null
case "$*" in
  *--resume*) echo resumed > resumed.txt; text='${stubReport('ready', 'Resumed and finished.')}' ;;
  *) text='${stubReport('question', 'One thing.', ',\\"question\\":\\"Which one?\\"')}' ;;
esac
printf '{"type":"result","session_id":"stub-session","result":"%s"}\\n' "$text"
`);
chmodSync(join(stubDir, 'claude'), 0o755);

const engines = [];
after(async () => {
  await Promise.all(engines.map((e) => e.stop()));
});

const tempDir = (name) => mkdtempSync(join(tmpdir(), `e2e-${name}-`));

function gitProject(files = { 'a.txt': 'one\n' }) {
  const dir = tempDir('repo');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
  return { dir, git };
}

function plainProject() {
  const dir = tempDir('plain');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  return dir;
}

function fakeCommand(script) {
  const file = join(tempDir('script'), 'script.json');
  writeFileSync(file, JSON.stringify(script));
  return `FAKE_AGENT_SCRIPT='${file}' '${process.execPath}' '${FAKE_AGENT}'`;
}

async function startEngine(home, customCommand) {
  const engine = createEngine({ store: createStore(home), agents, workdir, prompts });
  engines.push(engine);
  if (customCommand) await engine.updateSettings({ customCommand, defaultAgent: 'custom' });
  await engine.start();
  return engine;
}

async function waitFor(check, what, limit = 20_000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const stageIs = (engine, id, stage) => waitFor(() => engine.getTicket(id).stage === stage, `stage ${stage}`);
const texts = (ticket) => ticket.messages.map((m) => m.text).join('\n');

test('git: request, review the diff, merge', async () => {
  const { dir, git } = gitProject();
  const engine = await startEngine(tempDir('home'), fakeCommand([{ write: 'new.txt', content: 'made\n' }, READY]));
  const project = await engine.addProject(dir);
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Add a file' });
  await stageIs(engine, id, 'review');
  assert.ok(!existsSync(join(dir, 'new.txt')), 'the folder stays untouched until merge');
  const ticket = engine.getTicket(id);
  assert.equal(ticket.report.summary, 'All done.');
  assert.ok(!JSON.stringify(ticket.logTail).includes('superagent-report'));
  assert.deepEqual((await engine.getDiff(id)).files.map((f) => f.path), ['new.txt']);
  const merged = await engine.mergeTicket(id);
  assert.equal(merged.outcome, 'merged');
  assert.equal(readFileSync(join(dir, 'new.txt'), 'utf8'), 'made\n');
  assert.equal(merged.messages.at(-1).text, 'Merged into main.');
  assert.equal(git('branch', '--list', 'superagent/*').trim(), '', 'the private branch is gone');
  assert.ok(!existsSync(ticket.workdir.dir));
  await engine.stop();
});

test('a setup command\'s files stay out of the diff, and a failed check is shown beside a ready report', async () => {
  const { dir } = gitProject();
  const engine = await startEngine(tempDir('home'), fakeCommand([{ write: 'new.txt', content: 'x\n' }, READY]));
  const project = await engine.addProject(dir);
  await engine.updateProject(project.id, { prepareCommand: 'echo built > generated.txt', checkCommand: 'echo nope; exit 1' });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Add a file' });
  await stageIs(engine, id, 'review');
  const ticket = engine.getTicket(id);
  assert.equal(ticket.report.status, 'ready');
  assert.equal(ticket.verify.status, 'failed');
  assert.equal(ticket.verifyRetries, 1);
  assert.deepEqual((await engine.getDiff(id)).files.map((f) => f.path), ['new.txt']);
  await engine.stop();
});

test('non-git folder: request, review, apply', async () => {
  const dir = plainProject();
  const engine = await startEngine(tempDir('home'), fakeCommand([{ write: 'a.txt', content: 'two\n' }, { write: 'b.txt', content: 'new\n' }, READY]));
  const project = await engine.addProject(dir);
  assert.equal(project.isGit, false);
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Change things' });
  await stageIs(engine, id, 'review');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\n', 'the folder stays untouched until apply');
  assert.deepEqual((await engine.getDiff(id)).files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
  const applied = await engine.mergeTicket(id);
  assert.equal(applied.outcome, 'merged');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'two\n');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'new\n');
  assert.ok(!existsSync(join(dir, '.git')), 'no git folder appears in the project');
  await engine.stop();
});

test('question, reply, resume through the real adapter: the same session continues', async () => {
  const { dir } = gitProject();
  const engine = await startEngine(tempDir('home'));
  const project = await engine.addProject(dir);
  await engine.updateProject(project.id, { agent: 'claude' });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Do the thing' });
  await stageIs(engine, id, 'answer');
  const asked = engine.getTicket(id);
  assert.equal(asked.report.question, 'Which one?');
  assert.equal(asked.sessionId, 'stub-session');
  await engine.sendMessage(id, 'The second one');
  await stageIs(engine, id, 'review');
  const [first, second] = readFileSync(stubArgs, 'utf8').trim().split('\n').slice(-2);
  assert.ok(!first.includes('--resume'));
  assert.ok(second.includes('--resume stub-session'));
  assert.deepEqual((await engine.getDiff(id)).files.map((f) => f.path), ['resumed.txt']);
  await engine.stop();
});

test('question, reply: an agent that cannot resume gets a fresh prompt with the conversation', async () => {
  const { dir } = gitProject();
  const script = { runs: [
    [{ report: { status: 'question', summary: 'Need to know.', question: 'Which colour?' } }],
    [{ echoPrompt: true }, READY],
  ] };
  const engine = await startEngine(tempDir('home'), fakeCommand(script));
  const project = await engine.addProject(dir);
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Paint it' });
  await stageIs(engine, id, 'answer');
  await engine.sendMessage(id, 'Use teal');
  await stageIs(engine, id, 'review');
  const logged = JSON.stringify(engine.getTicket(id).logTail);
  assert.ok(logged.includes('Use teal'));
  assert.ok(logged.includes('Which colour?'));
  await engine.stop();
});

test('stop: the process dies, the ticket ends, and its later writes never happen', async () => {
  const { dir } = gitProject();
  const engine = await startEngine(tempDir('home'), fakeCommand([{ sleep: 1500 }, { write: 'late.txt', content: 'x' }, READY]));
  const project = await engine.addProject(dir);
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Sleep' });
  await waitFor(() => engine.getTicket(id).run?.state === 'running', 'the agent to start');
  const { workdir: work } = engine.getTicket(id);
  const stopped = await engine.stopTicket(id);
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.stage, 'ended');
  await waitFor(() => engine.getTicket(id).run === null, 'the process to exit');
  await new Promise((r) => setTimeout(r, 1800));
  assert.ok(!existsSync(join(work.dir, 'late.txt')));
  await engine.stop();
});

test('restart recovery: a graceful stop keeps the ticket, and the next start finishes it', async () => {
  const { dir } = gitProject();
  const home = tempDir('home');
  const command = fakeCommand({ runs: [[{ write: 'first.txt', content: 'x' }, { sleep: 30_000 }], [{ write: 'second.txt', content: 'x' }, READY]] });
  const first = await startEngine(home, command);
  const project = await first.addProject(dir);
  const { id } = await first.createTicket({ projectId: project.id, text: 'Work' });
  await waitFor(() => first.getTicket(id).workdir && existsSync(join(first.getTicket(id).workdir.dir, 'first.txt')), 'the agent to start');
  await first.stop();
  const second = await startEngine(home);
  await stageIs(second, id, 'review');
  assert.match(texts(second.getTicket(id)), /restarted/);
  assert.deepEqual((await second.getDiff(id)).files.map((f) => f.path).sort(), ['first.txt', 'second.txt']);
  await second.stop();
});

function spawnServerProcess(home, dir, command) {
  const code = `
    const [{ createStore }, { createEngine }, agents, workdir, prompts] = await Promise.all([
      import(${JSON.stringify(SRC('store.js'))}), import(${JSON.stringify(SRC('engine.js'))}),
      import(${JSON.stringify(SRC('agents.js'))}), import(${JSON.stringify(SRC('workdir.js'))}), import(${JSON.stringify(SRC('prompts.js'))}),
    ]);
    const engine = createEngine({ store: createStore(process.env.E2E_HOME), agents, workdir, prompts });
    await engine.updateSettings({ customCommand: process.env.E2E_COMMAND, defaultAgent: 'custom' });
    await engine.start();
    const project = await engine.addProject(process.env.E2E_DIR);
    await engine.createTicket({ projectId: project.id, text: 'Work for a long time' });
    setInterval(() => {}, 1000);
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, E2E_HOME: home, E2E_DIR: dir, E2E_COMMAND: command },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

const savedTicket = (home) => {
  try {
    return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).tickets[0] ?? null;
  } catch {
    return null;
  }
};

test('hard kill: the orphaned agent is gone after restart, and its late write never reaches the merge', async () => {
  const { dir } = gitProject();
  const home = tempDir('home');
  mkdirSync(home, { recursive: true });
  const command = fakeCommand({ runs: [
    [{ write: 'early.txt', content: 'e' }, { sleep: 2500 }, { write: 'late.txt', content: 'orphan' }, READY],
    [{ write: 'second.txt', content: 's' }, READY],
  ] });
  const server = spawnServerProcess(home, dir, command);
  const exited = new Promise((resolve) => server.once('exit', resolve));
  const running = await waitFor(() => {
    const ticket = savedTicket(home);
    return ticket?.run?.proc && ticket.run.state === 'running' && existsSync(join(ticket.workdir.dir, 'early.txt')) ? ticket : null;
  }, 'the agent to start in the server process');
  const { pid } = running.run.proc;
  assert.ok(isAlive(pid), 'the agent is running');

  server.kill('SIGKILL');
  await exited;
  assert.ok(isAlive(pid), 'a hard kill of the server leaves the agent running');

  const engine = await startEngine(home);
  await waitFor(() => !isAlive(pid), 'the orphan to be killed', 5000);
  await stageIs(engine, running.id, 'review');
  const recovered = engine.getTicket(running.id);
  assert.match(texts(recovered), /still running, so it was stopped/);
  assert.match(texts(recovered), /restarted/);
  assert.equal(recovered.run, null);

  await new Promise((r) => setTimeout(r, 3000));
  assert.ok(!existsSync(join(recovered.workdir.dir, 'late.txt')), 'the orphan never wrote its late file');
  const paths = (await engine.getDiff(running.id)).files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['early.txt', 'second.txt']);
  assert.equal((await engine.mergeTicket(running.id)).outcome, 'merged');
  assert.ok(!existsSync(join(dir, 'late.txt')), 'the late write never reached the project');
  assert.ok(existsSync(join(dir, 'second.txt')));
  await engine.stop();
});

test('conflict: two tickets touch the same line, the agent resolves it, and both sides reach the project', async () => {
  const { dir, git } = gitProject({ 'a.txt': 'base\n' });
  const engine = await startEngine(tempDir('home'), fakeCommand({ runs: [
    [{ write: 'a.txt', content: 'from first\n' }, READY],
    [{ write: 'a.txt', content: 'from second\n' }, READY],
    [{ echoPrompt: true }, { write: 'a.txt', content: 'from first\nfrom second\n' }, READY],
  ] }));
  const project = await engine.addProject(dir);
  const one = await engine.createTicket({ projectId: project.id, text: 'First edit' });
  await stageIs(engine, one.id, 'review');
  const two = await engine.createTicket({ projectId: project.id, text: 'Second edit' });
  await stageIs(engine, two.id, 'review');
  assert.equal((await engine.mergeTicket(one.id, { branch: 'main' })).outcome, 'merged');

  const refused = await engine.mergeTicket(two.id, { branch: 'main' });
  assert.equal(refused.status, 'open');
  assert.equal(refused.errorReason, 'conflict');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'from first\n', 'a refused merge leaves the project alone');

  const started = await engine.resolveConflict(two.id);
  assert.equal(started.resolving, true);
  assert.equal(started.error, null);
  await stageIs(engine, two.id, 'review');
  const resolved = engine.getTicket(two.id);
  assert.equal(resolved.resolving, false);
  assert.equal(resolved.messages.at(-1).text, 'Conflict resolved. Review the result again.');
  assert.ok(JSON.stringify(resolved.logTail).includes('a.txt'), 'the prompt named the file');

  const merged = await engine.mergeTicket(two.id, { branch: 'main' });
  assert.equal(merged.outcome, 'merged');
  assert.equal(merged.messages.at(-1).text, 'Merged into main.');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'from first\nfrom second\n');
  assert.equal(git('status', '--porcelain').trim(), '');
  await engine.stop();
});

test('conflict: an agent that leaves the markers gets blocked, naming the file, and nothing merges', async () => {
  const { dir } = gitProject({ 'a.txt': 'base\n' });
  const engine = await startEngine(tempDir('home'), fakeCommand({ runs: [
    [{ write: 'a.txt', content: 'from first\n' }, READY],
    [{ write: 'a.txt', content: 'from second\n' }, READY],
    [READY],
  ] }));
  const project = await engine.addProject(dir);
  const one = await engine.createTicket({ projectId: project.id, text: 'First edit' });
  await stageIs(engine, one.id, 'review');
  const two = await engine.createTicket({ projectId: project.id, text: 'Second edit' });
  await stageIs(engine, two.id, 'review');
  await engine.mergeTicket(one.id);
  await engine.mergeTicket(two.id);
  await engine.resolveConflict(two.id);
  await stageIs(engine, two.id, 'blocked');
  assert.match(engine.getTicket(two.id).report.summary, /not resolved yet in a\.txt/);
  await assert.rejects(engine.mergeTicket(two.id), /not resolved yet/);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'from first\n');
  await engine.stop();
});

test('merge names the branch it really reached, and refuses when the project moved since the person looked', async () => {
  const { dir, git } = gitProject();
  const engine = await startEngine(tempDir('home'), fakeCommand([{ write: 'new.txt', content: 'x\n' }, READY]));
  const project = await engine.addProject(dir);
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Add a file' });
  await stageIs(engine, id, 'review');
  git('checkout', '-q', '-b', 'other');
  const refused = await engine.mergeTicket(id, { branch: 'main' });
  assert.equal(refused.status, 'open');
  assert.equal(refused.errorReason, 'moved');
  assert.equal(refused.error, 'Your project is now on other. Look again, then press Merge into other.');
  assert.ok(!existsSync(join(dir, 'new.txt')));
  assert.equal(engine.view().projects[0].branch, 'other');
  const merged = await engine.mergeTicket(id, { branch: 'other' });
  assert.equal(merged.messages.at(-1).text, 'Merged into other.');
  assert.ok(existsSync(join(dir, 'new.txt')));
  await engine.stop();
});

test('non-git apply keeps its backup, and openTarget finds it', async () => {
  const dir = plainProject();
  const engine = await startEngine(tempDir('home'), fakeCommand([{ write: 'a.txt', content: 'two\n' }, READY]));
  const project = await engine.addProject(dir);
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Change' });
  await stageIs(engine, id, 'review');
  assert.equal(engine.openTarget(id), engine.getTicket(id).workdir.dir);
  const merged = await engine.mergeTicket(id);
  assert.ok(merged.backupDir && existsSync(merged.backupDir));
  assert.equal(engine.openTarget(id), merged.backupDir);
  await engine.stop();
});

test('watching a failing check runs it in a private folder, and turning it off removes that folder', async () => {
  const { dir } = gitProject();
  const home = tempDir('home');
  const store = createStore(home);
  const engine = createEngine({ store, agents, workdir, prompts });
  engines.push(engine);
  await engine.start();
  const project = await engine.addProject(dir);
  await engine.updateProject(project.id, { checkCommand: 'pwd > where.txt; exit 1', watchCheck: true, checkEveryMinutes: 1 });
  const { createSources } = await import('../src/sources.js');
  const sources = createSources({ store, workdir, onTrigger: async () => {} });
  await sources.scanNow(project.id);
  assert.ok(!existsSync(join(dir, 'where.txt')), 'the check never ran in the person\'s folder');
  const { watchDir } = store.get().projects[0];
  assert.ok(existsSync(join(watchDir.dir, 'where.txt')));
  await sources.dropWatch(project.id);
  assert.ok(!existsSync(watchDir.dir));
  assert.equal(store.get().projects[0].watchDir, null);
  await engine.stop();
});
