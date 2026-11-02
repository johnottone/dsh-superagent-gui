// "Working 4 min · last output 12s ago · Editing src/x.js". The line ticks on its own, writing
// only its text node, so a tick can never disturb focus, scroll or text being typed.

import { h } from './dom.js';
import { announce, patch } from './ui.js';

const QUIET_MS = 5 * 60 * 1000;
const announcedQuiet = new Set();

function toTime(value) {
  const time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function span(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function quietSince(started, last, now) {
  const since = last ?? started;
  return since !== null && now - since > QUIET_MS ? since : null;
}

export function isQuiet(run) {
  return quietSince(toTime(run?.startedAt), toTime(run?.lastActivityAt), Date.now()) !== null;
}

function lineText({ label, started, last, activity }, now) {
  const opening = started === null ? label : `${label} ${span(now - started)}`;
  const quiet = quietSince(started, last, now);
  if (quiet !== null) return `${opening} · No output for ${span(now - quiet)}. It may be thinking or stuck.`;
  return [opening, last === null ? null : `last output ${span(now - last)} ago`, activity || null].filter(Boolean).join(' · ');
}

export function liveLine(ticket, label) {
  const { run } = ticket;
  if (!run) return null;
  const facts = {
    label,
    started: toTime(run.startedAt),
    last: toTime(run.lastActivityAt),
    activity: String(run.lastActivity ?? '').replace(/\s+/g, ' ').trim(),
  };
  const quiet = isQuiet(run);
  return h('p', {
    key: 'live', class: quiet ? 'live is-quiet' : 'live', 'data-leaf': 'live', 'data-live': ticket.id, 'data-quiet': quiet ? 'yes' : 'no',
    'data-label': label, 'data-started': facts.started, 'data-last': facts.last, 'data-activity': facts.activity,
  }, lineText(facts, Date.now()));
}

const numberOrNull = (text) => (text ? Number(text) : null);

function tickOne(el, now) {
  const facts = {
    label: el.dataset.label,
    started: numberOrNull(el.dataset.started),
    last: numberOrNull(el.dataset.last),
    activity: el.dataset.activity,
  };
  const text = lineText(facts, now);
  if (el.textContent !== text) el.textContent = text;
  return quietSince(facts.started, facts.last, now) !== null;
}

export function tickLive(root) {
  const now = Date.now();
  let crossed = false;
  for (const el of root.querySelectorAll('[data-live]')) {
    const quiet = tickOne(el, now);
    if (quiet === (el.dataset.quiet === 'yes')) continue;
    crossed = true;
    if (quiet && !announcedQuiet.has(el.dataset.live)) {
      announcedQuiet.add(el.dataset.live);
      announce('An agent has gone quiet. It may be thinking or stuck. You can stop it.');
    }
  }
  // Only the crossing needs a render, to bring in Stop and the calmer colour.
  if (crossed) patch({});
}
