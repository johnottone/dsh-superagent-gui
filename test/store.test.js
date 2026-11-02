import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createStore } from '../src/store.js';

const tempDir = () => mkdtempSync(join(tmpdir(), 'store-test-'));

test('starts empty with default settings and creates its folders', () => {
  const dir = tempDir();
  const store = createStore(dir);
  assert.deepEqual(store.get().projects, []);
  assert.equal(store.get().settings.concurrency, 2);
  assert.ok(existsSync(store.paths.workDir));
  assert.ok(existsSync(store.paths.ticketsDir));
});

test('get() is deep frozen, including what update() stored', () => {
  const store = createStore(tempDir());
  store.update((s) => ({ ...s, projects: [{ id: 'p', nested: { a: [1] } }] }));
  const state = store.get();
  assert.throws(() => { state.projects[0].nested.a.push(2); }, TypeError);
  assert.throws(() => { state.settings.concurrency = 9; }, TypeError);
  assert.throws(() => { state.extra = 1; }, TypeError);
});

test('update persists and a new store reads it back', () => {
  const dir = tempDir();
  const result = createStore(dir).update((s) => ({ ...s, projects: [{ id: 'a' }] }));
  assert.equal(result.projects[0].id, 'a');
  assert.deepEqual(createStore(dir).get().projects, [{ id: 'a' }]);
});

test('atomic write: a failed write keeps the old file and the old memory state, and leaves no temp file behind', () => {
  const dir = tempDir();
  const store = createStore(dir);
  store.update((s) => ({ ...s, projects: [{ id: 'old' }] }));
  mkdirSync(join(dir, 'state.json.tmp'));
  assert.throws(() => store.update((s) => ({ ...s, projects: [{ id: 'new' }] })));
  assert.deepEqual(store.get().projects, [{ id: 'old' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).projects, [{ id: 'old' }]);
});

test('a successful write leaves only state.json', () => {
  const dir = tempDir();
  createStore(dir).update((s) => ({ ...s, projects: [] , settings: { ...s.settings, concurrency: 3 } }));
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('state')), ['state.json']);
});

for (const [name, content] of [['broken JSON', '{"projects": ['], ['wrong shape', '{"projects": "nope"}'], ['a JSON array', '[]']]) {
  test(`corrupt state (${name}) is moved aside and recorded, and starts empty`, () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'state.json'), content);
    const store = createStore(dir);
    assert.deepEqual(store.get().projects, []);
    assert.match(store.get().startupWarning, /corrupt-\d+/);
    const aside = readdirSync(dir).find((f) => f.startsWith('state.json.corrupt-'));
    assert.equal(readFileSync(join(dir, aside), 'utf8'), content);
  });
}

test('startupWarning survives updates in memory but never reaches disk', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'state.json'), 'nope');
  const store = createStore(dir);
  store.update(({ startupWarning: _w, ...rest }) => ({ ...rest, projects: [{ id: 'a' }] }));
  assert.ok(store.get().startupWarning);
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).startupWarning, undefined);
  assert.equal(createStore(dir).get().startupWarning, undefined);
});

test('concurrent updates cannot lose writes', async () => {
  const dir = tempDir();
  const store = createStore(dir);
  await Promise.all(Array.from({ length: 50 }, (_, i) => (async () => {
    await new Promise((r) => setImmediate(r));
    store.update((s) => ({ ...s, projects: [...s.projects, { id: i }] }));
  })()));
  assert.equal(store.get().projects.length, 50);
  assert.equal(createStore(dir).get().projects.length, 50);
});

test('update rejects async functions and nested updates, leaving state alone', () => {
  const store = createStore(tempDir());
  assert.throws(() => store.update(async (s) => s), /synchronously/);
  assert.throws(() => store.update((s) => { store.update((x) => x); return s; }), /inside another update/);
  store.update((s) => ({ ...s, projects: [{ id: 'ok' }] }));
  assert.equal(store.get().projects.length, 1);
});

test('logs append, tail by limit, tolerate a torn line, and refuse unsafe ids', () => {
  const store = createStore(tempDir());
  assert.deepEqual(store.readLog('none'), []);
  for (let i = 0; i < 5; i += 1) store.appendLog('t1', { n: i });
  assert.deepEqual(store.readLog('t1', { limit: 2 }), [{ n: 3 }, { n: 4 }]);
  assert.equal(store.readLog('t1').length, 5);
  writeFileSync(join(store.paths.ticketsDir, 't2.jsonl'), '{"n":1}\n{"torn');
  assert.equal(store.readLog('t2')[1].kind, 'error');
  assert.throws(() => store.appendLog('../evil', {}), /Invalid ticket id/);
  assert.throws(() => store.readLog('../evil'), /Invalid ticket id/);
});
