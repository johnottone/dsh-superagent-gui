// Shared view pieces and plain-language vocabulary.

import { h } from './dom.js';
import { icon } from './icons.js';
import { currentProject, ui } from './ui.js';

export const STAGE_LABELS = {
  answer: 'Needs your answer', review: 'Ready for review', blocked: 'Blocked', failed: 'Failed',
  queued: 'Queued', working: 'Working', idle: 'Waiting', ended: 'Done',
};
const OUTCOME_LABELS = {
  merged: 'Merged', pr: 'Pull request opened', discarded: 'Discarded', dropped: 'Closed by the agent', stopped: 'Stopped',
};
const RUN_LABELS = { preparing: 'Setting up', verifying: 'Running your check', running: 'Working' };

const isPlainFolder = (ticket) => (ui.state?.projects ?? []).find((p) => p.id === ticket.projectId)?.isGit === false;

export function stageLabel(ticket) {
  if (ticket.stage === 'ended' && ticket.outcome === 'merged' && isPlainFolder(ticket)) return 'Applied';
  if (ticket.stage === 'ended') return OUTCOME_LABELS[ticket.outcome] ?? 'Done';
  if (ticket.stage === 'working') return RUN_LABELS[ticket.run?.state] ?? ticket.stageLabel ?? 'Working';
  return ticket.stageLabel ?? STAGE_LABELS[ticket.stage] ?? 'Waiting';
}

export const stageMark = (stage) => icon(STAGE_LABELS[stage] ? stage : 'idle', stage === 'working' ? 'spin' : '');

export function isSafeUrl(url) {
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const UNITS = [[60, 'second'], [60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];

export function ago(time) {
  const when = typeof time === 'number' ? time : Date.parse(time);
  if (!Number.isFinite(when)) return '';
  let amount = (when - Date.now()) / 1000;
  if (Math.abs(amount) < 45) return 'just now';
  for (const [size, unit] of UNITS) {
    if (Math.abs(amount) < size) return RELATIVE.format(Math.round(amount), unit);
    amount /= size;
  }
  return '';
}

export function button(label, props = {}, ...rest) {
  const { busy, busyLabel, kind = 'plain', ...attrs } = props;
  return h('button', { type: 'button', ...attrs, class: `btn btn-${kind} ${attrs.class ?? ''}`.trim(), 'aria-busy': busy ? 'true' : null, 'aria-disabled': busy ? 'true' : attrs['aria-disabled'] },
    rest, busy ? (busyLabel ?? label) : label);
}

export const isBusy = (key) => Boolean(ui.busy[key]);

// Errors from the server already say what to do next; this keeps them next to the control.
export function errorNote(scope, extra) {
  const message = ui.errors[scope];
  if (!message) return null;
  return h('div', { class: 'note note-error', role: 'alert' },
    icon('failed'),
    h('div', { class: 'note-body' }, h('p', {}, message), extra),
    h('button', { type: 'button', class: 'icon-btn', 'data-act': 'dismiss-error', 'data-scope': scope, 'aria-label': 'Dismiss this message' }, icon('close')));
}

export function agentLabel(id) {
  return ui.state?.agents.find((a) => a.id === id)?.label ?? id ?? '';
}

export function effectiveAgent(project) {
  const agents = ui.state?.agents ?? [];
  const wanted = ui.agentChoice[project?.id] ?? project?.agent ?? ui.state?.settings.defaultAgent;
  return agents.find((a) => a.id === wanted && a.installed) ?? agents.find((a) => a.installed) ?? null;
}

export const UNRESTRICTED = 'This agent can\'t be restricted: it can run any command as you.';
export const isUnrestricted = (agent) => agent?.canCareful === false;

const CAREFUL = 'Edits only inside its private copy, and can run your check and setup commands if they are plain commands (no pipes or &&). It can still read any file your account can. This guards against mistakes, not against a hostile project: those commands run project code the agent can edit.';
const CAREFUL_EXTRA = {
  claude: 'It can\'t run other commands.',
  codex: 'Can run commands, but its OS sandbox limits writes to the private copy and blocks the network.',
};
const FULL = 'Can run any command as you, on this computer, without asking. Use only on projects you trust.';
const CODEX_FULL = 'Can run commands with network access, still limited to writing in its private copy by its OS sandbox.';

/** What this agent can really do at this autonomy. Anything an agent cannot be held to is not claimed for it. */
export function permissionText(agent, autonomy) {
  if (autonomy === 'full') return agent?.id === 'codex' ? CODEX_FULL : FULL;
  if (isUnrestricted(agent)) return UNRESTRICTED;
  return [CAREFUL, CAREFUL_EXTRA[agent?.id]].filter(Boolean).join(' ');
}

// A native select with a chevron of our own, so a long label can never run underneath it.
export function pickList(props, ...options) {
  return h('span', { class: 'pick' }, h('select', props, options));
}

const AUTH_TROUBLE = /not (logged|signed) in|unauthori[sz]ed|unauthenticated|authentication|invalid api key|api key/i;
const HAS_NEXT_STEP = /\b(run|sign in|log in|login)\b/i;
const SIGN_IN = {
  claude: 'Run "claude" in a terminal, type /login, then press Retry.',
  codex: 'Run "codex login" in a terminal, then press Retry.',
  gemini: 'Run "gemini" in a terminal and sign in, then press Retry.',
};

const firstLine = (text) => String(text ?? '').split('\n')[0].trim();

// Branch names mean nothing to most people, so they are removed from anything the engine says.
export const plain = (text) => String(text ?? '')
  .replace(/\bsuperagent\/[^\s,.;:]+( into)?/g, (_, into) => (into ? 'the work into' : 'the work'))
  .replace(/^the work/, 'The work');

/** One line for people, with its way forward: the first line of the error, plus how to sign in when that is the trouble. */
export function failureText(ticket) {
  const headline = plain(firstLine(ticket.error));
  if (!headline) return '';
  const signedOut = AUTH_TROUBLE.test(`${ticket.error} ${ticket.errorDetail ?? ''}`) && !HAS_NEXT_STEP.test(headline);
  if (!signedOut) return headline;
  return `${headline} ${SIGN_IN[ticket.agent] ?? `Sign in to ${agentLabel(ticket.agent) || 'the agent'} in a terminal, then press Retry.`}`;
}

/** Anything raw: errorDetail, or the extra lines of a many-line error. */
export function failureDetail(ticket) {
  const extra = String(ticket.error ?? '').split('\n').slice(1).join('\n').trim();
  return [ticket.errorDetail, extra].filter(Boolean).join('\n');
}

function projectOptions() {
  const { projects, tickets, suggestions } = ui.state;
  const needsYou = ['answer', 'review', 'blocked', 'failed'];
  return projects.map((p) => {
    const count = tickets.filter((t) => t.projectId === p.id && needsYou.includes(t.stage)).length
      + suggestions.filter((x) => x.projectId === p.id).length;
    return h('option', { value: p.id }, count ? `${p.name} (${count})` : p.name);
  });
}

function projectSwitcher() {
  const project = currentProject();
  if (!project) return null;
  return h('div', { class: 'switcher' },
    icon('folder'),
    h('label', { class: 'sr-only', for: 'project-switch' }, 'Folder'),
    pickList({ id: 'project-switch', 'data-change': 'switch-project', value: project.id, title: project.path }, projectOptions()),
    h('a', { class: 'icon-btn', href: '#/add', 'aria-label': 'Add another folder', title: 'Add another folder' }, icon('plus')));
}

function offlineFlag() {
  if (!ui.offline) return null;
  return h('span', { class: 'offline', title: 'Your drafts are safe. The page catches up by itself when the connection returns.' },
    icon('offline'), 'Offline, reconnecting');
}

function warning(text, ...more) {
  return h('div', { class: 'note note-warn', role: 'status' }, icon('failed'), h('div', { class: 'note-body' }, h('p', {}, text), more.length > 0 && h('p', {}, more)));
}

export function shell(content, { wide = false } = {}) {
  const project = currentProject();
  return h('div', { class: wide ? 'page page-wide' : 'page' },
    h('button', { type: 'button', class: 'skip-link', 'data-act': 'skip-to-main' }, 'Skip to main content'),
    h('header', { class: 'bar' },
      h('a', { class: 'brand', href: '#/' }, icon('ticket'), 'Superagent'),
      projectSwitcher(),
      h('span', { class: 'bar-gap' }),
      offlineFlag(),
      project && h('a', { class: 'icon-btn', href: `#/settings/${encodeURIComponent(project.id)}`, 'aria-label': `Settings for ${project.name}`, title: 'Folder settings' }, icon('sliders'))),
    ui.state?.startupWarning && warning(ui.state.startupWarning),
    project?.pathError && warning(project.pathError, h('a', { href: `#/settings/${encodeURIComponent(project.id)}` }, 'Remove it in settings'), ' if it has moved for good.'),
    content);
}
