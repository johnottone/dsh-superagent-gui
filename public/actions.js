// What each data-act / data-submit does. Errors land next to the control that caused them.

import { api } from './api.js';
import { browse, refresh } from './data.js';
import { effectiveAgent, plain } from './parts.js';
import { announce, patch, patchIn, setDraft, setProject, ui } from './ui.js';

const ticketPath = (id, verb) => `/api/tickets/${encodeURIComponent(id)}/${verb}`;

export async function run(busyKey, errorScope, work, doneMessage) {
  if (ui.busy[busyKey]) return false;
  patch({ busy: { ...ui.busy, [busyKey]: true }, errors: { ...ui.errors, [errorScope]: null } });
  try {
    await work();
    if (doneMessage) announce(doneMessage);
    await refresh();
    return true;
  } catch (error) {
    patchIn('errors', errorScope, error.message);
    announce(error.message);
    return false;
  } finally {
    patchIn('busy', busyKey, false);
  }
}

function ticketAction(verb, doneMessage, extra = {}) {
  return ({ id, scope = 'ticket' }) => run(`${verb}:${id}`, scope, () => api('POST', ticketPath(id, verb), extra), doneMessage)
    .then((ok) => { if (ok) patch({ confirm: null }); return ok; });
}

function sendMessage(id, text, scope) {
  return run(`message:${id}`, scope, () => api('POST', ticketPath(id, 'message'), { text }), 'Sent to the agent.');
}

async function addFolder(path) {
  const ok = await run('add', 'setup', async () => {
    const project = await api('POST', '/api/projects', { path });
    if (project?.id) setProject(project.id);
    patch({ justAdded: project?.id ?? null });
  }, 'Folder added. Now say what the agent should do.');
  if (ok) {
    setDraft('path', '');
    patch({ fs: null, pendingFocus: '#request' });
    location.hash = '#/';
  }
}

async function pickFolder() {
  await run('pick', 'setup', async () => {
    const result = await api('POST', '/api/fs/pick');
    if (result.path) return addFolder(result.path);
    // No native dialog here, or the person cancelled it: the in-app browser is the way on.
    if (result.unavailable) await browse();
    return null;
  });
}

function askConfirm(token) {
  patch({ confirm: token, pendingFocus: '[data-confirm-first]' });
}

function revealFile({ ticket, path }) {
  const key = `file:${ticket}:${path}`;
  patchIn('open', key, true);
  const fold = document.getElementById(key);
  if (!fold) return;
  fold.open = true;
  const summary = fold.querySelector('summary');
  summary.focus({ preventScroll: true });
  fold.scrollIntoView({ block: 'start' });
}

function backupOf(result) {
  return result?.backupDir ?? result?.apply?.backupDir ?? result?.delivery?.backupDir ?? null;
}

// The call returns normally even when the merge hit a conflict, so only the result can say what happened.
function merge({ id, scope = 'ticket', branch }) {
  let result = null;
  // The branch named on the button, so the server can refuse if the project has since moved.
  const body = branch ? { branch } : {};
  return run(`merge:${id}`, scope, async () => { result = await api('POST', ticketPath(id, 'merge'), body); }).then((ok) => {
    if (!ok) return;
    if (backupOf(result)) patchIn('backups', id, backupOf(result));
    announce(result?.outcome === 'merged' ? (backupOf(result) ? 'Applied.' : 'Merged.') : plain(result?.error ?? 'It was not merged. Look at the message on this page.'));
    patch({ confirm: null });
  });
}

/** Saved right away, so the choice survives a reload and is what actually runs. */
export function setAgent(projectId, agent) {
  patchIn('agentChoice', projectId, agent);
  return run(`agent:${projectId}`, 'request', () => api('PATCH', `/api/projects/${encodeURIComponent(projectId)}`, { agent }))
    .then(() => patchIn('agentChoice', projectId, undefined));
}

// A save can take seconds, so anything edited meanwhile stays as an unsaved change.
const unsent = (draft, sent) => Object.fromEntries(Object.entries(draft).filter(([name, value]) => sent[name] !== value));

function saveSettings({ id }) {
  return run('settings', 'settings', async () => {
    const project = ui.projectDraft;
    const global = ui.globalDraft;
    if (Object.keys(project).length) await api('PATCH', `/api/projects/${encodeURIComponent(id)}`, project);
    if (Object.keys(global).length) await api('PATCH', '/api/settings', global);
    patch({ projectDraft: unsent(ui.projectDraft, project), globalDraft: unsent(ui.globalDraft, global) });
  }, 'Settings saved.');
}

async function removeProject({ id }) {
  const ok = await run('remove', 'remove', () => api('DELETE', `/api/projects/${encodeURIComponent(id)}`), 'Folder removed.');
  if (ok) {
    patch({ confirm: null, projectDraft: {}, globalDraft: {} });
    location.hash = '#/';
  }
}

export const clickActions = {
  'pick-folder': pickFolder,
  'browse-to': ({ path }) => run('browse', 'setup', () => browse(path)),
  'add-folder': ({ path }) => addFolder(path),
  'check-again': () => run('check', 'setup', () => Promise.resolve()),
  'dismiss-error': ({ scope }) => patchIn('errors', scope, null),
  example: ({ project, text }) => {
    setDraft(`request:${project}`, text);
    const box = document.getElementById('request');
    if (box) box.value = text;
    patch({ pendingFocus: '#request' });
  },
  'switch-project': ({ id }) => setProject(id),
  'send-option': ({ id, text, scope }) => sendMessage(id, text, scope),
  'focus-reply': () => patch({ pendingFocus: '#reply' }),
  'resolve-conflict': ticketAction('resolve', 'Asked the agent to resolve the conflict.'),
  'ask-apply': ({ id }) => askConfirm(`apply:${id}`),
  'skip-to-main': () => document.querySelector('[data-page-title]')?.focus(),
  merge,
  pr: ticketAction('pr', 'Pull request opened.'),
  stop: ticketAction('stop', 'Stopped.'),
  retry: ticketAction('retry', 'Started again.'),
  discard: ticketAction('discard', 'Discarded.'),
  'open-folder': ticketAction('open'),
  'ask-discard': ({ id }) => askConfirm(`discard:${id}`),
  'ask-remove': ({ id }) => askConfirm(`remove:${id}`),
  'cancel-confirm': () => patch({ confirm: null }),
  'suggest-start': ({ id }) => run(`suggest-start:${id}`, `suggest:${id}`, () => api('POST', `/api/suggestions/${encodeURIComponent(id)}/start`), 'Started.'),
  'suggest-dismiss': ({ id }) => run(`suggest-dismiss:${id}`, `suggest:${id}`, () => api('POST', `/api/suggestions/${encodeURIComponent(id)}/dismiss`), 'Dismissed.'),
  'open-file': revealFile,
  'more-lines': ({ keyName, limit }, el) => {
    // The button is about to be replaced; keep keyboard focus inside this file.
    el.closest('details')?.querySelector('summary')?.focus({ preventScroll: true });
    patchIn('patchLimit', keyName, Number(limit));
  },
  'use-suggested': ({ fieldName, text }) => {
    const input = document.getElementById(`f-${fieldName}`);
    if (input) input.value = text;
    patchIn('projectDraft', fieldName, text);
  },
  'save-settings': saveSettings,
  'revert-settings': () => {
    document.querySelectorAll('[data-field], [data-global]').forEach((el) => el.blur());
    patch({ projectDraft: {}, globalDraft: {}, errors: { ...ui.errors, settings: null } });
  },
  'remove-project': removeProject,
};

// Clears the box only if the person has not typed something new while this was sending.
function clearDraft(form, key, sent) {
  const box = form.querySelector('textarea');
  if (box?.value !== sent) return;
  box.value = '';
  setDraft(key, '');
}

async function startRequest(form) {
  const projectId = form.dataset.project;
  const key = `request:${projectId}`;
  const text = (ui.drafts[key] ?? '').trim();
  if (!text) {
    patchIn('errors', 'request', 'Write what you want done first, then press Start.');
    patch({ pendingFocus: '#request' });
    return;
  }
  const raw = ui.drafts[key];
  // Sends what the picker shows, so the agent named on screen is the one that runs.
  const agent = effectiveAgent(ui.state.projects.find((p) => p.id === projectId))?.id;
  const body = agent ? { projectId, text, agent } : { projectId, text };
  const ok = await run('request', 'request', () => api('POST', '/api/tickets', body), 'Started. It is listed under Working.');
  if (ok) clearDraft(form, key, raw);
}

async function sendReply(form) {
  const { id } = form.dataset;
  const key = `reply:${id}`;
  const raw = ui.drafts[key] ?? '';
  if (!raw.trim()) {
    patchIn('errors', 'ticket', 'Write your message first, then send it.');
    patch({ pendingFocus: '#reply' });
    return;
  }
  if (await sendMessage(id, raw.trim(), 'ticket')) clearDraft(form, key, raw);
}

export const submitActions = {
  'start-request': startRequest,
  'send-reply': sendReply,
  'add-path': () => {
    const path = (ui.drafts.path ?? '').trim();
    if (path) return addFolder(path);
    patchIn('errors', 'setup', 'Paste a folder path first, for example /Users/you/code/my-project.');
    return patch({ pendingFocus: '#path-input' });
  },
};
