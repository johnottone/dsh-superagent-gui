import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { cookieName, createServer } from '../src/server.js';

const TOKEN = 'a'.repeat(64);

function fakeEngine() {
  const calls = [];
  const listeners = new Set();
  const record = (name) => (...args) => {
    calls.push([name, ...args]);
    return { called: name };
  };
  const engine = {
    calls,
    listeners,
    emit: () => listeners.forEach((fn) => fn()),
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getTicket(id) {
      calls.push(['getTicket', id]);
      return id === 'missing' ? null : { id, workdir: engine.workdir };
    },
    workdir: null,
  };
  for (const name of ['view', 'addProject', 'updateProject', 'removeProject', 'updateSettings',
    'createTicket', 'getDiff', 'sendMessage', 'stopTicket', 'retryTicket', 'mergeTicket',
    'createPr', 'discardTicket', 'resolveConflict', 'startSuggestion', 'dismissSuggestion']) {
    engine[name] = record(name);
  }
  return engine;
}

// Raw http.request keeps the path byte-for-byte. fetch() would normalise "%2e%2e" and "..".
function raw(port, { method = 'GET', url = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: url, headers: { Host: `127.0.0.1:${port}`, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        const json = /json/.test(res.headers['content-type'] ?? '') ? JSON.parse(text) : null;
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('server routes', () => {
  let dir;
  let publicDir;
  let engine;
  let server;
  let port;
  let opened;
  const auth = () => ({ Cookie: `${cookieName(port)}=${TOKEN}` });
  const api = (method, url, body, headers = {}) => raw(port, {
    method,
    url,
    headers: { ...auth(), ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'superagent-server-'));
    publicDir = path.join(dir, 'public');
    mkdirSync(publicDir);
    writeFileSync(path.join(publicDir, 'index.html'), '<h1>home</h1>');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  beforeEach(async () => {
    engine = fakeEngine();
    opened = [];
    server = createServer({
      engine,
      token: TOKEN,
      publicDir,
      pickFolder: async () => ({ path: '/picked' }),
      openPath: async (target) => opened.push(target),
      heartbeatMs: 20,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    mock.restoreAll();
  });


  describe('routes map to the engine', () => {
    const cases = [
      ['GET', '/api/state', undefined, ['view']],
      ['POST', '/api/projects', { path: '/p' }, ['addProject', '/p']],
      ['PATCH', '/api/projects/p1', { autonomy: 'full', model: 'gpt-5.1' }, ['updateProject', 'p1', { autonomy: 'full', model: 'gpt-5.1' }]],
      ['DELETE', '/api/projects/p1', undefined, ['removeProject', 'p1']],
      ['PATCH', '/api/settings', { concurrency: 3, defaultAgent: null }, ['updateSettings', { concurrency: 3, defaultAgent: null }]],
      ['POST', '/api/tickets', { projectId: 'p1', text: 'hi', agent: 'codex', model: '' }, ['createTicket', { projectId: 'p1', text: 'hi', agent: 'codex', model: '' }]],
      ['GET', '/api/tickets/t1', undefined, ['getTicket', 't1']],
      ['GET', '/api/tickets/t1/diff', undefined, ['getDiff', 't1']],
      ['POST', '/api/tickets/t1/message', { text: 'go on' }, ['sendMessage', 't1', 'go on']],
      ['POST', '/api/tickets/t1/stop', undefined, ['stopTicket', 't1']],
      ['POST', '/api/tickets/t1/retry', {}, ['retryTicket', 't1']],
      ['POST', '/api/tickets/t1/merge', undefined, ['mergeTicket', 't1', {}]],
      ['POST', '/api/tickets/t1/merge', { branch: 'feature/a.b' }, ['mergeTicket', 't1', { branch: 'feature/a.b' }]],
      ['POST', '/api/tickets/t1/resolve', undefined, ['resolveConflict', 't1']],
      ['POST', '/api/tickets/t1/pr', undefined, ['createPr', 't1']],
      ['POST', '/api/tickets/t1/discard', undefined, ['discardTicket', 't1']],
      ['POST', '/api/suggestions/s1/start', undefined, ['startSuggestion', 's1']],
      ['POST', '/api/suggestions/s1/dismiss', undefined, ['dismissSuggestion', 's1']],
    ];
    for (const [method, url, body, expected] of cases) {
      it(`${method} ${url} calls ${expected[0]}`, async () => {
        const res = await api(method, url, body);
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.ok, true);
        assert.deepEqual(engine.calls, [expected]);
      });
    }

    it('POST /api/fs/pick uses the injected picker', async () => {
      const res = await api('POST', '/api/fs/pick');
      assert.deepEqual(res.json, { ok: true, data: { path: '/picked' } });
    });

    it('POST /api/tickets/:id/open opens what engine.openTarget names', async () => {
      engine.openTarget = (id) => {
        engine.calls.push(['openTarget', id]);
        return dir;
      };
      const res = await api('POST', '/api/tickets/t1/open');
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(engine.calls, [['openTarget', 't1']]);
      assert.deepEqual(opened, [dir]);
    });

    it('open passes on an engine refusal, and answers 409 for a folder that has gone', async () => {
      engine.openTarget = () => {
        throw Object.assign(new Error('Nothing to open.'), { status: 409 });
      };
      assert.deepEqual((await api('POST', '/api/tickets/t1/open')).json, { ok: false, error: 'Nothing to open.' });
      engine.openTarget = () => path.join(dir, 'gone');
      assert.equal((await api('POST', '/api/tickets/t1/open')).status, 409);
      assert.deepEqual(opened, []);
    });
  });

  describe('validation', () => {
    const bad = [
      ['POST', '/api/projects', {}],
      ['POST', '/api/projects', { path: 5 }],
      ['POST', '/api/projects', { path: '' }],
      ['POST', '/api/projects', { path: 'x'.repeat(4097) }],
      ['POST', '/api/projects', { path: '/a\0b' }],
      ['POST', '/api/projects', { path: '/a', extra: 1 }],
      ['PATCH', '/api/projects/p1', { autonomy: 'yolo' }],
      ['PATCH', '/api/projects/p1', { path: '/other' }],
      ['PATCH', '/api/projects/p1', { id: 'other' }],
      ['PATCH', '/api/projects/p1', { agent: 'rm' }],
      ['PATCH', '/api/projects/p1', { model: '--dangerously-skip-permissions' }],
      ['PATCH', '/api/projects/p1', { prepareCommand: 1 }],
      ['PATCH', '/api/projects/p1', { checkCommand: 'x'.repeat(4097) }],
      ['PATCH', '/api/projects/p1', { acceptMode: 'always' }],
      ['PATCH', '/api/projects/p1', { rules: 'x'.repeat(20001) }],
      ['PATCH', '/api/projects/p1', { watchComments: 'yes' }],
      ['PATCH', '/api/projects/p1', { watchCheck: 1 }],
      ['PATCH', '/api/projects/p1', { checkEveryMinutes: 0 }],
      ['PATCH', '/api/projects/p1', { checkEveryMinutes: 1.5 }],
      ['PATCH', '/api/settings', { concurrency: 0 }],
      ['PATCH', '/api/settings', { concurrency: '2' }],
      ['PATCH', '/api/settings', { defaultAgent: 'nope' }],
      ['PATCH', '/api/settings', { customCommand: 'x'.repeat(4097) }],
      ['PATCH', '/api/settings', { __proto__: null, constructor: 'x' }],
      ['POST', '/api/tickets', { text: 'hi' }],
      ['POST', '/api/tickets', { projectId: '../x', text: 'hi' }],
      ['POST', '/api/tickets', { projectId: 'p1' }],
      ['POST', '/api/tickets', { projectId: 'p1', text: '   ' }],
      ['POST', '/api/tickets', { projectId: 'p1', text: 'x'.repeat(100001) }],
      ['POST', '/api/tickets', { projectId: 'p1', text: 'hi', agent: 'nope' }],
      ['POST', '/api/tickets', { projectId: 'p1', text: 'hi', model: '-x' }],
      ['POST', '/api/tickets/t1/message', { text: '' }],
      ['POST', '/api/tickets/t1/message', { text: ['hi'] }],
      ['POST', '/api/tickets/t1/merge', { branch: '--upload-pack=x' }],
      ['POST', '/api/tickets/t1/merge', { branch: 5 }],
      ['POST', '/api/tickets/t1/merge', { branch: '' }],
      ['POST', '/api/tickets/t1/merge', { branch: 'a b' }],
      ['POST', '/api/tickets/t1/merge', { branch: 'x'.repeat(256) }],
      ['POST', '/api/tickets/t1/merge', { other: 'x' }],
    ];
    for (const [method, url, body] of bad) {
      const label = JSON.stringify(body).slice(0, 60);
      it(`${method} ${url} refuses ${label}`, async () => {
        const res = await api(method, url, body);
        assert.equal(res.status, 400, res.text);
        assert.equal(res.json.ok, false);
        assert.equal(typeof res.json.error, 'string');
        assert.deepEqual(engine.calls, []);
      });
    }

    for (const body of ['{not json', '[1]', 'null', '"text"']) {
      it(`refuses the body ${body}`, async () => {
        const res = await raw(port, {
          method: 'POST',
          url: '/api/projects',
          headers: { ...auth(), 'Content-Type': 'application/json' },
          body,
        });
        assert.equal(res.status, 400);
        assert.equal(res.json.ok, false);
      });
    }

    for (const id of ['..%2f..', 'a.b', 'a%00', '%2e%2e', 'x'.repeat(65)]) {
      it(`refuses the id ${id.slice(0, 20)}`, async () => {
        const res = await api('GET', `/api/tickets/${id}`);
        assert.equal(res.status, 400);
        assert.deepEqual(engine.calls, []);
      });
    }
  });


  describe('errors', () => {
    it('answers 404 in the envelope for an unknown route, 405 for a wrong method', async () => {
      const unknown = await api('GET', '/api/nope');
      assert.equal(unknown.status, 404);
      assert.equal(unknown.json.ok, false);
      const wrong = await api('DELETE', '/api/state', undefined, { 'Content-Type': 'application/json' });
      assert.equal(wrong.status, 405);
      assert.equal(wrong.json.ok, false);
    });

    it('answers 404 for a null ticket', async () => {
      assert.equal((await api('GET', '/api/tickets/missing')).status, 404);
    });

    it('uses err.status and the message of a deliberate engine error', async () => {
      engine.mergeTicket = () => {
        throw Object.assign(new Error('Commit your changes first.'), { status: 409 });
      };
      const res = await api('POST', '/api/tickets/t1/merge');
      assert.equal(res.status, 409);
      assert.deepEqual(res.json, { ok: false, error: 'Commit your changes first.' });
    });

    it('answers 400 when adding a folder that the engine refuses', async () => {
      engine.addProject = async () => {
        throw new Error('The folder /x does not exist. Check the path and try again.');
      };
      const res = await api('POST', '/api/projects', { path: '/x' });
      assert.equal(res.status, 400);
      assert.match(res.json.error, /does not exist/);
    });

    it('maps a "not found" engine error to 404', async () => {
      engine.stopTicket = () => {
        throw new Error('Ticket not found.');
      };
      assert.equal((await api('POST', '/api/tickets/t1/stop')).status, 404);
    });

    for (const [label, err] of [
      ['TypeError', new TypeError('secret detail /Users/me/x')],
      ['system error', Object.assign(new Error('EACCES: /Users/me/secret'), { code: 'EACCES' })],
    ]) {
      it(`hides a ${label} behind a generic 500`, async () => {
        const logged = mock.method(console, 'error', () => {});
        engine.view = async () => {
          throw err;
        };
        const res = await api('GET', '/api/state');
        assert.equal(res.status, 500);
        assert.equal(res.json.ok, false);
        assert.doesNotMatch(res.text, /secret|\/Users|at .*\.js/);
        assert.equal(logged.mock.callCount(), 1);
      });
    }

    it('never sends the stack of a plain error', async () => {
      mock.method(console, 'error', () => {});
      engine.view = () => {
        throw new Error('Could not read state.\n    at thing (/Users/me/x.js:1:1)');
      };
      const res = await api('GET', '/api/state');
      assert.equal(res.status, 500);
      assert.deepEqual(res.json, { ok: false, error: 'Could not read state.' });
    });
  });


  describe('events', () => {
    function openStream() {
      return new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: '/api/events', headers: { Host: `127.0.0.1:${port}`, ...auth() },
        }, (res) => resolve({ req, res }));
        req.on('error', reject);
        req.end();
      });
    }
    const waitFor = (res, re) => new Promise((resolve) => {
      let seen = '';
      const onData = (chunk) => {
        seen += chunk;
        if (re.test(seen)) {
          res.off('data', onData);
          resolve(seen);
        }
      };
      res.on('data', onData);
    });

    it('sends change events and heartbeats, then cleans up on disconnect', async () => {
      const { req, res } = await openStream();
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /text\/event-stream/);
      res.setEncoding('utf8');
      await waitFor(res, /: connected/);
      assert.equal(engine.listeners.size, 1);

      const change = waitFor(res, /event: change\ndata: /);
      engine.emit();
      await change;
      await waitFor(res, /: heartbeat/);

      res.on('error', () => {}); // The client side tears down its own socket here.
      req.on('error', () => {});
      req.destroy();
      await new Promise((resolve) => {
        const poll = setInterval(() => {
          if (engine.listeners.size === 0) {
            clearInterval(poll);
            resolve();
          }
        }, 5);
      });
      assert.equal(engine.listeners.size, 0);
      assert.doesNotThrow(() => engine.emit());
    });
  });

});
