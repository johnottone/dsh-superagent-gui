import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, readEvents } from './events.js';

const DASHBOARD_DIR = fileURLToPath(new URL('../dashboard/', import.meta.url));
const PUBLIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function sendJson(res, status, value) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
}

async function readJsonBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 4096) throw new Error('Request body exceeds 4 KB.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Request body must be valid JSON.');
  }
}

function allowedHost(host) {
  return /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host ?? '');
}

function safeStaticPath(pathname) {
  const entry = PUBLIC_FILES.get(pathname);
  return entry ? { file: path.join(DASHBOARD_DIR, entry[0]), type: entry[1] } : null;
}

export function createDashboardServer({ root, config }) {
  if (config.dashboard?.enabled !== true) {
    throw new Error('Dashboard is disabled. Set dashboard.enabled to true in .superagent/config/config.yaml.');
  }
  const clients = new Set();
  let eventPoller = null;
  let polling = false;
  const server = http.createServer(async (req, res) => {
    if (!allowedHost(req.headers.host)) return sendJson(res, 403, { error: 'Dashboard accepts loopback Host headers only.' });
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { error: 'Invalid request URL.' });
    }
    if (req.method === 'POST' && url.pathname === '/api/approvals') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Cross-origin requests are not accepted.' });
      if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
        return sendJson(res, 415, { error: 'Content-Type must be application/json.' });
      }
      try {
        const body = await readJsonBody(req);
        if (!['granted', 'denied'].includes(body.decision)) throw new Error('decision must be granted or denied.');
        const event = await appendEvent(root, `human_approval_${body.decision}`, {
          workflow_id: body.workflow_id,
          approval: body.approval,
          message: `${body.decision === 'granted' ? 'Approved' : 'Denied'}: ${body.approval}`,
        });
        return sendJson(res, 201, { event });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Only GET is supported.' });
    if (url.pathname === '/api/events') {
      try {
        const limit = Number(url.searchParams.get('limit') ?? config.dashboard.event_history ?? 1000);
        const events = await readEvents(root, { limit });
        return sendJson(res, 200, { events });
      } catch (error) {
        return sendJson(res, 500, { error: error.message });
      }
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive',
      });
      res.write('retry: 1500\n\n');
      try {
        const current = await readEvents(root, { limit: config.dashboard.event_history ?? 1000 });
        res.write(`event: snapshot\ndata: ${JSON.stringify({ events: current })}\n\n`);
        const client = { res, ids: new Set(current.map((event) => event.id)) };
        clients.add(client);
        if (!eventPoller) {
          eventPoller = setInterval(async () => {
            if (polling) return;
            polling = true;
            try {
              const latest = await readEvents(root, { limit: config.dashboard.event_history ?? 1000 });
              for (const subscriber of clients) {
                const fresh = latest.filter((event) => !subscriber.ids.has(event.id));
                if (!fresh.length) continue;
                fresh.forEach((event) => subscriber.ids.add(event.id));
                if (subscriber.ids.size > (config.dashboard.event_history ?? 1000) * 2) {
                  subscriber.ids = new Set(latest.map((event) => event.id));
                }
                subscriber.res.write(`event: update\ndata: ${JSON.stringify({ events: fresh })}\n\n`);
              }
            } catch (error) {
              for (const subscriber of clients) {
                subscriber.res.write(`event: stream-error\ndata: ${JSON.stringify({ message: error.message })}\n\n`);
              }
            } finally {
              polling = false;
            }
          }, Math.max(250, config.dashboard.refresh_ms ?? 500));
        }
        res.on('close', () => {
          clients.delete(client);
          if (!clients.size && eventPoller) {
            clearInterval(eventPoller);
            eventPoller = null;
          }
        });
      } catch (error) {
        res.write(`event: stream-error\ndata: ${JSON.stringify({ message: error.message })}\n\n`);
      }
      return;
    }
    const asset = safeStaticPath(url.pathname);
    if (!asset) return sendJson(res, 404, { error: 'Not found.' });
    try {
      await stat(asset.file);
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type });
      return createReadStream(asset.file).pipe(res);
    } catch (error) {
      return sendJson(res, 500, { error: `Could not read dashboard asset: ${error.message}` });
    }
  });
  server.on('close', () => {
    if (eventPoller) clearInterval(eventPoller);
    clients.clear();
  });
  return server;
}
