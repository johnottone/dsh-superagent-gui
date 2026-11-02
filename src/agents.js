// Agent CLI adapters. Flags verified against installed --help, 2026-11-01:
// claude 2.1.316, codex 0.162.1, dsh 0.1.5-rc.1, kimi 2.3.1, opencode 1.19.0, gemini 0.32.1.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { spawnGroup } from './process.js';

export { killStaleGroup, processToken, spawnGroup } from './process.js';

const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const DETECT_TTL_MS = 60_000;
const TEXT_CAP = 1024 * 1024;
const PARTIAL_LINE_CAP = 16 * 1024 * 1024;
const STDERR_TAIL = 64 * 1024;
const ENV_PROMPT_CAP = 100_000; // Linux rejects a single env string over 128 KiB.

// Edit and Write stay off this list: naming them allows ANY path. acceptEdits alone approves
// writes inside the working folder and refuses the rest (checked live with claude 2.1.316).
// No git either: `git log --output=<path>` and `git diff -O` can write anywhere. The host snapshots.
const CAREFUL_TOOLS = 'Read,Glob,Grep,Bash(ls:*)';
const FULL_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash';

// canAssess: the CLI has a mode that really cannot write. kimi --plan is not documented as read-only.
// canCareful: writes outside the folder are refused. Live 2026-11-01: kimi's default mode wrote outside
// it, so false. gemini is signed out here and could not be shown to enforce it, so false.
const AGENTS = {
  claude: { label: 'Claude Code', canResume: true, canAssess: true, canCareful: true },
  codex: { label: 'Codex', canResume: true, canAssess: true, canCareful: true },
  dsh: { label: 'DSH', canResume: false, canAssess: false, canCareful: false },
  kimi: { label: 'Kimi Code', canResume: true, canAssess: false, canCareful: false },
  opencode: { label: 'OpenCode', canResume: true, canAssess: false, canCareful: false },
  gemini: { label: 'Gemini CLI', canResume: false, canAssess: true, canCareful: false },
  custom: { label: 'Custom command', canResume: false, canAssess: false, canCareful: false },
};

let detectCache = null;

function probeBinary(id) {
  return new Promise((resolve) => {
    execFile(id, ['--version'], { timeout: 10_000 }, (err, stdout) => {
      if (err?.code === 'ENOENT') return resolve({ id, installed: false, version: null });
      const version = err ? null : stdout.trim().split('\n')[0] || null;
      resolve({ id, installed: true, version });
    });
  });
}

export async function detectAgents({ customCommand = '', force = false } = {}) {
  if (force || !detectCache || Date.now() - detectCache.at > DETECT_TTL_MS) {
    const ids = Object.keys(AGENTS).filter((id) => id !== 'custom');
    detectCache = { at: Date.now(), probes: Promise.all(ids.map(probeBinary)) };
  }
  const probes = await detectCache.probes;
  const custom = { id: 'custom', installed: Boolean(customCommand.trim()), version: null };
  return [...probes, custom].map((probe) => ({ ...probe, ...AGENTS[probe.id] }));
}

// A value that starts with "-" would be read as a flag, for example a prompt of "--auto".
const positional = (prompt) => (prompt.startsWith('-') ? ` ${prompt}` : prompt);

function checkedValue(name, value) {
  if (!value) return null;
  if (!/^[^-\s]\S*$/.test(value)) throw new Error(`Invalid ${name} "${value}". It cannot start with "-" or contain spaces.`);
  return value;
}

const flag = (name, value) => (value ? [name, value] : []);

const SIMPLE_COMMAND = /^[\w@./:=+\- ]+$/;

function carefulTools(allowCommands = []) {
  const simple = allowCommands.map((c) => String(c ?? '').trim()).filter((c) => c && SIMPLE_COMMAND.test(c));
  return [CAREFUL_TOOLS, ...simple.map((c) => `Bash(${c}:*)`)].join(',');
}

function claudeCommand({ prompt, sessionId, autonomy, model, mode, allowCommands }) {
  const access = mode === 'assess'
    ? ['--permission-mode', 'plan']
    : ['--permission-mode', 'acceptEdits', '--allowedTools', autonomy === 'full' ? FULL_TOOLS : carefulTools(allowCommands)];
  const args = ['-p', '--output-format', 'stream-json', '--verbose', ...flag('--resume', sessionId), ...flag('--model', model), ...access];
  // CLAUDECODE is dropped so a server started inside a Claude Code session can still run claude.
  return { cmd: 'claude', args, env: { CLAUDECODE: undefined }, stdin: prompt };
}

function codexCommand({ prompt, sessionId, autonomy, model, mode }) {
  const sandbox = mode === 'assess' ? 'read-only' : 'workspace-write';
  const network = mode !== 'assess' && autonomy === 'full' ? ['-c', 'sandbox_workspace_write.network_access=true'] : [];
  // approval_policy never: a headless run must fail a blocked action, not wait for an answer.
  const shared = ['--json', '--skip-git-repo-check', '-c', 'approval_policy="never"', ...flag('-m', model), ...network];
  // Correction to the contract: `codex exec resume` has no -s flag, so resume sets the sandbox with -c.
  const args = sessionId
    ? ['exec', 'resume', ...shared, '-c', `sandbox_mode="${sandbox}"`, sessionId, '-']
    : ['exec', ...shared, '-s', sandbox, '-'];
  return { cmd: 'codex', args, env: {}, stdin: prompt };
}

// kimi 2.3.1 refuses -y, --auto and --plan together with -p (checked live), and -p itself did not ask
// before writing, even outside the folder. So there is no flag to pass, and Full equals Careful here.
function kimiCommand({ prompt, sessionId, model }) {
  const args = ['-p', positional(prompt), '--output-format', 'stream-json', ...flag('-S', sessionId), ...flag('-m', model)];
  return { cmd: 'kimi', args, env: {}, stdin: null };
}

function opencodeCommand({ prompt, sessionId, model, autonomy }) {
  const args = ['run', '--format', 'json', ...flag('-s', sessionId), ...flag('-m', model), ...(autonomy === 'full' ? ['--auto'] : []), positional(prompt)];
  return { cmd: 'opencode', args, env: {}, stdin: null };
}

function geminiCommand({ prompt, autonomy, model, mode }) {
  // Without experimental.plan, gemini 0.32 maps plan to default, which headless also strips of write tools.
  const approval = mode === 'assess' ? 'plan' : autonomy === 'full' ? 'yolo' : 'auto_edit';
  const args = ['-p', positional(prompt), '-o', 'stream-json', ...flag('-m', model), '--approval-mode', approval];
  return { cmd: 'gemini', args, env: {}, stdin: null };
}

function customCommandLine({ prompt, customCommand }) {
  if (!customCommand?.trim()) throw new Error('No custom command is set. Add one in settings, or choose another agent.');
  const envPrompt = Buffer.from(prompt).subarray(0, ENV_PROMPT_CAP).toString();
  return { cmd: 'sh', args: ['-c', customCommand], env: { SUPERAGENT_PROMPT: envPrompt }, stdin: prompt };
}

const BUILDERS = {
  claude: claudeCommand,
  codex: codexCommand,
  dsh: ({ prompt }) => ({ cmd: 'dsh', args: ['--profile', 'headless', positional(prompt)], env: {}, stdin: null }),
  kimi: kimiCommand,
  opencode: opencodeCommand,
  gemini: geminiCommand,
  custom: customCommandLine,
};

export function buildCommand(agentId, options) {
  const agent = AGENTS[agentId];
  if (!agent) throw new Error(`Unknown agent "${agentId}". Choose one of: ${Object.keys(AGENTS).join(', ')}.`);
  if (options.mode === 'assess' && !agent.canAssess) {
    throw new Error(`${agent.label} has no read-only mode, so it cannot assess work safely.`);
  }
  const clean = {
    ...options,
    sessionId: agent.canResume ? checkedValue('session id', options.sessionId) : null,
    model: checkedValue('model', options.model),
  };
  return { ...BUILDERS[agentId](clean), agent: agentId };
}

function toolLabel(name, input) {
  const detail = input?.command ?? input?.file_path ?? input?.path ?? input?.pattern ?? '';
  return detail ? `${name}: ${String(detail).slice(0, 200)}` : String(name);
}

function claudeAssistant(o) {
  const content = Array.isArray(o.message?.content) ? o.message.content : [];
  const texts = content.filter((c) => c.type === 'text' && c.text).map((c) => c.text);
  const tools = content.filter((c) => c.type === 'tool_use').map((c) => ({ kind: 'tool', text: toolLabel(c.name, c.input) }));
  const text = texts.join('\n');
  return { events: [...(text ? [{ kind: 'text', text }] : []), ...tools], ...(text ? { final: text } : {}) };
}

function claudeLine(o) {
  const sessionId = o.session_id ?? null;
  if (o.type === 'assistant') return { ...claudeAssistant(o), sessionId };
  if (o.type !== 'result') return { events: [], sessionId };
  const text = typeof o.result === 'string' ? o.result : '';
  if (!o.is_error) return { events: [], sessionId, ...(text ? { final: text } : {}) };
  const error = text || o.subtype || 'Claude reported an error.';
  return { events: [{ kind: 'error', text: error }], sessionId, error };
}

// Codex wraps API errors as a JSON string inside the message.
function unwrapMessage(message) {
  try {
    return JSON.parse(message)?.error?.message ?? message;
  } catch {
    return String(message);
  }
}

function codexItem(item) {
  if (item.type === 'agent_message') return { events: [{ kind: 'text', text: item.text }], final: item.text };
  if (item.type === 'error') return { events: [{ kind: 'status', text: item.message }] }; // Warnings; the run continues.
  if (item.type === 'command_execution') return { events: [{ kind: 'tool', text: toolLabel('command', item) }] };
  if (item.type === 'file_change') return { events: [{ kind: 'tool', text: `edit: ${(item.changes ?? []).map((c) => c.path).join(', ')}` }] };
  if (item.type === 'mcp_tool_call') return { events: [{ kind: 'tool', text: `${item.server}.${item.tool}` }] };
  return { events: [] };
}

function codexLine(o) {
  if (o.type === 'thread.started') return { events: [], sessionId: o.thread_id };
  if (o.type === 'item.completed' && o.item) return codexItem(o.item);
  // A top-level error can be a transient "Reconnecting", so only turn.failed counts as failure.
  if (o.type === 'error') return { events: [{ kind: 'error', text: unwrapMessage(o.message) }] };
  if (o.type === 'turn.failed') return { events: [], error: unwrapMessage(o.error?.message ?? 'Codex reported a failed turn.') };
  return { events: [] };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((c) => c.type === 'text' && c.text).map((c) => c.text).join('\n');
}

function genericTool(o) {
  const calls = (o.tool_calls ?? []).map((c) => c.function?.name ?? c.name);
  const single = o.tool_name ?? o.part?.tool ?? (o.type === 'tool_use' ? o.name : null);
  return [...calls, ...(single ? [single] : [])].map((name) => ({ kind: 'tool', text: String(name) }));
}

// Captured live on 2026-11-01: kimi (see test/fixtures/kimi-stream.jsonl) and one opencode error.
// The opencode success and all gemini shapes are unverified, because those runs failed on config or auth.
function genericLine(o) {
  const sessionId = o.session_id ?? o.sessionId ?? o.sessionID ?? null;
  const failed = o.type === 'error' || (o.type === 'result' && o.status === 'error');
  if (failed) {
    const raw = o.error?.data?.message ?? o.error?.message ?? o.error ?? o.message ?? 'The agent reported an error.';
    const error = typeof raw === 'string' ? raw : JSON.stringify(raw);
    return { events: [{ kind: 'error', text: error }], sessionId, error };
  }
  const text = o.part?.type === 'text' ? o.part.text ?? '' : o.role === 'assistant' ? contentText(o.content) : '';
  const append = text ? (o.delta ? text : `${text}\n`) : undefined;
  const final = text && o.role === 'assistant' && !o.delta ? { final: text } : {};
  return { events: [...(text ? [{ kind: 'text', text }] : []), ...genericTool(o)], sessionId, append, ...final };
}

const LINE_PARSERS = { claude: claudeLine, codex: codexLine, kimi: genericLine, opencode: genericLine, gemini: genericLine };

function lineSplitter(onLine) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const emit = (line) => onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
  return {
    push(chunk) {
      pending += decoder.write(chunk);
      const lines = pending.split('\n');
      pending = lines.pop();
      lines.forEach(emit);
      if (pending.length > PARTIAL_LINE_CAP) {
        emit(pending);
        pending = '';
      }
    },
    flush() {
      pending += decoder.end();
      if (pending) emit(pending);
      pending = '';
    },
  };
}

function spawnErrorMessage(cmd, cwd, err) {
  if (err.code === 'ENOENT' && cwd && !existsSync(cwd)) return `The work folder ${cwd} no longer exists. Retry to create a new one.`;
  if (err.code === 'ENOENT') return `"${cmd}" is not installed or is not on your PATH. Install it, or choose another agent in project settings.`;
  if (err.code === 'E2BIG') return `The request is too long to pass to "${cmd}". Shorten it, or choose an agent that reads the prompt from stdin.`;
  return `Could not start "${cmd}": ${err.message}`;
}

// CLIs print stack traces and notices around the reason, so prefer the line that names the error.
function stderrDetail(text) {
  const lines = text.trim().split('\n').filter((line) => !/^\s+at /.test(line));
  return lines.find((line) => /error\b|^fatal:/i.test(line))?.slice(0, 500) ?? lines.slice(-5).join('\n');
}

function runError(command, cwd, result, parsedError, stderrTail, timeoutMs) {
  if (result.spawnError) return spawnErrorMessage(command.cmd, cwd, result.spawnError);
  if (result.aborted) return 'The agent was stopped.';
  if (result.timedOut) return `The agent was still running after ${Math.round(timeoutMs / 60000)} minutes, so it was stopped. Retry, or split the request into smaller parts.`;
  if (result.code === 0) return parsedError;
  const detail = parsedError || stderrDetail(stderrTail);
  const status = result.code === null ? 'was killed by a signal' : `exited with code ${result.code}`;
  return `${command.cmd} ${status}${detail ? `: ${detail}` : ''}`;
}

function safeEmitter(onEvent) {
  return (event) => {
    try {
      onEvent?.(event);
    } catch (err) {
      console.error(`onEvent handler failed: ${err.message}`);
    }
  };
}

export async function runAgent(command, { cwd, onEvent, signal, timeoutMs = DEFAULT_TIMEOUT_MS, onSpawn } = {}) {
  const emit = safeEmitter(onEvent);
  const parseLine = LINE_PARSERS[command.agent];
  let parsed = { final: null, sessionId: null, error: null };
  let textTail = '';
  let stderrTail = '';
  let rawTail = '';

  const applyParsed = (r) => {
    r.events.forEach(emit);
    parsed = { final: r.final ?? parsed.final, sessionId: r.sessionId ?? parsed.sessionId, error: r.error ?? parsed.error };
    if (r.append) textTail = (textTail + r.append).slice(-TEXT_CAP);
  };
  const onLine = (line) => {
    if (!line.trim()) return;
    rawTail = `${rawTail}${line}\n`.slice(-TEXT_CAP);
    const object = parseLine && line.trimStart().startsWith('{') ? parseJson(line) : null;
    if (object) return applyParsed(parseLine(object));
    textTail = `${textTail}${line}\n`.slice(-TEXT_CAP);
    emit({ kind: 'text', text: line });
  };
  const out = lineSplitter(onLine);
  const err = lineSplitter((line) => line.trim() && emit({ kind: 'status', text: line }));

  const result = await spawnGroup(command.cmd, command.args, {
    cwd, env: command.env, stdin: command.stdin, signal, timeoutMs, onSpawn,
    onStdout: (chunk) => out.push(chunk),
    onStderr: (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL);
      err.push(chunk);
    },
  });
  out.flush();
  err.flush();
  const error = runError(command, cwd, result, parsed.error, stderrTail, timeoutMs) || null;
  if (error) emit({ kind: 'error', text: error });
  return { exitCode: result.code, finalText: parsed.final ?? (textTail.trimEnd() || rawTail.trimEnd()), sessionId: parsed.sessionId, error };
}

function parseJson(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// The last opening tag decides, so an unterminated last block is rejected
// instead of falling back to an older block that the agent may only have quoted.
function lastBlock(text, tag) {
  if (typeof text !== 'string') return null;
  const open = `<${tag}>`;
  const start = text.lastIndexOf(open);
  if (start < 0) return null;
  const from = start + open.length;
  const end = text.indexOf(`</${tag}>`, from);
  return end < 0 ? null : parseJson(text.slice(from, end).trim());
}

const str = (value) => (typeof value === 'string' ? value : '');
const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);

export function parseReport(text) {
  const block = lastBlock(text, 'superagent-report');
  if (!block || !['ready', 'question', 'blocked', 'failed', 'dropped'].includes(block.status)) return null;
  const { status, summary, question, options, changes, tests, risks } = block;
  return { status, summary: str(summary), question: str(question), options: strings(options), changes: str(changes), tests: str(tests), risks: str(risks) };
}

export function parseAssessment(text) {
  const block = lastBlock(text, 'superagent-assessment');
  if (!block || !['accept', 'ignore'].includes(block.decision)) return null;
  return { decision: block.decision, title: str(block.title), scope: str(block.scope), reason: str(block.reason), matchedRules: strings(block.matchedRules) };
}
