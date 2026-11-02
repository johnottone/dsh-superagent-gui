// Fetching and live updates. Calls coalesce: one request in flight plus at most one follow-up.

import { api } from './api.js';
import { announce, patch, ui } from './ui.js';

const OFFLINE_DELAY_MS = 1500;
const RECONNECT_MAX_MS = 15000;
const WAITING = { answer: 'needs your answer', review: 'is ready for review', blocked: 'is blocked', failed: 'failed' };

let inFlight = null;
let again = false;

function noticeTransitions(previous, next) {
  if (!previous) return {};
  const before = new Map(previous.tickets.map((t) => [t.id, t.stage]));
  const flash = {};
  for (const ticket of next.tickets) {
    if (before.get(ticket.id) === ticket.stage) continue;
    flash[ticket.id] = ticket.stage;
    if (WAITING[ticket.stage]) announce(`${ticket.title} ${WAITING[ticket.stage]}.`);
  }
  return flash;
}

function updateTitle(state) {
  const waiting = state.tickets.filter((t) => WAITING[t.stage]).length + state.suggestions.length;
  document.title = waiting ? `(${waiting}) Superagent` : 'Superagent';
}

async function loadState() {
  try {
    const state = await api('GET', '/api/state');
    patch({ state, loadError: null, flash: { ...ui.flash, ...noticeTransitions(ui.state, state) } });
    updateTitle(state);
  } catch (error) {
    patch({ loadError: error.message });
  }
}

async function loadDiff(id) {
  try {
    const diff = await api('GET', `/api/tickets/${encodeURIComponent(id)}/diff`);
    if (ui.route.id === id) patch({ diff: { id, data: diff, rev: (ui.diff?.rev ?? 0) + 1 }, diffError: null });
  } catch (error) {
    if (ui.route.id === id) patch({ diffError: error.message });
  }
}

async function loadTicket(id) {
  try {
    const ticket = await api('GET', `/api/tickets/${encodeURIComponent(id)}`);
    if (ui.route.id !== id) return;
    const changed = ticket.updatedAt !== ui.ticket?.updatedAt || ui.diff?.id !== id;
    patch({ ticket, ticketError: null });
    if (changed && ticket.workdir) await loadDiff(id);
  } catch (error) {
    if (ui.route.id === id) patch({ ticketError: error.message });
  }
}

async function loadAll() {
  const route = ui.route;
  await Promise.all([loadState(), route.name === 'ticket' ? loadTicket(route.id) : null]);
}

export function refresh() {
  if (inFlight) {
    again = true;
    return inFlight;
  }
  inFlight = loadAll().finally(() => {
    inFlight = null;
    if (again) {
      again = false;
      refresh();
    }
  });
  return inFlight;
}

export async function browse(path) {
  const query = path ? `?path=${encodeURIComponent(path)}` : '';
  patch({ fs: await api('GET', `/api/fs${query}`) });
}

export function connectLive() {
  let delay = 1000;
  let offlineTimer = null;
  const open = () => {
    const source = new EventSource('/api/events');
    source.addEventListener('change', () => refresh());
    source.onopen = () => {
      delay = 1000;
      clearTimeout(offlineTimer);
      offlineTimer = null;
      const wasOffline = ui.offline;
      patch({ offline: false });
      if (wasOffline) announce('Back online.');
      refresh();
    };
    source.onerror = () => {
      offlineTimer ??= setTimeout(() => {
        patch({ offline: true });
        announce('Lost touch with Superagent. Trying to reconnect.');
      }, OFFLINE_DELAY_MS);
      // The browser retries by itself unless the stream was refused outright.
      if (source.readyState !== EventSource.CLOSED) return;
      setTimeout(open, delay);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    };
  };
  open();
}
