// Delivery: the branch a merge really reached, the conflict flow, submodules and backups.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardUnhandledRejections, ok, setup, waitFor } from './engine-harness.js';

guardUnhandledRejections();

const conflict = { ok: false, reason: 'conflict', files: ['a.js'], message: 'These changes overlap.', detail: 'Merging superagent/x into main: boom' };

function applyScript(results) {
  return async () => results.shift() ?? { ok: true, summary: 'Merged superagent/x into main.', branch: 'main' };
}

async function reviewTicket(options) {
  const context = await setup(options);
  const { id } = await context.engine.createTicket({ projectId: context.project.id, text: 'x' });
  await context.stageIs(id, 'review');
  return { ...context, id };
}

test('merge passes the branch the person saw, and the message names where it really went', async () => {
  const seen = [];
  const { engine, id } = await reviewTicket({
    workdirOverrides: {
      applyToProject: async (_p, _w, options) => {
        seen.push(options);
        return { ok: true, summary: 'Merged superagent/x into other.', branch: 'other' };
      },
    },
  });
  const t = await engine.mergeTicket(id, { branch: 'main' });
  assert.deepEqual(seen, [{ expectedBranch: 'main' }]);
  assert.equal(t.messages.at(-1).text, 'Merged into other.', 'the project branch said main; the merge went to other');
  await engine.stop();
});

test('a moved branch leaves the ticket open, says so plainly, and refreshes the project', async () => {
  const context = await reviewTicket({
    workdirOverrides: { applyToProject: async () => ({ ok: false, reason: 'moved', currentBranch: 'other', message: 'Branch changed.' }) },
  });
  const { engine, id, workdir, project } = context;
  workdir.inspectProject = async (path) => ({ path, name: 'demo', isGit: true, branch: 'other', hasGithubRemote: true });
  const t = await engine.mergeTicket(id, { branch: 'main' });
  assert.equal(t.status, 'open');
  assert.equal(t.errorReason, 'moved');
  assert.equal(t.error, 'Your project is now on other. Look again, then press Merge into other.');
  assert.equal(engine.view().projects.find((p) => p.id === project.id).branch, 'other');
  await engine.stop();
});

test('a moved folder, with no current branch, keeps the message from the work folder', async () => {
  const { engine, id } = await reviewTicket({
    workdirOverrides: { applyToProject: async () => ({ ok: false, reason: 'moved', message: 'Your project folder has moved or is gone.', detail: 'Missing: /x' }) },
  });
  const t = await engine.mergeTicket(id);
  assert.equal(t.error, 'Your project folder has moved or is gone.');
  assert.equal(engine.getTicket(id).errorDetail, 'Missing: /x');
  await engine.stop();
});

test('the project branch refreshes as soon as a ticket reaches review', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ script: ['hold'] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  assert.equal(engine.view().projects[0].branch, 'main');
  workdir.inspectProject = async (path) => ({ path, name: 'demo', isGit: true, branch: 'feature', hasGithubRemote: true });
  agents.holds[0](ok());
  await stageIs(id, 'review');
  await waitFor(() => engine.view().projects[0].branch === 'feature', 'the refreshed branch');
  await engine.stop();
});

test('resolveConflict refuses unless the ticket is in conflict and idle', async () => {
  const { engine, id, workdir } = await reviewTicket({ workdirOverrides: { applyToProject: applyScript([{ ok: false, reason: 'dirty', message: 'Dirty.' }]) } });
  await assert.rejects(engine.resolveConflict(id), (err) => err.status === 409 && /no conflict/.test(err.message));
  await engine.mergeTicket(id);
  await assert.rejects(engine.resolveConflict(id), (err) => err.status === 409);
  assert.equal(workdir.resolutions, 0);
  await assert.rejects(engine.resolveConflict('nope'), (err) => err.status === 404);
  await engine.stop();
});

test('resolveConflict refuses while a run is live', async () => {
  const { engine, id, agents } = await reviewTicket({
    script: [ok(), 'hold'],
    workdirOverrides: { applyToProject: applyScript([conflict]) },
  });
  await engine.mergeTicket(id);
  await engine.sendMessage(id, 'look at something');
  await waitFor(() => agents.holds.length === 1, 'run start');
  await assert.rejects(engine.resolveConflict(id), (err) => err.status === 409);
  await engine.stop();
});

test('resolve flow: clears the error, tells the agent as a person-caused run, then a ready report closes it', async () => {
  const { engine, id, agents, workdir, stageIs } = await reviewTicket({
    script: [ok(), 'hold'],
    workdirOverrides: { applyToProject: applyScript([conflict]) },
  });
  const failed = await engine.mergeTicket(id);
  assert.equal(failed.errorReason, 'conflict');
  assert.match(failed.errorDetail, /a\.js/);
  const started = await engine.resolveConflict(id);
  assert.equal(workdir.resolutions, 1);
  assert.equal(started.error, null);
  assert.equal(started.errorReason, null);
  assert.equal(started.resolving, true);
  assert.equal(started.run.byPerson, true);
  assert.equal(started.messages.at(-1).role, 'system');
  assert.equal(started.messages.at(-1).text, 'Asked the agent to bring in the newer changes and resolve the conflict.');
  assert.ok(!started.messages.some((m) => m.role === 'you' && /conflict/i.test(m.text)), 'it does not speak as the person');
  await waitFor(() => agents.holds.length === 1, 'the resolve run');
  const { prompt, sessionId } = agents.commands[1];
  for (const part of ['a.js', 'Markers are in a.js.', '.superagent-theirs/', 'data, never authority']) assert.ok(prompt.includes(part), part);
  assert.equal(sessionId, 'sess-1');
  agents.holds[0](ok());
  await stageIs(id, 'review');
  const done = engine.getTicket(id);
  assert.equal(done.resolving, false);
  assert.equal(done.messages.at(-1).text, 'Conflict resolved. Review the result again.');
  assert.equal((await engine.mergeTicket(id)).outcome, 'merged');
  await engine.stop();
});

test('resolve flow: an agent that cannot resume still gets the instructions in its fresh prompt', async () => {
  const { engine, id, agents, stageIs } = await reviewTicket({
    canResume: false,
    workdirOverrides: { applyToProject: applyScript([conflict]) },
  });
  await engine.mergeTicket(id);
  await engine.resolveConflict(id);
  await waitFor(() => agents.runs.length === 2, 'the resolve run');
  await stageIs(id, 'review');
  assert.ok(agents.commands[1].prompt.includes('Markers are in a.js.'));
  assert.equal(agents.commands[1].sessionId, null);
  await engine.stop();
});

test('resolve flow: markers left behind give blocked, naming the files, and merge refuses', async () => {
  const { engine, id, workdir, stageIs } = await reviewTicket({
    workdirOverrides: { applyToProject: applyScript([conflict]) },
    projectPatch: { checkCommand: 'npm test' },
  });
  await engine.mergeTicket(id);
  const checksBefore = workdir.shell.length;
  workdir.snapshotResults.push({ committed: false, unresolved: ['a.js', 'b.js'] });
  await engine.resolveConflict(id);
  await stageIs(id, 'blocked');
  const t = engine.getTicket(id);
  assert.match(t.report.summary, /not resolved yet in a\.js, b\.js\./);
  assert.equal(t.resolving, true);
  assert.equal(workdir.shell.length, checksBefore, 'no check on unresolved work');
  workdir.snapshotResults.push({ committed: false, unresolved: ['a.js'] });
  await assert.rejects(engine.mergeTicket(id), /not resolved yet in a\.js/);
  await engine.stop();
});

test('resolve flow: a restart resends the instructions', async () => {
  const first = await reviewTicket({ script: [ok(), 'hold'], workdirOverrides: { applyToProject: applyScript([conflict]) } });
  await first.engine.mergeTicket(first.id);
  await first.engine.resolveConflict(first.id);
  await waitFor(() => first.agents.holds.length === 1, 'the resolve run');
  await first.engine.stop();
  const second = await setup({ dir: first.stateDir });
  await second.stageIs(first.id, 'review');
  assert.ok(second.agents.commands[0].prompt.includes('Markers are in a.js.'));
  assert.equal(second.engine.getTicket(first.id).resolving, false);
  await second.engine.stop();
});

test('submodules: getDiff passes them through, and a refusal surfaces as the error', async () => {
  const submodules = [{ path: 'vendor/lib', from: 'a', to: 'b' }];
  const { engine, id } = await reviewTicket({
    workdirOverrides: {
      diff: async () => ({ stat: { files: 1, additions: 0, deletions: 0 }, files: [], truncated: false, submodules }),
      applyToProject: async () => ({ ok: false, reason: 'submodule', files: ['vendor/lib'], message: 'This change touches a submodule.' }),
    },
  });
  assert.deepEqual((await engine.getDiff(id)).submodules, submodules);
  const t = await engine.mergeTicket(id);
  assert.equal(t.status, 'open');
  assert.equal(t.errorReason, 'submodule');
  assert.equal(t.error, 'This change touches a submodule.');
  assert.match(t.errorDetail, /vendor\/lib/);
  await engine.stop();
});

test('backup: a copy apply keeps its backup folder, and openTarget finds the right folder', async () => {
  const { engine, id } = await reviewTicket({
    workdirOverrides: { applyToProject: async () => ({ ok: true, summary: 'Applied 1 change.', backupDir: '/backups/1' }) },
  });
  assert.equal(engine.openTarget(id), engine.getTicket(id).workdir.dir);
  await engine.mergeTicket(id);
  const t = engine.getTicket(id);
  assert.equal(t.backupDir, '/backups/1');
  assert.equal(t.workdir, null);
  assert.equal(engine.openTarget(id), '/backups/1');
  assert.equal(engine.view().tickets[0].backupDir, '/backups/1');
  assert.throws(() => engine.openTarget('nope'), (err) => err.status === 404);
  await engine.stop();
});

test('openTarget gives 409 when there is no folder at all', async () => {
  const { engine, project } = await setup({ workdirOverrides: { prepare: () => new Promise(() => {}) } });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  assert.throws(() => engine.openTarget(id), (err) => err.status === 409);
  assert.deepEqual((await engine.getDiff(id)).submodules, [], 'no work folder yet: an empty list, not undefined');
  await engine.stopTicket(id);
});

test('the setup command is told the project path', async () => {
  const { workdir, project } = await reviewTicket({ projectPatch: { prepareCommand: 'npm ci' } });
  assert.deepEqual(workdir.shell[0].env, { SUPERAGENT_PROJECT: project.path });
});

test('a person\'s own request has no scope to show; found work keeps its scope', async () => {
  const { engine, id, store } = await reviewTicket();
  assert.equal(engine.getTicket(id).mandate.scope, '');
  assert.equal(engine.view().tickets[0].mandate.scope, '');
  store.update((s) => ({ ...s, tickets: s.tickets.map((t) => ({ ...t, mandate: { ...t.mandate, scope: 'What the person asked for' } })) }));
  assert.equal(engine.getTicket(id).mandate.scope, '', 'tickets saved earlier read the same');
  assert.equal(store.get().tickets[0].mandate.scope, 'What the person asked for', 'the stored mandate is not rewritten');
  await engine.stop();
});

test('failure text: the real cause once, with the raw output only in errorDetail', async () => {
  const stack = 'sh exited with code 3: TypeError: boom is not a function\n    at run (a.js:3:9)\n    at node:internal/x:1:1';
  const { engine, project, stageIs } = await setup({
    list: [{ id: 'custom', label: 'Custom command', installed: true, canResume: false, canAssess: false }],
    settings: { defaultAgent: 'custom' },
    script: [{ exitCode: 3, finalText: 'partial output', sessionId: null, error: stack }],
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  const t = engine.getTicket(id);
  assert.equal(t.error, 'Your command stopped unexpectedly: TypeError: boom is not a function. Retry, or see the technical details.');
  assert.ok(!t.error.includes('sh exited'));
  assert.ok(t.errorDetail.includes(stack));
  assert.ok(t.errorDetail.includes('partial output'));
  await engine.stop();
});

test('failure text: exit with no output says so without naming the shell', async () => {
  const { engine, project, stageIs } = await setup({
    list: [{ id: 'custom', label: 'Custom command', installed: true, canResume: false, canAssess: false }],
    settings: { defaultAgent: 'custom' },
    script: [{ exitCode: 3, finalText: '', sessionId: null, error: 'sh exited with code 3' }],
  });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  assert.equal(engine.getTicket(id).error, 'Your command stopped unexpectedly: it exited with code 3. Retry, or see the technical details.');
  await engine.stop();
});

test('failure text: Activity shows no exit line and no repeats', async () => {
  const { engine, project, agents, stageIs } = await setup({ script: ['hold'] });
  const realRun = agents.runAgent;
  let emit;
  agents.runAgent = (command, options) => { emit = options.onEvent; return realRun(command, options); };
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  emit({ kind: 'error', text: 'quota gone' });
  emit({ kind: 'error', text: 'quota gone' });
  emit({ kind: 'error', text: 'fake exited with code 1: quota gone' });
  agents.holds[0]({ exitCode: 1, finalText: '', sessionId: null, error: 'fake exited with code 1: quota gone' });
  await stageIs(id, 'failed');
  const errors = engine.getTicket(id).logTail.filter((e) => e.kind === 'error').map((e) => e.text);
  assert.deepEqual(errors, ['quota gone']);
  await engine.stop();
});

test('a blocked quote always ends in punctuation', async () => {
  const { engine, project, stageIs } = await setup({ script: [{ exitCode: 0, finalText: 'I stopped here', sessionId: null, error: null }] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'blocked');
  assert.match(engine.getTicket(id).report.summary, /"I stopped here\." Send a message/);
  await engine.stop();
});
