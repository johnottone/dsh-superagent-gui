// Local HTTP server: security gate, JSON API over the engine, SSE, static files.
import crypto from 'node:crypto';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const APP_NAME = 'dsh-superagent-gui';
const MAX_BODY = 1024 * 1024;
const MAX_PATH = 4096;
const MAX_TEXT = 100_000;
const MAX_COMMAND = 4096;
const MAX_RULES = 20_000;
const HEARTBEAT_MS = 25_000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// A model name reaches agent argv. The leading character rule stops flag injection.
const MODEL_RE = /^(?:[A-Za-z0-9][\w.:/@+-]{0,199})?$/;
const AGENT_IDS = ['claude', 'codex', 'dsh', 'kimi', 'opencode', 'gemini', 'custom'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "font-src 'self'", "connect-src 'self'", "base-uri 'none'", "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const text = (max, min = 0) => (v) => typeof v === 'string' && v.length >= min && v.length <= max && !v.includes('\0');
const oneOf = (...values) => (v) => values.includes(v);
const isBool = (v) => typeof v === 'boolean';
const intIn = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi;
const orNull = (check) => (v) => v === null || check(v);
const isModel = (v) => typeof v === 'string' && MODEL_RE.test(v);
const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const nonBlank = (v) => text(MAX_TEXT, 1)(v) && /\S/.test(v);
const isAgent = oneOf(...AGENT_IDS);

const AGENT_HINT = `one of ${AGENT_IDS.join(', ')}`;
const MODEL_HINT = 'a model name made of letters, numbers and . _ : / @ + -';
const PROJECT_BODY = { path: [(v) => text(MAX_PATH, 1)(v), 'a folder path'] };
const PROJECT_PATCH = {
  agent: [orNull(isAgent), AGENT_HINT],
  model: [isModel, MODEL_HINT],
  autonomy: [oneOf('careful', 'full'), 'careful or full'],
  prepareCommand: [text(MAX_COMMAND), `text up to ${MAX_COMMAND} characters`],
  checkCommand: [text(MAX_COMMAND), `text up to ${MAX_COMMAND} characters`],
  acceptMode: [oneOf('observe', 'act'), 'observe or act'],
  rules: [text(MAX_RULES), `text up to ${MAX_RULES} characters`],
  watchComments: [isBool, 'true or false'],
  watchCheck: [isBool, 'true or false'],
  checkEveryMinutes: [intIn(1, 1440), 'a whole number from 1 to 1440'],
};
const SETTINGS_PATCH = {
  concurrency: [intIn(1, 16), 'a whole number from 1 to 16'],
  defaultAgent: [orNull(isAgent), AGENT_HINT],
  customCommand: [text(MAX_COMMAND), `text up to ${MAX_COMMAND} characters`],
};
const TICKET_BODY = {
  projectId: [isId, 'a project id'],
  text: [nonBlank, `text of 1 to ${MAX_TEXT} characters`],
  agent: [orNull(isAgent), AGENT_HINT],
  model: [isModel, MODEL_HINT],
};
const MESSAGE_BODY = { text: TICKET_BODY.text };
// A branch name reaches git argv. The leading character rule stops flag injection.
const MERGE_BODY = { branch: [(v) => text(255, 1)(v) && /^[^\s-]\S*$/.test(v), 'a branch name that does not start with "-"'] };

// Returns a new object holding only checked fields. Unknown fields are refused.
function validated(body, schema, required = []) {
  const missing = required.find((key) => body[key] === undefined);
  if (missing) throw new HttpError(400, `"${missing}" is required.`);
  for (const [key, value] of Object.entries(body)) {
    const rule = Object.hasOwn(schema, key) ? schema[key] : null;
    if (!rule) throw new HttpError(400, `"${key}" is not a field that can be set here.`);
    if (!rule[0](value)) throw new HttpError(400, `"${key}" must be ${rule[1]}.`);
  }
  return { ...body };
}

export function cookieName(port) {
  return `superagent_${port}`;
}

// Hashing first gives equal-length inputs, so the length of the token never leaks.
export function tokensMatch(given, expected) {
  const digest = (value) => crypto.createHash('sha256').update(String(value)).digest();
  return crypto.timingSafeEqual(digest(given), digest(expected));
}

export function isLoopback(address) {
  return typeof address === 'string' && (/^127\./.test(address) || address === '::1' || /^::ffff:127\./.test(address));
}

async function isDirectory(entry, full) {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  // A dangling or forbidden symlink is simply not a folder that can be entered.
  return fs.stat(full).then((s) => s.isDirectory(), () => false);
}

async function readEntries(target) {
  try {
    return await fs.readdir(target, { withFileTypes: true });
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes(err.code)) {
      throw new HttpError(404, `There is no folder at ${target}. Check the path and try again.`);
    }
    if (['EACCES', 'EPERM'].includes(err.code)) return null;
    throw err;
  }
}

export async function listDirs(target) {
  const parent = path.dirname(target) === target ? null : path.dirname(target);
  const entries = await readEntries(target);
  if (!entries) return { path: target, parent, dirs: [], unreadable: true };
  const visible = entries.filter((entry) => !entry.name.startsWith('.'));
  const dirs = await Promise.all(visible.map(async (entry) => {
    const full = path.join(target, entry.name);
    if (!(await isDirectory(entry, full))) return null;
    const isGit = await fs.access(path.join(full, '.git')).then(() => true, () => false);
    return { name: entry.name, path: full, isGit };
  }));
  const sorted = dirs.filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  return { path: target, parent, dirs: sorted };
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

// Deliberate errors keep their message. Bugs and system errors stay in the server log.
function publicError(err) {
  const status = err?.status ?? err?.statusCode;
  const firstLine = String(err?.message ?? '').split('\n')[0].slice(0, 500);
  if (Number.isInteger(status) && status >= 400 && status < 600) return { status, message: firstLine };
  if (err?.name === 'Error' && !err.code && firstLine) {
    return { status: /\bnot found\b/i.test(firstLine) ? 404 : 500, message: firstLine };
  }
  return { status: 500, message: 'Something went wrong on the server. See the terminal running Superagent for details.' };
}

function sendError(res, err) {
  const { status, message } = publicError(err);
  if (status >= 500) console.error(err);
  sendJson(res, status, { ok: false, error: message });
}

// On overflow the rest of the upload is discarded, not stored, so the client still gets its 413.
function readBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, 'That request is too large. The limit is 1 MB.');
    if (Number(req.headers['content-length']) > MAX_BODY) {
      req.resume();
      reject(tooLarge());
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) reject(tooLarge());
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseBody(raw) {
  if (!raw.trim()) return {};
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'The request body must be a JSON object.');
  }
  return body;
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

function queryPath(query) {
  const given = query.get('path');
  if (given === null || given === '') return os.homedir();
  if (!text(MAX_PATH)(given) || !path.isAbsolute(given)) {
    throw new HttpError(400, 'The path must be a full folder path, such as /home/you/project.');
  }
  return path.resolve(given);
}

async function revealTarget(engine, openPath, id) {
  const target = await engine.openTarget(id);
  await fs.access(target).catch(() => {
    throw new HttpError(409, 'That folder has been removed, so there is nothing to open.');
  });
  await openPath(target);
  return { opened: true };
}

// inspectProject throws a plain friendly Error for a bad folder. That is the caller's input, so 400.
async function addProject(engine, folder) {
  try {
    return await engine.addProject(folder);
  } catch (err) {
    const isFriendly = err?.name === 'Error' && !err.code && !err.status;
    throw isFriendly ? new HttpError(400, err.message) : err;
  }
}

function buildRoutes({ engine, pickFolder, openPath }) {
  const ticketAction = (name, method) => [
    'POST', `/api/tickets/:id/${name}`, ({ id }) => engine[method](id),
  ];
  const table = [
    ['GET', '/api/state', () => engine.view()],
    ['GET', '/api/fs', ({ query }) => listDirs(queryPath(query))],
    ['POST', '/api/fs/pick', () => pickFolder()],
    ['POST', '/api/projects', ({ body }) => addProject(engine, validated(body, PROJECT_BODY, ['path']).path)],
    ['PATCH', '/api/projects/:id', ({ id, body }) => engine.updateProject(id, validated(body, PROJECT_PATCH))],
    ['DELETE', '/api/projects/:id', ({ id }) => engine.removeProject(id)],
    ['PATCH', '/api/settings', ({ body }) => engine.updateSettings(validated(body, SETTINGS_PATCH))],
    ['POST', '/api/tickets', ({ body }) => engine.createTicket(validated(body, TICKET_BODY, ['projectId', 'text']))],
    ['GET', '/api/tickets/:id', ({ id }) => engine.getTicket(id)],
    ['GET', '/api/tickets/:id/diff', ({ id }) => engine.getDiff(id)],
    ['POST', '/api/tickets/:id/message', ({ id, body }) => engine.sendMessage(id, validated(body, MESSAGE_BODY, ['text']).text)],
    ticketAction('stop', 'stopTicket'),
    ticketAction('retry', 'retryTicket'),
    ['POST', '/api/tickets/:id/merge', ({ id, body }) => engine.mergeTicket(id, validated(body, MERGE_BODY))],
    ticketAction('resolve', 'resolveConflict'),
    ticketAction('pr', 'createPr'),
    ticketAction('discard', 'discardTicket'),
    ['POST', '/api/tickets/:id/open', ({ id }) => revealTarget(engine, openPath, id)],
    ['POST', '/api/suggestions/:id/start', ({ id }) => engine.startSuggestion(id)],
    ['POST', '/api/suggestions/:id/dismiss', ({ id }) => engine.dismissSuggestion(id)],
  ];
  return table.map(([method, pattern, run]) => ({
    method,
    run,
    re: new RegExp(`^${pattern.replace(':id', '([^/]+)')}$`),
  }));
}

function openEvents(engine, req, res, heartbeatMs) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  const unsubscribe = engine.onChange(() => res.write('event: change\ndata: {}\n\n'));
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), heartbeatMs);
  heartbeat.unref();
  res.once('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

async function runRoute(routes, req, res, pathname, query) {
  const matching = routes
    .map((route) => ({ route, match: route.re.exec(pathname) }))
    .filter(({ match }) => match);
  if (matching.length === 0) throw new HttpError(404, 'There is no such API route.');
  const found = matching.find(({ route }) => route.method === req.method);
  if (!found) throw new HttpError(405, `${req.method} is not allowed on this route.`);
  const id = found.match[1];
  if (id !== undefined && !ID_RE.test(id)) throw new HttpError(400, 'That id is not valid.');
  const isMutation = req.method !== 'GET';
  if (isMutation && !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Send this request with Content-Type: application/json.');
  }
  const body = isMutation ? parseBody(await readBody(req)) : {};
  const data = await found.route.run({ id, body, query });
  if (data === null && req.method === 'GET') throw new HttpError(404, 'That item no longer exists.');
  sendJson(res, 200, { ok: true, data: data ?? null });
}

// Works on the raw path: new URL() would normalise "%2e%2e" before it can be refused.
async function serveStatic(publicDir, rawPath, res) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    throw new HttpError(400, 'That address is not valid.');
  }
  const segments = decoded.split('/').slice(1);
  const unsafe = decoded.includes('\0') || decoded.includes('\\') || !decoded.startsWith('/')
    || segments.some((segment) => segment.startsWith('.'));
  if (unsafe) throw new HttpError(404, 'Not found.');
  const root = await fs.realpath(publicDir);
  const relative = decoded === '/' ? 'index.html' : segments.join(path.sep);
  try {
    const file = await fs.realpath(path.join(root, relative));
    if (!file.startsWith(root + path.sep)) throw new HttpError(404, 'Not found.');
    const content = await fs.readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(content);
  } catch (err) {
    throw ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(err.code) ? new HttpError(404, 'Not found.') : err;
  }
}

function setSecurityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function logIn(req, res, token, port, given) {
  if (!tokensMatch(given, token)) {
    throw new HttpError(401, 'This link is not valid any more. Run superagent again and use the link it prints.');
  }
  res.writeHead(302, {
    'Set-Cookie': `${cookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=/`,
    Location: '/',
    'Cache-Control': 'no-store',
  });
  res.end();
}

function checkApiAccess(req, { token, devNoAuth, port }) {
  const devBypass = devNoAuth && isLoopback(req.socket.localAddress);
  const cookie = readCookie(req, cookieName(port));
  if (!devBypass && !(cookie !== null && tokensMatch(cookie, token))) {
    throw new HttpError(401, 'You are not signed in. Open the link printed by superagent in your terminal.');
  }
  const { origin } = req.headers;
  if (origin !== undefined && origin !== `http://${req.headers.host}`) {
    throw new HttpError(403, 'Requests from other websites are not allowed.');
  }
}

export function createServer({
  engine, token, publicDir, pickFolder, openPath, devNoAuth = false, heartbeatMs = HEARTBEAT_MS,
}) {
  const routes = buildRoutes({ engine, pickFolder, openPath });

  async function handle(req, res) {
    const { port } = server.address();
    setSecurityHeaders(res);
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
      throw new HttpError(403, 'This address is not allowed. Use the link printed by superagent.');
    }
    const [pathname, rawQuery = ''] = req.url.split(/\?(.*)/s);
    const query = new URLSearchParams(rawQuery);
    // Holds no secret. The launcher uses it to check an instance before trusting it with the token.
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true, data: { app: APP_NAME, pid: process.pid } });
      return;
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      checkApiAccess(req, { token, devNoAuth, port });
      if (req.method === 'GET' && pathname === '/api/events') {
        openEvents(engine, req, res, heartbeatMs);
        return;
      }
      await runRoute(routes, req, res, pathname, query);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Only GET is allowed here.');
    if (pathname === '/' && query.has('token')) {
      logIn(req, res, token, port, query.get('token'));
      return;
    }
    await serveStatic(publicDir, pathname, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => sendError(res, err));
  });
  return server;
}
