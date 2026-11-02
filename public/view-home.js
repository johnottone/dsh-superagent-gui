// Main screen: the request box, then only what exists, most urgent first.

import { h } from './dom.js';
import { icon } from './icons.js';
import { isQuiet, liveLine } from './liveness.js';
import { ago, agentLabel, button, effectiveAgent, errorNote, failureText, isBusy, isUnrestricted, permissionText, pickList, stageLabel, stageMark } from './parts.js';
import { currentProject, ui } from './ui.js';

const NEEDS_YOU = ['answer', 'review', 'blocked', 'failed'];
const EXAMPLES = ['Find and fix one small bug', 'Write a README for this project', 'Add tests for the main module'];
const SOURCE_LABEL = { comment: 'Comment in your code', check: 'Your check failed' };
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
export const SUBMIT_HINT = IS_MAC ? '⌘ Return' : 'Ctrl+Enter';

function agentPicker(project) {
  const installed = ui.state.agents.filter((a) => a.installed);
  const chosen = effectiveAgent(project)?.id;
  if (!ui.state.agents.length) return h('span', { class: 'stub-value quiet' }, 'Looking for agents…');
  if (!installed.length) return h('a', { class: 'stub-warn', href: `#/settings/${encodeURIComponent(project.id)}` }, 'No agent found. Set one up');
  if (installed.length === 1) return h('span', { class: 'stub-value' }, installed[0].label);
  return pickList({ class: 'stub-select', 'aria-label': 'Agent for this request', 'data-change': 'set-agent', 'data-project': project.id, value: chosen },
    installed.map((a) => h('option', { value: a.id }, a.label)));
}

function agentNotes(project) {
  const agent = effectiveAgent(project);
  const saved = ui.state.agents.find((a) => a.id === project.agent);
  const missing = saved && !saved.installed && agent;
  return [
    missing && h('p', { class: 'field-note warn', key: 'agent-missing' }, `${saved.label} is not available on this computer, so this request will use ${agent.label}.`),
    agent && h('p', {
      class: isUnrestricted(agent) || project.autonomy === 'full' ? 'field-note warn' : 'field-note',
      key: 'agent-limit',
    }, permissionText(agent, project.autonomy)),
  ];
}

function requestBox(project) {
  const draftKey = `request:${project.id}`;
  return h('form', { class: 'roll roll-new', 'data-submit': 'start-request', 'data-project': project.id, key: `new:${project.id}` },
    h('div', { class: 'stub' },
      h('span', { class: 'stub-key' }, 'In'), h('span', { class: 'stub-value', title: project.path }, project.name),
      h('span', { class: 'stub-key' }, 'Using'), agentPicker(project)),
    h('div', { class: 'body' },
      ui.justAdded === project.id && h('p', { class: 'next-step', key: 'next-step' }, icon('check'), `${project.name} is ready. Next, say what you would like done.`),
      h('label', { class: 'ask', for: 'request' }, 'What should the agent do?'),
      h('textarea', { id: 'request', rows: 3, 'data-draft': draftKey, value: ui.drafts[draftKey] ?? '', placeholder: 'Describe it the way you would to a colleague.' }),
      errorNote('request'),
      agentNotes(project),
      h('div', { class: 'body-foot' },
        h('span', { class: 'quiet small' }, project.dirty ? 'You have uncommitted changes. The agent starts from your last commit, so it won\'t see them.' : 'You review the result before it reaches your folder.'),
        button('Start', { type: 'submit', kind: 'primary', title: SUBMIT_HINT, busy: isBusy('request'), busyLabel: 'Starting…' }))));
}

function examples(project) {
  return h('div', { class: 'examples' },
    h('span', { class: 'quiet small' }, 'Not sure where to begin? Try:'),
    EXAMPLES.map((text) => button(text, { kind: 'link', 'data-act': 'example', 'data-project': project.id, 'data-text': text })));
}

function questionOptions(ticket) {
  const options = ticket.report?.options ?? [];
  if (!options.length) return null;
  return h('div', { class: 'options' }, options.map((option) => button(option, {
    'data-act': 'send-option', 'data-id': ticket.id, 'data-text': option, 'data-scope': `row:${ticket.id}`, busy: isBusy(`message:${ticket.id}`), key: option,
  })));
}

function rowDetail(ticket) {
  if (ticket.stage === 'answer') return h('p', { class: 'row-question' }, ticket.report?.question || 'The agent has a question for you.');
  const failure = failureText(ticket);
  if (failure) return h('p', { class: 'row-failure' }, failure);
  const summary = ticket.report?.summary;
  return summary ? h('p', { class: 'row-summary' }, summary) : null;
}

function rowAction(ticket) {
  if (ticket.stage === 'review') return h('a', { class: 'btn btn-plain row-go', href: `#/t/${encodeURIComponent(ticket.id)}`, 'aria-label': `Review ${ticket.title}` }, 'Review');
  if (ticket.stage === 'blocked' || ticket.stage === 'failed') {
    return button('Retry', { 'aria-label': `Retry ${ticket.title}`, 'data-act': 'retry', 'data-id': ticket.id, 'data-scope': `row:${ticket.id}`, busy: isBusy(`retry:${ticket.id}`), busyLabel: 'Retrying…', class: 'row-go' });
  }
  if (ticket.stage === 'working' && isQuiet(ticket.run)) {
    return button('Stop', { 'aria-label': `Stop ${ticket.title}`, 'data-act': 'stop', 'data-id': ticket.id, 'data-scope': `row:${ticket.id}`, busy: isBusy(`stop:${ticket.id}`), busyLabel: 'Stopping…', class: 'row-go' });
  }
  return null;
}

function ticketRow(ticket) {
  const arriving = ui.flash[ticket.id] === ticket.stage;
  return h('li', { class: `roll row stage-${ticket.stage} ${arriving ? 'arrive' : ''}`.trim(), key: ticket.id },
    h('div', { class: 'stub' }, stageMark(ticket.stage), h('span', { class: 'stub-stage' }, stageLabel(ticket))),
    h('div', { class: 'body' },
      h('a', { class: 'row-title', href: `#/t/${encodeURIComponent(ticket.id)}` }, ticket.title),
      rowDetail(ticket),
      ticket.stage === 'working' && liveLine(ticket, stageLabel(ticket)),
      ticket.stage === 'answer' && questionOptions(ticket),
      errorNote(`row:${ticket.id}`),
      h('p', { class: 'row-meta' }, [agentLabel(ticket.agent), ticket.stage === 'working' ? null : ago(ticket.updatedAt)].filter(Boolean).join(' · '))),
    rowAction(ticket));
}

function suggestionRow(item) {
  const busyStart = isBusy(`suggest-start:${item.id}`);
  const unavailable = item.decision === 'unavailable';
  return h('li', { class: 'roll row stage-suggestion', key: `s:${item.id}` },
    h('div', { class: 'stub' }, icon('plus'), h('span', { class: 'stub-stage' }, 'Suggestion')),
    h('div', { class: 'body' },
      h('p', { class: 'row-title' }, item.title),
      item.detail && h('p', { class: 'row-summary mono-soft' }, item.detail),
      item.reason && h('p', { class: 'row-summary' }, unavailable ? `Not checked by an agent: ${item.reason}` : item.reason),
      errorNote(`suggest:${item.id}`),
      h('p', { class: 'row-meta' }, [SOURCE_LABEL[item.source], ago(item.at)].filter(Boolean).join(' · ')),
      h('div', { class: 'options' },
        button('Start this', { 'aria-label': `Start ${item.title}`, kind: 'primary', class: 'btn-small', 'data-act': 'suggest-start', 'data-id': item.id, busy: busyStart, busyLabel: 'Starting…' }),
        button('Dismiss', { 'aria-label': `Dismiss ${item.title}`, kind: 'plain', class: 'btn-small', 'data-act': 'suggest-dismiss', 'data-id': item.id, busy: isBusy(`suggest-dismiss:${item.id}`) }))));
}

function section(title, rows) {
  if (!rows.length) return null;
  return h('section', { class: 'group', key: title, 'aria-label': title },
    h('h2', { class: 'group-title' }, title, h('span', { class: 'count' }, String(rows.length))),
    h('ul', { class: 'rows' }, rows));
}

function doneSection(tickets) {
  if (!tickets.length) return null;
  const open = ui.open.done ?? false;
  return h('details', { class: 'group group-done', key: 'done', 'data-remember': 'done', open },
    h('summary', { class: 'group-title' }, icon('chevron', 'chev'), 'Done', h('span', { class: 'count' }, String(tickets.length))),
    h('ul', { class: 'rows' }, tickets.map(ticketRow)));
}

function otherFolders(project) {
  const { projects, tickets, suggestions } = ui.state;
  const waiting = projects.filter((p) => p.id !== project.id).map((p) => ({
    project: p,
    count: tickets.filter((t) => t.projectId === p.id && NEEDS_YOU.includes(t.stage)).length + suggestions.filter((x) => x.projectId === p.id).length,
  })).filter((entry) => entry.count > 0);
  if (!waiting.length) return null;
  return h('p', { class: 'elsewhere' }, 'Also waiting: ', waiting.map(({ project: p, count }) =>
    button(`${p.name} (${count})`, { kind: 'link', 'data-act': 'switch-project', 'data-id': p.id, key: p.id })));
}

const byNewest = (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt));

export function homeView() {
  const project = currentProject();
  const tickets = ui.state.tickets.filter((t) => t.projectId === project.id).toSorted(byNewest);
  const suggestions = ui.state.suggestions.filter((s) => s.projectId === project.id);
  const attention = NEEDS_YOU.flatMap((stage) => tickets.filter((t) => t.stage === stage).map(ticketRow));
  const active = tickets.filter((t) => ['working', 'queued', 'idle'].includes(t.stage)).map(ticketRow);
  const done = tickets.filter((t) => t.stage === 'ended');
  const empty = !tickets.length && !suggestions.length;
  return h('main', { class: 'home', key: 'home' },
    h('h1', { class: 'sr-only', tabindex: -1, 'data-page-title': true }, `Work in ${project.name}`),
    requestBox(project),
    empty && !ui.drafts[`request:${project.id}`] ? examples(project) : null,
    otherFolders(project),
    section('Needs you', [...attention, ...suggestions.map(suggestionRow)]),
    section('Working', active),
    doneSection(done));
}
