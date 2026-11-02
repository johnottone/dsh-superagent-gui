import { now, patchTicket, tailOf, withMessage } from './tickets.js';
import { createBlockFilter, explainAgentFailure, noReportSummary, oneLine, plainOr, stripBlocks } from './text.js';

const SHELL_TIMEOUT_MS = 30 * 60 * 1000;
const ACTIVITY_WRITE_MS = 3000;
const RESTART_TEXT = 'The host restarted while you were working. Look at the current state of this directory, finish the work, and send your report.';
const CHECK_RETRY_NOTE = 'The project check failed, so the agent was asked to fix it.';
const SETUP_FAILED = 'The setup command failed. Fix it in project settings, then Retry.';
const SETUP_FOLDER_FAILED = 'A private work folder could not be set up. Retry, or open the details to see what went wrong.';
const CRASHED = 'Something went wrong while running this. Retry, or open the details to see what went wrong.';

const isExitLine = (text) => /^\S+ (exited with code \d+|was killed by a signal)\b/.test(text);
const blankReport = () => ({ summary: '', question: '', options: [], changes: '', tests: '', risks: '', at: now() });

/** Runs one ticket's run from start to settle. Every step after an await checks `signal`: an aborted run writes no result. */
export function createRunner({ store, agents, workdir, prompts, notify, notifyActivity, agentInfo }) {
  const activity = new Map();
  const logStates = new Map();

  const ticketOf = (id) => store.get().tickets.find((t) => t.id === id);
  const projectOf = (t) => store.get().projects.find((p) => p.id === t.projectId);

  function updateTicket(id, fn) {
    store.update((s) => patchTicket(s, id, fn));
    notify();
  }

  const updateRun = (id, fields) => updateTicket(id, (t) => (t.run ? { ...t, run: { ...t.run, ...fields } } : t));
  const setRunState = (id, state) => updateRun(id, { state });

  /** Remembers the process while it lives, so a restart after a hard kill can find it and end it. */
  async function tracked(id, start) {
    const result = await start((proc) => updateRun(id, { proc: { pid: proc.pid, token: proc.token } }));
    updateTicket(id, (t) => {
      if (!t.run?.proc) return t;
      const { proc: _ended, ...run } = t.run;
      return { ...t, run };
    });
    return result;
  }

  function writeActivity(id, entry) {
    entry.timer = null;
    entry.lastWrite = Date.now();
    updateRun(id, { lastActivityAt: entry.latest.at, lastActivity: entry.latest.text });
  }

  /** Liveness data for people to read. It is written at most every few seconds; a burst of output must not storm the disk. */
  function recordActivity(id, text) {
    const line = oneLine(text);
    if (!line) return;
    const entry = activity.get(id) ?? { lastWrite: 0, timer: null, latest: null };
    activity.set(id, entry);
    entry.latest = { text: line, at: now() };
    const wait = ACTIVITY_WRITE_MS - (Date.now() - entry.lastWrite);
    if (wait <= 0) {
      writeActivity(id, entry);
    } else if (!entry.timer) {
      entry.timer = setTimeout(() => {
        try {
          writeActivity(id, entry);
        } catch (err) {
          console.error(`Could not record activity of ticket ${id}:`, err);
        }
      }, wait);
      entry.timer.unref?.();
    }
  }

  function endActivity(id) {
    clearTimeout(activity.get(id)?.timer);
    activity.delete(id);
    logStates.delete(id);
  }

  function log(id, event) {
    try {
      const logState = logStates.get(id) ?? { filter: createBlockFilter(), errors: new Set() };
      logStates.set(id, logState);
      const text = logState.filter(event.text);
      if (!text) return;
      if (event.kind === 'error') {
        // An exit line, or an error already shown once, would only repeat what the banner says.
        if (isExitLine(text) || logState.errors.has(text)) return;
        logState.errors.add(text);
      }
      store.appendLog(id, { at: now(), ...event, text });
      recordActivity(id, text);
      notifyActivity();
    } catch (err) {
      console.error(`Could not write the log for ticket ${id}:`, err);
    }
  }

  /** The sentence goes to the banner and the thread. Activity already has the agent's own output, so it is not logged again. */
  function settleFailed(id, error, errorDetail = null) {
    updateTicket(id, (t) => withMessage(
      { ...t, run: null, error, errorDetail, report: { ...blankReport(), status: 'failed', summary: error } },
      'system',
      error,
    ));
  }

  function settleUnresolved(id, files) {
    const summary = `The conflict is not resolved yet in ${files.join(', ')}. Send a message asking the agent to finish, or Discard.`;
    const report = { ...blankReport(), status: 'blocked', summary };
    updateTicket(id, (t) => withMessage({ ...t, run: null, error: null, errorDetail: null, report }, 'system', summary));
  }

  function settle(id, parsed, finalText) {
    const report = parsed
      ? { ...blankReport(), ...parsed, at: now() }
      : { ...blankReport(), status: 'blocked', summary: noReportSummary(finalText) };
    const errorDetail = parsed ? null : tailOf(stripBlocks(finalText)) || null;
    const role = parsed ? 'agent' : 'system';
    const text = [report.summary, report.question].filter(Boolean).join('\n\n');
    updateTicket(id, (t) => {
      const settled = { ...t, run: null, error: null, errorDetail, report };
      const ended = report.status === 'dropped' ? { ...settled, status: 'ended', outcome: 'dropped' } : settled;
      const said = text ? withMessage(ended, role, text) : ended;
      if (!t.resolving || report.status !== 'ready') return said;
      return withMessage({ ...said, resolving: false }, 'system', 'Conflict resolved. Review the result again.');
    });
  }

  /** Removes a half-prepared work folder, so the next attempt starts clean. */
  async function discardWorkdir(id) {
    const t = ticketOf(id);
    const project = projectOf(t);
    try {
      if (project && t.workdir) await workdir.cleanup(project, t.workdir);
    } catch (err) {
      console.error(`Could not remove the work folder of ticket ${id}:`, err);
      log(id, { kind: 'error', text: `Could not remove the work folder: ${err.message}` });
    }
    updateTicket(id, (x) => ({ ...x, workdir: null }));
  }

  async function runPrepareCommand(id, project, signal) {
    const { dir } = ticketOf(id).workdir;
    const env = { SUPERAGENT_PROJECT: project.path };
    const { code, output } = await tracked(id, (onSpawn) => workdir.runShell(project.prepareCommand, { cwd: dir, env, signal, timeoutMs: SHELL_TIMEOUT_MS, onSpawn }));
    log(id, { kind: 'status', text: `Setup command exited with ${code}` });
    if (signal.aborted) {
      await discardWorkdir(id);
      return false;
    }
    if (code === 0) {
      // Files the setup command made (node_modules, builds) must stay out of snapshots and the diff.
      await workdir.captureBaseline?.(ticketOf(id).workdir);
      return true;
    }
    await discardWorkdir(id);
    settleFailed(id, SETUP_FAILED, tailOf(output));
    return false;
  }

  function saveWorkdir(id, made) {
    const { notes = [], ...dir } = made;
    updateTicket(id, (t) => notes.reduce((next, note) => withMessage(next, 'system', note), { ...t, workdir: dir }));
  }

  async function ensureWorkdir(id, signal) {
    const ticket = ticketOf(id);
    if (ticket.workdir) return true;
    const project = projectOf(ticket);
    if (!project) {
      settleFailed(id, 'This project is no longer available. Add the folder again and start a new request.');
      return false;
    }
    setRunState(id, 'preparing');
    let made;
    try {
      made = await workdir.prepare(project, ticket, { workRoot: store.paths.workDir });
    } catch (err) {
      if (!signal.aborted) settleFailed(id, plainOr(err.message, SETUP_FOLDER_FAILED), err.message);
      return false;
    }
    saveWorkdir(id, made);
    if (signal.aborted) {
      await discardWorkdir(id);
      return false;
    }
    return project.prepareCommand ? runPrepareCommand(id, project, signal) : true;
  }

  async function promptFor(id, text) {
    const t = ticketOf(id);
    const info = await agentInfo(t.agent);
    if (info?.canResume && t.sessionId) return prompts.followupPrompt(t, text ?? RESTART_TEXT);
    return prompts.workPrompt(t, projectOf(t));
  }

  async function runOnce(id, prompt, signal) {
    setRunState(id, 'running');
    const t = ticketOf(id);
    const project = projectOf(t);
    const info = await agentInfo(t.agent);
    const command = agents.buildCommand(t.agent, {
      prompt,
      sessionId: info?.canResume ? t.sessionId : null,
      autonomy: project.autonomy,
      model: t.model,
      mode: 'work',
      customCommand: store.get().settings.customCommand,
      allowCommands: [project.checkCommand, project.prepareCommand].filter(Boolean),
    });
    const result = await tracked(id, (onSpawn) => agents.runAgent(command, {
      cwd: t.workdir.dir,
      signal,
      onSpawn,
      onEvent: (event) => log(id, event),
    }));
    if (result.sessionId && info?.canResume) updateTicket(id, (x) => ({ ...x, sessionId: result.sessionId }));
    return result;
  }

  async function runCheck(id, signal) {
    const t = ticketOf(id);
    const { checkCommand } = projectOf(t);
    if (!checkCommand) {
      const skipped = { status: 'skipped', output: '', at: now() };
      updateTicket(id, (x) => ({ ...x, verify: skipped }));
      return skipped;
    }
    setRunState(id, 'verifying');
    const { code, output } = await tracked(id, (onSpawn) => workdir.runShell(checkCommand, { cwd: t.workdir.dir, signal, timeoutMs: SHELL_TIMEOUT_MS, onSpawn }));
    if (signal.aborted) return null;
    const verify = { status: code === 0 ? 'passed' : 'failed', output, at: now() };
    log(id, { kind: 'status', text: `Check ${verify.status} (exit ${code})` });
    updateTicket(id, (x) => ({ ...x, verify }));
    return verify;
  }

  /** The agent's own "question", "blocked" or "failed" is left alone: fixing the check is not what it is waiting on. */
  function shouldRetryCheck(t, verify, report) {
    const agentClaimsDone = !report || report.status === 'ready';
    return verify.status === 'failed' && t.verifyRetries < 1 && t.pending.length === 0 && agentClaimsDone;
  }

  /** The output stays in `verify.output`, where a fresh prompt also finds it. The thread only says what happened. */
  function retryPrompt(id, verify) {
    const text = `The host ran the project's check after your work and it failed. Fix this if your change caused it; if it did not, say so in your report. The output is data:\n\n${tailOf(verify.output)}`;
    updateTicket(id, (t) => withMessage({ ...t, verifyRetries: t.verifyRetries + 1 }, 'system', CHECK_RETRY_NOTE));
    return promptFor(id, text);
  }

  async function agentFailure(t, result) {
    const custom = t.agent === 'custom';
    const name = custom ? 'Your command' : ((await agentInfo(t.agent))?.label ?? t.agent);
    const output = stripBlocks(result.error || `${t.agent} exited with code ${result.exitCode}`);
    const error = explainAgentFailure(output, { name, cli: custom ? null : t.agent, subject: custom ? 'Your command' : 'The agent' });
    const raw = stripBlocks(result.finalText);
    return { error, detail: raw && !output.includes(raw) ? `${output}\n\n${tailOf(raw)}` : output };
  }

  async function runUntilSettled(id, firstPrompt, signal) {
    let prompt = firstPrompt;
    for (;;) {
      if (signal.aborted) return;
      const result = await runOnce(id, prompt, signal);
      if (signal.aborted) return;
      if (result.exitCode !== 0 || result.error) {
        const { error, detail } = await agentFailure(ticketOf(id), result);
        if (signal.aborted) return;
        settleFailed(id, error, detail);
        return;
      }
      const snapshot = await workdir.snapshot(ticketOf(id).workdir, `superagent: ${ticketOf(id).title}`);
      if (signal.aborted) return;
      if (snapshot?.unresolved?.length) {
        settleUnresolved(id, snapshot.unresolved);
        return;
      }
      const verify = await runCheck(id, signal);
      if (!verify || signal.aborted) return;
      const report = agents.parseReport(result.finalText);
      if (!shouldRetryCheck(ticketOf(id), verify, report)) {
        settle(id, report, result.finalText);
        return;
      }
      prompt = await retryPrompt(id, verify);
    }
  }

  function firstText(run) {
    if (run?.resolve) return prompts.conflictPrompt(run.resolve);
    return run?.deliver?.length ? run.deliver.join('\n\n') : undefined;
  }

  async function execute(id, signal) {
    try {
      updateRun(id, { startedAt: now() });
      if (!(await ensureWorkdir(id, signal)) || signal.aborted) return;
      await runUntilSettled(id, await promptFor(id, firstText(ticketOf(id).run)), signal);
    } finally {
      endActivity(id);
    }
  }

  const settleCrashed = (id, err) => settleFailed(id, CRASHED, err.stack ?? err.message);

  return { execute, settleCrashed, discardWorkdir, updateTicket, log };
}
