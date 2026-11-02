import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCommand, parseReport, runAgent } from '../src/agents.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const FAKE = fixture('fake-agent.js');
const temp = mkdtempSync(join(tmpdir(), 'sa-streams-'));
after(() => rmSync(temp, { recursive: true, force: true }));

let scriptCount = 0;
function fakeCommand(steps, agent) {
  scriptCount += 1;
  const script = join(temp, `script-${scriptCount}.json`);
  writeFileSync(script, JSON.stringify(steps));
  const base = buildCommand('custom', { prompt: 'hello prompt', customCommand: `node "${FAKE}"` });
  return { ...base, env: { ...base.env, FAKE_AGENT_SCRIPT: script }, ...(agent ? { agent } : {}) };
}

describe('agent streams', () => {
  async function replay(name, agent) {
    const body = readFileSync(fixture(name), 'utf8');
    const events = [];
    const command = { cmd: 'sh', args: ['-c', `cat "${fixture(name)}"; [ -z "$FAIL" ] || exit 1`], env: { FAIL: name.includes('failed') ? '1' : '' }, stdin: null, agent };
    assert.ok(body.length > 0);
    const result = await runAgent(command, { cwd: temp, onEvent: (e) => events.push(e) });
    return { result, events };
  }

  it('parses a real claude stream and extracts the session id', async () => {
    const { result, events } = await replay('claude-stream.jsonl', 'claude');
    assert.equal(result.sessionId, '11111111-2222-3333-4444-555555555555');
    assert.equal(result.finalText, 'OK');
    assert.equal(result.error, null);
    assert.deepEqual(events, [{ kind: 'text', text: 'OK' }]);
  });

  it('parses a real codex stream and extracts the thread id', async () => {
    const { result, events } = await replay('codex-stream.jsonl', 'codex');
    assert.equal(result.sessionId, '01a19849-f8e2-7b93-9a7f-14b62bbf7d44');
    assert.equal(result.finalText, 'OK');
    assert.deepEqual(events, [{ kind: 'text', text: 'OK' }]);
  });

  it('turns a real codex failure into a readable error', async () => {
    const { result, events } = await replay('codex-stream-failed.jsonl', 'codex');
    assert.equal(result.exitCode, 1);
    assert.match(result.error, /exited with code 1: The 'gpt-6-astra' model is not supported/);
    assert.ok(events.some((e) => e.kind === 'status' && /fallback metadata/.test(e.text)), 'warning items stay status');
  });

  it('parses claude tool use and an is_error result', async () => {
    const lines = [
      { type: 'assistant', session_id: 's', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'a.js' } }] } },
      { type: 'result', is_error: true, result: 'Credit balance too low', session_id: 's' },
    ];
    const events = [];
    const result = await runAgent(fakeCommand(lines.map((l) => ({ print: JSON.stringify(l) })), 'claude'), { cwd: temp, onEvent: (e) => events.push(e) });
    assert.deepEqual(events[0], { kind: 'tool', text: 'Edit: a.js' });
    assert.equal(result.error, 'Credit balance too low');
  });

  it('falls back to plain lines when a JSON agent prints something else', async () => {
    const result = await runAgent(fakeCommand([{ print: 'Please log in' }, { print: '{not json' }], 'claude'), { cwd: temp });
    assert.equal(result.finalText, 'Please log in\n{not json');
  });

  it('reads the gemini, opencode and kimi shapes', async () => {
    const lines = {
      gemini: [{ type: 'init', session_id: 'g1' }, { type: 'message', role: 'user', content: 'no' }, { type: 'message', role: 'assistant', content: 'he', delta: true }, { type: 'message', role: 'assistant', content: 'llo', delta: true }, { type: 'tool_use', tool_name: 'read_file' }],
      opencode: [{ type: 'text', sessionID: 'o1', part: { type: 'text', text: 'hello' } }, { type: 'tool_use', sessionID: 'o1', part: { tool: 'bash' } }],
      kimi: [{ role: 'assistant', content: [{ type: 'text', text: 'hello' }], tool_calls: [{ function: { name: 'shell' } }] }],
    };
    for (const [agent, rows] of Object.entries(lines)) {
      const events = [];
      const result = await runAgent(fakeCommand(rows.map((l) => ({ print: JSON.stringify(l) })), agent), { cwd: temp, onEvent: (e) => events.push(e) });
      assert.equal(result.finalText, 'hello', agent);
      assert.ok(events.some((e) => e.kind === 'tool'), agent);
    }
    const failed = await runAgent(fakeCommand([{ print: JSON.stringify({ type: 'error', error: { data: { message: 'quota' } } }) }], 'opencode'), { cwd: temp });
    assert.equal(failed.error, 'quota');
  });

  it('parses a real kimi stream: last message, tools, and the session id', async () => {
    const { result, events } = await replay('kimi-stream.jsonl', 'kimi');
    assert.equal(result.sessionId, 'session_11111111-2222-3333-4444-555555555555');
    assert.match(result.finalText, /^Both steps succeeded/, 'only the last assistant message');
    assert.ok(!/resume this session/.test(result.finalText));
    assert.deepEqual(events.filter((e) => e.kind === 'tool').map((e) => e.text), ['Write', 'Write']);
    assert.equal(result.error, null);
  });

  it('turns a real opencode failure into its message', async () => {
    const { result } = await replay('opencode-stream-failed.jsonl', 'opencode');
    assert.match(result.error, /Unexpected server error/);
    assert.equal(result.sessionId, 'ses_fixture');
  });

  it('a real gemini auth failure shows the reason, without the stack trace', async () => {
    const command = { cmd: 'sh', args: ['-c', `cat "${fixture('gemini-stream-failed.txt')}" >&2; exit 1`], env: {}, stdin: null, agent: 'gemini' };
    const result = await runAgent(command, { cwd: temp });
    assert.match(result.error, /IneligibleTierError/);
    assert.doesNotMatch(result.error, /^\s*at /m);
  });

  it('a real dsh quota failure shows the reason', async () => {
    const command = { cmd: 'sh', args: ['-c', `cat "${fixture('dsh-stream-failed.txt')}" >&2; exit 1`], env: {}, stdin: null, agent: 'dsh' };
    assert.match((await runAgent(command, { cwd: temp })).error, /Insufficient Balance/);
  });

  it('unknown JSONL does not vanish: with no recognised text, the final text is the raw tail', async () => {
    const lines = [{ type: 'mystery', payload: 'first' }, { event: 'other', body: 'second' }];
    for (const agent of ['kimi', 'opencode', 'gemini', 'claude', 'codex']) {
      const result = await runAgent(fakeCommand(lines.map((l) => ({ print: JSON.stringify(l) })), agent), { cwd: temp });
      assert.match(result.finalText, /"payload":"first"/, agent);
      assert.match(result.finalText, /"body":"second"/, agent);
    }
  });

  it('a report inside an unknown stream can still be read when it is not escaped', async () => {
    const report = '<superagent-report>{"status":"ready","summary":"s"}</superagent-report>';
    const result = await runAgent(fakeCommand([{ print: '{"mystery":1}' }, { print: report }], 'kimi'), { cwd: temp });
    assert.equal(parseReport(result.finalText).summary, 's');
  });

  it('recognised text wins over the raw tail', async () => {
    const lines = [{ type: 'mystery' }, { role: 'assistant', content: 'hello' }];
    const result = await runAgent(fakeCommand(lines.map((l) => ({ print: JSON.stringify(l) })), 'kimi'), { cwd: temp });
    assert.equal(result.finalText, 'hello');
  });
});
