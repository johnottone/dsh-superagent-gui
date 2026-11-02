// First run, and adding another folder later. Same screen, because it is the same job.

import { h } from './dom.js';
import { icon } from './icons.js';
import { button, errorNote, isBusy } from './parts.js';
import { ui } from './ui.js';

const INSTALL_HINTS = [
  ['Claude Code', 'npm install -g @anthropic-ai/claude-code'],
  ['Codex', 'npm install -g @openai/codex'],
  ['Gemini CLI', 'npm install -g @google/gemini-cli'],
];

function agentLine(agent) {
  return h('li', { class: agent.installed ? 'agent-on' : 'agent-off', key: agent.id },
    icon(agent.installed ? 'check' : 'close'),
    h('span', { class: 'agent-name' }, agent.label),
    h('span', { class: 'agent-note' }, agent.installed ? (agent.version || 'Ready') : 'Not found'));
}

function noAgentHint() {
  return h('div', { class: 'install' },
    h('p', {}, 'Superagent needs one coding agent on this computer. Install any of these in a terminal, then check again:'),
    h('ul', { class: 'install-list' }, INSTALL_HINTS.map(([name, command]) => h('li', { key: name }, h('span', {}, name), h('code', {}, command)))),
    button('Check again', { 'data-act': 'check-again', busy: isBusy('check'), busyLabel: 'Checking…' }));
}

function agentSummary() {
  const agents = (ui.state?.agents ?? []).filter((a) => a.id !== 'custom' || a.installed);
  const installed = agents.filter((a) => a.installed);
  if (!agents.length) return h('p', { class: 'setup-agents quiet' }, 'Looking for coding agents on this computer…');
  return h('section', { class: 'setup-agents', 'aria-label': 'Coding agents on this computer' },
    h('h2', {}, installed.length ? 'Agents found on this computer' : 'No coding agent found yet'),
    h('ul', { class: 'agent-list' }, [...installed, ...agents.filter((a) => !a.installed)].map(agentLine)),
    installed.length ? null : noAgentHint());
}

function folderRow(dir) {
  return h('li', { key: dir.path },
    h('button', { type: 'button', class: 'fs-row', 'data-act': 'browse-to', 'data-path': dir.path },
      icon(dir.isGit ? 'git' : 'folder'), h('span', {}, dir.name), dir.isGit && h('span', { class: 'fs-tag' }, 'git')),
    h('button', { type: 'button', class: 'btn btn-plain btn-small', 'data-act': 'add-folder', 'data-path': dir.path, 'aria-label': `Use ${dir.name}` }, 'Use'));
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });

function folderBrowser() {
  const { fs } = ui;
  if (!fs) return null;
  return h('section', { class: 'fs', 'aria-label': 'Browse folders' },
    h('div', { class: 'fs-head' },
      fs.parent && h('button', { type: 'button', class: 'icon-btn', 'data-act': 'browse-to', 'data-path': fs.parent, 'aria-label': 'Go up one folder', title: 'Go up' }, icon('up')),
      h('code', { class: 'fs-path', title: fs.path }, fs.path),
      button('Use this folder', { kind: 'primary', class: 'btn-small', 'data-act': 'add-folder', 'data-path': fs.path, busy: isBusy('add'), busyLabel: 'Adding…' })),
    fs.dirs.length
      ? h('ul', { class: 'fs-list' }, fs.dirs.toSorted(byName).map(folderRow))
      : h('p', { class: 'quiet fs-empty' }, 'No folders inside this one.'));
}

function pathForm() {
  return h('form', { class: 'path-form', 'data-submit': 'add-path' },
    h('label', { for: 'path-input' }, 'Or paste the path to a folder'),
    h('div', { class: 'path-row' },
      h('input', { id: 'path-input', type: 'text', class: 'mono', 'data-draft': 'path', value: ui.drafts.path ?? '', placeholder: '/Users/you/code/my-project', autocomplete: 'off', spellcheck: 'false' }),
      button('Add', { type: 'submit', busy: isBusy('add'), busyLabel: 'Adding…' })));
}

export function setupView({ returning }) {
  return h('main', { class: 'setup', key: returning ? 'add' : 'first-run' },
    returning && h('a', { class: 'back', href: '#/' }, icon('back'), 'Back'),
    h('h1', { tabindex: -1, 'data-page-title': true }, returning ? 'Add a folder' : 'Which folder should the agent work on?'),
    h('p', { class: 'lede' }, 'Any project folder works. The agent works in its own private copy, and its changes reach your folder only when you say so.'),
    h('div', { class: 'setup-actions' },
      button('Choose a folder', { kind: 'primary', class: 'btn-large', 'data-act': 'pick-folder', busy: isBusy('pick'), busyLabel: 'Waiting for your choice…' }, icon('folder')),
      !ui.fs && button('Browse here instead', { kind: 'link', 'data-act': 'browse-to' })),
    errorNote('setup'),
    folderBrowser(),
    pathForm(),
    returning ? null : agentSummary());
}
