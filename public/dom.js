// Tiny DOM builder plus a morph, so a re-render keeps focus, scroll, selection
// and text in progress. Text only ever goes through text nodes; nothing here parses HTML.

const SVG_NS = 'http://www.w3.org/2000/svg';
const LIVE_PROPS = ['value', 'checked'];

function fill(el, props, children) {
  const entries = Object.entries(props || {});
  for (const [name, value] of entries) {
    if (value === null || value === undefined || value === false || LIVE_PROPS.includes(name)) continue;
    el.setAttribute(name === 'key' ? 'data-key' : name, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  // Applied after the children, so a <select> already has its options.
  for (const [name, value] of entries) {
    if (LIVE_PROPS.includes(name) && value !== null && value !== undefined) el[name] = value;
  }
  return el;
}

export const h = (tag, props, ...children) => fill(document.createElement(tag), props, children);
export const s = (tag, props, ...children) => fill(document.createElementNS(SVG_NS, tag), props, children);

const isFormField = (el) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
const keyOf = (node) => (node.nodeType === 1 ? node.getAttribute('data-key') : null);
const sameKind = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName;

function syncAttributes(from, to) {
  const keepOpen = from.nodeName === 'DETAILS';
  for (const { name } of [...from.attributes]) {
    if (!to.hasAttribute(name) && !(keepOpen && name === 'open')) from.removeAttribute(name);
  }
  for (const { name, value } of [...to.attributes]) {
    if (keepOpen && name === 'open') continue;
    if (from.getAttribute(name) !== value) from.setAttribute(name, value);
  }
}

function syncField(from, to) {
  if (from.type === 'checkbox' || from.type === 'radio') {
    if (from.checked !== to.checked) from.checked = to.checked;
    return;
  }
  // Text being typed always wins over a render. A select holds no text in progress.
  const typing = from === document.activeElement && from.nodeName !== 'SELECT';
  if (!typing && from.value !== to.value) from.value = to.value;
}

function findUnkeyed(start, next) {
  let probe = start;
  while (probe && (keyOf(probe) || !sameKind(probe, next))) probe = probe.nextSibling;
  return probe;
}

function morphChildren(from, to) {
  const keyed = new Map([...from.children].filter(keyOf).map((c) => [keyOf(c), c]));
  let cursor = from.firstChild;
  for (const next of [...to.childNodes]) {
    const key = keyOf(next);
    const candidate = key ? keyed.get(key) : findUnkeyed(cursor, next);
    const match = candidate && sameKind(candidate, next) ? candidate : null;
    if (!match) {
      from.insertBefore(next, cursor);
      continue;
    }
    if (match === cursor) cursor = cursor.nextSibling;
    else from.insertBefore(match, cursor);
    morphNode(match, next);
  }
  while (cursor) {
    const after = cursor.nextSibling;
    cursor.remove();
    cursor = after;
  }
}

function morphNode(from, to) {
  if (from.nodeType !== 1) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  syncAttributes(from, to);
  // A data-leaf element's children belong to whoever hydrates it (the diff).
  if (!from.hasAttribute('data-leaf')) morphChildren(from, to);
  if (isFormField(from)) syncField(from, to);
}

export function morph(root, next) {
  const active = document.activeElement;
  morphNode(root, next);
  if (active && active !== document.activeElement && active.isConnected) active.focus({ preventScroll: true });
}
