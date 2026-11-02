#!/usr/bin/env node
// Scriptable agent for tests. Run through the custom adapter:
//   customCommand: `node /path/to/fake-agent.js`, env FAKE_AGENT_SCRIPT=/path/to/script.json
// The script is an array of steps, or { "runs": [[steps], [steps]] } for a different list on
// each run (the last list repeats; the count is kept in <script>.count).
// Steps, run in order, in the cwd:
//   { "write": "a.txt", "content": "..." }     { "delete": "a.txt" }
//   { "sleep": 100 }                           { "print": "line" }
//   { "raw": "no newline" }                    { "stderr": "line" }
//   { "bytes": 5000000 }                       { "stderrBytes": 5000000 }
//   { "echoPrompt": true }                     { "report": { "status": "ready", "summary": "..." } }
//   { "exit": 3 }
// The prompt is always read from stdin first. With no script, it reports "ready".
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

function loadSteps() {
  const file = process.env.FAKE_AGENT_SCRIPT;
  if (!file) return [{ report: { status: 'ready', summary: 'Nothing to do.' } }];
  const script = JSON.parse(readFileSync(file, 'utf8'));
  if (Array.isArray(script)) return script;
  const counter = `${file}.count`;
  const run = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
  writeFileSync(counter, String(run + 1));
  return script.runs[Math.min(run, script.runs.length - 1)];
}

const put = (stream, text) => new Promise((resolve) => stream.write(text, resolve));

async function runStep(step, prompt) {
  if (step.write !== undefined) {
    mkdirSync(dirname(step.write), { recursive: true });
    writeFileSync(step.write, step.content ?? '');
  } else if (step.delete !== undefined) rmSync(step.delete, { recursive: true, force: true });
  else if (step.sleep !== undefined) await sleep(step.sleep);
  else if (step.print !== undefined) await put(process.stdout, `${step.print}\n`);
  else if (step.raw !== undefined) await put(process.stdout, step.raw);
  else if (step.stderr !== undefined) await put(process.stderr, `${step.stderr}\n`);
  else if (step.bytes !== undefined) await put(process.stdout, `${'x'.repeat(step.bytes)}\n`);
  else if (step.stderrBytes !== undefined) await put(process.stderr, `${'e'.repeat(step.stderrBytes)}\n`);
  else if (step.echoPrompt) await put(process.stdout, `${prompt}\n`);
  else if (step.report !== undefined) await put(process.stdout, `<superagent-report>${JSON.stringify(step.report)}</superagent-report>\n`);
  else if (step.exit !== undefined) process.exit(step.exit);
  else throw new Error(`Unknown fake agent step: ${JSON.stringify(step)}`);
}

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
for (const step of loadSteps()) await runStep(step, prompt);
