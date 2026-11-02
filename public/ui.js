// The single UI state. Replaced, never mutated; every change schedules one render.

const DRAFTS_KEY = 'superagent.drafts';
const PROJECT_KEY = 'superagent.project';

function readJson(storage, key, fallback) {
  try {
    return JSON.parse(storage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function parseRoute(hash = location.hash) {
  const [, name = '', id = null] = hash.replace(/^#/, '').split('/');
  if (name === 't' && id) return { name: 'ticket', id: decodeURIComponent(id) };
  if (name === 'settings' && id) return { name: 'settings', id: decodeURIComponent(id) };
  if (name === 'add') return { name: 'add' };
  return { name: 'home' };
}

export let ui = {
  state: null,
  loadError: null,
  offline: false,
  route: parseRoute(),
  projectId: localStorage.getItem(PROJECT_KEY),
  ticket: null,
  ticketError: null,
  diff: null,
  diffError: null,
  drafts: readJson(sessionStorage, DRAFTS_KEY, {}),
  errors: {},
  busy: {},
  open: {},
  confirm: null,
  agentChoice: {},
  justAdded: null,
  backups: {},
  flash: {},
  fs: null,
  pathInput: false,
  patchLimit: {},
  projectDraft: {},
  globalDraft: {},
  pendingFocus: null,
};

let schedule = () => {};
export const onUiChange = (fn) => { schedule = fn; };

export function patch(changes) {
  ui = { ...ui, ...changes };
  schedule();
}

export const patchIn = (field, key, value) => patch({ [field]: { ...ui[field], [key]: value } });

export function setDraft(key, value) {
  patchIn('drafts', key, value);
  try {
    sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(ui.drafts));
  } catch (error) {
    console.warn('Could not keep the draft for this tab', error);
  }
}

export function setProject(id) {
  localStorage.setItem(PROJECT_KEY, id);
  patch({ projectId: id, confirm: null, projectDraft: {}, globalDraft: {} });
}

export function currentProject() {
  const projects = ui.state?.projects ?? [];
  return projects.find((p) => p.id === ui.projectId) ?? projects[0] ?? null;
}

export function announce(text) {
  const live = document.getElementById('live');
  if (live) live.textContent = text;
}
