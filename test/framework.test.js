import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendEvent, createEvent, readEvents } from '../.superagent/runtime/events.js';
import { createDashboardServer } from '../.superagent/runtime/dashboard-server.js';
import { awaitApproval } from '../.superagent/runtime/cli.js';

const REPO = path.resolve(import.meta.dirname, '..');
const CONFIG_PATH = '.superagent/config/config.yaml';

async function temporaryFramework(t, { enabled = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'superagent-framework-'));
  const source = JSON.parse(await readFile(path.join(REPO, CONFIG_PATH), 'utf8'));
  source.dashboard.enabled = enabled;
  source.dashboard.refresh_ms = 250;
  await mkdir(path.join(root, '.superagent/config'), { recursive: true });
  await writeFile(path.join(root, CONFIG_PATH), JSON.stringify(source));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, config: source };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function getWithHost(url, host) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers: { Host: host } }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
    request.end();
  });
}

async function readSseUntil(reader, decoder, buffer, marker) {
  let text = buffer;
  while (!text.includes(marker)) {
    let timer;
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE did not emit ${marker}`)), 2500);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result.done) throw new Error('SSE stream closed before the expected event.');
    text += decoder.decode(result.value);
  }
  return text;
}

test('workflow event records enforce required fields and safe values', () => {
  assert.throws(() => createEvent('task_started', { workflow_id: 'bug-fix' }), /task_id/);
  assert.throws(() => createEvent('workflow_started'), /workflow_id/);
  assert.throws(() => createEvent('not-a-real-event'), /Unknown event/);
  assert.throws(() => createEvent('token_usage', {
    workflow_id: 'review', agent: 'architect', tokens_input: -1,
  }), /tokens_input/);

  const event = createEvent('task_started', {
    workflow_id: 'bug-fix-2026-12-06',
    task_id: 'reproduce',
    agent: 'bug-fixer',
    message: 'Reproducing the reported issue',
  });
  assert.equal(event.event, 'task_started');
  assert.equal(event.workflow_id, 'bug-fix-2026-12-06');
  assert.ok(Number.isNaN(Date.parse(event.timestamp)) === false);
});

test('event log appends valid JSONL and estimates cost only from configured model pricing', async (t) => {
  const { root, config } = await temporaryFramework(t);
  config.models.pricing_usd_per_million_tokens['test-model'] = { input: 2, output: 8 };
  await writeFile(path.join(root, CONFIG_PATH), JSON.stringify(config));
  const event = await appendEvent(root, 'token_usage', {
    workflow_id: 'feature-test',
    agent: 'architect',
    model: 'test-model',
    tokens_input: 200,
    tokens_output: 100,
  });
  assert.equal(event.cost_usd, 0.0012);
  assert.equal(event.cost_basis, 'configured_estimate');
  assert.deepEqual(await readEvents(root), [event]);

  const second = await appendEvent(root, 'workflow_started', { workflow_id: 'review-test' });
  assert.deepEqual((await readEvents(root, { limit: 1 })).map((entry) => entry.id), [second.id]);
});

test('malformed event records fail visibly instead of being silently dropped', async (t) => {
  const { root } = await temporaryFramework(t);
  const log = path.join(root, '.superagent/events/events.jsonl');
  await mkdir(path.dirname(log), { recursive: true });
  await writeFile(log, '{"event":"workflow_started","id":"broken"}\n');
  await assert.rejects(readEvents(root), /valid id and timestamp/);
});

test('event logging refuses a symlinked event file', async (t) => {
  const { root } = await temporaryFramework(t);
  const log = path.join(root, '.superagent/events/events.jsonl');
  const outside = path.join(root, 'outside.jsonl');
  await mkdir(path.dirname(log), { recursive: true });
  await writeFile(outside, 'keep this file unchanged\n');
  await symlink(outside, log);
  await assert.rejects(appendEvent(root, 'workflow_started', { workflow_id: 'safe-path' }), /non-linked file/);
  assert.equal(await readFile(outside, 'utf8'), 'keep this file unchanged\n');
});

test('dashboard serves its UI, streams event snapshots and records approval decisions', async (t) => {
  const { root, config } = await temporaryFramework(t);
  const server = createDashboardServer({ root, config });
  const base = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(await page.text(), /Workflow dashboard/);

  const assets = await fetch(`${base}/app.js`);
  assert.equal(assets.status, 200);
  assert.match(await assets.text(), /drawTimeline/);

  const missing = await fetch(`${base}/not-an-asset`);
  assert.equal(missing.status, 404);
  assert.equal(await getWithHost(base, 'attacker.example'), 403);

  const stream = await fetch(`${base}/api/stream`);
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  try {
    let received = await readSseUntil(reader, decoder, '', 'event: snapshot');
    await appendEvent(root, 'human_approval_required', {
      workflow_id: 'review-workflow',
      approval: 'merge-change',
      message: 'Approve merging the reviewed change?',
    });
    received = await readSseUntil(reader, decoder, received, 'event: update');
    assert.match(received, /merge-change/);

    const decision = await fetch(`${base}/api/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        workflow_id: 'review-workflow',
        approval: 'merge-change',
        decision: 'granted',
      }),
    });
    assert.equal(decision.status, 201);
    assert.equal((await decision.json()).event.event, 'human_approval_granted');

    const crossOrigin = await fetch(`${base}/api/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.example' },
      body: JSON.stringify({
        workflow_id: 'review-workflow',
        approval: 'unsafe',
        decision: 'granted',
      }),
    });
    assert.equal(crossOrigin.status, 403);
  } finally {
    await reader.cancel();
  }
});

test('dashboard server cannot start unless dashboard is enabled', async (t) => {
  const { root, config } = await temporaryFramework(t, { enabled: false });
  assert.throws(() => createDashboardServer({ root, config }), /Dashboard is disabled/);
});

test('a workflow can wait for approval and stops on a denial', async (t) => {
  const { root } = await temporaryFramework(t);
  await appendEvent(root, 'human_approval_required', {
    workflow_id: 'delivery',
    approval: 'publish',
    message: 'May I publish the reviewed change?',
  });
  const waiting = awaitApproval({
    workflow_id: 'delivery',
    approval: 'publish',
    timeout_seconds: 2,
    poll_ms: 100,
  }, { root });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const decision = await appendEvent(root, 'human_approval_denied', {
    workflow_id: 'delivery',
    approval: 'publish',
    message: 'Denied by reviewer',
  });
  assert.equal((await waiting).id, decision.id);
  await appendEvent(root, 'human_approval_required', {
    workflow_id: 'delivery',
    approval: 'publish-approved',
    message: 'May I publish?',
  });
  const approvedWait = awaitApproval({
    workflow_id: 'delivery',
    approval: 'publish-approved',
    timeout_seconds: 2,
    poll_ms: 100,
  }, { root });
  const approved = await appendEvent(root, 'human_approval_granted', {
    workflow_id: 'delivery',
    approval: 'publish-approved',
    message: 'Approved.',
  });
  assert.equal((await approvedWait).id, approved.id);
  await assert.rejects(awaitApproval({
    workflow_id: 'delivery',
    approval: 'missing',
    timeout_seconds: 1,
  }, { root }), /has not been requested/);
});

test('framework configuration points to complete agents, workflows, prompts, and dashboard assets', async () => {
  const config = JSON.parse(await readFile(path.join(REPO, CONFIG_PATH), 'utf8'));
  for (const relative of [
    ...Object.values(config.agents).map((agent) => agent.definition),
    ...Object.values(config.workflows),
    ...Object.values(config.prompts),
    '.superagent/dashboard/index.html',
    '.superagent/dashboard/app.js',
    '.superagent/dashboard/styles.css',
    '.roorules',
  ]) {
    const contents = await readFile(path.join(REPO, relative), 'utf8');
    assert.ok(contents.trim(), `${relative} should not be empty`);
  }
  assert.equal(typeof config.dashboard.enabled, 'boolean');
  assert.equal(config.dashboard.host, '127.0.0.1');
});

test('the framework CLI validator accepts the checked-in complete configuration', () => {
  const result = spawnSync(process.execPath, ['.superagent/runtime/cli.js', 'validate'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /8 workflows/);
});
