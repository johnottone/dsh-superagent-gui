import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { nativePickFolder, openCommand } from '../bin/superagent.js';
import { cookieName, createServer, isLoopback, tokensMatch } from '../src/server.js';

const TOKEN = 'a'.repeat(64);
const TICKET = 'ticket_1';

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
    'createPr', 'discardTicket', 'startSuggestion', 'dismissSuggestion']) {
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

describe('server security', () => {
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
    mkdirSync(path.join(publicDir, 'sub'), { recursive: true });
    writeFileSync(path.join(publicDir, 'index.html'), '<h1>home</h1>');
    writeFileSync(path.join(publicDir, 'app.js'), 'export {};');
    writeFileSync(path.join(publicDir, '.hidden'), 'secret');
    writeFileSync(path.join(dir, 'secret.txt'), 'TOP SECRET');
    symlinkSync(path.join(dir, 'secret.txt'), path.join(publicDir, 'link.txt'));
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


  describe('request gate', () => {
    for (const host of ['evil.example', 'evil.example:PORT', '127.0.0.1:1', 'localhost', '[::1]:PORT']) {
      it(`rejects Host ${host}`, async () => {
        const res = await api('GET', '/api/state', undefined, { Host: host.replace('PORT', port) });
        assert.equal(res.status, 403);
        assert.equal(res.json.ok, false);
        assert.equal(engine.calls.length, 0);
      });
    }

    it('rejects a wrong Host on static files too', async () => {
      const res = await raw(port, { headers: { Host: 'evil.example' } });
      assert.equal(res.status, 403);
    });

    it('accepts localhost and 127.0.0.1 with the right port', async () => {
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
        const res = await api('GET', '/api/state', undefined, { Host: host });
        assert.equal(res.status, 200);
      }
    });

    it('rejects /api with a missing or wrong cookie', async () => {
      const missing = await raw(port, { url: '/api/state' });
      assert.equal(missing.status, 401);
      assert.equal(missing.json.ok, false);
      const wrong = await raw(port, { url: '/api/state', headers: { Cookie: `${cookieName(port)}=nope` } });
      assert.equal(wrong.status, 401);
      const events = await raw(port, { url: '/api/events' });
      assert.equal(events.status, 401);
      assert.equal(engine.calls.length, 0);
    });

    it('rejects a cross-origin Origin on a mutation', async () => {
      for (const origin of ['https://evil.example', 'null', `http://localhost:${port}`]) {
        const res = await api('POST', '/api/projects', { path: '/x' }, { Origin: origin });
        assert.equal(res.status, 403, origin);
      }
      assert.equal(engine.calls.length, 0);
    });

    it('accepts a same-origin Origin on a mutation', async () => {
      const res = await api('POST', '/api/projects', { path: '/x' }, { Origin: `http://127.0.0.1:${port}` });
      assert.equal(res.status, 200);
    });

    it('rejects a non-JSON content type on a mutation', async () => {
      for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp', undefined]) {
        const headers = { ...auth(), ...(type ? { 'Content-Type': type } : {}) };
        const res = await raw(port, { method: 'POST', url: '/api/projects', headers, body: '{"path":"/x"}' });
        assert.equal(res.status, 415, String(type));
      }
      assert.equal(engine.calls.length, 0);
    });

    it('rejects an oversized body by Content-Length and when chunked', async () => {
      const big = JSON.stringify({ text: 'x'.repeat(1024 * 1024 + 1) });
      const sized = await api('POST', `/api/tickets/${TICKET}/message`, JSON.parse(big));
      assert.equal(sized.status, 413);
      const chunked = await raw(port, {
        method: 'POST',
        url: `/api/tickets/${TICKET}/message`,
        headers: { ...auth(), 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
        body: big,
      });
      assert.equal(chunked.status, 413);
      assert.equal(chunked.json.ok, false);
      assert.equal(engine.calls.length, 0);
    });

    it('sets a strict CSP on every response', async () => {
      for (const url of ['/', '/api/state', '/nope']) {
        const { headers } = await raw(port, { url });
        assert.match(headers['content-security-policy'], /default-src 'none'/);
        assert.match(headers['content-security-policy'], /script-src 'self'(;|$)/);
        assert.doesNotMatch(headers['content-security-policy'], /unsafe|\*|https?:/);
      }
    });
  });


  describe('sign in', () => {
    it('sets an HttpOnly SameSite=Strict cookie and redirects to /', async () => {
      const res = await raw(port, { url: `/?token=${TOKEN}` });
      assert.equal(res.status, 302);
      assert.equal(res.headers.location, '/');
      const [cookie] = res.headers['set-cookie'];
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /SameSite=Strict/);
      const pair = cookie.split(';')[0];
      const state = await raw(port, { url: '/api/state', headers: { Cookie: pair } });
      assert.equal(state.status, 200);
    });

    it('refuses a wrong token without setting a cookie', async () => {
      const res = await raw(port, { url: '/?token=wrong' });
      assert.equal(res.status, 401);
      assert.equal(res.headers['set-cookie'], undefined);
    });

    it('compares tokens in constant time, also for different lengths', async () => {
      const spy = mock.method(crypto, 'timingSafeEqual');
      assert.equal(tokensMatch(TOKEN, TOKEN), true);
      assert.equal(tokensMatch('short', TOKEN), false);
      assert.equal(spy.mock.callCount(), 2);
      await raw(port, { url: '/api/state', headers: { Cookie: `${cookieName(port)}=x` } });
      assert.equal(spy.mock.callCount(), 3);
      await raw(port, { url: '/?token=x' });
      assert.equal(spy.mock.callCount(), 4);
    });
  });


  describe('/api/health', () => {
    it('answers without a cookie and gives out only the app name and pid', async () => {
      const res = await raw(port, { url: '/api/health' });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { ok: true, data: { app: 'dsh-superagent-gui', pid: process.pid } });
      assert.equal(res.headers['set-cookie'], undefined);
      assert.doesNotMatch(res.text, new RegExp(TOKEN));
      assert.deepEqual(engine.calls, []);
    });

    it('still applies the Host check', async () => {
      const res = await raw(port, { url: '/api/health', headers: { Host: 'evil.example' } });
      assert.equal(res.status, 403);
    });

    it('opens up only GET on exactly that path', async () => {
      const post = await raw(port, { method: 'POST', url: '/api/health', headers: { 'Content-Type': 'application/json' } });
      assert.equal(post.status, 401);
      assert.equal((await raw(port, { url: '/api/health/x' })).status, 401);
    });
  });

  describe('dev-no-auth', () => {
    it('skips the cookie on a loopback socket, yet keeps the Host and Origin checks', async () => {
      const open = createServer({ engine, token: TOKEN, publicDir, devNoAuth: true });
      await new Promise((resolve) => open.listen(0, '127.0.0.1', resolve));
      const openPort = open.address().port;
      try {
        assert.equal((await raw(openPort, { url: '/api/state' })).status, 200);
        const rebinding = await raw(openPort, { url: '/api/state', headers: { Host: 'evil.example' } });
        assert.equal(rebinding.status, 403);
        const crossSite = await raw(openPort, { url: '/api/state', headers: { Origin: 'https://evil.example' } });
        assert.equal(crossSite.status, 403);
      } finally {
        open.closeAllConnections();
        await new Promise((resolve) => open.close(resolve));
      }
    });

    it('recognises only loopback addresses', () => {
      for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopback(a), true, a);
      for (const a of ['0.0.0.0', '192.168.1.2', '::', undefined]) assert.equal(isLoopback(a), false, String(a));
    });
  });


  describe('static files', () => {
    it('serves index and assets with a content type', async () => {
      const home = await raw(port, { url: '/' });
      assert.equal(home.status, 200);
      assert.match(home.headers['content-type'], /text\/html/);
      const js = await raw(port, { url: '/app.js?v=1' });
      assert.equal(js.status, 200);
      assert.match(js.headers['content-type'], /javascript/);
    });

    for (const url of [
      '/../secret.txt', '/sub/../../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt',
      '/..%2fsecret.txt', '/%252e%252e/secret.txt', '/..%5csecret.txt', '/sub/..%2f..%2fsecret.txt',
      '/.hidden', '/link.txt', '/%00', '/sub', '/nope.js',
    ]) {
      it(`does not serve ${url}`, async () => {
        const res = await raw(port, { url });
        assert.equal(res.status, 404);
        assert.doesNotMatch(res.text, /TOP SECRET|secret$/);
      });
    }

    it('answers 400 for malformed percent encoding', async () => {
      assert.equal((await raw(port, { url: '/%E0%A4%A' })).status, 400);
    });

    it('refuses other methods', async () => {
      assert.equal((await raw(port, { method: 'POST', url: '/' })).status, 405);
    });
  });


  describe('/api/fs', () => {
    let tree;
    before(() => {
      tree = path.join(dir, 'tree');
      mkdirSync(path.join(tree, 'zeta'), { recursive: true });
      mkdirSync(path.join(tree, 'alpha', '.git'), { recursive: true });
      mkdirSync(path.join(tree, '.hidden'));
      writeFileSync(path.join(tree, 'file.txt'), 'x');
      symlinkSync(path.join(tree, 'zeta'), path.join(tree, 'linked'));
      symlinkSync(path.join(tree, 'nowhere'), path.join(tree, 'dangling'));
    });

    const fsUrl = (p) => `/api/fs?path=${encodeURIComponent(p)}`;

    it('lists only visible folders, with parent and isGit', async () => {
      const { json } = await api('GET', fsUrl(tree));
      assert.equal(json.data.path, tree);
      assert.equal(json.data.parent, dir);
      assert.deepEqual(json.data.dirs, [
        { name: 'alpha', path: path.join(tree, 'alpha'), isGit: true },
        { name: 'linked', path: path.join(tree, 'linked'), isGit: false },
        { name: 'zeta', path: path.join(tree, 'zeta'), isGit: false },
      ]);
    });

    it('defaults to the home folder', async () => {
      const { json } = await api('GET', '/api/fs');
      assert.equal(json.data.path, os.homedir());
    });

    it('gives a null parent at the root', async () => {
      const { json } = await api('GET', fsUrl('/'));
      assert.equal(json.data.parent, null);
    });

    it('answers 404 for a missing folder or a file, 400 for a relative path', async () => {
      assert.equal((await api('GET', fsUrl(path.join(tree, 'gone')))).status, 404);
      assert.equal((await api('GET', fsUrl(path.join(tree, 'file.txt')))).status, 404);
      assert.equal((await api('GET', fsUrl('relative/path'))).status, 400);
      assert.equal((await api('GET', fsUrl('/a\0b'))).status, 400);
    });

    it('handles an unreadable folder gracefully', { skip: process.getuid?.() === 0 && 'root reads anything' }, async () => {
      const locked = path.join(dir, 'locked');
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        const res = await api('GET', fsUrl(locked));
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, { path: locked, parent: dir, dirs: [], unreadable: true });
      } finally {
        chmodSync(locked, 0o700);
      }
    });
  });


  describe('OS helpers', () => {
    it('builds the open command as an argument array, so a path is never parsed by a shell', () => {
      const nasty = '/tmp/a b; rm -rf ~ $(x)';
      assert.deepEqual(openCommand(nasty, 'darwin'), { cmd: 'open', args: [nasty] });
      assert.deepEqual(openCommand(nasty, 'linux'), { cmd: 'xdg-open', args: [nasty] });
      assert.deepEqual(openCommand(nasty, 'win32'), { cmd: 'explorer', args: [nasty] });
    });

    it('reports the picker as unavailable with no display or an unknown platform', async () => {
      assert.deepEqual(await nativePickFolder('linux', {}), { path: null, unavailable: true });
      assert.deepEqual(await nativePickFolder('plan9', {}), { path: null, unavailable: true });
    });
  });
});
