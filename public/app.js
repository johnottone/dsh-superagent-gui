// Boot, routing, one render loop and delegated events. The CSP forbids inline handlers,
// and delegation means morphing never has to care about listeners.

import { clickActions, setAgent, submitActions } from './actions.js';
import { connectLive, refresh } from './data.js';
import { h, morph } from './dom.js';
import { tickLive } from './liveness.js';
import { button, shell } from './parts.js';
import { onUiChange, parseRoute, patch, patchIn, setDraft, setProject, ui } from './ui.js';
import { hydratePatches } from './view-diff.js';
import { homeView } from './view-home.js';
import { settingsView } from './view-settings.js';
import { setupView } from './view-setup.js';
import { ticketView } from './view-ticket.js';

const root = document.getElementById('app');
const scrollByRoute = new Map();
let scheduled = false;
let lastRouteKey = null;
let titleFocusDue = false;

const routeKey = (route) => `${route.name}:${route.id ?? ''}`;

function view() {
  if (!ui.state) {
    return ui.loadError
      ? h('main', { class: 'setup', key: 'down' },
        h('h1', { tabindex: -1, 'data-page-title': true }, 'Could not reach Superagent'),
        h('p', { class: 'lede' }, ui.loadError),
        button('Try again', { kind: 'primary', 'data-act': 'check-again' }))
      : h('p', { class: 'boot', key: 'boot' }, 'Loading Superagent…');
  }
  if (!ui.state.projects.length) return setupView({ returning: false });
  if (ui.route.name === 'add') return setupView({ returning: true });
  if (ui.route.name === 'ticket') return ticketView();
  if (ui.route.name === 'settings') return settingsView();
  return homeView();
}

function settleFocus(routeChanged) {
  if (routeChanged && lastRouteKey !== null) {
    window.scrollTo(0, scrollByRoute.get(routeKey(ui.route)) ?? 0);
    titleFocusDue = true;
  }
  // A ticket's title arrives after its fetch, so this waits until the heading exists.
  const title = titleFocusDue && root.querySelector('[data-page-title]');
  if (title) {
    title.focus({ preventScroll: true });
    titleFocusDue = false;
  }
  // Stays due until its target exists: a route change can arrive one render later.
  const target = ui.pendingFocus && root.querySelector(ui.pendingFocus);
  if (target) {
    target.focus();
    patch({ pendingFocus: null });
  }
}

function render() {
  scheduled = false;
  const content = view();
  const wide = ui.route.name === 'ticket' && Boolean(ui.ticket);
  morph(root, h('div', { id: 'app' }, shell(content, { wide })));
  hydratePatches(root);
  tickLive(root);
  const key = routeKey(ui.route);
  settleFocus(key !== lastRouteKey);
  lastRouteKey = key;
}

onUiChange(() => {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(render);
});

function onClick(event) {
  const el = event.target.closest('[data-act]');
  if (!el || !root.contains(el) || el.getAttribute('aria-disabled') === 'true') return;
  clickActions[el.dataset.act]?.(el.dataset, el);
}

function onSubmit(event) {
  const form = event.target.closest('[data-submit]');
  if (!form) return;
  event.preventDefault();
  submitActions[form.dataset.submit]?.(form);
}

function writeField(el) {
  const raw = el.type === 'checkbox' ? el.checked : el.value;
  const parsed = el.hasAttribute('data-number') ? Number(raw) : raw;
  if (el.dataset.field) {
    const fieldValue = el.dataset.field === 'agent' && parsed === '' ? null : parsed;
    patchIn('projectDraft', el.dataset.field, fieldValue);
  }
  if (el.dataset.global) patchIn('globalDraft', el.dataset.global, parsed);
}

function onInput(event) {
  const el = event.target;
  if (el.dataset.draft) setDraft(el.dataset.draft, el.value);
  if (el.dataset.field || el.dataset.global) writeField(el);
}

function onChange(event) {
  const el = event.target;
  if (el.dataset.change === 'switch-project') setProject(el.value);
  if (el.dataset.change === 'set-agent') setAgent(el.dataset.project, el.value);
  if (el.dataset.field || el.dataset.global) writeField(el);
}

function onKeydown(event) {
  const isSubmit = event.key === 'Enter' && (event.metaKey || event.ctrlKey);
  if (isSubmit && event.target.matches('textarea')) {
    event.preventDefault();
    const form = event.target.closest('form');
    if (form) form.requestSubmit();
    else if (ui.route.name === 'settings') document.querySelector('[data-act="save-settings"]')?.click();
  }
  if (event.key === 'Escape' && ui.confirm) patch({ confirm: null });
}

// toggle does not bubble, so this listens in the capture phase.
function onToggle(event) {
  const key = event.target.dataset?.remember;
  if (!key || ui.open[key] === event.target.open) return;
  patchIn('open', key, event.target.open);
  hydratePatches(root);
}

function onRoute() {
  scrollByRoute.set(routeKey(ui.route), window.scrollY);
  patch({ route: parseRoute(), confirm: null, ticket: null, ticketError: null, diff: null, diffError: null, flash: {} });
  refresh();
}

root.addEventListener('click', onClick);
root.addEventListener('submit', onSubmit);
root.addEventListener('input', onInput);
root.addEventListener('change', onChange);
root.addEventListener('toggle', onToggle, true);
document.addEventListener('keydown', onKeydown);
window.addEventListener('hashchange', onRoute);
window.addEventListener('beforeunload', (event) => {
  if (Object.keys(ui.projectDraft).length || Object.keys(ui.globalDraft).length) event.preventDefault();
});
setInterval(() => patch({}), 60000); // keeps "5 minutes ago" honest
setInterval(() => tickLive(root), 1000);

refresh();
connectLive();
