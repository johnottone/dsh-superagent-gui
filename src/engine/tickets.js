import { randomUUID } from 'node:crypto';
import { stageOf, STAGE_LABELS } from './stage.js';

const SLUG_LENGTH = 30;
const TITLE_LENGTH = 80;
const OUTPUT_TAIL_CHARS = 8000;

export const now = () => new Date().toISOString();

/** An error whose message is meant for a person; `status` is the HTTP status the server should use. */
export function userError(status, message) {
  return Object.assign(new Error(message), { status });
}

export const tailOf = (text) => String(text ?? '').slice(-OUTPUT_TAIL_CHARS);
export const message = (role, text) => ({ role, text, at: now() });
export const withMessage = (ticket, role, text) => ({ ...ticket, messages: [...ticket.messages, message(role, text)] });

export function patchTicket(state, id, fn) {
  return { ...state, tickets: state.tickets.map((t) => (t.id === id ? { ...fn(t), updatedAt: now() } : t)) };
}

export const isClosedForGood = (t) => t.status === 'ended' && (t.outcome === 'merged' || t.outcome === 'discarded');

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, SLUG_LENGTH).replace(/^-+|-+$/g, '') || 'ticket';
}

function titleFrom(text) {
  const line = text.trim().split('\n')[0].trim();
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
}

/** Puts a ticket in the queue. `deliver` holds the messages this run carries, so a restart can resend them. */
export function beginRun(ticket, { byPerson, deliver = [], resolve = null }) {
  return {
    ...ticket,
    status: 'open',
    outcome: null,
    report: null,
    verify: null,
    error: null,
    errorDetail: null,
    errorReason: null,
    pending: [],
    verifyRetries: byPerson ? 0 : ticket.verifyRetries,
    run: { state: 'queued', byPerson, startedAt: now(), deliver, ...(resolve ? { resolve } : {}) },
  };
}

export function newTicket({ project, request, title, agent, model, mandate, messages }) {
  const id = randomUUID();
  const at = now();
  const name = title ?? titleFrom(request);
  return beginRun({
    id,
    projectId: project.id,
    shortName: `${slugify(name)}-${id.slice(0, 6)}`,
    title: name,
    request,
    createdAt: at,
    updatedAt: at,
    mandate,
    agent,
    model,
    status: 'open',
    outcome: null,
    workdir: null,
    sessionId: null,
    run: null,
    report: null,
    verify: null,
    verifyRetries: 0,
    messages,
    pending: [],
    prUrl: null,
    error: null,
    errorDetail: null,
    errorReason: null,
    resolving: false,
    backupDir: null,
  }, { byPerson: false });
}

export function withStage(ticket) {
  const stage = stageOf(ticket);
  // Tickets saved before scope was dropped for a person's own request still read cleanly.
  const mandate = ticket.mandate?.strength === 'explicit' ? { ...ticket.mandate, scope: '' } : ticket.mandate;
  return { ...ticket, mandate, stage, stageLabel: STAGE_LABELS[stage] };
}

export function summaryOf(ticket) {
  const { messages: _messages, pending, verify, run, errorDetail: _detail, ...rest } = withStage(ticket);
  return {
    ...rest,
    pendingCount: pending.length,
    verify: verify && { status: verify.status, at: verify.at },
    run: run && {
      state: run.state,
      byPerson: run.byPerson,
      startedAt: run.startedAt,
      lastActivityAt: run.lastActivityAt ?? null,
      lastActivity: run.lastActivity ?? null,
    },
  };
}
