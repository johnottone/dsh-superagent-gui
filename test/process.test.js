import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import * as agents from '../src/agents.js';
import { buildCommand, runAgent } from '../src/agents.js';
import { runShell } from '../src/workdir.js';

const temp = mkdtempSync(join(tmpdir(), 'sa-process-'));
after(() => rmSync(temp, { recursive: true, force: true }));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('orphaned process groups', () => {
  function startGroup(script) {
    const child = spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' });
    child.unref();
    return child;
  }
  const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

  it('processToken is the start time, and null when the process is gone', async () => {
    const child = startGroup('sleep 30');
    const token = await agents.processToken(child.pid);
    assert.equal(typeof token, 'string');
    assert.ok(token.length > 5);
    assert.equal(await agents.processToken(child.pid), token);
    process.kill(-child.pid, 'SIGKILL');
    await settle();
    assert.equal(await agents.processToken(child.pid), null);
  });

  it('killStaleGroup kills a real group, including children', async () => {
    const pidFile = join(temp, 'stale.pid');
    const child = startGroup(`sleep 300 & echo $! > "${pidFile}"; wait`);
    await settle();
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(isAlive(grandchild));
    const token = await agents.processToken(child.pid);
    assert.deepEqual(await agents.killStaleGroup({ pid: child.pid, token }), { killed: true });
    await settle();
    assert.equal(isAlive(child.pid), false);
    assert.equal(isAlive(grandchild), false);
  });

  it('killStaleGroup uses SIGKILL when the group ignores SIGTERM', async () => {
    const child = startGroup("trap '' TERM; while :; do sleep 1; done");
    await settle();
    const token = await agents.processToken(child.pid);
    assert.deepEqual(await agents.killStaleGroup({ pid: child.pid, token }), { killed: true });
    await settle();
    assert.equal(isAlive(child.pid), false);
  });

  it('killStaleGroup refuses a reused pid, a gone pid, and bad input', async () => {
    const child = startGroup('sleep 30');
    await settle();
    assert.deepEqual(await agents.killStaleGroup({ pid: child.pid, token: 'Mon Jan  1 00:00:00 2001' }), { killed: false });
    assert.ok(isAlive(child.pid), 'the process with another start time is left alone');
    assert.deepEqual(await agents.killStaleGroup({ pid: child.pid, token: null }), { killed: false });
    assert.ok(isAlive(child.pid));
    process.kill(-child.pid, 'SIGKILL');
    await settle();
    for (const pid of [0, 1, -1, NaN, 'x', undefined]) assert.deepEqual(await agents.killStaleGroup({ pid, token: 'x' }), { killed: false });
  });

  it('runAgent and runShell call onSpawn synchronously after spawn, with pid and token', async () => {
    for (const start of [
      (options) => runAgent(buildCommand('custom', { prompt: '', customCommand: 'sleep 30' }), { cwd: temp, ...options }),
      (options) => runShell('sleep 30', { cwd: temp, ...options }),
    ]) {
      const controller = new AbortController();
      const seen = [];
      const running = start({ signal: controller.signal, onSpawn: (info) => seen.push(info) });
      assert.equal(seen.length, 1, 'called before the first await');
      assert.equal(seen[0].token, await agents.processToken(seen[0].pid));
      assert.ok(seen[0].token);
      assert.ok(isAlive(seen[0].pid));
      controller.abort();
      await running;
      await settle();
      assert.equal(isAlive(seen[0].pid), false);
    }
  });

  it('a throwing onSpawn does not break the run, and a failed spawn does not call it', async () => {
    const result = await runAgent(buildCommand('custom', { prompt: '', customCommand: 'echo ok' }), { cwd: temp, onSpawn: () => { throw new Error('boom'); } });
    assert.equal(result.finalText, 'ok');
    const seen = [];
    await runAgent({ cmd: 'definitely-not-installed-xyz', args: [], env: {}, stdin: null }, { cwd: temp, onSpawn: (i) => seen.push(i) });
    assert.deepEqual(seen, []);
  });

  // A leader that exits while a child it backgrounded keeps running, as after a hard-killed server.
  async function leaderExitedGroup(name, childScript) {
    const pidFile = join(temp, `${name}.pid`);
    const child = startGroup(`${childScript} & echo $! > "${pidFile}"`);
    await settle(50);
    const token = await agents.processToken(child.pid);
    for (let tries = 0; tries < 50 && (await agents.processToken(child.pid)); tries += 1) await settle(50);
    assert.equal(await agents.processToken(child.pid), null, 'the leader has exited');
    const member = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(isAlive(member), 'its child is still running');
    return { pid: child.pid, token, member };
  }

  it('killStaleGroup kills the members of a group whose leader has exited', async () => {
    const { pid, member } = await leaderExitedGroup('exited', 'sleep 300');
    assert.deepEqual(await agents.killStaleGroup({ pid, token: 'whatever was recorded' }), { killed: true });
    assert.equal(isAlive(member), false, 'gone by the time it returns');
  });

  it('a surviving member that ignores SIGTERM does not get to write late', async () => {
    const late = join(temp, 'late.txt');
    const script = `(trap '' TERM; sleep 5; echo late > "${late}")`;
    const { pid, member } = await leaderExitedGroup('stubborn', script);
    const started = Date.now();
    assert.deepEqual(await agents.killStaleGroup({ pid, token: null }), { killed: true });
    assert.ok(Date.now() - started >= 2500, 'it had its chance to stop first');
    assert.equal(isAlive(member), false);
    await settle(3000);
    assert.throws(() => readFileSync(late));
  });

  it('killStaleGroup returns false when nothing is left of the group', async () => {
    const { pid, member } = await leaderExitedGroup('gone', 'sleep 300');
    process.kill(member, 'SIGKILL');
    await settle();
    assert.deepEqual(await agents.killStaleGroup({ pid, token: 'x' }), { killed: false });
  });

  it('a live leader still needs a matching token, even though its group exists', async () => {
    const child = startGroup('sleep 30 & wait');
    await settle();
    assert.deepEqual(await agents.killStaleGroup({ pid: child.pid, token: 'Mon Jan  1 00:00:00 2001' }), { killed: false });
    assert.ok(isAlive(child.pid));
    process.kill(-child.pid, 'SIGKILL');
  });
});
