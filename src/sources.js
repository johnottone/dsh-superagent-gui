import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createWatchFolders } from './engine/watch-folder.js';
import { git, tryGit } from './git.js';

const TICK_MS = 60_000;
const CHECK_TIMEOUT_MS = 30 * 60 * 1000;
// The bracket form, not \b: Apple's git grep -E matches nothing with \b.
const COMMENT_PATTERN = '@(agent|superagent)([^[:alnum:]_]|$)';
const COMMENT_REGEX = /@(agent|superagent)\b/;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.cache']);
const MAX_WALK_FILES = 50_000;
const MAX_WALK_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_COMMENTS = 200;
const MAX_LINE_CHARS = 500;
const TAIL_CHARS = 4000;

const sha1 = (text) => createHash('sha1').update(text).digest('hex');
const minutes = (n) => n * 60_000;

// git grep exits 1 when nothing matches, and that is not a failure.
const gitGrep = (cwd) => git(cwd, ['grep', '-I', '-z', '-n', '-E', COMMENT_PATTERN]).catch((err) => {
  if (err.exitCode === 1) return '';
  throw err;
});

const readHead = async (cwd) => (await tryGit(cwd, ['rev-parse', 'HEAD']))?.trim() ?? null;

function parseGrep(output) {
  return output.split('\n').filter(Boolean).map((row) => {
    const [file, line, text] = row.split('\0');
    return { file, line: Number(line), text };
  });
}

function matchesIn(file, content) {
  if (content.includes('\0')) return [];
  return content.split('\n').flatMap((text, i) => (COMMENT_REGEX.test(text) ? [{ file, line: i + 1, text }] : []));
}

/** ponytail: reads sequentially, which is slow near the limits but never holds more than one file in memory. */
async function walkComments(root) {
  const found = [];
  const dirs = [''];
  let files = 0;
  let bytes = 0;
  while (dirs.length) {
    const rel = dirs.pop();
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) dirs.push(path);
      } else if (entry.isFile()) {
        const { size } = await stat(join(root, path));
        files += 1;
        bytes += size;
        if (files > MAX_WALK_FILES || bytes > MAX_WALK_BYTES) {
          console.error(`Stopped looking for @agent comments in ${root}: the folder is over the size limit.`);
          return found;
        }
        if (size <= MAX_FILE_BYTES) found.push(...matchesIn(path, await readFile(join(root, path), 'utf8')));
      }
    }
  }
  return found;
}

function commentTrigger(projectId, { file, line, text }) {
  const trimmed = text.trim().slice(0, MAX_LINE_CHARS);
  return {
    projectId,
    key: `comment:${file}:${sha1(trimmed)}`,
    source: 'comment',
    title: `A comment for the agent in ${file}`,
    detail: `${file}:${line}: ${trimmed}`,
  };
}

/** Removes colours, numbers and spacing, so one failure keeps one key across timings, ports and line shifts. */
function normaliseTail(output) {
  return String(output)
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\d+(\.\d+)?/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-TAIL_CHARS);
}

function checkTrigger(project, output) {
  return {
    projectId: project.id,
    key: `check:${sha1(normaliseTail(output))}`,
    source: 'check',
    title: 'The project check is failing',
    detail: `Command: ${project.checkCommand}\n\nEnd of the output:\n${String(output).slice(-TAIL_CHARS)}`,
  };
}

export function createSources({ store, workdir, onTrigger, tickMs = TICK_MS }) {
  const lastCheck = new Map();
  const busy = new Set();
  const checks = new Map();
  const folders = createWatchFolders({ store, workdir, readHead });
  let timer = null;

  async function fire(triggers) {
    for (const trigger of triggers) await onTrigger(trigger);
  }

  async function scanComments(project) {
    const matches = project.isGit ? parseGrep(await gitGrep(project.path)) : await walkComments(project.path);
    await fire(matches.slice(0, MAX_COMMENTS).map((m) => commentTrigger(project.id, m)));
  }

  function noteWatchError(id, watchError) {
    const project = store.get().projects.find((p) => p.id === id);
    if (!project || (project.watchError ?? null) === watchError) return;
    store.update((s) => ({ ...s, projects: s.projects.map((p) => (p.id === id ? { ...p, watchError } : p)) }));
  }

  /** Runs in the watch folder, never the person's own. No folder means no check, and the reason is kept on the project. */
  async function runInWatchFolder(project, signal) {
    let folder;
    try {
      folder = await folders.ensure(project.id, signal);
    } catch (err) {
      if (signal.aborted) return null;
      console.error(`Could not set up the watch folder of ${project.name}:`, err);
      noteWatchError(project.id, `The check could not run: ${err.message.split('\n')[0]}`);
      return null;
    }
    noteWatchError(project.id, null);
    if (signal.aborted) return null;
    return workdir.runShell(project.checkCommand, { cwd: folder.dir, signal, timeoutMs: CHECK_TIMEOUT_MS });
  }

  async function runCheck(project) {
    lastCheck.set(project.id, Date.now());
    const controller = new AbortController();
    const done = runInWatchFolder(project, controller.signal);
    const settled = done.catch(() => {}).finally(() => checks.delete(project.id));
    checks.set(project.id, { controller, settled });
    const result = await done;
    if (result && result.code !== 0 && !controller.signal.aborted) await fire([checkTrigger(project, result.output)]);
  }

  const checkIsDue = (project) => Date.now() - (lastCheck.get(project.id) ?? 0) >= minutes(project.checkEveryMinutes);

  /** Each source fails on its own, so a broken check command cannot stop comments being found. */
  async function scan(project, { force }) {
    if (busy.has(project.id)) return;
    busy.add(project.id);
    const steps = [
      project.watchComments && (() => scanComments(project)),
      project.watchCheck && project.checkCommand && (force || checkIsDue(project)) && (() => runCheck(project)),
    ].filter(Boolean);
    try {
      for (const step of steps) {
        await step().catch((err) => console.error(`Could not scan ${project.name}:`, err));
      }
    } finally {
      busy.delete(project.id);
    }
  }

  /** Ends any check in progress, then removes the folder. For when watching is turned off or the project goes away. */
  async function dropWatch(projectId) {
    const running = checks.get(projectId);
    running?.controller.abort();
    await running?.settled;
    lastCheck.delete(projectId);
    await folders.drop(projectId);
  }

  function tick() {
    return Promise.all(store.get().projects.map(async (p) => {
      if (p.watchDir && !p.watchCheck) await dropWatch(p.id);
      await scan(p, { force: false });
    }));
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => console.error('Could not scan projects:', err));
    }, tickMs);
    timer.unref?.();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    for (const { controller } of checks.values()) controller.abort();
  }

  async function scanNow(projectId) {
    const project = store.get().projects.find((p) => p.id === projectId);
    if (!project) throw new Error('That project no longer exists.');
    await scan(project, { force: true });
  }

  return { start, stop, scanNow, dropWatch };
}
