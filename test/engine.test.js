import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardUnhandledRejections, ok, setup, waitFor } from './engine-harness.js';

guardUnhandledRejections();

test('merge conflict leaves the ticket open with the error, and it can be asked to resolve', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({
    workdirOverrides: { applyToProject: async () => ({ ok: false, reason: 'conflict', files: ['a.js'], message: 'These files conflict.' }) },
    script: [ok(), ok()],
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  const t = await engine.mergeTicket(id);
  assert.equal(t.status, 'open');
  assert.equal(t.outcome, null);
  assert.equal(t.error, 'These files conflict.');
  assert.equal(t.errorReason, 'conflict');
  assert.match(t.errorDetail, /a\.js/);
  assert.ok(t.workdir);
  assert.equal(workdir.cleaned.length, 0);
  await engine.sendMessage(id, 'Please resolve the conflict');
  await waitFor(() => agents.runs.length === 2, 'resolve run');
  await stageIs(id, 'review');
  assert.equal(engine.getTicket(id).error, null);
  await engine.stop();
});

test('merge refuses while running, and a double click merges once', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ script: ['hold'] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  await assert.rejects(engine.mergeTicket(id), /still working/);
  agents.holds[0](ok());
  await stageIs(id, 'review');
  const results = await Promise.allSettled([engine.mergeTicket(id), engine.mergeTicket(id)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(workdir.applied.length, 1);
  await engine.stop();
});

test('createPr ends with outcome pr and keeps the work folder', async () => {
  const { engine, project, stageIs } = await setup();
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  const t = await engine.createPr(id);
  assert.equal(t.outcome, 'pr');
  assert.equal(t.prUrl, 'https://example.test/pr/1');
  assert.ok(t.workdir);
  await engine.stop();
});

test('discard refuses while running, then works once stopped, and is final', async () => {
  const { engine, project, agents, workdir } = await setup({ script: ['hold'] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  await assert.rejects(engine.discardTicket(id), /still working/);
  assert.equal(workdir.cleaned.length, 0);
  await engine.stopTicket(id);
  await waitFor(() => engine.getTicket(id).run === null, 'process gone');
  const t = await engine.discardTicket(id);
  assert.equal(t.outcome, 'discarded');
  assert.equal(workdir.cleaned.length, 1);
  await assert.rejects(engine.sendMessage(id, 'x'), /already merged or discarded/);
  await assert.rejects(engine.retryTicket(id), /already merged or discarded/);
  await engine.stop();
});

test('discard of a queued ticket needs no stop', async () => {
  const { engine, project, agents } = await setup({ settings: { concurrency: 1 }, script: ['hold'] });
  await engine.createTicket({ projectId: project.id, text: 'a' });
  await waitFor(() => agents.holds.length === 1, 'a running');
  const b = await engine.createTicket({ projectId: project.id, text: 'b' });
  assert.equal((await engine.discardTicket(b.id)).outcome, 'discarded');
  await engine.stop();
});

test('prepare failure gives failed with the output, and retry re-attempts from clean', async () => {
  const { engine, project, workdir, agents, stageIs } = await setup({ projectPatch: { prepareCommand: 'npm i' } });
  workdir.shellResults.push({ code: 1, output: 'npm exploded' });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  const t = engine.getTicket(id);
  assert.equal(t.error, 'The setup command failed. Fix it in project settings, then Retry.');
  assert.match(t.errorDetail, /npm exploded/);
  assert.ok(!t.messages.some((m) => m.text.includes('npm exploded')));
  assert.equal(t.workdir, null);
  assert.equal(workdir.cleaned.length, 1);
  assert.equal(agents.runs.length, 0);
  await engine.retryTicket(id);
  await stageIs(id, 'review');
  assert.equal(workdir.prepared.length, 2);
  assert.equal(agents.runs.length, 1);
  await engine.stop();
});

test('workdir.prepare throwing gives failed with its message', async () => {
  let attempts = 0;
  const { engine, project, stageIs } = await setup({
    workdirOverrides: {
      prepare: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('over 2 GB, too big to copy');
        return { dir: '/work/ok', kind: 'copy', branch: null, base: null, baseSha: 'x', baselineFile: null };
      },
    },
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  assert.match(engine.getTicket(id).report.summary, /too big to copy/);
  await engine.retryTicket(id);
  await stageIs(id, 'review');
  await engine.stop();
});

test('a crash in one ticket settles it as failed and the engine keeps working', async () => {
  const boom = () => Promise.reject(new Error('kaboom'));
  const { engine, project, stageIs } = await setup({
    script: [boom, ok()],
    workdirOverrides: {},
  });
  const a = await engine.createTicket({ projectId: project.id, text: 'a' });
  await stageIs(a.id, 'failed');
  assert.match(engine.getTicket(a.id).errorDetail, /kaboom/);
  assert.ok(!engine.getTicket(a.id).error.includes('kaboom'));
  const b = await engine.createTicket({ projectId: project.id, text: 'b' });
  await stageIs(b.id, 'review');

  engine.onChange(() => { throw new Error('bad listener'); });
  const c = await engine.createTicket({ projectId: project.id, text: 'c' });
  await stageIs(c.id, 'review');
  await engine.stop();
});

test('a snapshot crash also settles as failed', async () => {
  const { engine, project, stageIs } = await setup({
    workdirOverrides: { snapshot: async () => { throw new Error('disk full'); } },
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  assert.match(engine.getTicket(id).errorDetail, /disk full/);
  await engine.stop();
});

test('retry starts a fresh session and resets verify retries', async () => {
  const { engine, project, agents, stageIs } = await setup({ script: [{ exitCode: 1, finalText: '', sessionId: 'bad', error: 'x' }, ok()] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  await engine.retryTicket(id);
  await stageIs(id, 'review');
  assert.equal(agents.commands[1].sessionId, null);
  assert.ok(agents.commands[1].prompt.includes('You are a coding agent'));
  await engine.stop();
});

test('projects: add is idempotent and exposes live facts; patches are validated and cannot change the path', async () => {
  const { engine, project } = await setup();
  assert.equal((await engine.addProject('/repo')).id, project.id);
  assert.equal(project.branch, 'main');
  assert.equal(project.hasGithubRemote, true);
  assert.equal(project.suggested.checkCommand, 'npm test');
  assert.equal(project.acceptMode, 'observe');
  const updated = await engine.updateProject(project.id, { autonomy: 'full', path: '/evil', id: 'x' });
  assert.equal(updated.autonomy, 'full');
  assert.equal(updated.path, '/repo');
  assert.equal(updated.id, project.id);
  await assert.rejects(async () => engine.updateProject(project.id, { autonomy: 'yolo' }), /careful/);
  await assert.rejects(async () => engine.updateProject('nope', {}), /no longer exists/);
  await engine.stop();
});

test('removeProject refuses open work, then removes the rest', async () => {
  const { engine, project, stageIs, workdir } = await setup();
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  await assert.rejects(engine.removeProject(project.id), /open request/);
  await engine.stopTicket(id);
  await engine.removeProject(project.id);
  assert.equal(engine.view().projects.length, 0);
  assert.equal(engine.view().tickets.length, 0);
  assert.equal(workdir.cleaned.length, 1);
  await engine.stop();
});

test('settings validate, and raising concurrency starts queued work', async () => {
  const { engine, project, agents, stageIs } = await setup({ settings: { concurrency: 1 }, script: ['hold', ok()] });
  await assert.rejects(engine.updateSettings({ concurrency: 0 }), /whole number/);
  await engine.createTicket({ projectId: project.id, text: 'a' });
  await waitFor(() => agents.holds.length === 1, 'a running');
  const b = await engine.createTicket({ projectId: project.id, text: 'b' });
  assert.equal(engine.getTicket(b.id).stage, 'queued');
  await engine.updateSettings({ concurrency: 2 });
  await stageIs(b.id, 'review');
  await engine.stop();
});

test('input is validated with friendly errors', async () => {
  const { engine, project } = await setup();
  await assert.rejects(engine.createTicket({ projectId: project.id, text: '  ' }), /Please type/);
  await assert.rejects(engine.createTicket({ projectId: 'nope', text: 'x' }), /no longer exists/);
  await assert.rejects(engine.createTicket({ projectId: project.id, text: 'x', agent: 'ghost' }), /not installed/);
  assert.throws(() => engine.getTicket('nope'), /no longer exists/);
  await assert.rejects(engine.addProject(''), /choose a folder/);
  await engine.stop();
});

test('no agent installed gives a message that says what to do', async () => {
  const { engine, project } = await setup({ list: [] });
  await assert.rejects(engine.createTicket({ projectId: project.id, text: 'x' }), /No coding agent was found/);
  await engine.stop();
});

test('view() shape, and sources start and stop with the engine', async () => {
  const { engine, box } = await setup();
  const view = engine.view();
  assert.deepEqual(Object.keys(view).sort(), ['agents', 'projects', 'settings', 'startupWarning', 'suggestions', 'tickets']);
  assert.equal(view.agents[0].id, 'fake');
  assert.equal(view.startupWarning, null);
  assert.equal(box.started, 1);
  await engine.stop();
  assert.equal(box.stopped, 1);
});

test('getDiff before any work folder is empty', async () => {
  const { engine, project, agents } = await setup({
    workdirOverrides: { prepare: () => new Promise(() => {}) },
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  assert.equal((await engine.getDiff(id)).stat.files, 0);
  assert.equal(agents.runs.length, 0);
  await engine.stopTicket(id);
});

test('buildCommand gets the project commands as allowed commands', async () => {
  const { engine, project, agents, stageIs } = await setup({ projectPatch: { checkCommand: 'npm test', prepareCommand: 'npm ci' } });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  assert.deepEqual(agents.commands[0].allowCommands, ['npm test', 'npm ci']);
  await engine.stop();
});

test('notes from prepare become system messages and stay out of the stored work folder', async () => {
  const { engine, project, stageIs } = await setup({
    workdirOverrides: { prepare: async () => ({ dir: '/work/n', kind: 'copy', notes: ['Skipped a big folder.'] }) },
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  const t = engine.getTicket(id);
  assert.ok(t.messages.some((m) => m.role === 'system' && m.text === 'Skipped a big folder.'));
  assert.equal(t.workdir.notes, undefined);
  await engine.stop();
});

test('a copy apply that failed says plainly where the backup is', async () => {
  const { engine, project, stageIs } = await setup({
    workdirOverrides: { applyToProject: async () => ({ ok: false, reason: 'failed', backupDir: '/b/1', files: ['a.txt'], message: 'Your folder could not be updated.' }) },
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  const t = await engine.mergeTicket(id);
  assert.equal(t.status, 'open');
  assert.equal(t.errorReason, 'failed');
  assert.equal(t.error, 'Your folder could not be updated. Your files as they were are saved in /b/1.');
  await engine.stop();
});

test('liveness: activity is exposed in the view, and a burst writes at most once per few seconds', async () => {
  const { engine, project, agents, store } = await setup({ script: ['hold'] });
  const realRun = agents.runAgent;
  let emit;
  agents.runAgent = (command, options) => { emit = options.onEvent; return realRun(command, options); };
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  const summary = () => engine.view().tickets.find((t) => t.id === id);
  assert.ok(summary().run.startedAt);
  assert.equal(summary().run.lastActivity, 'working');
  assert.ok(summary().run.lastActivityAt);
  const realUpdate = store.update;
  let writes = 0;
  store.update = (fn) => { writes += 1; return realUpdate(fn); };
  for (let i = 0; i < 200; i += 1) emit({ kind: 'text', text: `line ${i}\n${'y'.repeat(300)}` });
  assert.equal(writes, 0, 'no state writes during a burst');
  assert.equal(store.readLog(id).length, 201, 'the log itself is complete');
  store.update = realUpdate;
  await engine.stop();
});

test('liveness: the latest line is one line of at most 120 characters', async () => {
  const { oneLine } = await import('../src/engine/text.js');
  const line = oneLine(`a\nb ${'z'.repeat(300)}`);
  assert.ok(line.length <= 120 && !line.includes('\n'));
});

test('merged message is plain: no branch names, and the fact stays in the log', async () => {
  const { engine, project, stageIs } = await setup({
    workdirOverrides: { applyToProject: async () => ({ ok: true, summary: 'Merged superagent/x-1 into main.', branch: 'main' }) },
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  const t = await engine.mergeTicket(id);
  assert.equal(t.messages.at(-1).text, 'Merged into main.');
  assert.ok(engine.getTicket(id).logTail.some((e) => e.text.includes('superagent/x-1')));
  await engine.stop();
});

test('updateSettings returns at once while probing hangs, and custom is listed at the first change event', async () => {
  const { engine, agents } = await setup();
  let release;
  agents.detectAgents = () => new Promise((resolve) => { release = () => resolve(agents.list); });
  const seen = [];
  engine.onChange(() => seen.push(engine.view().agents.find((a) => a.id === 'custom')?.installed));
  const settings = await engine.updateSettings({ customCommand: 'my-agent' });
  assert.equal(settings.customCommand, 'my-agent');
  assert.equal(seen[0], true);
  assert.equal(typeof release, 'function', 'probing still runs in the background');
  await engine.updateSettings({ customCommand: '' });
  assert.equal(engine.view().agents.find((a) => a.id === 'custom').installed, false);
  release();
  await engine.stop();
});

test('createTicket does not wait on probing once agents are known', async () => {
  const { engine, project, agents, stageIs } = await setup();
  agents.detectAgents = () => new Promise(() => {});
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  await engine.stop();
});

test('a mandate never changes across a ticket\'s life', async () => {
  const { engine, project, stageIs } = await setup({ script: [ok('question', { question: 'q' }), ok()] });
  const { id, mandate } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'answer');
  await engine.sendMessage(id, 'y');
  await stageIs(id, 'review');
  assert.deepEqual(engine.getTicket(id).mandate, mandate);
  await engine.stop();
});

test('turning watching off, and removing a project, each remove the watch folder', async () => {
  const dropped = [];
  const { box, engine, project } = await setup({ projectPatch: { watchCheck: true } });
  box.dropWatch = async (id) => { dropped.push(id); };
  await engine.updateProject(project.id, { model: 'x' });
  assert.deepEqual(dropped, [], 'other edits leave it alone');
  await engine.updateProject(project.id, { watchCheck: false });
  assert.deepEqual(dropped, [project.id]);
  await engine.removeProject(project.id);
  assert.deepEqual(dropped, [project.id, project.id]);
  await engine.stop();
});

test('merge and pull request refuse a ticket with no changes, and the ticket stays open', async () => {
  const { engine, project, workdir, stageIs } = await setup({
    workdirOverrides: { diff: async () => ({ stat: { files: 0, additions: 0, deletions: 0 }, files: [], truncated: false }) },
    script: [ok()],
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  await assert.rejects(engine.mergeTicket(id), /nothing to deliver/);
  await assert.rejects(engine.createPr(id), /nothing to deliver/);
  assert.equal(engine.getTicket(id).status, 'open');
  assert.equal(workdir.applied.length, 0);
  await engine.stop();
});
