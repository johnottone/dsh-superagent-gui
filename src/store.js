import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATE_FILE = 'state.json';
const LOG_TAIL_BYTES = 4 * 1024 * 1024;
const SAFE_ID = /^[\w-]+$/;

function emptyState() {
  return {
    settings: { concurrency: 2, defaultAgent: null, customCommand: '' },
    projects: [],
    tickets: [],
    suggestions: [],
  };
}

function deepFreeze(value) {
  // A frozen subtree was frozen by an earlier call, so unchanged branches cost nothing.
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value).forEach(deepFreeze);
  return value;
}

function parseState(raw) {
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  const empty = emptyState();
  for (const key of ['projects', 'tickets', 'suggestions']) {
    if (parsed[key] !== undefined && !Array.isArray(parsed[key])) throw new Error(`${key} is not a list`);
  }
  const { startupWarning: _stale, ...rest } = parsed;
  return { ...empty, ...rest, settings: { ...empty.settings, ...parsed.settings } };
}

function loadState(stateFile) {
  let raw;
  try {
    raw = readFileSync(stateFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return emptyState();
    throw new Error(`Could not read ${stateFile}: ${err.message}. Check the file's permissions, then start again.`);
  }
  try {
    return parseState(raw);
  } catch (err) {
    const aside = `${stateFile}.corrupt-${Date.now()}`;
    renameSync(stateFile, aside);
    const startupWarning = `The saved state could not be read (${err.message}), so this started empty. The old file was kept at ${aside}.`;
    console.error(startupWarning);
    return { ...emptyState(), startupWarning };
  }
}

function assertSafeId(ticketId) {
  if (typeof ticketId !== 'string' || !SAFE_ID.test(ticketId)) throw new Error(`Invalid ticket id: ${ticketId}`);
}

function readTail(file) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString('utf8');
    return length < size ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

function parseLogLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { kind: 'error', text: 'An unreadable line was skipped in this log.' };
  }
}

export function createStore(stateDir) {
  const paths = { stateDir, workDir: join(stateDir, 'work'), ticketsDir: join(stateDir, 'tickets') };
  for (const dir of Object.values(paths)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(stateDir, STATE_FILE);
  const tempFile = `${stateFile}.tmp`;
  let state = deepFreeze(loadState(stateFile));
  let updating = false;

  function persist(next) {
    const { startupWarning: _memoryOnly, ...onDisk } = next;
    writeFileSync(tempFile, JSON.stringify(onDisk, null, 2), { mode: 0o600, flush: true });
    try {
      renameSync(tempFile, stateFile);
    } catch (err) {
      rmSync(tempFile, { force: true });
      throw err;
    }
  }

  function update(fn) {
    if (updating) throw new Error('store.update cannot be called from inside another update');
    updating = true;
    try {
      const next = fn(state);
      if (next === state) return state;
      if (next === null || typeof next !== 'object' || typeof next.then === 'function') {
        throw new Error('store.update needs a function that synchronously returns the new state');
      }
      persist(next);
      const { startupWarning } = state;
      state = deepFreeze(startupWarning ? { ...next, startupWarning } : next);
      return state;
    } finally {
      updating = false;
    }
  }

  function appendLog(ticketId, event) {
    assertSafeId(ticketId);
    appendFileSync(join(paths.ticketsDir, `${ticketId}.jsonl`), `${JSON.stringify(event)}\n`);
  }

  function readLog(ticketId, { limit } = {}) {
    assertSafeId(ticketId);
    let text;
    try {
      text = readTail(join(paths.ticketsDir, `${ticketId}.jsonl`));
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const lines = text.split('\n').filter(Boolean);
    return (limit ? lines.slice(-limit) : lines).map(parseLogLine);
  }

  return { get: () => state, update, appendLog, readLog, paths };
}
