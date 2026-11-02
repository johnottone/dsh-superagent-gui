import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accept, guardUnhandledRejections, ignore, setup, trigger } from './engine-harness.js';

guardUnhandledRejections();

test('observe: an accepted trigger becomes an open suggestion, and a person starts it', async () => {
  const { engine, project, box, agents, stageIs } = await setup({ assess: [accept()] });
  await box.onTrigger(trigger(project));
  assert.equal(agents.assessCalls[0].cwd, '/repo');
  assert.equal(agents.assessCalls[0].command.options.mode, 'assess');
  const [suggestion] = engine.view().suggestions;
  assert.equal(suggestion.title, 'Fix the thing');
  assert.equal(suggestion.decision, 'accept');
  assert.equal(engine.view().tickets.length, 0);
  const ticket = await engine.startSuggestion(suggestion.id);
  assert.equal(ticket.mandate.strength, 'inferred');
  assert.equal(ticket.mandate.source, 'comment');
  assert.deepEqual(ticket.mandate.matchedRules, ['r1']);
  await stageIs(ticket.id, 'review');
  assert.equal(engine.view().suggestions.length, 0);
  assert.equal(agents.commands[0].prompt.includes('narrower authority'), true);
  await assert.rejects(engine.startSuggestion(suggestion.id), /already handled/);
  await engine.stop();
});

test('observe: dismiss hides a suggestion', async () => {
  const { engine, project, box } = await setup({ assess: [accept()] });
  await box.onTrigger(trigger(project));
  await engine.dismissSuggestion(engine.view().suggestions[0].id);
  assert.equal(engine.view().suggestions.length, 0);
  await engine.stop();
});

test('act: an accepted trigger starts a ticket directly', async () => {
  const { engine, project, box, stageIs, store } = await setup({ assess: [accept()], projectPatch: { acceptMode: 'act' } });
  await box.onTrigger(trigger(project));
  assert.equal(engine.view().suggestions.length, 0);
  const [summary] = engine.view().tickets;
  assert.equal(summary.title, 'Fix the thing');
  await stageIs(summary.id, 'review');
  const [recorded] = store.get().suggestions;
  assert.equal(recorded.status, 'started');
  assert.equal(recorded.ticketId, summary.id);
  await engine.stop();
});

test('dedupe by trigger key, also across restarts', async () => {
  const first = await setup({ assess: [accept(), accept()] });
  await first.box.onTrigger(trigger(first.project));
  await first.box.onTrigger(trigger(first.project));
  await Promise.all([first.box.onTrigger(trigger(first.project, 'k2')), first.box.onTrigger(trigger(first.project, 'k2'))]);
  assert.equal(first.agents.assessCalls.length, 2);
  await first.engine.stop();

  const second = await setup({ dir: first.stateDir });
  await second.box.onTrigger(trigger(first.project));
  await second.box.onTrigger(trigger(first.project, 'k2'));
  assert.equal(second.agents.assessCalls.length, 0);
  assert.equal(second.store.get().suggestions.length, 2);
  await second.engine.stop();
});

test('the same key on another project is new work', async () => {
  const { engine, box, agents, store, project, workdir } = await setup({ assess: [accept(), accept()] });
  workdir.inspectProject = async (path) => ({ path, name: 'other', isGit: true });
  const other = await engine.addProject('/other');
  assert.notEqual(other.id, project.id);
  await box.onTrigger(trigger(project));
  await box.onTrigger(trigger(other));
  assert.equal(agents.assessCalls.length, 2);
  assert.equal(store.get().suggestions.length, 2);
  await engine.stop();
});

test('assessment ignore is recorded and hidden, and does not assess again', async () => {
  const { engine, project, box, agents, store } = await setup({ assess: [ignore()], projectPatch: { acceptMode: 'act' } });
  await box.onTrigger(trigger(project));
  assert.equal(engine.view().suggestions.length, 0);
  assert.equal(engine.view().tickets.length, 0);
  assert.equal(store.get().suggestions[0].decision, 'ignore');
  await box.onTrigger(trigger(project));
  assert.equal(agents.assessCalls.length, 1);
  await engine.stop();
});

test('assessment unavailable never auto-starts, even in act mode, and shows the reason', async () => {
  for (const options of [
    { canAssess: false },
    { assess: [{ exitCode: 1, finalText: '', error: 'crashed' }] },
    { assess: [{ exitCode: 0, finalText: 'no block here' }] },
    { assess: [() => Promise.reject(new Error('spawn failed'))] },
  ]) {
    const { engine, project, box } = await setup({ ...options, projectPatch: { acceptMode: 'act' } });
    await box.onTrigger(trigger(project));
    const view = engine.view();
    assert.equal(view.tickets.length, 0);
    assert.equal(view.suggestions[0].decision, 'unavailable');
    assert.ok(view.suggestions[0].reason.length > 0);
    await engine.stop();
  }
});

test('observe: an unavailable assessment is still offered, and a person can start it', async () => {
  const { engine, project, box, agents, stageIs } = await setup({ canAssess: false });
  await box.onTrigger(trigger(project));
  assert.equal(agents.assessCalls.length, 0);
  const ticket = await engine.startSuggestion(engine.view().suggestions[0].id);
  await stageIs(ticket.id, 'review');
  await engine.stop();
});

test('malformed triggers and triggers for a removed project are ignored without throwing', async () => {
  const { engine, box, store } = await setup();
  await box.onTrigger({ nonsense: true });
  await box.onTrigger({ projectId: 'gone', key: 'k', source: 'check', title: 't' });
  assert.equal(store.get().suggestions.length, 0);
  await engine.stop();
});

