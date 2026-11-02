#!/usr/bin/env node
// Launcher. Real modules are imported after the Node version check, so old Node gets a clear message.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { APP_NAME, cookieName, createServer, isLoopback } from '../src/server.js';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 3082;
const PORT_ATTEMPTS = 50;
const HEALTH_TIMEOUT_MS = 1500;
const SHUTDOWN_TIMEOUT_MS = 5000;
const MIN_NODE = [22, 12];
const TOKEN_RE = /^[a-f0-9]{64}$/;
const PRIVATE_LINK_NOTE = 'This link is private: it signs in to Superagent. Do not share it.';
const USAGE = 'Usage: superagent [folder] [--port 3082] [--no-open]';

export function nodeVersionOk(version) {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

export function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      'dev-no-auth': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (positionals.length > 1) throw new Error('Give at most one folder.');
  const port = values.port === undefined ? null : Number(values.port);
  if (port !== null && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
    throw new Error(`--port must be a number from 1 to 65535, not "${values.port}".`);
  }
  return {
    port,
    folder: positionals[0] ?? null,
    open: !values['no-open'],
    devNoAuth: values['dev-no-auth'],
    help: values.help,
  };
}

// Returns why --dev-no-auth must be refused, or null when it is allowed.
export function devNoAuthProblem(host, env) {
  if (!isLoopback(host)) return '--dev-no-auth only works when bound to loopback.';
  if (!env.SUPERAGENT_HOME) return '--dev-no-auth needs SUPERAGENT_HOME set explicitly, so it never touches your real data.';
  return null;
}

export function loadToken(stateDir) {
  const file = path.join(stateDir, 'token');
  let existing = null;
  try {
    existing = readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (existing !== null && TOKEN_RE.test(existing)) {
    if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  rmSync(file, { force: true });
  writeFileSync(file, token, { mode: 0o600, flag: 'wx' });
  return token;
}

function readServerInfo(stateDir) {
  let raw;
  try {
    raw = readFileSync(path.join(stateDir, 'server.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const { port, pid } = JSON.parse(raw);
    return Number.isInteger(port) && Number.isInteger(pid) && pid > 0 ? { port, pid } : null;
  } catch {
    return null; // A half-written or damaged file means no known live instance.
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: gone. EPERM: another user's process, so never our instance.
  }
}

// Never sends the token. A process that took over a stale port must not learn it from this check.
// ponytail: a squatter that also knows the old pid, which must still be alive, can pass. Add a signed challenge if that matters.
export async function findLiveInstance(stateDir) {
  const info = readServerInfo(stateDir);
  if (!info || !isProcessAlive(info.pid)) return null;
  try {
    const res = await fetch(`http://${HOST}:${info.port}/api/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const { data } = await res.json();
    return res.ok && data?.app === APP_NAME && data.pid === info.pid ? info.port : null;
  } catch {
    return null; // Nothing is listening, or it is not our server, so the file is stale.
  }
}

export function openCommand(target, platform = process.platform) {
  const commands = { darwin: 'open', win32: 'explorer' };
  return { cmd: commands[platform] ?? 'xdg-open', args: [target] };
}

// Opens a folder or URL with the OS handler. Uses an argument array, never a shell.
export function openExternal(target) {
  const { cmd, args } = openCommand(target);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, shell: false });
    child.once('error', (err) => reject(new Error(`Could not run ${cmd} (${err.code}). Open this yourself: ${target}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

const PICKERS = {
  darwin: [['osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose a folder")']]],
  linux: [
    ['zenity', ['--file-selection', '--directory', '--title=Choose a folder']],
    ['kdialog', ['--getexistingdirectory', '.']],
  ],
};

const capture = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, (err, stdout) => resolve({ code: err ? err.code : 0, stdout }));
});

export async function nativePickFolder(platform = process.platform, env = process.env) {
  const noDisplay = platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
  for (const [cmd, args] of noDisplay ? [] : PICKERS[platform] ?? []) {
    const { code, stdout } = await capture(cmd, args);
    if (code === 0) return { path: stdout.trim().replace(/(.)\/$/, '$1') || null };
    if (code === 1) return { path: null }; // The person cancelled the dialog.
    // Any other result: this picker is missing or broken, so try the next one.
  }
  return { path: null, unavailable: true };
}

const loginUrl = (port, token) => `http://${HOST}:${port}/?token=${token}`;

async function addToLiveInstance(port, token, folder) {
  const res = await fetch(`http://${HOST}:${port}/api/projects`, {
    method: 'POST',
    headers: { Cookie: `${cookieName(port)}=${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: folder }),
  });
  const reply = await res.json();
  if (!reply.ok) console.error(`Could not add ${folder}: ${reply.error}`);
}

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve(port);
    });
  });
}

// An explicit --port is strict. Otherwise walk up from the default port.
async function listen(server, requestedPort) {
  const first = requestedPort ?? DEFAULT_PORT;
  const attempts = requestedPort === null ? PORT_ATTEMPTS : 1;
  for (let offset = 0; offset < attempts; offset += 1) {
    try {
      return await listenOn(server, first + offset);
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
    }
  }
  throw new Error(requestedPort === null
    ? `No free port from ${first} to ${first + attempts - 1}. Use --port to pick another.`
    : `Port ${first} is in use. Pick another with --port.`);
}

async function buildEngine(stateDir) {
  const [{ createStore }, agents, workdir, prompts, { createEngine }] = await Promise.all([
    import('../src/store.js'),
    import('../src/agents.js'),
    import('../src/workdir.js'),
    import('../src/prompts.js'),
    import('../src/engine.js'),
  ]);
  return createEngine({ store: createStore(stateDir), agents, workdir, prompts });
}

function installShutdown(engine, server, stateDir) {
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
    try {
      await engine.stop();
    } catch (err) {
      console.error(`Stopping the engine failed: ${err.message}`);
    }
    rmSync(path.join(stateDir, 'server.json'), { force: true });
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function openInBrowser(url) {
  try {
    await openExternal(url);
  } catch (err) {
    console.error(err.message);
  }
}

async function serve({ options, stateDir, token, folder }) {
  const engine = await buildEngine(stateDir);
  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  const server = createServer({
    engine, token, publicDir, pickFolder: nativePickFolder, openPath: openExternal, devNoAuth: options.devNoAuth,
  });
  const port = await listen(server, options.port);
  writeFileSync(path.join(stateDir, 'server.json'), JSON.stringify({ port, pid: process.pid }), { mode: 0o600 });
  installShutdown(engine, server, stateDir);
  if (folder) {
    await Promise.resolve(engine.addProject(folder)).catch((err) => console.error(`Could not add ${folder}: ${err.message}`));
  }
  const url = loginUrl(port, token);
  console.log(`DSH Superagent GUI is running at ${url}`);
  console.log(PRIVATE_LINK_NOTE);
  console.log('Press Ctrl+C to stop. Your tickets are kept.');
  if (options.open) await openInBrowser(url);
  // Agent detection can take many seconds, so it runs after the page is available.
  await engine.start();
}

async function main() {
  if (!nodeVersionOk(process.version)) {
    console.error(`Superagent needs Node ${MIN_NODE.join('.')} or newer. You have ${process.version}. Please update Node and try again.`);
    return 1;
  }
  let options;
  try {
    options = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const problem = options.devNoAuth ? devNoAuthProblem(HOST, process.env) : null;
  if (problem) {
    console.error(problem);
    return 1;
  }
  const stateDir = path.resolve(process.env.SUPERAGENT_HOME || path.join(os.homedir(), '.dsh-superagent-gui'));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const token = loadToken(stateDir);
  const folder = options.folder && path.resolve(options.folder);

  const livePort = await findLiveInstance(stateDir);
  if (livePort === null) {
    await serve({ options, stateDir, token, folder });
    return null; // Stay alive to serve. The shutdown handler exits.
  }
  if (folder) await addToLiveInstance(livePort, token, folder);
  const url = loginUrl(livePort, token);
  console.log(`DSH Superagent GUI is already running at ${url}`);
  console.log(PRIVATE_LINK_NOTE);
  if (options.open) await openInBrowser(url);
  return 0;
}

const isEntryPoint = process.argv[1]
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

if (isEntryPoint) {
  main().then((code) => {
    if (code !== null) process.exit(code);
  }).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
