import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainAgentFailure } from '../src/engine/text.js';
import { STAGE_LABELS, stageOf } from '../src/engine.js';
import { guardUnhandledRejections, ok, setup, waitFor } from './engine-harness.js';

guardUnhandledRejections();

test('stageOf: every row, in priority order', () => {
  const run = { state: 'running' };
  const queued = { state: 'queued' };
  const q = { status: 'question' };
  const rows = [
    [{ status: 'ended', report: q, run, pending: ['x'] }, 'ended'],
    [{ status: 'open', report: q, run, pending: [] }, 'answer'],
    [{ status: 'open', report: q, run: null, pending: [] }, 'answer'],
    [{ status: 'open', report: { status: 'ready' }, run: null, pending: ['x'] }, 'review'],
    [{ status: 'open', report: { status: 'blocked' }, run: null, pending: [] }, 'blocked'],
    [{ status: 'open', report: { status: 'failed' }, run: null, pending: [] }, 'failed'],
    [{ status: 'open', report: null, run: queued, pending: [] }, 'queued'],
    [{ status: 'open', report: null, run: null, pending: ['x'] }, 'queued'],
    [{ status: 'open', report: q, run: null, pending: ['x'] }, 'queued'],
    [{ status: 'open', report: { status: 'blocked' }, run: null, pending: ['x'] }, 'queued'],
    [{ status: 'open', report: { status: 'failed' }, run: null, pending: ['x'] }, 'queued'],
    [{ status: 'open', report: { status: 'ready' }, run: queued, pending: [] }, 'queued'],
    [{ status: 'open', report: null, run, pending: [] }, 'working'],
    [{ status: 'open', report: null, run: { state: 'preparing' }, pending: [] }, 'working'],
    [{ status: 'open', report: null, run: { state: 'verifying' }, pending: ['x'] }, 'working'],
    [{ status: 'open', report: { status: 'blocked' }, run, pending: [] }, 'working'],
    [{ status: 'open', report: null, run: null, pending: [] }, 'idle'],
  ];
  for (const [ticket, stage] of rows) assert.equal(stageOf(ticket), stage, JSON.stringify(ticket));
  assert.deepEqual(
    [STAGE_LABELS.answer, STAGE_LABELS.review, STAGE_LABELS.blocked, STAGE_LABELS.failed, STAGE_LABELS.queued, STAGE_LABELS.working, STAGE_LABELS.idle, STAGE_LABELS.ended],
    ['Needs your answer', 'Ready for review', 'Blocked', 'Failed', 'Queued', 'Working', 'Waiting', 'Done'],
  );
});

test('full lifecycle: request, work, snapshot, check, review, merge', async () => {
  const { engine, project, workdir, agents, stageIs } = await setup({ projectPatch: { checkCommand: 'npm test', prepareCommand: 'npm i' } });
  let changes = 0;
  engine.onChange(() => { changes += 1; });
  const created = await engine.createTicket({ projectId: project.id, text: 'Fix the date\nmore detail' });
  assert.equal(created.title, 'Fix the date');
  assert.equal(created.mandate.strength, 'explicit');
  assert.equal(created.agent, 'fake');
  await stageIs(created.id, 'review');
  const ticket = engine.getTicket(created.id);
  assert.equal(ticket.report.summary, 'ready summary');
  assert.equal(ticket.verify.status, 'passed');
  assert.equal(ticket.sessionId, 'sess-1');
  assert.equal(ticket.stageLabel, 'Ready for review');
  assert.equal(ticket.logTail.some((e) => e.text === 'working'), true);
  assert.deepEqual(workdir.shell.map((s) => s.command), ['npm i', 'npm test']);
  assert.deepEqual(workdir.baselines, [ticket.workdir.dir], 'setup output is excluded from snapshots');
  assert.equal(workdir.shell[0].cwd, ticket.workdir.dir);
  assert.equal(agents.runs[0].cwd, ticket.workdir.dir);
  assert.equal(workdir.snapshots.length, 1);
  assert.match(ticket.workdir.branch, /^superagent\/fix-the-date-/);
  assert.equal((await engine.getDiff(created.id)).stat.files, 1);
  const summary = engine.view().tickets[0];
  assert.equal(summary.stage, 'review');
  assert.equal(summary.messages, undefined);
  const merged = await engine.mergeTicket(created.id);
  assert.equal(merged.status, 'ended');
  assert.equal(merged.outcome, 'merged');
  assert.equal(merged.workdir, null);
  assert.equal(workdir.cleaned.length, 1);
  assert.ok(changes > 0);
  await assert.rejects(engine.sendMessage(created.id, 'more'), /already merged/);
  await engine.stop();
});

test('no check command gives verify skipped', async () => {
  const { engine, project, stageIs } = await setup();
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  assert.equal(engine.getTicket(id).verify.status, 'skipped');
  await engine.stop();
});

test('missing report block gives blocked, with the last text kept', async () => {
  const { engine, project, stageIs } = await setup({ script: [{ exitCode: 0, finalText: 'I gave up here', sessionId: null, error: null }] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'blocked');
  const t = engine.getTicket(id);
  assert.match(t.report.summary, /^The agent stopped without saying whether it finished\./);
  assert.match(t.report.summary, /I gave up here/);
  assert.match(t.report.summary, /Retry\.$/);
  assert.equal(t.errorDetail, 'I gave up here');
  await engine.stop();
});

test('non-zero exit gives failed with the error, and no snapshot', async () => {
  const { engine, project, workdir, stageIs } = await setup({ script: [{ exitCode: 3, finalText: ok().finalText, sessionId: null, error: 'rate limited' }] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'failed');
  const t = engine.getTicket(id);
  assert.equal(t.error, 'Fake hit a usage limit. Wait a while, then Retry.');
  assert.equal(t.report.summary, t.error);
  assert.match(t.errorDetail, /^rate limited/);
  assert.equal(workdir.snapshots.length, 0);
  await engine.stop();
});

test('dropped report ends the ticket', async () => {
  const { engine, project, stageIs } = await setup({ script: [ok('dropped')] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'ended');
  assert.equal(engine.getTicket(id).outcome, 'dropped');
  await engine.stop();
});

test('check failure triggers exactly one retry, then settles ready with verify failed shown', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ projectPatch: { checkCommand: 'npm test' } });
  workdir.shellResults.push({ code: 1, output: 'first failure' }, { code: 1, output: 'second failure' });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  const t = engine.getTicket(id);
  assert.equal(agents.runs.length, 2);
  assert.ok(agents.commands[1].prompt.includes('first failure'));
  assert.equal(agents.commands[1].sessionId, 'sess-1');
  assert.equal(t.verifyRetries, 1);
  assert.equal(t.report.status, 'ready');
  assert.equal(t.verify.status, 'failed');
  assert.equal(t.verify.output, 'second failure');
  assert.equal(workdir.snapshots.length, 2);
  await engine.stop();
});

test('a check failure on an agent question does not retry', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ script: [ok('question', { question: 'Which?' })], projectPatch: { checkCommand: 'npm test' } });
  workdir.shellResults.push({ code: 1, output: 'bad' });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'answer');
  assert.equal(agents.runs.length, 1);
  assert.equal(engine.getTicket(id).verify.status, 'failed');
  await engine.stop();
});

test('question, then sendMessage resumes with the sessionId', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ script: [ok('question', { question: 'Which format?', options: ['ISO', 'US'] }), ok()] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'answer');
  assert.deepEqual(engine.getTicket(id).report.options, ['ISO', 'US']);
  await engine.sendMessage(id, 'ISO please');
  await stageIs(id, 'review');
  assert.equal(agents.commands[1].sessionId, 'sess-1');
  assert.ok(agents.commands[1].prompt.includes('ISO please'));
  assert.ok(!agents.commands[1].prompt.includes('You are a coding agent'));
  assert.equal(workdir.prepared.length, 1);
  assert.deepEqual(engine.getTicket(id).messages.map((m) => m.role), ['you', 'agent', 'you', 'agent']);
  await engine.stop();
});

test('an agent without resume gets a fresh prompt holding the conversation', async () => {
  const { engine, project, agents, stageIs } = await setup({ canResume: false, script: [ok('question', { question: 'Which format?' }), ok()] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'Fix the date' });
  await stageIs(id, 'answer');
  assert.equal(engine.getTicket(id).sessionId, null);
  await engine.sendMessage(id, 'ISO please');
  await stageIs(id, 'review');
  const { prompt, sessionId } = agents.commands[1];
  assert.equal(sessionId, null);
  for (const part of ['Fix the date', 'Which format?', 'ISO please', 'You are a coding agent']) assert.ok(prompt.includes(part), part);
  await engine.stop();
});

test('a message while running queues in pending and is delivered after the run settles', async () => {
  const { engine, project, agents, stageIs } = await setup({ script: ['hold', ok()] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  const during = await engine.sendMessage(id, 'also do y');
  assert.deepEqual(during.pending, ['also do y']);
  assert.equal(during.stage, 'working');
  assert.equal(agents.runs.length, 1);
  agents.holds[0](ok());
  await waitFor(() => agents.runs.length === 2, 'second run');
  await stageIs(id, 'review');
  assert.ok(agents.commands[1].prompt.includes('also do y'));
  assert.equal(engine.getTicket(id).pending.length, 0);
  assert.equal(engine.getTicket(id).run, null);
  await engine.stop();
});

test('stop aborts the process and ends with outcome stopped; a message reopens it', async () => {
  const { engine, project, agents, stageIs } = await setup({ script: ['hold', ok()] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  const stopped = await engine.stopTicket(id);
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.stage, 'ended');
  await new Promise((r) => setTimeout(r, 10));
  const after = engine.getTicket(id);
  assert.equal(after.run, null);
  assert.equal(after.report, null);
  await engine.sendMessage(id, 'go on');
  await stageIs(id, 'review');
  assert.equal(engine.getTicket(id).status, 'open');
  assert.equal(engine.getTicket(id).outcome, null);
  await engine.stop();
});

test('concurrency cap holds, and a person\'s message gets exactly one extra slot', async () => {
  const { engine, project, agents, stageIs } = await setup({
    settings: { concurrency: 1 },
    script: [ok('question', { question: 'q' }), ok('question', { question: 'q' }), 'hold', 'hold', 'hold', ok(), ok()],
  });
  const a = await engine.createTicket({ projectId: project.id, text: 'a' });
  await stageIs(a.id, 'answer');
  const b = await engine.createTicket({ projectId: project.id, text: 'b' });
  await stageIs(b.id, 'answer');
  const c = await engine.createTicket({ projectId: project.id, text: 'c' });
  await waitFor(() => agents.holds.length === 1, 'c running');
  const d = await engine.createTicket({ projectId: project.id, text: 'd' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.getTicket(d.id).stage, 'queued');
  assert.equal(agents.holds.length, 1);

  await engine.sendMessage(a.id, 'answer a');
  await waitFor(() => agents.holds.length === 2, 'person slot');
  await engine.sendMessage(b.id, 'answer b');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(agents.holds.length, 2, 'only one slot beyond the limit');
  assert.equal(engine.getTicket(b.id).stage, 'queued');
  assert.equal(engine.getTicket(b.id).run.byPerson, true);

  agents.holds[0](ok());
  await waitFor(() => agents.holds.length === 3, 'b takes the freed person slot');
  assert.equal(engine.getTicket(d.id).stage, 'queued');
  agents.holds[1](ok());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.getTicket(d.id).stage, 'queued');
  agents.holds[2](ok());
  await stageIs(d.id, 'review');
  await engine.stop();
});

test('protocol blocks never reach the activity log or the thread', async () => {
  const leak = '<superagent-report>{"status":"ready","summary":"secret-json"}</superagent-report>';
  const { engine, project, agents, stageIs } = await setup({ script: ['hold'] });
  const realRun = agents.runAgent;
  let emit;
  agents.runAgent = (command, options) => { emit = options.onEvent; return realRun(command, options); };
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await waitFor(() => agents.holds.length === 1, 'run start');
  emit({ kind: 'text', text: `Done now. ${leak}` });
  emit({ kind: 'text', text: '<superagent-report>{"status":' });
  emit({ kind: 'text', text: '"ready","summary":"multi-line-json"}' });
  emit({ kind: 'text', text: '</superagent-report> after' });
  emit({ kind: 'text', text: '<superagent-assessment>{"decision":"ignore"}</superagent-assessment>' });
  agents.holds[0]({ exitCode: 0, finalText: `Words before. ${leak}`, sessionId: null, error: null });
  await stageIs(id, 'review');
  const t = engine.getTicket(id);
  const logged = JSON.stringify(t.logTail);
  for (const bad of ['superagent-report', 'secret-json', 'multi-line-json', 'superagent-assessment']) assert.ok(!logged.includes(bad), bad);
  assert.ok(logged.includes('Done now.') && logged.includes('after'));
  assert.ok(!JSON.stringify(t.messages).includes('superagent-report'));
  await engine.stop();
});

test('no report block: the summary quotes the last sentence, without the protocol', async () => {
  const finalText = 'First part. I could not finish the migration. <superagent-report>{"status":"nonsense"}</superagent-report>';
  const { engine, project, stageIs } = await setup({ script: [{ exitCode: 0, finalText, sessionId: null, error: null }] });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'blocked');
  const t = engine.getTicket(id);
  assert.match(t.report.summary, /I could not finish the migration\./);
  assert.ok(!t.report.summary.includes('First part'));
  assert.ok(!JSON.stringify([t.report, t.errorDetail, t.messages]).includes('superagent-report'));
  await engine.stop();
});

for (const [output, expected] of [
  ['HTTP 401 Unauthorized\n    at fetch (x.js:1:1)', 'Fake is not signed in. Run `fake` once in a terminal to sign in, then Retry.'],
  ['Invalid API key provided', 'Fake is not signed in. Run `fake` once in a terminal to sign in, then Retry.'],
  ['You are not logged in', 'Fake is not signed in. Run `fake` once in a terminal to sign in, then Retry.'],
  ['The model foo was not found', "This model isn't available on your account. Choose another in settings."],
  ['unsupported model: foo', "This model isn't available on your account. Choose another in settings."],
  ['sh: fake: command not found', 'Fake could not be started because its command was not found. Install it, or choose another agent in settings, then Retry.'],
  ['Error: boom\n    at run (a.js:3:9)', 'The agent stopped unexpectedly: Error: boom. Retry, or see the technical details.'],
]) {
  test(`failure "${output.split('\n')[0]}" gets one plain sentence, with the raw text only in errorDetail`, async () => {
    const { engine, project, stageIs } = await setup({ script: [{ exitCode: 1, finalText: '', sessionId: null, error: output }] });
    const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
    await stageIs(id, 'failed');
    const t = engine.getTicket(id);
    assert.equal(t.error, expected);
    assert.equal(t.errorDetail, output);
    assert.ok(!JSON.stringify(t.messages).includes('    at '), 'no stack frames in the thread');
    assert.equal(engine.view().tickets[0].errorDetail, undefined, 'the summary stays small');
    await engine.stop();
  });
}

test('a retried check keeps its output out of the thread, yet a fresh prompt still sees it', async () => {
  const { engine, project, agents, workdir, stageIs } = await setup({ canResume: false, projectPatch: { checkCommand: 'npm test' } });
  workdir.shellResults.push({ code: 1, output: 'first failure' }, { code: 0, output: 'ok' });
  const { id } = await engine.createTicket({ projectId: project.id, text: 'x' });
  await stageIs(id, 'review');
  assert.ok(agents.commands[1].prompt.includes('first failure'));
  assert.ok(!JSON.stringify(engine.getTicket(id).messages).includes('first failure'));
  await engine.stop();
});

test('a custom command with a sign-in problem is not told to run a placeholder', () => {
  const error = explainAgentFailure('401 invalid api key', { name: 'Your command', cli: null, subject: 'Your command' });
  assert.equal(error, 'Your command reported a sign-in problem. Check it in a terminal, then Retry.');
});
