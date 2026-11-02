// One piece of work: what happened, what the agent needs, what you can do next.

import { h } from './dom.js';
import { icon } from './icons.js';
import { liveLine } from './liveness.js';
import { ago, agentLabel, button, errorNote, failureDetail, failureText, isBusy, isSafeUrl, plain, stageLabel, stageMark } from './parts.js';
import { ui } from './ui.js';
import { SUBMIT_HINT } from './view-home.js';
import { changesView } from './view-diff.js';

const REPLY_LABEL = { answer: 'Your answer', review: 'Your message', blocked: 'Tell the agent how to continue', failed: 'Tell the agent how to continue' };
const ROLE_LABEL = { you: 'You', agent: 'Agent', system: 'Superagent' };
const NOT_BASE_BRANCH = /^(HEAD|[0-9a-f]{7,40})?$/;
// The engine's stand-in for "no particular scope" tells a reader nothing.
const BLANK_SCOPE = /^\s*(what the person asked for\.?)?\s*$/i;
const REOPENABLE = ['stopped', 'dropped', 'pr'];

const projectOf = (ticket) => ui.state?.projects.find((p) => p.id === ticket.projectId);
const hasConflict = (ticket) => ticket.errorReason === 'conflict' || /conflict/i.test(`${ticket.error ?? ''} ${ui.errors.ticket ?? ''}`);
const isCopy = (ticket, project) => ticket.workdir?.kind === 'copy' || project?.isGit === false;

// Merging goes into the branch the project is on now. After a refusal the server's newer answer wins.
function mergeBranch(ticket, project) {
  if (isCopy(ticket, project)) return null;
  const base = ticket.workdir?.base ?? '';
  return ticket.currentBranch ?? project?.branch ?? (NOT_BASE_BRANCH.test(base) ? null : base);
}

function mergeLabel(ticket, project) {
  if (isCopy(ticket, project)) return 'Apply to folder';
  const branch = mergeBranch(ticket, project);
  return branch ? `Merge into ${branch}` : 'Merge into your branch';
}

const diffOf = (ticket) => (ui.diff?.id === ticket.id ? ui.diff.data : null);
const hasNoChanges = (ticket) => {
  const data = diffOf(ticket);
  return Boolean(data) && !data.files?.length && !data.submodules?.length;
};

function mergeHelp(ticket, project) {
  return isCopy(ticket, project) ? 'Overwrites the changed files in your folder with these versions.' : 'Adds these changes to your project.';
}

function action(label, act, ticket, props = {}) {
  return button(label, { 'data-act': act, 'data-id': ticket.id, 'data-scope': 'ticket', busy: isBusy(`${act}:${ticket.id}`), ...props });
}

function discardControl(ticket) {
  if (ui.confirm !== `discard:${ticket.id}`) return action('Discard', 'ask-discard', ticket, { kind: 'quiet' });
  return h('span', { class: 'confirm', role: 'group', 'aria-label': 'Confirm discard' },
    h('span', {}, 'Throw away this work?'),
    action('Discard', 'discard', ticket, { kind: 'danger', busyLabel: 'Discarding…', 'data-confirm-first': true }),
    button('Keep it', { kind: 'plain', 'data-act': 'cancel-confirm' }));
}

function fileCountWords(ticket) {
  const count = diffOf(ticket)?.files?.length ?? 0;
  return count === 1 ? '1 changed file' : `${count} changed files`;
}

// A folder without git has no history to fall back on, so this asks first, and says what will happen.
function applyControl(ticket, project, kind) {
  if (ui.confirm !== `apply:${ticket.id}`) return action('Apply to folder', 'ask-apply', ticket, { kind, title: mergeHelp(ticket, project) });
  return h('span', { class: 'confirm', role: 'group', 'aria-label': 'Confirm apply' },
    h('span', {}, `Copy ${fileCountWords(ticket)} into ${project?.path ?? 'your folder'}, replacing the versions there?`),
    action('Apply', 'merge', ticket, { kind: 'primary', busyLabel: 'Applying…', 'data-confirm-first': true }),
    button('Not yet', { kind: 'plain', 'data-act': 'cancel-confirm' }));
}

function deliverControl(ticket, project, kind) {
  if (isCopy(ticket, project)) return applyControl(ticket, project, kind);
  return action(mergeLabel(ticket, project), 'merge', ticket, { kind, busyLabel: 'Merging…', title: mergeHelp(ticket, project), 'data-branch': mergeBranch(ticket, project) });
}

function reviewActions(ticket, project) {
  const askChanges = button('Ask for changes', { 'data-act': 'focus-reply' });
  if (hasNoChanges(ticket)) return [askChanges, action('Retry', 'retry', ticket, { busyLabel: 'Retrying…' })];
  // Until the diff has loaded, nobody can say whether there is anything to deliver.
  if (!diffOf(ticket) && !ui.diffError) return [askChanges];
  const conflicted = hasConflict(ticket);
  return [
    conflicted && action('Ask the agent to resolve', 'resolve-conflict', ticket, { kind: 'primary', busy: isBusy(`resolve:${ticket.id}`), busyLabel: 'Asking…' }),
    deliverControl(ticket, project, conflicted ? 'plain' : 'primary'),
    project?.hasGithubRemote && !ticket.prUrl && action('Create pull request', 'pr', ticket, { busyLabel: 'Opening pull request…' }),
    askChanges,
  ];
}

function primaryActions(ticket, project) {
  const { stage, outcome } = ticket;
  if (stage === 'review') return reviewActions(ticket, project);
  if (stage === 'working' || stage === 'queued') return [action('Stop', 'stop', ticket, { busyLabel: 'Stopping…' })];
  if (stage === 'blocked' || stage === 'failed' || stage === 'idle') return [action('Retry', 'retry', ticket, { kind: 'primary', busyLabel: 'Retrying…' })];
  if (stage === 'ended' && (outcome === 'stopped' || outcome === 'dropped')) return [action('Retry', 'retry', ticket, { busyLabel: 'Retrying…' })];
  return [];
}

function actionBar(ticket, project) {
  const ended = ticket.stage === 'ended';
  const gone = ended && ['merged', 'discarded'].includes(ticket.outcome);
  const running = ticket.stage === 'working' || ticket.stage === 'queued';
  const items = [
    ...primaryActions(ticket, project),
    ticket.prUrl && isSafeUrl(ticket.prUrl) && h('a', { class: 'btn btn-plain', href: ticket.prUrl, target: '_blank', rel: 'noreferrer noopener' }, icon('external'), 'View pull request'),
    h('span', { class: 'actions-gap' }),
    ticket.workdir && !gone && action('Open folder', 'open-folder', ticket, { kind: 'quiet' }, icon('folder')),
    !gone && !running && discardControl(ticket),
  ].filter(Boolean);
  if (items.length <= 1) return null;
  return h('div', { class: 'actions-block' },
    ticket.stage === 'review' && hasNoChanges(ticket) && h('p', { class: 'no-changes' }, 'The agent didn\'t change anything.'),
    ticket.stage === 'review' && !diffOf(ticket) && !ui.diffError && h('p', { class: 'no-changes' }, 'Loading the changes…'),
    h('div', { class: 'actions' }, items),
    actionHelp(ticket, project));
}

function actionHelp(ticket, project) {
  if (ticket.stage !== 'review' || !diffOf(ticket) || hasNoChanges(ticket) || ui.confirm === `apply:${ticket.id}`) return null;
  return h('p', { class: 'field-note action-help' }, mergeHelp(ticket, project));
}

function questionBlock(ticket) {
  const options = ticket.report?.options ?? [];
  return h('div', { class: 'question' },
    h('p', { class: 'question-text', id: 'question-text' }, ticket.report?.question || 'The agent needs your input.'),
    options.length > 0 && h('div', { class: 'options' }, options.map((option) => button(option, {
      key: option, 'data-act': 'send-option', 'data-id': ticket.id, 'data-text': option, 'data-scope': 'ticket', busy: isBusy(`message:${ticket.id}`),
    }))));
}

function replyBox(ticket) {
  if (ticket.stage === 'ended' && !REOPENABLE.includes(ticket.outcome)) return null;
  const key = `reply:${ticket.id}`;
  const running = ticket.stage === 'working' || ticket.stage === 'queued';
  const label = REPLY_LABEL[ticket.stage] ?? (running ? 'Add a note for the agent' : 'Send a message');
  return h('form', { class: 'reply', 'data-submit': 'send-reply', 'data-id': ticket.id },
    h('label', { for: 'reply' }, label),
    h('textarea', { id: 'reply', rows: 2, 'data-draft': key, value: ui.drafts[key] ?? '', placeholder: running ? 'It reads this as soon as the current step finishes.' : 'Write it in your own words.' }),
    h('div', { class: 'reply-foot' },
      ticket.pending?.length > 0 && h('span', { class: 'quiet small' }, `${ticket.pending.length} waiting for the agent to finish its current step`),
      h('span', { class: 'actions-gap' }),
      button('Send', { type: 'submit', title: SUBMIT_HINT, busy: isBusy(`message:${ticket.id}`), busyLabel: 'Sending…' })));
}

function report(ticket) {
  const r = ticket.report;
  if (!r) return null;
  const rows = [['What changed', r.changes], ['What the agent tested', r.tests], ['Risks', r.risks]].filter(([, value]) => value);
  const showSummary = r.summary && !(ticket.error && ['failed', 'blocked'].includes(r.status));
  if (!showSummary && !rows.length) return null;
  return h('section', { class: 'report', 'aria-label': 'Summary' },
    showSummary && h('p', { class: 'summary' }, plain(r.summary)),
    rows.length > 0 && h('dl', { class: 'facts' }, rows.flatMap(([term, value]) => [h('dt', {}, term), h('dd', {}, value)])));
}

function technicalDetails(ticket) {
  const detail = failureDetail(ticket);
  if (!detail) return null;
  const key = `technical:${ticket.id}`;
  return h('details', { class: 'technical', key, 'data-remember': key, open: ui.open[key] ?? false },
    h('summary', {}, icon('chevron', 'chev'), 'Technical details'),
    h('pre', { class: 'mono check-output', tabindex: 0 }, plain(detail)));
}

function ticketError(ticket) {
  // A fresh action error already covers it, with the same way forward.
  if (!ticket.error || ui.errors.ticket) return null;
  return h('div', { class: 'note note-error', role: 'alert' }, icon('failed'),
    h('div', { class: 'note-body' }, h('p', {}, failureText(ticket)), technicalDetails(ticket)));
}

// What the banner or the report above already says is not repeated in the conversation.
function threadMessages(ticket) {
  const said = [ticket.error, ticket.errorDetail, ticket.report?.summary, [ticket.report?.summary, ticket.report?.question].filter(Boolean).join('\n\n')]
    .filter(Boolean).map((text) => String(text).trim());
  const firstError = String(ticket.error ?? '').split('\n')[0].trim();
  const isRepeat = (m) => m.role !== 'you' && (said.includes(String(m.text).trim()) || (firstError && String(m.text).includes(firstError)));
  return (ticket.messages ?? []).filter((m) => !isRepeat(m));
}

// The backup line above already says where the old files went.
const messageText = (m) => plain(m.text).replace(/\s*Your files as they were are saved in \S+/, '');

function thread(ticket) {
  const messages = threadMessages(ticket);
  if (!messages.length) return null;
  return h('section', { class: 'thread', 'aria-label': 'Conversation' },
    h('h2', {}, 'Conversation'),
    h('ol', { class: 'messages' }, messages.map((m, index) => h('li', { key: index, class: `msg msg-${m.role}` },
      h('span', { class: 'msg-who' }, ROLE_LABEL[m.role] ?? m.role, h('time', {}, ago(m.at))), h('p', {}, messageText(m))))));
}

function logLine(event, index) {
  const text = typeof event === 'string' ? event : (event?.text ?? JSON.stringify(event));
  return h('li', { key: index, class: `log-${event?.kind ?? 'text'}` }, text);
}

function activity(ticket) {
  const events = ticket.logTail ?? [];
  if (!events.length && !ticket.run) return null;
  const key = `activity:${ticket.id}`;
  return h('details', { class: 'fold', key, 'data-remember': key, open: ui.open[key] ?? false },
    h('summary', {}, icon('chevron', 'chev'), ticket.run ? 'Live activity' : 'Activity', h('span', { class: 'count' }, String(events.length))),
    events.length
      // column-reverse keeps the view pinned to the newest line with no script.
      ? h('div', { class: 'log-scroll', tabindex: 0 }, h('ol', { class: 'log mono' }, events.map(logLine)))
      : h('p', { class: 'quiet small' }, 'Nothing yet. The first steps appear here.'));
}

function details(ticket, project) {
  const key = `details:${ticket.id}`;
  const m = ticket.mandate ?? {};
  const rows = [
    ['You asked', ticket.request],
    ['Why it started', m.strength === 'inferred' && m.source ? `Suggested from ${m.source}` : null],
    ['Scope', BLANK_SCOPE.test(m.scope ?? '') ? null : m.scope],
    ['Rules that matched', m.matchedRules?.join(', ')],
    ['Folder', project?.path],
    ['Agent', [agentLabel(ticket.agent), ticket.model].filter(Boolean).join(', ')],
    ['Private copy', ticket.workdir?.dir],
    ['Undoing a merge', project?.isGit && !isCopy(ticket, project) ? 'A merge can be undone later with git revert.' : null],
  ].filter(([, value]) => value);
  return h('details', { class: 'fold', key, 'data-remember': key, open: ui.open[key] ?? false },
    h('summary', {}, icon('chevron', 'chev'), 'Details'),
    h('dl', { class: 'facts' }, rows.flatMap(([term, value]) => [h('dt', {}, term), h('dd', {}, value)])));
}

function header(ticket, project) {
  const meta = [project?.name, agentLabel(ticket.agent), ago(ticket.createdAt)].filter(Boolean).join(' · ');
  return h('header', { class: `roll ticket-head stage-${ticket.stage}` },
    h('div', { class: 'stub' }, stageMark(ticket.stage), h('span', { class: 'stub-stage' }, stageLabel(ticket))),
    h('div', { class: 'body' },
      h('h1', { tabindex: -1, 'data-page-title': true }, ticket.title),
      h('p', { class: 'row-meta' }, meta),
      ticket.stage === 'working' && liveLine(ticket, stageLabel(ticket))));
}

function backupNote(ticket) {
  const dir = ui.backups[ticket.id] ?? ticket.backupDir;
  if (!dir) return null;
  return h('div', { class: 'note note-backup', role: 'status' }, icon('folder'),
    h('div', { class: 'note-body' }, h('p', {}, 'Your files as they were are saved here'), h('code', {}, dir)),
    action('Open', 'open-folder', ticket, { class: 'btn-small', 'aria-label': 'Open the folder with your saved files' }));
}

function missing() {
  return h('main', { class: 'setup', key: 'missing' },
    h('a', { class: 'back', href: '#/' }, icon('back'), 'All work'),
    h('h1', { tabindex: -1, 'data-page-title': true }, 'Could not open this work'),
    h('p', { class: 'lede' }, ui.ticketError),
    h('p', {}, button('Try again', { 'data-act': 'check-again' })));
}

export function ticketView() {
  const ticket = ui.ticket?.id === ui.route.id ? ui.ticket : null;
  if (!ticket) return ui.ticketError ? missing() : h('main', { class: 'setup', key: 'loading' }, h('p', { class: 'quiet' }, 'Opening…'));
  const project = projectOf(ticket);
  const changes = changesView(ticket);
  return h('main', { class: changes ? 'ticket has-changes' : 'ticket', key: `ticket:${ticket.id}` },
    h('a', { class: 'back', href: '#/' }, icon('back'), 'All work'),
    header(ticket, project),
    ticketError(ticket),
    errorNote('ticket'),
    ticket.outcome === 'merged' && backupNote(ticket),
    actionBar(ticket, project),
    h('div', { class: 'ticket-grid' },
      h('div', { class: 'ticket-talk' }, ticket.stage === 'answer' && questionBlock(ticket), report(ticket), replyBox(ticket)),
      changes,
      h('div', { class: 'ticket-more' }, thread(ticket), activity(ticket), details(ticket, project))));
}
