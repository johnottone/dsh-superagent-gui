// The changes: file list, check result, then one fold per file. A patch only becomes
// DOM when its fold opens, and then in slices, so a huge diff never stalls the page.

import { h } from './dom.js';
import { icon } from './icons.js';
import { ui } from './ui.js';

const FIRST_SLICE = 400;
const NEXT_SLICE = 2000;
const LONG_LINE = 2000;
const AUTO_OPEN_BYTES = 6000;
const AUTO_OPEN_TOTAL = 30000;
const STATUS_WORDS = { added: 'new', A: 'new', deleted: 'removed', D: 'removed', renamed: 'renamed', R: 'renamed' };
const META = /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/;

const fileKey = (ticketId, path) => `file:${ticketId}:${path}`;

function isOpen(ticketId, file, totalBytes) {
  const remembered = ui.open[fileKey(ticketId, file.path)];
  if (remembered !== undefined) return remembered;
  return totalBytes < AUTO_OPEN_TOTAL && (file.patch?.length ?? 0) < AUTO_OPEN_BYTES;
}

function counts(file) {
  return h('span', { class: 'counts' },
    file.additions > 0 && h('span', { class: 'add' }, `+${file.additions}`),
    file.deletions > 0 && h('span', { class: 'del' }, `−${file.deletions}`));
}

function fileName(file) {
  const word = STATUS_WORDS[file.status];
  return [h('span', { class: 'mono file-path' }, file.path), word && h('span', { class: 'file-tag' }, word)];
}

function fileList(ticketId, files) {
  return h('ul', { class: 'file-list', 'aria-label': 'Changed files' }, files.map((file) => h('li', { key: file.path },
    h('button', { type: 'button', class: 'file-jump', 'data-act': 'open-file', 'data-ticket': ticketId, 'data-path': file.path },
      fileName(file), counts(file)))));
}

function checkResult(ticket) {
  const { verify } = ticket;
  if (!verify) return null;
  if (verify.status === 'skipped') {
    return h('div', { class: 'check check-skipped' }, h('strong', {}, 'No check ran'),
      h('p', {}, 'Add a check command in ', h('a', { href: `#/settings/${encodeURIComponent(ticket.projectId)}` }, 'settings'), ' to test every change automatically.'));
  }
  const passed = verify.status === 'passed';
  return h('div', { class: `check ${passed ? 'check-passed' : 'check-failed'}` },
    h('strong', {}, icon(passed ? 'check' : 'failed'), passed ? 'Your check passed' : 'Your check failed'),
    !passed && h('p', {}, ticket.report?.status === 'ready' ? 'The agent says this is ready, but your check disagrees. Read the output before merging.' : 'Read the output below.'),
    verify.output && h('details', { key: 'check-output', 'data-remember': `check:${ticket.id}`, open: ui.open[`check:${ticket.id}`] ?? !passed },
      h('summary', {}, 'Output'), h('pre', { class: 'mono check-output', tabindex: 0 }, verify.output)));
}

function submoduleWarnings(data) {
  return (data.submodules ?? []).map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean).map((path) => h('p', { class: 'note note-warn', key: `sub:${path}` }, icon('failed'),
    h('span', { class: 'note-body' }, `Changes inside ${path} can't be delivered automatically. They are in the private copy; use Open folder to keep them.`)));
}

function fileFold(ticketId, file, totalBytes) {
  const key = fileKey(ticketId, file.path);
  const limit = ui.patchLimit[key] ?? FIRST_SLICE;
  return h('details', { class: 'file', key, id: key, 'data-remember': key, open: isOpen(ticketId, file, totalBytes) },
    h('summary', {}, icon('chevron', 'chev'), fileName(file), counts(file)),
    h('div', { class: 'patch', 'data-leaf': 'patch', 'data-patch': file.path, 'data-sig': `${ui.diff?.rev}:${limit}`, 'data-limit': limit, 'data-key-name': key }));
}

export function changesView(ticket) {
  if (ui.diffError) return h('section', { class: 'changes' }, h('h2', {}, 'Changes'), h('div', { class: 'note note-error', role: 'alert' }, icon('failed'), h('div', { class: 'note-body' }, h('p', {}, ui.diffError))));
  const data = ui.diff?.id === ticket.id ? ui.diff.data : null;
  const warnings = data ? submoduleWarnings(data) : [];
  if (!data || !data.files.length) {
    const check = ticket.verify && ticket.verify.status !== 'skipped' ? checkResult(ticket) : null;
    return check || warnings.length ? h('section', { class: 'changes', 'aria-label': 'Changes' }, warnings, check) : null;
  }
  const totalBytes = data.files.reduce((sum, f) => sum + (f.patch?.length ?? 0), 0);
  return h('section', { class: 'changes', 'aria-label': 'Changes' },
    warnings,
    h('h2', {}, 'Changes',
      h('span', { class: 'stat' }, `${data.stat.files} ${data.stat.files === 1 ? 'file' : 'files'}`,
        data.stat.additions > 0 && h('span', { class: 'add' }, ` +${data.stat.additions}`),
        data.stat.deletions > 0 && h('span', { class: 'del' }, ` −${data.stat.deletions}`))),
    h('div', { class: 'changes-top' }, fileList(ticket.id, data.files), checkResult(ticket)),
    data.truncated && h('p', { class: 'note note-warn' }, icon('failed'), h('span', { class: 'note-body' }, 'Some of this diff was too large to show here. Use Open folder to see every change.')),
    h('div', { class: 'files' }, data.files.map((file) => fileFold(ticket.id, file, totalBytes))));
}

// A new file starts at line 0 of nothing, so it needs no marker.
function hunkMark(oldStart, newStart) {
  if (oldStart === 0) return null;
  return h('div', { class: 'ln-gap' }, h('span', {}, `Line ${newStart}`));
}

function hunkStart(line) {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
  return match ? [Number(match[1]), Number(match[2])] : null;
}

function patchLine(text, numbers) {
  const kind = text[0] === '+' ? 'add' : text[0] === '-' ? 'del' : 'ctx';
  const shown = text.length > LONG_LINE ? `${text.slice(0, LONG_LINE)} … (line cut short)` : text;
  return h('div', { class: `ln ln-${kind}` },
    h('span', { class: 'no' }, numbers[0] ?? ''), h('span', { class: 'no' }, numbers[1] ?? ''), h('code', {}, shown || ' '));
}

function buildLines(patchText, limit) {
  const lines = patchText.split('\n');
  const out = [];
  let oldNo = 0;
  let newNo = 0;
  let index = 0;
  for (; index < lines.length && out.length < limit; index += 1) {
    const text = lines[index];
    const start = hunkStart(text);
    if (start) {
      [oldNo, newNo] = start;
      const mark = hunkMark(oldNo, newNo);
      if (mark) out.push(mark);
    } else if (text[0] !== '\\' && !META.test(text) && !(index === lines.length - 1 && !text)) {
      // A leading backslash is git's own note, such as "No newline at end of file".
      const numbers = text[0] === '+' ? [null, newNo++] : text[0] === '-' ? [oldNo++, null] : [oldNo++, newNo++];
      out.push(patchLine(text, numbers));
    }
  }
  return { nodes: out, remaining: lines.length - index };
}

function renderPatch(host, file) {
  if (!file.patch) {
    host.replaceChildren(h('p', { class: 'quiet patch-empty' }, 'No text to show. This is probably a binary file or an empty one.'));
    return;
  }
  const limit = Number(host.dataset.limit);
  const { nodes, remaining } = buildLines(file.patch, limit);
  const more = remaining > 0 && h('button', {
    type: 'button', class: 'btn btn-plain btn-small patch-more', 'data-act': 'more-lines', 'data-key-name': host.dataset.keyName, 'data-limit': limit + NEXT_SLICE,
  }, `Show more (${remaining.toLocaleString()} lines left)`);
  host.replaceChildren(...nodes, ...(more ? [more] : []));
}

export function hydratePatches(root) {
  const files = ui.diff?.data?.files;
  if (!files) return;
  for (const host of root.querySelectorAll('details[open] > [data-patch]')) {
    if (host._sig === host.dataset.sig) continue;
    const file = files.find((f) => f.path === host.dataset.patch);
    if (file) renderPatch(host, file);
    host._sig = host.dataset.sig;
  }
}
