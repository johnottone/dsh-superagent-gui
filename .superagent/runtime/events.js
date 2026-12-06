import { appendFile, lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export const EVENT_TYPES = Object.freeze([
  'workflow_started',
  'workflow_completed',
  'workflow_failed',
  'task_started',
  'task_completed',
  'agent_started',
  'agent_completed',
  'file_modified',
  'warning',
  'error',
  'human_approval_required',
  'human_approval_granted',
  'human_approval_denied',
  'token_usage',
]);

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const MAX_RECORD_BYTES = 16 * 1024;
const STRING_LIMIT = 4000;

async function eventPath(root, relative, { createParent = false } = {}) {
  if (typeof relative !== 'string' || !relative || isAbsolute(relative)) {
    throw new Error('Configured event path must be a non-empty repository-relative path.');
  }
  const repository = await realpath(root);
  const file = resolve(repository, relative);
  if (!file.startsWith(`${repository}${sep}`)) throw new Error('Configured event path must stay inside the repository.');
  if (createParent) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  let parent;
  try {
    parent = await realpath(dirname(file));
  } catch (error) {
    if (error.code === 'ENOENT' && !createParent) return null;
    throw error;
  }
  if (!parent.startsWith(`${repository}${sep}`)) throw new Error('Event directory resolves outside the repository.');
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
      throw new Error('Event log must be a regular, non-linked file.');
    }
  } catch (error) {
    if (error.code === 'ENOENT' && !createParent) return null;
    if (error.code !== 'ENOENT') throw error;
  }
  return file;
}

function boundedString(value, name, { required = false, max = STRING_LIMIT } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`${name} is required.`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
    throw new Error(`${name} must be a string of at most ${max} characters.`);
  }
  return value;
}

function nonnegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer.`);
  return value;
}

export function createEvent(type, fields = {}, { maxBytes = MAX_RECORD_BYTES } = {}) {
  if (!EVENT_TYPES.includes(type)) throw new Error(`Unknown event type "${type}".`);
  const allowedFields = new Set([
    'workflow_id', 'task_id', 'agent', 'message', 'file', 'approval', 'status', 'level',
    'model', 'cost_basis', 'tokens_input', 'tokens_output', 'duration_ms', 'cost_usd',
  ]);
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('Event fields must be an object.');
  const unknown = Object.keys(fields).find((key) => !allowedFields.has(key));
  if (unknown) throw new Error(`Unknown event field "${unknown}".`);
  const event = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    event: type,
  };
  const ids = ['workflow_id', 'task_id', 'agent'];
  for (const key of ids) {
    const value = boundedString(fields[key], key, { max: 128 });
    if (value !== undefined) {
      if (!SAFE_ID.test(value)) throw new Error(`${key} contains unsupported characters.`);
      event[key] = value;
    }
  }
  for (const key of ['message', 'file', 'approval', 'status']) {
    const value = boundedString(fields[key], key, { max: key === 'message' ? 4000 : 1024 });
    if (value !== undefined) event[key] = value;
  }
  const model = boundedString(fields.model, 'model', { max: 256 });
  if (model !== undefined) event.model = model;
  if (fields.cost_basis !== undefined) {
    if (!['provider_reported', 'configured_estimate'].includes(fields.cost_basis)) {
      throw new Error('cost_basis must be provider_reported or configured_estimate.');
    }
    event.cost_basis = fields.cost_basis;
  }
  if (fields.level !== undefined) {
    if (!['info', 'warning', 'error'].includes(fields.level)) throw new Error('level must be info, warning, or error.');
    event.level = fields.level;
  }
  if (fields.tokens_input !== undefined) event.tokens_input = nonnegativeInteger(fields.tokens_input, 'tokens_input');
  if (fields.tokens_output !== undefined) event.tokens_output = nonnegativeInteger(fields.tokens_output, 'tokens_output');
  if (fields.duration_ms !== undefined) event.duration_ms = nonnegativeInteger(fields.duration_ms, 'duration_ms');
  if (fields.cost_usd !== undefined) {
    if (typeof fields.cost_usd !== 'number' || !Number.isFinite(fields.cost_usd) || fields.cost_usd < 0) {
      throw new Error('cost_usd must be a non-negative number.');
    }
    event.cost_usd = fields.cost_usd;
  }
  if (type.startsWith('workflow_') && !event.workflow_id) throw new Error(`${type} requires workflow_id.`);
  if (type.startsWith('task_') && (!event.workflow_id || !event.task_id)) {
    throw new Error(`${type} requires workflow_id and task_id.`);
  }
  if (type.startsWith('agent_') && (!event.workflow_id || !event.agent)) {
    throw new Error(`${type} requires workflow_id and agent.`);
  }
  if (type === 'file_modified' && (!event.workflow_id || !event.file)) {
    throw new Error('file_modified requires workflow_id and file.');
  }
  if (type === 'token_usage' && (!event.workflow_id || !event.agent)) {
    throw new Error('token_usage requires workflow_id and agent.');
  }
  if (type.startsWith('human_approval_') && (!event.workflow_id || !event.approval)) {
    throw new Error(`${type} requires workflow_id and approval.`);
  }
  if (['warning', 'error'].includes(type) && !event.message) throw new Error(`${type} requires message.`);
  const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
  if (!Number.isInteger(maxBytes) || maxBytes < 512 || maxBytes > 1024 * 1024) {
    throw new Error('maxBytes must be from 512 to 1048576.');
  }
  if (bytes > maxBytes) throw new Error(`Event exceeds the ${maxBytes}-byte record limit.`);
  return event;
}

export function parseEventLine(line, { maxBytes = MAX_RECORD_BYTES } = {}) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    throw new Error('Event log contains malformed JSON.');
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Event record must be an object.');
  if (!EVENT_TYPES.includes(event.event)) throw new Error(`Event log contains unknown event "${event.event}".`);
  if (typeof event.id !== 'string' || !SAFE_ID.test(event.id) || typeof event.timestamp !== 'string'
    || Number.isNaN(Date.parse(event.timestamp)) || new Date(event.timestamp).toISOString() !== event.timestamp) {
    throw new Error('Event record needs a valid id and timestamp.');
  }
  const { id, timestamp, event: type, ...fields } = event;
  createEvent(type, fields, { maxBytes });
  if (!id || !timestamp) throw new Error('Event record needs an id and timestamp.');
  return event;
}

export async function appendEvent(root, type, fields) {
  const configPath = resolve(root, '.superagent/config/config.yaml');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (!config.events?.enabled) throw new Error('Event recording is disabled in .superagent/config/config.yaml.');
  const cleanFields = { ...fields };
  if (type === 'token_usage' && cleanFields.cost_usd === undefined && cleanFields.model) {
    const pricing = config.models?.pricing_usd_per_million_tokens?.[cleanFields.model];
    if (pricing && Number.isFinite(pricing.input) && Number.isFinite(pricing.output)
      && Number.isSafeInteger(cleanFields.tokens_input) && Number.isSafeInteger(cleanFields.tokens_output)) {
      cleanFields.cost_usd = (cleanFields.tokens_input * pricing.input + cleanFields.tokens_output * pricing.output) / 1_000_000;
      cleanFields.cost_basis = 'configured_estimate';
    }
  } else if (type === 'token_usage' && cleanFields.cost_usd !== undefined) {
    cleanFields.cost_basis ??= 'provider_reported';
  }
  const event = createEvent(type, cleanFields, { maxBytes: config.events.max_record_bytes ?? MAX_RECORD_BYTES });
  const file = await eventPath(root, config.events.path, { createParent: true });
  await appendFile(file, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
  return event;
}

export async function readEvents(root, { limit } = {}) {
  const config = JSON.parse(await readFile(resolve(root, '.superagent/config/config.yaml'), 'utf8'));
  const count = limit ?? config.events.max_history ?? 1000;
  if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('Event limit must be from 1 to 10000.');
  const file = await eventPath(root, config.events.path);
  if (!file) return [];
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const lines = text.split('\n').filter(Boolean).slice(-count);
  return lines.map((line) => parseEventLine(line, { maxBytes: config.events.max_record_bytes ?? MAX_RECORD_BYTES }));
}
