import { beginRun, isClosedForGood, userError, withMessage } from './tickets.js';

const STOP_FIRST = (action) => `The agent is still working, so this cannot ${action} yet. Wait, or stop it first.`;
const STOPPING = (action) => `The agent is still shutting down, so this cannot ${action} yet. Try again in a moment.`;

function pullRequestBody(t) {
  const parts = [
    t.report?.summary,
    t.report?.changes && `Changes: ${t.report.changes}`,
    t.report?.tests && `Tests run: ${t.report.tests}`,
    t.report?.risks && `Risks: ${t.report.risks}`,
    t.verify && t.verify.status !== 'skipped' && `Project check: ${t.verify.status}`,
  ];
  return parts.filter(Boolean).join('\n\n') || t.request;
}

/** Plain words for the thread, naming where the change really went. The tool's own wording goes to the log. */
function mergedMessage(t, result) {
  if (t.workdir.kind !== 'worktree') return result.summary ?? 'Applied to your folder.';
  return result.branch ? `Merged into ${result.branch}.` : 'Merged.';
}

function refusedMerge(result) {
  const moved = result.reason === 'moved' && result.currentBranch;
  const backup = result.backupDir ? ` Your files as they were are saved in ${result.backupDir}.` : '';
  const files = result.files?.length ? `Files: ${result.files.join(', ')}` : '';
  return {
    error: moved ? `Your project is now on ${result.currentBranch}. Look again, then press Merge into ${result.currentBranch}.` : `${result.message}${backup}`,
    errorDetail: [result.detail, files].filter(Boolean).join('\n') || null,
    errorReason: result.reason,
  };
}

/**
 * Merge, pull request and discard. A ticket being delivered is locked, so a double click cannot merge twice. Nothing
 * here runs while a process may still write into the work folder: `isLive` covers a run that is shutting down too.
 */
export function createDelivery({ store, workdir, updateTicket, isLive, refreshProject, log = () => {} }) {
  const locked = new Set();
  const ticketOf = (id) => store.get().tickets.find((t) => t.id === id);
  const projectOf = (t) => store.get().projects.find((p) => p.id === t.projectId);

  async function withLock(id, fn) {
    if (locked.has(id)) throw userError(409, 'This ticket is already being delivered. Wait a moment and look again.');
    locked.add(id);
    try {
      return await fn();
    } finally {
      locked.delete(id);
    }
  }

  function deliverable(id, action) {
    const t = ticketOf(id);
    if (!t) throw userError(404, 'That ticket no longer exists.');
    if (t.run) throw userError(409, STOP_FIRST(action));
    if (isLive(id)) throw userError(409, STOPPING(action));
    if (t.status !== 'open') throw userError(409, `This ticket has ended, so it cannot ${action}. Send a message to reopen it.`);
    if (!t.workdir) throw userError(409, `There is no work to ${action} yet. Retry the ticket first.`);
    const project = projectOf(t);
    if (!project) throw userError(409, 'This project is no longer available. Add the folder again.');
    return { t, project };
  }

  // A failed agent can leave nothing behind. Reporting that as merged would be false.
  async function snapshotWithChanges(t) {
    const { unresolved } = (await workdir.snapshot(t.workdir, `superagent: ${t.title}`)) ?? {};
    if (unresolved?.length) throw userError(409, `The conflict is not resolved yet in ${unresolved.join(', ')}. Ask the agent to finish it first.`);
    const { stat, submodules } = await workdir.diff(t.workdir);
    if (!stat.files && !submodules?.length) throw userError(409, 'The agent has not changed anything, so there is nothing to deliver. Retry, or send it a message.');
  }

  async function removeAfterMerge(t, project) {
    try {
      await workdir.cleanup(project, t.workdir);
      return '';
    } catch (err) {
      console.error(`Could not remove the work folder of ticket ${t.id}:`, err);
      return ' Its private work folder could not be removed, which is safe to ignore.';
    }
  }

  const merge = (id, { branch } = {}) => withLock(id, async () => {
    const { t, project } = deliverable(id, 'be merged');
    await snapshotWithChanges(t);
    const result = await workdir.applyToProject(project, t.workdir, { expectedBranch: branch });
    await refreshProject(t.projectId).catch((err) => console.error(`Could not refresh ${project.name}:`, err));
    if (!result.ok) {
      updateTicket(id, (x) => ({ ...x, ...refusedMerge(result) }));
      return;
    }
    const note = await removeAfterMerge(t, project);
    log(id, { kind: 'status', text: result.summary ?? 'Merged.' });
    updateTicket(id, (x) => withMessage(
      { ...x, status: 'ended', outcome: 'merged', workdir: null, resolving: false, backupDir: result.backupDir ?? x.backupDir ?? null, error: null, errorDetail: null, errorReason: null },
      'system',
      `${mergedMessage(t, result)}${note}`,
    ));
  });

  const createPr = (id) => withLock(id, async () => {
    const { t, project } = deliverable(id, 'become a pull request');
    if (t.workdir.kind !== 'worktree') throw userError(409, 'A pull request needs a git project with a remote. Use Apply to folder instead.');
    await snapshotWithChanges(t);
    const { url } = await workdir.openPullRequest(project, t.workdir, { title: t.title, body: pullRequestBody(t) });
    updateTicket(id, (x) => withMessage(
      { ...x, status: 'ended', outcome: 'pr', prUrl: url, error: null, errorDetail: null, errorReason: null },
      'system',
      `Pull request opened: ${url}`,
    ));
  });

  const discard = (id) => withLock(id, async () => {
    const t = ticketOf(id);
    if (!t) throw userError(404, 'That ticket no longer exists.');
    if (t.outcome === 'discarded') return;
    if (t.outcome === 'merged') throw userError(409, 'This work was already merged, so it cannot be discarded.');
    if (t.run && t.run.state !== 'queued') throw userError(409, STOP_FIRST('be discarded'));
    if (isLive(id)) throw userError(409, STOPPING('be discarded'));
    const project = projectOf(t);
    if (t.workdir && project) await workdir.cleanup(project, t.workdir);
    updateTicket(id, (x) => ({ ...x, status: 'ended', outcome: 'discarded', run: null, pending: [], workdir: null, error: null, errorDetail: null, errorReason: null }));
  });

  /** Sets up the conflict in the work folder, then queues the agent to resolve it. A person asked, so it may use the extra slot. */
  const resolveConflict = (id) => withLock(id, async () => {
    const t = ticketOf(id);
    if (!t) throw userError(404, 'That ticket no longer exists.');
    if (t.errorReason !== 'conflict') throw userError(409, 'There is no conflict to resolve on this ticket.');
    if (t.run || isLive(id)) throw userError(409, STOP_FIRST('resolve a conflict'));
    const project = projectOf(t);
    if (!project || !t.workdir) throw userError(409, 'The work for this ticket is no longer available. Retry the request to redo it.');
    const { files, instructions } = await workdir.prepareConflictResolution(project, t.workdir);
    updateTicket(id, (x) => withMessage(
      { ...beginRun(x, { byPerson: true, resolve: { files, instructions } }), resolving: true },
      'system',
      'Asked the agent to bring in the newer changes and resolve the conflict.',
    ));
  });

  /** Where a person can look: the work folder while it exists, then the backup of what an apply replaced. */
  function openTarget(id) {
    const t = ticketOf(id);
    if (!t) throw userError(404, 'That ticket no longer exists.');
    const target = t.workdir?.dir ?? t.backupDir;
    if (!target) throw userError(409, 'This ticket has no folder to open: its work folder is gone and it left no backup.');
    return target;
  }

  function assertNotDelivering(id) {
    if (locked.has(id)) throw userError(409, 'This ticket is being delivered right now. Wait a moment, then try again.');
    if (isClosedForGood(ticketOf(id))) throw userError(409, 'This work was already merged or discarded. Start a new request instead.');
  }

  return { merge, createPr, discard, resolveConflict, openTarget, assertNotDelivering };
}
