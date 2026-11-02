import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCommand, detectAgents, parseAssessment, parseReport, runAgent } from '../src/agents.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const FAKE = fixture('fake-agent.js');
const temp = mkdtempSync(join(tmpdir(), 'sa-agents-'));
after(() => rmSync(temp, { recursive: true, force: true }));

let scriptCount = 0;
function fakeCommand(steps, agent) {
  scriptCount += 1;
  const script = join(temp, `script-${scriptCount}.json`);
  writeFileSync(script, JSON.stringify(steps));
  const base = buildCommand('custom', { prompt: 'hello prompt', customCommand: `node "${FAKE}"` });
  return { ...base, env: { ...base.env, FAKE_AGENT_SCRIPT: script }, ...(agent ? { agent } : {}) };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('buildCommand', () => {
  const opts = { prompt: 'do it', autonomy: 'careful', mode: 'work' };

  it('claude careful, full, resume, model and assess', () => {
    const careful = buildCommand('claude', opts);
    assert.equal(careful.cmd, 'claude');
    assert.equal(careful.stdin, 'do it');
    assert.deepEqual(careful.args, ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--allowedTools',
      'Read,Glob,Grep,Bash(ls:*)']);
    const full = buildCommand('claude', { ...opts, autonomy: 'full', sessionId: 'abc', model: 'haiku' });
    assert.deepEqual(full.args, ['-p', '--output-format', 'stream-json', '--verbose', '--resume', 'abc', '--model', 'haiku', '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash']);
    assert.deepEqual(buildCommand('claude', { ...opts, mode: 'assess' }).args.slice(-2), ['--permission-mode', 'plan']);
  });

  it('codex fresh uses -s, and resume uses -c because resume has no -s', () => {
    const never = ['-c', 'approval_policy="never"'];
    assert.deepEqual(buildCommand('codex', { ...opts, model: 'm' }).args, ['exec', '--json', '--skip-git-repo-check', ...never, '-m', 'm', '-s', 'workspace-write', '-']);
    assert.deepEqual(buildCommand('codex', { ...opts, autonomy: 'full' }).args, ['exec', '--json', '--skip-git-repo-check', ...never, '-c', 'sandbox_workspace_write.network_access=true', '-s', 'workspace-write', '-']);
    assert.deepEqual(buildCommand('codex', { ...opts, mode: 'assess' }).args.slice(-3), ['-s', 'read-only', '-']);
    assert.deepEqual(buildCommand('codex', { ...opts, sessionId: 'id1' }).args, ['exec', 'resume', '--json', '--skip-git-repo-check', ...never, '-c', 'sandbox_mode="workspace-write"', 'id1', '-']);
    assert.equal(buildCommand('codex', opts).stdin, 'do it');
  });

  it('dsh, kimi, opencode, gemini and custom', () => {
    assert.deepEqual(buildCommand('dsh', opts).args, ['--profile', 'headless', 'do it']);
    assert.deepEqual(buildCommand('kimi', { ...opts, autonomy: 'full', sessionId: 's', model: 'k' }).args, ['-p', 'do it', '--output-format', 'stream-json', '-S', 's', '-m', 'k']);
    for (const bad of ['-y', '--auto', '--plan']) assert.ok(!buildCommand('kimi', { ...opts, autonomy: 'full' }).args.includes(bad), `kimi rejects -p with ${bad}`);
    assert.equal(buildCommand('kimi', opts).stdin, null, 'stdin is closed, so a prompt cannot wait for an answer');
    assert.deepEqual(buildCommand('opencode', { ...opts, autonomy: 'full' }).args, ['run', '--format', 'json', '--auto', 'do it']);
    assert.equal(buildCommand('opencode', opts).stdin, null);
    assert.deepEqual(buildCommand('opencode', { ...opts, sessionId: 's', model: 'p/m' }).args, ['run', '--format', 'json', '-s', 's', '-m', 'p/m', 'do it']);
    assert.deepEqual(buildCommand('gemini', { ...opts, model: 'g' }).args, ['-p', 'do it', '-o', 'stream-json', '-m', 'g', '--approval-mode', 'auto_edit']);
    assert.equal(buildCommand('gemini', { ...opts, autonomy: 'full' }).args.at(-1), 'yolo');
    assert.equal(buildCommand('gemini', { ...opts, mode: 'assess' }).args.at(-1), 'plan');
    const custom = buildCommand('custom', { ...opts, customCommand: 'my-agent --x' });
    assert.deepEqual([custom.cmd, ...custom.args], ['sh', '-c', 'my-agent --x']);
    assert.equal(custom.stdin, 'do it');
    assert.equal(custom.env.SUPERAGENT_PROMPT, 'do it');
  });

  it('careful claude never whitelists Edit or Write, because that allows any path', () => {
    const tools = (args) => args[args.indexOf('--allowedTools') + 1].split(',');
    const careful = tools(buildCommand('claude', opts).args);
    assert.ok(!careful.includes('Edit') && !careful.includes('Write'));
    assert.ok(buildCommand('claude', opts).args.includes('acceptEdits'));
  });

  it('careful claude has no git in Bash, because git log --output and git diff -O can write anywhere', () => {
    const list = buildCommand('claude', opts).args.at(-1);
    assert.equal(list, 'Read,Glob,Grep,Bash(ls:*)');
    assert.doesNotMatch(list, /git/);
  });

  it('allowCommands adds only simple commands, in careful mode', () => {
    const tools = (options) => {
      const { args } = buildCommand('claude', { ...opts, ...options });
      return args.includes('--allowedTools') ? args[args.indexOf('--allowedTools') + 1].split(',') : [];
    };
    const list = tools({ allowCommands: ['npm test', ' make check ', 'FOO=1 ./run.sh --x', 'a && b', 'rm -rf $(x)', 'x; y', 'a|b', 'a\nb', 'echo "q"', '', null] });
    assert.ok(list.includes('Bash(npm test:*)'));
    assert.ok(list.includes('Bash(make check:*)'));
    assert.ok(list.includes('Bash(FOO=1 ./run.sh --x:*)'));
    assert.equal(list.filter((t) => t.startsWith('Bash(')).length, 4, list.join(' '));
    assert.deepEqual(tools({ allowCommands: ['npm test'], autonomy: 'full' }), ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash']);
    assert.deepEqual(tools({ allowCommands: ['npm test'], mode: 'assess' }), []);
  });

  it('only agents shown to confine writes claim careful mode', async () => {
    const list = await detectAgents();
    const careful = list.filter((a) => a.canCareful).map((a) => a.id).sort();
    assert.deepEqual(careful, ['claude', 'codex']);
  });

  it('never uses a dangerous flag in any mode', () => {
    const banned = /dangerously|bypassPermissions|danger-full-access/;
    for (const id of ['claude', 'codex', 'dsh', 'kimi', 'opencode', 'gemini']) {
      for (const autonomy of ['careful', 'full']) {
        for (const sessionId of [null, 'abc']) {
          const { args } = buildCommand(id, { ...opts, autonomy, sessionId });
          assert.ok(!banned.test(args.join(' ')), `${id}: ${args.join(' ')}`);
        }
      }
    }
  });

  it('a careful run never gets a blanket approval flag', () => {
    for (const id of ['claude', 'codex', 'kimi', 'opencode', 'gemini']) {
      const { args } = buildCommand(id, opts);
      assert.ok(!args.some((arg) => ['--auto', '-y', '--yolo', 'yolo'].includes(arg)), `${id}: ${args.join(' ')}`);
    }
  });

  it('refuses unknown agents, assess without a read-only mode, and flag-like values', () => {
    assert.throws(() => buildCommand('nope', opts), /Unknown agent/);
    for (const id of ['dsh', 'kimi', 'opencode', 'custom']) assert.throws(() => buildCommand(id, { ...opts, mode: 'assess', customCommand: 'x' }), /read-only/);
    assert.throws(() => buildCommand('custom', opts), /No custom command/);
    assert.throws(() => buildCommand('opencode', { ...opts, model: '--auto' }), /Invalid model/);
    assert.throws(() => buildCommand('claude', { ...opts, sessionId: '--x' }), /Invalid session id/);
    assert.ok(!buildCommand('opencode', { ...opts, prompt: '--auto' }).args.includes('--auto'));
    assert.ok(!buildCommand('dsh', { ...opts, prompt: '-h' }).args.includes('-h'));
  });

  it('caps the prompt in the custom env, and keeps it whole on stdin', () => {
    const prompt = 'é'.repeat(200_000);
    const custom = buildCommand('custom', { prompt, customCommand: 'x' });
    assert.equal(custom.stdin, prompt);
    assert.ok(Buffer.byteLength(custom.env.SUPERAGENT_PROMPT) <= 100_003);
  });
});

describe('detectAgents', () => {
  it('finds binaries on PATH, reports custom from the argument, and caches', async () => {
    const bin = mkdtempSync(join(temp, 'bin-'));
    const claude = join(bin, 'claude');
    writeFileSync(claude, '#!/bin/sh\necho 9.9.9\n');
    chmodSync(claude, 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    try {
      const list = await detectAgents({ customCommand: 'x', force: true });
      const byId = Object.fromEntries(list.map((a) => [a.id, a]));
      assert.deepEqual(list.map((a) => a.id), ['claude', 'codex', 'dsh', 'kimi', 'opencode', 'gemini', 'custom']);
      assert.equal(byId.claude.installed, true);
      assert.equal(byId.claude.version, '9.9.9');
      assert.equal(byId.claude.canResume, true);
      assert.equal(byId.dsh.installed, false);
      assert.equal(byId.dsh.canCareful, false);
      assert.equal(byId.custom.installed, true);
      rmSync(claude);
      const cached = await detectAgents();
      assert.equal(cached.find((a) => a.id === 'claude').installed, true);
      assert.equal(cached.find((a) => a.id === 'custom').installed, false);
    } finally {
      process.env.PATH = savedPath;
      await detectAgents({ force: true });
    }
  });
});

describe('runAgent', () => {
  it('runs the fake agent through custom, with the prompt on stdin and in env', async () => {
    const events = [];
    const result = await runAgent(fakeCommand([{ echoPrompt: true }, { print: 'done' }]), { cwd: temp, onEvent: (e) => events.push(e) });
    assert.equal(result.exitCode, 0);
    assert.equal(result.error, null);
    assert.equal(result.finalText, 'hello prompt\ndone');
    assert.deepEqual(events.filter((e) => e.kind === 'text').map((e) => e.text), ['hello prompt', 'done']);
    const env = await runAgent(buildCommand('custom', { prompt: 'via env', customCommand: 'echo "$SUPERAGENT_PROMPT"' }), { cwd: temp });
    assert.equal(env.finalText, 'via env');
  });

  it('reports a non-zero exit with the stderr detail', async () => {
    const result = await runAgent(fakeCommand([{ stderr: 'bad thing' }, { exit: 3 }]), { cwd: temp });
    assert.equal(result.exitCode, 3);
    assert.match(result.error, /exited with code 3: bad thing/);
  });

  it('abort kills the whole process group, including children', async () => {
    const pidFile = join(temp, 'abort.pid');
    const script = `sleep 300 & echo $! > "${pidFile}"; trap '' TERM; wait`;
    const controller = new AbortController();
    const started = Date.now();
    const running = runAgent(buildCommand('custom', { prompt: '', customCommand: script }), { cwd: temp, signal: controller.signal });
    while (true) {
      await new Promise((r) => setTimeout(r, 30));
      try {
        if (readFileSync(pidFile, 'utf8').trim()) break;
      } catch { /* not written yet */ }
    }
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(isAlive(childPid));
    controller.abort();
    const result = await running;
    assert.match(result.error, /stopped/);
    assert.ok(Date.now() - started < 10_000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(isAlive(childPid), false);
  });

  it('an already aborted signal never starts the process', async () => {
    const marker = join(temp, 'never');
    const controller = new AbortController();
    controller.abort();
    const result = await runAgent(buildCommand('custom', { prompt: '', customCommand: `touch "${marker}"` }), { cwd: temp, signal: controller.signal });
    assert.match(result.error, /stopped/);
    assert.throws(() => readFileSync(marker));
  });

  it('times out with a friendly error', async () => {
    const result = await runAgent(fakeCommand([{ sleep: 60_000 }]), { cwd: temp, timeoutMs: 200 });
    assert.match(result.error, /still running/);
    assert.equal(result.exitCode, null);
  });

  it('a missing binary gives a friendly error rather than rejecting', async () => {
    const result = await runAgent({ cmd: 'definitely-not-installed-xyz', args: [], env: {}, stdin: 'x' }, { cwd: temp });
    assert.equal(result.exitCode, null);
    assert.match(result.error, /not installed/);
  });

  it('a missing work folder is named as the problem', async () => {
    const result = await runAgent(fakeCommand([]), { cwd: join(temp, 'gone') });
    assert.match(result.error, /no longer exists/);
  });

  it('a leftover background child does not hang the run', async () => {
    const started = Date.now();
    const result = await runAgent(buildCommand('custom', { prompt: '', customCommand: 'sleep 300 & echo hi' }), { cwd: temp });
    assert.equal(result.exitCode, 0);
    assert.equal(result.finalText, 'hi');
    assert.ok(Date.now() - started < 10_000);
  });

  it('large stdout and stderr do not block, and the end of the output survives', async () => {
    const report = { status: 'ready', summary: 'after the flood' };
    const result = await runAgent(fakeCommand([{ bytes: 5_000_000 }, { stderrBytes: 5_000_000 }, { report }]), { cwd: temp, timeoutMs: 60_000 });
    assert.equal(result.error, null);
    assert.equal(parseReport(result.finalText).summary, 'after the flood');
  });

  it('a prompt the command never reads does not break the run', async () => {
    const result = await runAgent(buildCommand('custom', { prompt: 'x'.repeat(2_000_000), customCommand: 'echo ok' }), { cwd: temp });
    assert.equal(result.error, null);
    assert.equal(result.finalText, 'ok');
  });

  it('buffers partial JSONL lines split across writes, including inside a character', async () => {
    const line = JSON.stringify({ type: 'assistant', session_id: 's1', message: { content: [{ type: 'text', text: 'héllo wörld' }] } });
    const cut = line.indexOf('llo');
    const steps = [{ raw: line.slice(0, cut) }, { sleep: 50 }, { raw: `${line.slice(cut)}\n` }, { sleep: 20 }, { raw: JSON.stringify({ type: 'result', result: 'last line, no newline', session_id: 's1' }) }];
    const events = [];
    const result = await runAgent(fakeCommand(steps, 'claude'), { cwd: temp, onEvent: (e) => events.push(e) });
    assert.deepEqual(events, [{ kind: 'text', text: 'héllo wörld' }]);
    assert.equal(result.finalText, 'last line, no newline');
    assert.equal(result.sessionId, 's1');
  });

  it('a throwing onEvent does not break the run', async () => {
    const result = await runAgent(fakeCommand([{ print: 'x' }]), { cwd: temp, onEvent: () => { throw new Error('boom'); } });
    assert.equal(result.exitCode, 0);
  });

  it('the fake agent follows a different script on each run', async () => {
    const command = fakeCommand({ runs: [[{ print: 'first' }], [{ print: 'second' }]] });
    assert.equal((await runAgent(command, { cwd: temp })).finalText, 'first');
    assert.equal((await runAgent(command, { cwd: temp })).finalText, 'second');
    assert.equal((await runAgent(command, { cwd: temp })).finalText, 'second');
  });
});

describe('parseReport', () => {
  const block = (o) => `<superagent-report>${typeof o === 'string' ? o : JSON.stringify(o)}</superagent-report>`;

  it('uses the last block, and normalises fields', () => {
    const text = `${block({ status: 'failed', summary: 'old' })}\nthen\n${block({ status: 'question', summary: 'new', question: 'Which?', options: ['a', 1, 'b'], tests: 3 })}\n`;
    assert.deepEqual(parseReport(text), { status: 'question', summary: 'new', question: 'Which?', options: ['a', 'b'], changes: '', tests: '', risks: '' });
  });

  it('rejects unknown status, malformed JSON, a broken last block, and no block', () => {
    assert.equal(parseReport(block({ status: 'done', summary: 'x' })), null);
    assert.equal(parseReport(block('{nope')), null);
    assert.equal(parseReport(block('[1]')), null);
    assert.equal(parseReport(`${block({ status: 'ready' })}\n${block('{nope')}`), null);
    assert.equal(parseReport(`${block({ status: 'ready' })}\n<superagent-report>{"status":"ready"`), null);
    assert.equal(parseReport('no block'), null);
    assert.equal(parseReport(undefined), null);
  });

  it('accepts every contract status', () => {
    for (const status of ['ready', 'question', 'blocked', 'failed', 'dropped']) assert.equal(parseReport(block({ status })).status, status);
  });
});

describe('parseAssessment', () => {
  const block = (o) => `<superagent-assessment>${JSON.stringify(o)}</superagent-assessment>`;

  it('uses the last block and validates the decision', () => {
    const text = `${block({ decision: 'ignore' })}${block({ decision: 'accept', title: 'T', scope: 'S', reason: 'R', matchedRules: ['r1', 2] })}`;
    assert.deepEqual(parseAssessment(text), { decision: 'accept', title: 'T', scope: 'S', reason: 'R', matchedRules: ['r1'] });
    assert.equal(parseAssessment(block({ decision: 'maybe' })), null);
    assert.equal(parseAssessment('<superagent-assessment>{oops</superagent-assessment>'), null);
    assert.equal(parseAssessment(''), null);
  });
});
