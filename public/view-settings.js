// Settings for one folder. One save bar, visible only while there is something to save.

import { h } from './dom.js';
import { icon } from './icons.js';
import { button, effectiveAgent, errorNote, isBusy, isUnrestricted, permissionText, pickList, UNRESTRICTED } from './parts.js';
import { ui } from './ui.js';

const ACCEPT = [
  ['observe', 'Suggest', 'Show what it finds under Needs you. Nothing starts until you press Start.'],
  ['act', 'Act', 'Start work by itself when it decides a finding is worth doing. You still review before anything merges.'],
];

const value = (project, name) => ui.projectDraft[name] ?? project[name];
const globalValue = (name) => ui.globalDraft[name] ?? ui.state.settings[name];

function choiceGroup(legend, name, choices, current) {
  return h('fieldset', { class: 'choices' }, h('legend', {}, legend),
    choices.map(([id, label, text]) => h('label', { class: 'choice', key: id },
      h('input', { type: 'radio', name, value: id, checked: current === id, 'data-field': name }),
      h('span', {}, h('strong', {}, label), h('span', { class: 'choice-text' }, text)))));
}

function agentSelect(project) {
  const installed = ui.state.agents.filter((a) => a.installed || a.id === project.agent);
  const fallback = installed.find((a) => a.id === ui.state.settings.defaultAgent && a.installed) ?? installed.find((a) => a.installed);
  const current = value(project, 'agent') ?? '';
  return pickList({ id: 'f-agent', 'data-field': 'agent', value: current },
    h('option', { value: '' }, fallback ? `Default (${fallback.label})` : 'Default'),
    installed.map((a) => h('option', { value: a.id }, a.installed ? a.label : `${a.label} (not found)`)));
}

function chosenAgent(project) {
  const id = ui.projectDraft.agent;
  return id ? ui.state.agents.find((a) => a.id === id) : effectiveAgent(id === null ? { ...project, agent: null } : project);
}

function autonomyChoices(project) {
  const agent = chosenAgent(project);
  return [
    ['careful', 'Careful', permissionText(agent, 'careful')],
    ['full', 'Full', permissionText(agent, 'full')],
  ];
}

function agentWarning(project) {
  return isUnrestricted(chosenAgent(project)) ? h('p', { class: 'field-note warn' }, UNRESTRICTED) : null;
}

function commandField(project, name, label, help) {
  const suggested = project.suggested?.[name];
  const current = value(project, name) ?? '';
  return h('div', { class: 'field' },
    h('label', { for: `f-${name}` }, label),
    h('input', { id: `f-${name}`, type: 'text', class: 'mono', 'data-field': name, value: current, placeholder: 'None', autocomplete: 'off', spellcheck: 'false' }),
    h('p', { class: 'field-note' }, help),
    suggested && suggested !== current && h('p', { class: 'field-note' }, 'This looks right for your project: ', h('code', {}, suggested), ' ',
      button('Use it', { kind: 'link', 'data-act': 'use-suggested', 'data-field-name': name, 'data-text': suggested })));
}

function toggle(project, name, label, note, disabled) {
  return h('label', { class: `choice ${disabled ? 'is-off' : ''}`.trim() },
    h('input', { type: 'checkbox', 'data-field': name, checked: Boolean(value(project, name)), disabled }),
    h('span', {}, h('strong', {}, label), h('span', { class: 'choice-text' }, note)));
}

function watchGroup(project) {
  const hasCheck = Boolean((value(project, 'checkCommand') ?? '').trim());
  return h('fieldset', { class: 'choices' }, h('legend', {}, 'Watch for'),
    toggle(project, 'watchComments', 'Comments for the agent', 'Notices @agent or @superagent in tracked files, about once a minute.', false),
    toggle(project, 'watchCheck', 'A failing check', hasCheck ? 'Runs your check in a private copy.' : 'Runs your check in a private copy. Add a check command above to turn this on.', !hasCheck && !value(project, 'watchCheck')));
}

function advanced(project) {
  const open = ui.open.advanced ?? false;
  return h('details', { class: 'fold', key: 'advanced', 'data-remember': 'advanced', open },
    h('summary', {}, icon('chevron', 'chev'), 'Show advanced settings'),
    h('div', { class: 'field' },
      h('label', { for: 'f-every' }, 'Run the watched check every (minutes)'),
      h('input', { id: 'f-every', type: 'number', min: 1, step: 1, class: 'short', 'data-field': 'checkEveryMinutes', 'data-number': true, value: value(project, 'checkEveryMinutes') ?? 15 })),
    h('h3', {}, 'All folders'),
    h('div', { class: 'field' },
      h('label', { for: 'f-concurrency' }, 'Jobs at the same time'),
      h('input', { id: 'f-concurrency', type: 'number', min: 1, max: 16, step: 1, class: 'short', 'data-global': 'concurrency', 'data-number': true, value: globalValue('concurrency') }),
      h('p', { class: 'field-note' }, 'One extra job can always run when you reply, so you never wait behind a queue.')),
    h('div', { class: 'field' },
      h('label', { for: 'f-custom' }, 'Your own agent command'),
      h('input', { id: 'f-custom', type: 'text', class: 'mono', 'data-global': 'customCommand', value: globalValue('customCommand') ?? '', placeholder: 'my-agent --flag', autocomplete: 'off', spellcheck: 'false' }),
      h('p', { class: 'field-note' }, 'Runs in a shell. It gets the request on standard input and in SUPERAGENT_PROMPT.')),
    removeControl(project));
}

function removeControl(project) {
  const confirming = ui.confirm === `remove:${project.id}`;
  return h('div', { class: 'danger-zone' },
    h('h3', {}, 'Remove this folder'),
    h('p', { class: 'field-note' }, 'Superagent forgets the folder and its work. The folder itself is not touched.'),
    errorNote('remove'),
    confirming
      ? h('span', { class: 'confirm', role: 'group', 'aria-label': 'Confirm removal' },
        button('Remove', { kind: 'danger', 'data-act': 'remove-project', 'data-id': project.id, 'data-confirm-first': true, busy: isBusy('remove'), busyLabel: 'Removing…' }),
        button('Keep it', { 'data-act': 'cancel-confirm' }))
      : button('Remove folder', { 'data-act': 'ask-remove', 'data-id': project.id }));
}

function saveBar(project) {
  const dirty = Object.keys(ui.projectDraft).length + Object.keys(ui.globalDraft).length > 0;
  if (!dirty && !isBusy('settings') && !ui.errors.settings) return null;
  return h('div', { class: 'save-bar', role: 'region', 'aria-label': 'Unsaved changes' },
    errorNote('settings'),
    h('div', { class: 'save-row' },
      h('span', { class: 'quiet small' }, dirty ? 'You have unsaved changes.' : 'Saved.'),
      h('span', { class: 'actions-gap' }),
      button('Revert', { kind: 'quiet', 'data-act': 'revert-settings', 'aria-disabled': !dirty ? 'true' : null }),
      button('Save', { kind: 'primary', 'data-act': 'save-settings', 'data-id': project.id, busy: isBusy('settings'), busyLabel: 'Saving…' })));
}

function missingProject() {
  return h('main', { class: 'setup', key: 'settings-missing' },
    h('a', { class: 'back', href: '#/' }, icon('back'), 'Back'),
    h('h1', { tabindex: -1, 'data-page-title': true }, 'This folder is no longer here'),
    h('p', { class: 'lede' }, 'It was removed from Superagent. Go back and choose another folder.'));
}

function block(title, ...fields) {
  return h('section', { class: 'roll set-block', key: title, 'aria-label': title }, h('h2', { class: 'stub' }, title), h('div', { class: 'body' }, fields));
}

export function settingsView() {
  const project = ui.state.projects.find((p) => p.id === ui.route.id);
  if (!project) return missingProject();
  return h('main', { class: 'settings', key: `settings:${project.id}` },
    h('div', { class: 'settings-head' },
      h('a', { class: 'back', href: '#/' }, icon('back'), 'Back'),
      h('h1', { tabindex: -1, 'data-page-title': true }, project.name),
      h('p', { class: 'mono path-line' }, project.path)),
    block('Agent',
      h('div', { class: 'form-cols' },
        h('div', { class: 'field' }, h('label', { for: 'f-agent' }, 'Which agent'), agentSelect(project), agentWarning(project)),
        h('div', { class: 'field' }, h('label', { for: 'f-model' }, 'Model'),
          h('input', { id: 'f-model', type: 'text', 'data-field': 'model', value: value(project, 'model') ?? '', placeholder: 'The agent’s default', autocomplete: 'off', spellcheck: 'false' }))),
      choiceGroup('How much can it do on its own?', 'autonomy', autonomyChoices(project), value(project, 'autonomy'))),
    block('Commands',
      commandField(project, 'prepareCommand', 'Setup command', 'Runs once in each private copy before the agent starts, for example to install dependencies.'),
      commandField(project, 'checkCommand', 'Check command', 'Runs after the agent finishes. The result appears next to the changes.')),
    block('Watching', watchGroup(project), choiceGroup('When it finds something', 'acceptMode', ACCEPT, value(project, 'acceptMode'))),
    block('Rules',
      h('div', { class: 'field' },
        h('label', { for: 'f-rules' }, 'Rules for this folder'),
        h('textarea', { id: 'f-rules', rows: 4, 'data-field': 'rules', value: value(project, 'rules') ?? '', placeholder: 'Plain sentences. For example: never touch the billing folder.' }),
        h('p', { class: 'field-note' }, 'The agent follows these on every job, and uses them to decide which findings are worth raising.'))),
    block('Advanced', advanced(project)),
    saveBar(project));
}
