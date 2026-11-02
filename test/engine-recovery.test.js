import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { guardUnhandledRejections, ok, setup, waitFor } from './engine-harness.js';

guardUnhandledRejections();

test('restart recovery: an interrupted run is queued with a note and reruns', async () => {
  const first = await setup({ script: ['hold'] });
  const { id } = await first.engine.createTicket({ projectId: first.project.id, text: 'x' });
  await waitFor(() => first.agents.holds.length === 1, 'run start');
  await first.engine.stop();
  assert.equal(first.engine.getTicket(id).run.state, 'running', 'stop keeps the run for recovery');

  const second = await setup({ dir: first.stateDir });
  await second.stageIs(id, 'review');
  const t = second.engine.getTicket(id);
  assert.ok(t.messages.some((m) => m.role === 'system' && m.text.includes('restarted')));
  assert.equal(second.workdir.prepared.length, 0, 'keeps the work folder');
  assert.equal(second.agents.runs.length, 1);
  await second.engine.stop();
});

test('restart recovery: a message being delivered is sent again; a half-done setup is redone', async () => {
  const first = await setup({ script: [ok('question', { question: 'q' }), 'hold'] });
  const { id } = await first.engine.createTicket({ projectId: first.project.id, text: 'x' });
  await first.stageIs(id, 'answer');
  await first.engine.sendMessage(id, 'the answer');
  await waitFor(() => first.agents.holds.length === 1, 'second run');
  await first.engine.stop();
  const second = await setup({ dir: first.stateDir });
  await second.stageIs(id, 'review');
  assert.ok(second.agents.commands[0].prompt.includes('the answer'));
  assert.equal(second.agents.commands[0].sessionId, 'sess-1');
  await second.engine.stop();

  const third = await setup({ dir: mkdtempSync(join(tmpdir(), 'engine-test-')) });
  await third.engine.stop();
  third.store.update((s) => ({
    ...s,
    tickets: [{
      ...engineTicketFixture(third.project.id),
      run: { state: 'preparing', byPerson: false, startedAt: 'a', deliver: [] },
      workdir: { dir: '/work/half', kind: 'worktree' },
    }],
  }));
  const fourth = await setup({ dir: third.stateDir });
  await fourth.stageIs('half', 'review');
  assert.deepEqual(fourth.workdir.cleaned, ['/work/half']);
  assert.deepEqual(fourth.workdir.prepared, ['half']);
  await fourth.engine.stop();
});

function engineTicketFixture(projectId) {
  return {
    id: 'half', projectId, shortName: 'half', title: 'h', request: 'h', createdAt: 'a', updatedAt: 'a',
    mandate: { strength: 'explicit', source: 'request', scope: 's', matchedRules: [] },
    agent: 'fake', model: '', status: 'open', outcome: null, workdir: null, sessionId: null, run: null,
    report: null, verify: null, verifyRetries: 0, messages: [], pending: [], prUrl: null, error: null,
  };
}


test('the process is recorded while it lives, and cleared after it exits', async () => {
  const { engine, project, agents, stageIs } = await setup({ script: ['hold'] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  assert.deepEqual(engine.getTicket(id).run.proc, { pid: 1000, token: 'token-1000' });
  agents.holds[0](ok());
  await stageIs(id, 'review');
  assert.equal(engine.getTicket(id).run, null);
  await engine.stop();
});

test('orphan: the stored process is killed before anything runs again, and the thread says so', async () => {
  const first = await setup({ script: ['hold'] });
  const { id } = await first.engine.createTicket({ projectId: first.project.id, text: 'x' });
  await waitFor(() => first.agents.holds.length === 1, 'run start');
  const { proc } = first.engine.getTicket(id).run;
  // A hard kill: nothing else happens to the first engine, its state stays as it was on disk.
  const second = await setup({ dir: first.stateDir });
  await second.stageIs(id, 'review');
  assert.deepEqual(second.agents.stale, [proc]);
  assert.deepEqual(second.agents.order, ['kill', 'run']);
  assert.ok(second.engine.getTicket(id).messages.some((m) => m.role === 'system' && /still running, so it was stopped/.test(m.text)));
  assert.equal(second.engine.getTicket(id).run, null);
  first.agents.holds[0](ok());
  await second.engine.stop();
});

test('orphan: a process already gone adds no note', async () => {
  const first = await setup({ script: ['hold'] });
  const { id } = await first.engine.createTicket({ projectId: first.project.id, text: 'x' });
  await waitFor(() => first.agents.holds.length === 1, 'run start');
  const second = await setup({ dir: first.stateDir, killStale: () => ({ killed: false }) });
  await second.stageIs(id, 'review');
  assert.ok(!second.engine.getTicket(id).messages.some((m) => /still running/.test(m.text)));
  first.agents.holds[0](ok());
  await second.engine.stop();
});

test('orphan: if it cannot be killed, the ticket fails instead of a second agent starting', async () => {
  const first = await setup({ script: ['hold'] });
  const { id } = await first.engine.createTicket({ projectId: first.project.id, text: 'x' });
  await waitFor(() => first.agents.holds.length === 1, 'run start');
  const second = await setup({ dir: first.stateDir, killStale: () => { throw new Error('EPERM'); } });
  await second.stageIs(id, 'failed');
  assert.equal(second.agents.runs.length, 0);
  assert.match(second.engine.getTicket(id).error, /could not be stopped/);
  assert.match(second.engine.getTicket(id).errorDetail, /EPERM/);
  first.agents.holds[0](ok());
  await second.engine.stop();
});

test('orphan: a ticket that was stopping when the server died is killed and stays ended', async () => {
  const first = await setup({ script: ['hold'] });
  const { id } = await first.engine.createTicket({ projectId: first.project.id, text: 'x' });
  await waitFor(() => first.agents.holds.length === 1, 'run start');
  first.store.update((s) => ({ ...s, tickets: s.tickets.map((t) => (t.id === id ? { ...t, status: 'ended', outcome: 'stopped', run: { ...t.run, state: 'stopping' } } : t)) }));
  const second = await setup({ dir: first.stateDir });
  assert.equal(second.agents.stale.length, 1);
  const t = second.engine.getTicket(id);
  assert.equal(t.stage, 'ended');
  assert.equal(t.run, null);
  assert.equal(second.agents.runs.length, 0);
  first.agents.holds[0](ok());
  await second.engine.stop();
});

test('merge, pull request and discard refuse while a stopped process is still shutting down', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ script: [ok(), 'hold'] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  await engine.sendMessage(id, 'more');
  await waitFor(() => agents.holds.length === 1, 'second run');
  for (const action of [engine.mergeTicket, engine.createPr, engine.discardTicket]) {
    await assert.rejects(action(id), /still working/);
  }
  assert.equal(workdir.applied.length, 0);
  await engine.stop();
});

test('stop keeps the process recorded until it has gone, then clears the run', async () => {
  const { engine, project, agents } = await setup({ script: ['hold'] });
  const realRun = agents.runAgent;
  let dying;
  agents.runAgent = (command, options) => {
    realRun(command, { ...options, signal: new AbortController().signal });
    return new Promise((resolve) => { dying = () => resolve({ exitCode: null, finalText: '', error: 'stopped' }); });
  };
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  const stopped = await engine.stopTicket(id);
  assert.equal(stopped.stage, 'ended');
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.run.state, 'stopping');
  assert.ok(stopped.run.proc, 'still recorded for a hard kill in this window');
  await assert.rejects(engine.discardTicket(id), /still working/);
  dying();
  await waitFor(() => engine.getTicket(id).run === null, 'run cleared');
  assert.equal((await engine.discardTicket(id)).outcome, 'discarded');
  await engine.stop();
});
