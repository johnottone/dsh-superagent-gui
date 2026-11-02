// Process groups: every command runs as its own group, so stopping it also stops its children.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const KILL_GRACE_MS = 2000;
const STALE_TERM_MS = 3000;
const STALE_KILL_MS = 2000;
const DRAIN_GRACE_MS = 1500;

function groupKiller(pid) {
  return (sig) => {
    try {
      process.kill(-pid, sig);
    } catch (err) {
      if (err.code !== 'ESRCH') console.error(`Could not signal process group ${pid}: ${err.message}`);
    }
  };
}

// Start time of a process, which tells it apart from a later process that reuses its pid.
export function processToken(pid) {
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => resolve(err ? null : stdout.trim() || null));
  });
}

// onSpawn must fire before the first await, so that a crash right after spawn still leaves a record.
function tokenNow(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function waitForGroupExit(pid, ms) {
  for (const deadline = Date.now() + ms; groupAlive(pid) && Date.now() < deadline;) await sleep(100);
  return !groupAlive(pid);
}

function groupMembers(pid) {
  return new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,pgid='], { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) console.error(`Could not list processes: ${err.message}`);
      const rows = err ? [] : stdout.trim().split('\n').map((row) => row.trim().split(/\s+/).map(Number));
      resolve(rows.filter(([, pgid]) => pgid === pid).map(([member]) => member));
    });
  });
}

// Ends a group left by a hard-killed server. A live leader must match the token, which guards
// against a reused pid. With the leader gone, surviving members are enough: the kernel does not
// reuse a pid while a group with that id exists.
// ponytail: the record could outlive its group, and a new process with the same pid could have led a
// new group and exited too. Then that group dies. Needs a member start-time check if it ever matters.
export async function killStaleGroup({ pid, token } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return { killed: false };
  const current = await processToken(pid);
  if (current ? current !== token : !(await groupMembers(pid)).length) return { killed: false };
  const kill = groupKiller(pid);
  kill('SIGTERM');
  if (await waitForGroupExit(pid, STALE_TERM_MS)) return { killed: true };
  kill('SIGKILL');
  return { killed: await waitForGroupExit(pid, STALE_KILL_MS) };
}

function feedStdin(child, stdin, cmd) {
  if (!child.stdin) return;
  child.stdin.on('error', (err) => {
    // EPIPE only means the command did not read all of its stdin.
    if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') console.error(`Could not write to ${cmd}: ${err.message}`);
  });
  child.stdin.end(stdin);
}

function reportSpawn(onSpawn, pid) {
  try {
    onSpawn?.({ pid, token: tokenNow(pid) });
  } catch (err) {
    console.error(`onSpawn handler failed: ${err.message}`);
  }
}

// Runs a command as its own process group. Never rejects; a spawn failure is in spawnError.
export function spawnGroup(cmd, args, { cwd, env, stdin = null, signal, timeoutMs, onStdout, onStderr, onSpawn } = {}) {
  return new Promise((resolve) => {
    const base = { code: null, aborted: false, timedOut: false, spawnError: null };
    if (signal?.aborted) return resolve({ ...base, aborted: true });
    const stdio = [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'];
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio });
    } catch (err) {
      return resolve({ ...base, spawnError: err });
    }
    const killGroup = child.pid ? groupKiller(child.pid) : () => {};
    if (child.pid) reportSpawn(onSpawn, child.pid);
    const timers = [];
    let reason = {};
    let finished = false;
    const onAbort = () => stop({ aborted: true });
    const finish = (extra) => {
      if (finished) return;
      finished = true;
      timers.forEach(clearTimeout);
      signal?.removeEventListener('abort', onAbort);
      killGroup('SIGKILL'); // Anything the command left behind in its group.
      resolve({ ...base, ...reason, ...extra });
    };
    const stop = (why) => {
      reason = why;
      killGroup('SIGTERM');
      timers.push(setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs) timers.push(setTimeout(() => stop({ timedOut: true }), timeoutMs));
    child.on('error', (err) => (child.pid ? console.error(`Process ${cmd} error: ${err.message}`) : finish({ spawnError: err })));
    // Streams can be missing when the spawn failed (EMFILE); the error event then finishes the run.
    child.stdout?.on('data', (chunk) => onStdout?.(chunk));
    child.stderr?.on('data', (chunk) => onStderr?.(chunk));
    feedStdin(child, stdin, cmd);
    // 'close' waits for every holder of the pipes; a leftover background child must not hang us.
    child.on('exit', (code) => timers.push(setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ code });
    }, DRAIN_GRACE_MS)));
    child.on('close', (code) => finish({ code }));
  });
}
