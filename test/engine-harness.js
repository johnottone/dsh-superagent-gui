// Shared by the engine tests: scripted fakes for agents, workdir and sources. Not a test file itself.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { createEngine } from '../src/engine.js';
import { createStore } from '../src/store.js';

/** Call once per test file: any unhandled rejection fails that file. */
export function guardUnhandledRejections() {
  const unhandled = [];
  process.on('unhandledRejection', (err) => unhandled.push(err));
  after(() => assert.deepEqual(unhandled, [], 'no unhandled rejections'));
}

export const report = (status, extra = {}) => `done\n<superagent-report>${JSON.stringify({ status, summary: `${status} summary`, ...extra })}</superagent-report>`;
export const ok = (status = 'ready', extra = {}) => ({ exitCode: 0, finalText: report(status, extra), sessionId: 'sess-1', error: null });

export async function waitFor(check, what = 'condition') {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * A scripted agent. Each run takes the next step: a result, a function returning one, or 'hold', which waits for
 * release(n) or for the abort signal.
 */
export function fakeAgents({ script = [], canResume = true, canAssess = true, assess = [], list, killStale } = {}) {
  const fake = {
    runs: [],
    commands: [],
    assessCalls: [],
    holds: [],
    list: list ?? [{ id: 'fake', label: 'Fake', installed: true, version: '1', canResume, canAssess, canCareful: true }],
    stale: [],
    order: [],
    nextPid: 1000,
    killStaleGroup: async (proc) => {
      fake.stale.push(proc);
      fake.order.push('kill');
      return killStale ? killStale(proc) : { killed: true };
    },
    detectAgents: async () => fake.list,
    buildCommand: (id, options) => ({ cmd: id, args: [], env: {}, stdin: options.prompt, options }),
    runAgent: (command, { signal, onEvent, cwd, onSpawn }) => {
      if (command.options.mode === 'assess') {
        fake.assessCalls.push({ command, cwd });
        const step = assess.shift() ?? { exitCode: 0, finalText: '' };
        return typeof step === 'function' ? step() : Promise.resolve(step);
      }
      fake.commands.push(command.options);
      fake.order.push('run');
      onSpawn?.({ pid: fake.nextPid, token: `token-${fake.nextPid}` });
      fake.nextPid += 1;
      fake.runs.push({ cwd });
      onEvent({ kind: 'text', text: 'working' });
      const step = script.shift() ?? ok();
      if (step === 'hold') {
        return new Promise((resolve) => {
          const finish = (result) => resolve(result);
          fake.holds.push(finish);
          signal.addEventListener('abort', () => finish({ exitCode: null, finalText: '', sessionId: null, error: 'aborted' }));
        });
      }
      return typeof step === 'function' ? step() : Promise.resolve(step);
    },
    parseReport: (text) => {
      const m = /<superagent-report>(.*)<\/superagent-report>/.exec(text ?? '');
      const parsed = m ? JSON.parse(m[1]) : null;
      return ['ready', 'question', 'blocked', 'failed', 'dropped'].includes(parsed?.status) ? parsed : null;
    },
    parseAssessment: (text) => {
      const m = /<superagent-assessment>(.*)<\/superagent-assessment>/.exec(text ?? '');
      return m ? JSON.parse(m[1]) : null;
    },
  };
  return fake;
}

export function fakeWorkdir(overrides = {}) {
  const fake = {
    prepared: [],
    baselines: [],
    snapshotResults: [],
    resolutions: 0,
    snapshots: [],
    applied: [],
    cleaned: [],
    shell: [],
    shellResults: [],
    inspectProject: async (path) => ({ path, name: 'demo', isGit: true, branch: 'main', hasGithubRemote: true, suggested: { prepareCommand: 'npm i', checkCommand: 'npm test' } }),
    prepare: async (project, ticket) => {
      fake.prepared.push(ticket.id);
      return { dir: `/work/${ticket.id}`, kind: 'worktree', branch: `superagent/${ticket.shortName}`, base: 'main', baseSha: 'abc', baselineFile: null };
    },
    runShell: async (command, options) => {
      fake.shell.push({ command, cwd: options.cwd, env: options.env });
      return fake.shellResults.shift() ?? { code: 0, output: 'ok' };
    },
    snapshot: async (workdir, msg) => {
      fake.snapshots.push(msg);
      return fake.snapshotResults.shift() ?? { committed: true, sha: 'def' };
    },
    diff: async () => ({ stat: { files: 1, additions: 1, deletions: 0 }, files: [], truncated: false }),
    applyToProject: async (project, work, options) => {
      fake.applied.push(options);
      return { ok: true, summary: 'Merged 1 file', branch: 'main' };
    },
    prepareConflictResolution: async () => {
      fake.resolutions += 1;
      return { files: ['a.js'], instructions: 'Markers are in a.js.' };
    },
    openPullRequest: async () => ({ url: 'https://example.test/pr/1' }),
    cleanup: async (project, workdir) => { fake.cleaned.push(workdir.dir); },
    captureBaseline: async (workdir) => { fake.baselines.push(workdir.dir); },
    ...overrides,
  };
  return fake;
}

export function fakeSourcesFactory() {
  const box = { started: 0, stopped: 0, onTrigger: null };
  const factory = ({ onTrigger }) => {
    box.onTrigger = onTrigger;
    return {
      start: () => { box.started += 1; },
      stop: () => { box.stopped += 1; },
      scanNow: async () => {},
      dropWatch: (id) => (box.dropWatch ? box.dropWatch(id) : Promise.resolve()),
    };
  };
  return { box, factory };
}

export async function setup({ script, canResume, canAssess, assess, list, killStale, workdirOverrides, projectPatch, settings, dir } = {}) {
  const stateDir = dir ?? mkdtempSync(join(tmpdir(), 'engine-test-'));
  const store = createStore(stateDir);
  const agents = fakeAgents({ script, canResume, canAssess, assess, list, killStale });
  const workdir = fakeWorkdir(workdirOverrides);
  const { box, factory } = fakeSourcesFactory();
  const engine = createEngine({ store, agents, workdir, sources: factory });
  if (settings) await engine.updateSettings(settings);
  await engine.start();
  const project = await engine.addProject('/repo');
  if (projectPatch) await engine.updateProject(project.id, projectPatch);
  const stageIs = (id, stage) => waitFor(() => engine.getTicket(id).stage === stage, `stage ${stage}, now ${engine.getTicket(id).stage}`);
  return { stateDir, store, agents, workdir, engine, project, box, stageIs };
}

export const trigger = (project, key = 'comment:a.js:1', source = 'comment') => ({
  projectId: project.id, key, source, title: 'A comment', detail: 'a.js:1: @agent fix',
});
export const accept = (title = 'Fix the thing') => ({
  exitCode: 0,
  finalText: `<superagent-assessment>${JSON.stringify({ decision: 'accept', title, scope: 'a.js', reason: 'clear', matchedRules: ['r1'] })}</superagent-assessment>`,
});
export const ignore = () => ({
  exitCode: 0,
  finalText: `<superagent-assessment>${JSON.stringify({ decision: 'ignore', title: 'x', scope: 'x', reason: 'vague', matchedRules: [] })}</superagent-assessment>`,
});

