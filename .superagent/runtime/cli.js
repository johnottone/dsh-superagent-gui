#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, EVENT_TYPES, readEvents } from './events.js';
import { createDashboardServer } from './dashboard-server.js';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

async function loadConfig(root = ROOT) {
  const configPath = path.join(root, '.superagent/config/config.yaml');
  try {
    return JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read framework config at ${configPath}: ${error.message}`);
  }
}

function parseOptions(args) {
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument "${token}".`);
    const key = token.slice(2).replaceAll('-', '_');
    const next = args[i + 1];
    if (!next || next.startsWith('--')) options[key] = true;
    else {
      options[key] = next;
      i += 1;
    }
  }
  return options;
}

async function emit(args) {
  const [type, ...rest] = args;
  if (!type) throw new Error('Usage: npm run superagent -- emit <event> [--workflow-id ID] [--task-id ID] [--agent ID] [--message TEXT] [--file PATH] [--approval NAME] [--tokens-input N] [--tokens-output N] [--cost-usd N].');
  const raw = parseOptions(rest);
  const allowed = new Set([
    'workflow_id', 'task_id', 'agent', 'message', 'file', 'approval', 'status', 'level',
    'model', 'tokens_input', 'tokens_output', 'duration_ms', 'cost_usd',
  ]);
  const unknown = Object.keys(raw).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`Unknown event option "--${unknown.replaceAll('_', '-')}".`);
  if (!EVENT_TYPES.includes(type)) throw new Error(`Unknown event "${type}".`);
  const fields = {};
  for (const key of ['workflow_id', 'task_id', 'agent', 'message', 'file', 'approval', 'status', 'level', 'model']) {
    if (raw[key] !== undefined) fields[key] = String(raw[key]);
  }
  for (const key of ['tokens_input', 'tokens_output', 'duration_ms']) {
    if (raw[key] !== undefined) fields[key] = Number(raw[key]);
  }
  if (raw.cost_usd !== undefined) fields.cost_usd = Number(raw.cost_usd);
  const event = await appendEvent(ROOT, type, fields);
  console.log(JSON.stringify(event));
}

async function validate() {
  const config = await loadConfig();
  const required = [...new Set([
    'AGENTS.md',
    'CLAUDE.md',
    '.github/copilot-instructions.md',
    '.cursor/rules/superagent.mdc',
    '.clinerules',
    '.roorules',
    '.roo/rules.md',
    '.superagent/config/config.yaml',
    '.superagent/dashboard/index.html',
    '.superagent/dashboard/app.js',
    '.superagent/dashboard/styles.css',
    ...Object.values(config.integrations).flatMap((integration) => Array.isArray(integration) ? integration : [integration]),
    ...Object.values(config.agents).map((agent) => agent.definition),
    ...Object.values(config.workflows),
    ...Object.values(config.prompts),
    '.superagent/knowledge/architecture.md',
    '.superagent/knowledge/capabilities.md',
    '.superagent/memory/README.md',
  ])];
  const contents = new Map();
  for (const relative of required) {
    const absolute = path.resolve(ROOT, relative);
    if (!absolute.startsWith(`${ROOT}${path.sep}`)) throw new Error(`Configured path escapes repository: ${relative}`);
    const text = await readFile(absolute, 'utf8');
    if (!text.trim()) throw new Error(`Required file is empty: ${relative}`);
    contents.set(relative, text);
  }
  for (const [workflowId, relative] of Object.entries(config.workflows)) {
    const text = contents.get(relative);
    const name = text.match(/^name:\s*(.+)$/m);
    const agent = text.match(/^agent:\s*([\w-]+)\s*$/m)?.[1];
    const steps = [...text.matchAll(/^\s+- id:\s*([\w-]+)\s*$/gm)].map((match) => match[1]);
    if (!name || !agent || !steps.length) throw new Error(`Workflow ${workflowId} needs name, agent, and executable steps.`);
    if (!config.agents[agent]) throw new Error(`Workflow ${workflowId} references unknown agent "${agent}".`);
    const usedEvents = [...text.matchAll(/events:\s*\[([^\]]+)\]/g)]
      .flatMap((match) => match[1].split(',').map((item) => item.trim()));
    const invalidEvent = usedEvents.find((event) => !EVENT_TYPES.includes(event));
    if (invalidEvent) throw new Error(`Workflow ${workflowId} references unknown event "${invalidEvent}".`);
  }
  validatePromptTemplate(contents.get(config.prompts.work), contents.get(config.prompts.template_guide));
  for (const area of ['agents', 'workflows', 'prompts', 'memory', 'models', 'dashboard', 'events',
    'integrations', 'git', 'reviews', 'file_scopes', 'knowledge_sources']) {
    if (!config[area] || typeof config[area] !== 'object') throw new Error(`Configuration is missing the "${area}" section.`);
  }
  for (const [relative, text] of contents) {
    if (/\b(TODO|FIXME|XXX)\b/.test(text)) throw new Error(`Unresolved work marker found in ${relative}.`);
  }
  const pricing = config.models?.pricing_usd_per_million_tokens ?? {};
  for (const [model, rates] of Object.entries(pricing)) {
    if (!Number.isFinite(rates.input) || rates.input < 0 || !Number.isFinite(rates.output) || rates.output < 0) {
      throw new Error(`Model pricing for ${model} must have non-negative input and output rates.`);
    }
  }
  if (!config.events?.enabled || typeof config.events.path !== 'string' || path.isAbsolute(config.events.path)
    || !path.resolve(ROOT, config.events.path).startsWith(`${ROOT}${path.sep}`)) {
    throw new Error('Event recording must be enabled and use a repository-local JSONL path.');
  }
  if (config.dashboard.host !== '127.0.0.1' || typeof config.dashboard.enabled !== 'boolean'
    || !Number.isInteger(config.dashboard.port) || config.dashboard.port < 0 || config.dashboard.port > 65535
    || !Number.isInteger(config.dashboard.refresh_ms) || config.dashboard.refresh_ms < 250
    || !Number.isInteger(config.dashboard.event_history) || config.dashboard.event_history < 1
    || config.dashboard.event_history > 10000) {
    throw new Error('Dashboard configuration must use loopback, a valid port, refresh interval, and history limit.');
  }
  if (!Number.isInteger(config.events.max_record_bytes) || config.events.max_record_bytes < 512
    || config.events.max_record_bytes > 1024 * 1024 || !Number.isInteger(config.events.max_history)
    || config.events.max_history < 1 || config.events.max_history > 10000) {
    throw new Error('Event record size and history limits are invalid.');
  }
  console.log(`Framework valid: ${required.length} files, ${Object.keys(config.workflows).length} workflows, dashboard assets and event configuration present.`);
}

function validatePromptTemplate(prompt, guide) {
  if (!guide.includes('{{#if') || !guide.includes('{{#each')) throw new Error('Prompt template guide must define conditional and list sections.');
  const declaration = prompt.match(/Supported values are([\s\S]*?)\n\n/);
  if (!declaration) throw new Error('Work prompt must explicitly list its supported template variables.');
  const allowed = new Set([...declaration[1].matchAll(/`([a-z][a-z0-9_]*)`/g)].map((match) => match[1]));
  const markerPattern = /\{\{\s*(?:#(if|each)\s+([a-z][a-z0-9_]*)|\/(if|each)|([a-z][a-z0-9_]*))\s*\}\}/g;
  const markers = [...prompt.matchAll(markerPattern)];
  const allMarkers = [...prompt.matchAll(/\{\{[^}]*\}\}/g)];
  if (markers.length !== allMarkers.length) throw new Error('Work prompt contains an invalid template marker.');
  const stack = [];
  for (const marker of markers) {
    const opening = marker[1];
    const variable = marker[2] ?? marker[4];
    if (variable && !allowed.has(variable)) throw new Error(`Unknown work-prompt template variable "${variable}".`);
    if (opening) stack.push(opening);
    if (marker[3] && stack.pop() !== marker[3]) throw new Error(`Mismatched template section "${marker[3]}".`);
  }
  if (stack.length) throw new Error(`Unclosed prompt template section "${stack.at(-1)}".`);
}

async function dashboard(options) {
  const unknown = Object.keys(options).find((key) => !['enable', 'port', 'no_open'].includes(key));
  if (unknown) throw new Error(`Unknown dashboard option "--${unknown.replaceAll('_', '-')}".`);
  const config = await loadConfig();
  const enabled = options.enable === true || config.dashboard.enabled === true;
  if (!enabled) throw new Error('Dashboard is installed but disabled. Run `npm run superagent -- dashboard --enable` to start it for this session, or set dashboard.enabled to true in .superagent/config/config.yaml.');
  const port = options.port === undefined ? config.dashboard.port : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Dashboard port must be 0-65535.');
  const server = createDashboardServer({ root: ROOT, config: { ...config, dashboard: { ...config.dashboard, enabled: true } } });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    const url = `http://127.0.0.1:${address.port}`;
    console.log(`Dashboard listening at ${url}`);
    console.log('Press Ctrl+C to stop the dashboard server.');
    if (!options.no_open) {
      const opener = os.platform() === 'darwin'
        ? ['open', [url]]
        : os.platform() === 'win32'
          ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
          : ['xdg-open', [url]];
      const child = spawn(opener[0], opener[1], { detached: true, stdio: 'ignore' });
      child.once('error', (error) => console.error(`Could not open a browser (${error.code}); use ${url}`));
      child.once('spawn', () => child.unref());
    }
  });
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function awaitApproval(options, { root = ROOT, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const allowed = new Set(['workflow_id', 'approval', 'timeout_seconds', 'poll_ms']);
  const unknown = Object.keys(options).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`Unknown approval option "--${unknown.replaceAll('_', '-')}".`);
  const workflowId = options.workflow_id;
  const approval = options.approval;
  const timeoutSeconds = options.timeout_seconds === undefined ? 600 : Number(options.timeout_seconds);
  const pollMs = options.poll_ms === undefined ? 1000 : Number(options.poll_ms);
  if (!workflowId || !approval) throw new Error('Usage: npm run superagent -- await-approval --workflow-id ID --approval NAME [--timeout-seconds N].');
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400) {
    throw new Error('timeout-seconds must be from 1 to 86400.');
  }
  if (!Number.isInteger(pollMs) || pollMs < 100 || pollMs > 60000) throw new Error('poll-ms must be from 100 to 60000.');
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const config = await loadConfig(root);
    const matching = (await readEvents(root, { limit: config.events.max_history ?? 10000 }))
      .filter((event) => event.workflow_id === workflowId && event.approval === approval);
    if (!matching.some((event) => event.event === 'human_approval_required')) {
      throw new Error(`Approval "${approval}" has not been requested for workflow "${workflowId}".`);
    }
    const decision = matching.findLast((event) => ['human_approval_granted', 'human_approval_denied'].includes(event.event));
    if (decision) return decision;
    await wait(pollMs);
  }
  throw new Error(`Timed out waiting for approval "${approval}" in workflow "${workflowId}".`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'validate') return validate();
  if (command === 'emit') return emit(args);
  if (command === 'dashboard') return dashboard(parseOptions(args));
  if (command === 'await-approval') {
    const decision = await awaitApproval(parseOptions(args));
    console.log(JSON.stringify(decision));
    if (decision.event === 'human_approval_denied') process.exitCode = 2;
    return;
  }
  throw new Error('Usage: npm run superagent -- <validate|emit|await-approval|dashboard>. Workflows run separately from the dashboard server.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Superagent: ${error.message}`);
    process.exitCode = 1;
  });
}

export { awaitApproval, loadConfig, parseOptions };
