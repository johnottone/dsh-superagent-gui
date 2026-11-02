import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { devNoAuthProblem, findLiveInstance, loadToken, nodeVersionOk, parseCli } from '../bin/superagent.js';
import { cookieName } from '../src/server.js';

const BIN = fileURLToPath(new URL('../bin/superagent.js', import.meta.url));
const COMMAND = fileURLToPath(new URL('../Superagent.command', import.meta.url));

function run(args, env, onLine) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      onLine?.(stdout, child);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('bin', () => {
  let home;
  before(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'superagent-bin-'));
  });
  after(() => rmSync(home, { recursive: true, force: true }));
  const fresh = () => mkdtempSync(path.join(home, 'state-'));

  it('accepts Node 22.12 and newer only', () => {
    for (const v of ['v22.12.0', 'v22.22.3', 'v23.0.0', 'v24.1.0']) assert.equal(nodeVersionOk(v), true, v);
    for (const v of ['v22.11.9', 'v20.19.0', 'v18.0.0']) assert.equal(nodeVersionOk(v), false, v);
  });

  describe('arguments', () => {
    it('parses the folder and flags', () => {
      assert.deepEqual(parseCli(['/x', '--port', '4000', '--no-open']), {
        port: 4000, folder: '/x', open: false, devNoAuth: false, help: false,
      });
      assert.deepEqual(parseCli([]), { port: null, folder: null, open: true, devNoAuth: false, help: false });
    });

    it('refuses a bad port or an unknown flag with exit code 2', async () => {
      for (const args of [['--port', 'abc'], ['--port', '70000'], ['--host', '0.0.0.0'], ['a', 'b']]) {
        const { code, stderr } = await run(args, { SUPERAGENT_HOME: fresh(), HOME: home });
        assert.equal(code, 2, args.join(' '));
        assert.match(stderr, /Usage/);
      }
    });
  });

  describe('--dev-no-auth', () => {
    it('is refused off loopback or without an explicit SUPERAGENT_HOME', () => {
      assert.match(devNoAuthProblem('0.0.0.0', { SUPERAGENT_HOME: '/x' }), /loopback/);
      assert.match(devNoAuthProblem('127.0.0.1', {}), /SUPERAGENT_HOME/);
      assert.equal(devNoAuthProblem('127.0.0.1', { SUPERAGENT_HOME: '/x' }), null);
    });

    it('makes the launcher exit 1 without SUPERAGENT_HOME, before writing state', async () => {
      const fakeHome = fresh();
      const { code, stderr } = await run(['--dev-no-auth', '--no-open'], { HOME: fakeHome });
      assert.equal(code, 1);
      assert.match(stderr, /SUPERAGENT_HOME/);
      assert.equal(existsSync(path.join(fakeHome, '.dsh-superagent-gui')), false);
    });
  });

  describe('token', () => {
    it('is created at mode 600, stays the same on the next load, and repairs loose permissions', () => {
      const dir = fresh();
      const token = loadToken(dir);
      assert.match(token, /^[a-f0-9]{64}$/);
      assert.equal(statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
      assert.equal(loadToken(dir), token);
      chmodSync(path.join(dir, 'token'), 0o644);
      assert.equal(loadToken(dir), token);
      assert.equal(statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
    });

    it('replaces a damaged token, at mode 600', () => {
      const dir = fresh();
      writeFileSync(path.join(dir, 'token'), 'junk', { mode: 0o644 });
      const token = loadToken(dir);
      assert.match(token, /^[a-f0-9]{64}$/);
      assert.equal(readFileSync(path.join(dir, 'token'), 'utf8'), token);
      assert.equal(statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
    });
  });

  describe('real launch', () => {
    const quietEnv = (dir, extra = {}) => ({
      SUPERAGENT_HOME: dir,
      HOME: home,
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      ...extra,
    });
    const freePort = async () => {
      const probe = http.createServer();
      await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const { port } = probe.address();
      await new Promise((resolve) => probe.close(resolve));
      return port;
    };

    const whileRunning = async (args, env, verify) => {
      let checks = null;
      const result = await run(args, env, (out, child) => {
        if (!checks && out.includes('Press Ctrl+C')) {
          checks = verify(child).catch((err) => {
            child.kill('SIGKILL');
            throw err;
          });
        }
      });
      await checks;
      return result;
    };

    it('serves, adds the folder, answers a second launch, and stops cleanly on SIGINT', async () => {
      const dir = fresh();
      const folder = fresh();
      const port = await freePort();
      const verify = async (child) => {
        const token = readFileSync(path.join(dir, 'token'), 'utf8');
        assert.equal(statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
        const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
          headers: { Cookie: `${cookieName(port)}=${token}` },
        });
        const { data } = await res.json();
        assert.deepEqual(data.projects.map((p) => p.path), [folder]);
        const second = await run(['--no-open'], quietEnv(dir));
        assert.equal(second.code, 0);
        assert.ok(second.stdout.includes(`http://127.0.0.1:${port}/?token=${token}`), second.stdout);
        const denied = await fetch(`http://127.0.0.1:${port}/api/state`);
        assert.equal(denied.status, 401);
        child.kill('SIGINT');
      };
      const first = await whileRunning(['--no-open', '--port', String(port), folder], quietEnv(dir), verify);
      assert.equal(first.code, 0, first.stderr);
      assert.equal(existsSync(path.join(dir, 'server.json')), false);
      assert.equal(existsSync(path.join(dir, 'state.json')), true);
    });

    it('--dev-no-auth with SUPERAGENT_HOME serves /api without a cookie', async () => {
      const port = await freePort();
      const verify = async (child) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/state`);
        assert.equal(res.status, 200);
        child.kill('SIGTERM');
      };
      const { code, stderr } = await whileRunning(['--no-open', '--dev-no-auth', '--port', String(port)], quietEnv(fresh()), verify);
      assert.equal(code, 0, stderr);
    });

    it('fails clearly when an explicit --port is taken', async () => {
      const taken = http.createServer();
      await new Promise((resolve) => taken.listen(0, '127.0.0.1', resolve));
      const { code, stderr } = await run(['--no-open', '--port', String(taken.address().port)], quietEnv(fresh()));
      await new Promise((resolve) => taken.close(resolve));
      assert.equal(code, 1);
      assert.match(stderr, /is in use/);
    });
  });

  describe('live instance detection', () => {
    const fakeServer = (handler) => new Promise((resolve) => {
      const server = http.createServer(handler);
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
    const healthReply = (res, data) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data }));
    };
    const stateWith = (info) => {
      const dir = fresh();
      writeFileSync(path.join(dir, 'server.json'), JSON.stringify(info));
      return dir;
    };
    const closed = (server) => new Promise((resolve) => server.close(resolve));
    const deadPid = async () => {
      const child = spawn(process.execPath, ['-e', '']);
      await new Promise((resolve) => child.on('close', resolve));
      return child.pid;
    };

    let server;
    let port;
    let dir;
    let token;
    let posted;
    before(async () => {
      dir = fresh();
      token = loadToken(dir);
      posted = [];
      server = await fakeServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          if (req.method === 'POST') posted.push({ body, cookie: req.headers.cookie });
          healthReply(res, { app: 'dsh-superagent-gui', pid: process.pid });
        });
      });
      port = server.address().port;
      writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ port, pid: process.pid }));
    });
    after(() => closed(server));

    it('finds a live server whose health pid matches server.json', async () => {
      assert.equal(await findLiveInstance(dir), port);
    });

    it('never sends the token to a squatter on a stale port', async () => {
      const seen = [];
      for (const reply of [{ app: 'dsh-superagent-gui', pid: 1 }, { app: 'other', pid: process.pid }, {}]) {
        const squatter = await fakeServer((req, res) => {
          seen.push(req.headers.cookie, req.url);
          healthReply(res, reply);
        });
        const state = stateWith({ port: squatter.address().port, pid: process.pid });
        assert.equal(await findLiveInstance(state), null, JSON.stringify(reply));
        await closed(squatter);
      }
      assert.deepEqual(seen, [undefined, '/api/health', undefined, '/api/health', undefined, '/api/health']);
    });

    it('does not contact the port when the recorded process is gone', async () => {
      let contacted = false;
      const squatter = await fakeServer((req, res) => {
        contacted = true;
        healthReply(res, { app: 'dsh-superagent-gui', pid: 0 });
      });
      const state = stateWith({ port: squatter.address().port, pid: await deadPid() });
      assert.equal(await findLiveInstance(state), null);
      await closed(squatter);
      assert.equal(contacted, false);
    });

    it('treats missing, damaged and stale server.json as not live', async () => {
      assert.equal(await findLiveInstance(fresh()), null);
      const damaged = fresh();
      writeFileSync(path.join(damaged, 'server.json'), '{oops');
      assert.equal(await findLiveInstance(damaged), null);
      assert.equal(await findLiveInstance(stateWith({ port })), null);
      const dead = await fakeServer(() => {});
      const deadPort = dead.address().port;
      await closed(dead);
      assert.equal(await findLiveInstance(stateWith({ port: deadPort, pid: process.pid })), null);
    });

    it('second launch exits 0, prints the URL and says it is private', async () => {
      const { code, stdout } = await run(['--no-open'], { SUPERAGENT_HOME: dir, HOME: home });
      assert.equal(code, 0);
      assert.ok(stdout.includes(`http://127.0.0.1:${port}/?token=${token}`), stdout);
      assert.match(stdout, /private/);
    });

    it('second launch with a folder adds it to the live instance', async () => {
      const { code } = await run(['--no-open', '/some/folder'], { SUPERAGENT_HOME: dir, HOME: home });
      assert.equal(code, 0);
      const last = posted.at(-1);
      assert.deepEqual(JSON.parse(last.body), { path: '/some/folder' });
      assert.equal(last.cookie, `${cookieName(port)}=${token}`);
    });
  });

  describe('Superagent.command', () => {
    const NEEDS_NODE = /needs Node\.js 22\.12 or newer.*https:\/\/nodejs\.org/;
    let root;
    let tools;
    before(() => {
      root = mkdtempSync(path.join(home, 'with space-'));
      tools = path.join(root, 'tools');
      mkdirSync(tools);
      for (const tool of ['dirname', 'ls', 'sed', 'sort']) {
        const found = ['/usr/bin', '/bin'].map((d) => path.join(d, tool)).find(existsSync);
        symlinkSync(found, path.join(tools, tool));
      }
    });

    function fakeNode(dir, version) {
      mkdirSync(dir, { recursive: true });
      const script = `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\npwd; echo "PATH=$PATH"; echo "ARGS=$*"\n`;
      writeFileSync(path.join(dir, 'node'), script, { mode: 0o755 });
      return path.join(dir, 'node');
    }
    const launch = (args, { pathDirs = [], fakeHome, nodeDirs = '' }) => new Promise((resolve, reject) => {
      const child = spawn('/bin/sh', [COMMAND, ...args], {
        cwd: root,
        env: { PATH: [...pathDirs, tools].join(':'), HOME: fakeHome, SUPERAGENT_NODE_DIRS: nodeDirs },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout: stdout.trim() }));
    });
    const scratch = () => mkdtempSync(path.join(root, 'case-'));
    const nvmDir = (fakeHome, version) => path.join(fakeHome, '.nvm/versions/node', version, 'bin');

    it('is an executable POSIX script that lists the system install folders', () => {
      assert.notEqual(statSync(COMMAND).mode & 0o111, 0);
      assert.match(readFileSync(COMMAND, 'utf8'), /^#!\/bin\/sh\n/);
      assert.match(readFileSync(COMMAND, 'utf8'), /SYSTEM_DIRS=\/opt\/homebrew\/bin:\/usr\/local\/bin\n/);
    });

    for (const folder of ['.volta/bin', '.asdf/shims', '.local/share/mise/shims', '.n/bin', '.local/bin']) {
      it(`finds a Node that only ~/${folder} has, as with a bare PATH`, async () => {
        const dir = scratch();
        const node = fakeNode(path.join(dir, folder), 'v22.12.0');
        assert.deepEqual(await launch(['--print-node'], { fakeHome: dir }), { code: 0, stdout: node });
      });
    }

    it('takes the newest fnm version that is new enough', async () => {
      const dir = scratch();
      const fnm = (version) => path.join(dir, '.local/share/fnm/node-versions', version, 'installation/bin');
      fakeNode(fnm('v20.0.0'), 'v20.0.0');
      fakeNode(fnm('v22.12.0'), 'v22.12.0');
      const node = fakeNode(fnm('v24.10.0'), 'v24.10.0');
      fakeNode(fnm('v24.9.0'), 'v24.9.0');
      assert.deepEqual(await launch(['--print-node'], { fakeHome: dir }), { code: 0, stdout: node });
    });

    it('uses node from PATH when it is new enough', async () => {
      const dir = scratch();
      const node = fakeNode(path.join(dir, 'p'), 'v22.12.0');
      fakeNode(nvmDir(dir, 'v24.0.0'), 'v24.0.0');
      const res = await launch(['--print-node'], { pathDirs: [path.join(dir, 'p')], fakeHome: dir });
      assert.deepEqual(res, { code: 0, stdout: node });
    });

    it('skips an old PATH node and takes the newest nvm version, comparing numerically', async () => {
      const dir = scratch();
      fakeNode(path.join(dir, 'p'), 'v20.11.0');
      fakeNode(nvmDir(dir, 'v9.11.2'), 'v9.11.2');
      fakeNode(nvmDir(dir, 'v22.12.0'), 'v22.12.0');
      fakeNode(nvmDir(dir, 'v24.3.0'), 'v24.3.0');
      fakeNode(nvmDir(dir, 'v24.10.1'), 'v24.10.1');
      const res = await launch(['--print-node'], { pathDirs: [path.join(dir, 'p')], fakeHome: dir });
      assert.deepEqual(res, { code: 0, stdout: path.join(dir, '.nvm/versions/node/v24.10.1/bin/node') });
    });

    it('falls through to the other install folders in order', async () => {
      const dir = scratch();
      fakeNode(nvmDir(dir, 'v18.0.0'), 'v18.0.0');
      fakeNode(path.join(dir, 'a'), 'v22.11.9');
      const good = fakeNode(path.join(dir, 'b'), 'v23.0.0');
      fakeNode(path.join(dir, 'c'), 'v24.0.0');
      const nodeDirs = ['a', 'b', 'c'].map((d) => path.join(dir, d)).join(':');
      const res = await launch(['--print-node'], { fakeHome: dir, nodeDirs });
      assert.deepEqual(res, { code: 0, stdout: good });
    });

    it('prints one plain line with the link when Node is missing, then ends on Enter', async () => {
      const res = await launch([], { fakeHome: scratch() });
      assert.equal(res.code, 1);
      assert.match(res.stdout, NEEDS_NODE);
      assert.equal(res.stdout.split('\n').length, 1);
    });

    it('prints the same line when every Node is too old', async () => {
      const dir = scratch();
      fakeNode(path.join(dir, 'p'), 'v20.0.0');
      fakeNode(nvmDir(dir, 'v22.11.0'), 'v22.11.0');
      const res = await launch([], { pathDirs: [path.join(dir, 'p')], fakeHome: dir });
      assert.equal(res.code, 1);
      assert.match(res.stdout, NEEDS_NODE);
    });

    it('runs from its own folder, passes arguments, and adds the node folder to PATH', async () => {
      const dir = scratch();
      const nodeDir = nvmDir(dir, 'v24.0.0');
      fakeNode(nodeDir, 'v24.0.0');
      const { code, stdout } = await launch(['--no-open'], { fakeHome: dir });
      assert.equal(code, 0);
      const [cwd, pathLine, argsLine] = stdout.split('\n');
      assert.equal(realpathSync(cwd), realpathSync(path.dirname(COMMAND)));
      assert.ok(pathLine.startsWith(`PATH=${nodeDir}:`), pathLine);
      assert.equal(argsLine, 'ARGS=bin/superagent.js --no-open');
    });
  });
});
