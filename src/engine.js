import { createAgentList } from './engine/agent-list.js';
import { createDelivery } from './engine/delivery.js';
import { createProjectOps } from './engine/project-ops.js';
import { recover } from './engine/recovery.js';
import { createRunner } from './engine/runner.js';
import { beginRun, message, newTicket, summaryOf, userError, withMessage, withStage } from './engine/tickets.js';
import { createTriggerHandler } from './engine/triggers.js';
import * as defaultPrompts from './prompts.js';
import { createSources } from './sources.js';

export { stageOf, STAGE_LABELS } from './engine/stage.js';

const REFRESH_MS = 60_000;
const ACTIVITY_THROTTLE_MS = 500;
const STOP_WAIT_MS = 5000;
const LOG_TAIL = 200;
const NO_AGENT = 'No coding agent was found. Install one (such as Claude Code or Codex), or set a custom command in settings.';

function cleanText(text, what) {
  if (typeof text !== 'string' || !text.trim()) throw userError(400, `Please type ${what}.`);
  return text.trim();
}

export function createEngine({ store, agents, workdir, prompts = defaultPrompts, sources = createSources }) {
  const listeners = new Set();
  const active = new Map();
  let stopped = false;
  let started = false;
  let refreshTimer = null;
  let activityTimer = null;
  let sourceRunner = null;

  const state = () => store.get();

  function requireTicket(id) {
    const ticket = state().tickets.find((t) => t.id === id);
    if (!ticket) throw userError(404, 'That ticket no longer exists.');
    return ticket;
  }

  function notify() {
    for (const fn of listeners) {
      try {
        fn();
      } catch (err) {
        console.error('A change listener failed:', err);
      }
    }
  }

  function notifyActivity() {
    if (activityTimer) return;
    activityTimer = setTimeout(() => {
      activityTimer = null;
      notify();
    }, ACTIVITY_THROTTLE_MS);
    activityTimer.unref?.();
  }

  const agentList = createAgentList({ agents, store, notify });
  const runner = createRunner({ store, agents, workdir, prompts, notify, notifyActivity, agentInfo: agentList.info });
  const { updateTicket } = runner;

  const delivery = createDelivery({
    store,
    workdir,
    updateTicket,
    log: runner.log,
    isLive: (id) => active.has(id),
    refreshProject: (id) => projects.refreshById(id),
  });

  /** The button says "Merge into <branch>", so a branch changed during the run must show as soon as review starts. */
  function refreshForReview(id) {
    const { report, run, projectId } = requireTicket(id);
    if (report?.status !== 'ready' || run) return;
    projects.refreshById(projectId).catch((err) => console.error('Could not refresh the project:', err));
  }

  function afterRun(id) {
    updateTicket(id, (t) => (t.run?.state === 'stopping' ? { ...t, run: null } : t));
    if (stopped) return;
    refreshForReview(id);
    updateTicket(id, (t) => (t.pending.length && !t.run
      ? beginRun(t, { byPerson: true, deliver: t.pending })
      : t));
    pump();
  }

  function launch(id) {
    const controller = new AbortController();
    const entry = { controller, done: null };
    active.set(id, entry);
    entry.done = runner.execute(id, controller.signal)
      .catch((err) => {
        console.error(`The run of ticket ${id} crashed:`, err);
        if (!controller.signal.aborted) runner.settleCrashed(id, err);
      })
      .catch((err) => console.error(`Could not record the crash of ticket ${id}:`, err))
      .finally(() => {
        active.delete(id);
        try {
          afterRun(id);
        } catch (err) {
          console.error(`Could not continue after the run of ticket ${id}:`, err);
        }
      });
  }

  /** Fills free slots, oldest first. A run caused by a person's message may use one slot beyond the limit. */
  function pump() {
    if (stopped) return;
    const queued = state().tickets
      .filter((t) => t.run?.state === 'queued' && !active.has(t.id))
      .sort((a, b) => a.run.startedAt.localeCompare(b.run.startedAt));
    for (const ticket of queued) {
      const limit = state().settings.concurrency + (ticket.run.byPerson ? 1 : 0);
      if (active.size < limit) launch(ticket.id);
    }
  }

  const projects = createProjectOps({ store, workdir, notify, agentList, pump, watch: () => sourceRunner });
  const { requireProject, refreshAll } = projects;

  async function startSuggestion(id) {
    const suggestion = state().suggestions.find((s) => s.id === id);
    if (!suggestion) throw userError(404, 'That suggestion no longer exists.');
    const project = requireProject(suggestion.projectId);
    const agent = await agentList.choose(project);
    if (!agent) throw userError(409, NO_AGENT);
    const ticket = newTicket({
      project,
      request: [suggestion.title, suggestion.detail].filter(Boolean).join('\n\n'),
      title: suggestion.title,
      agent,
      model: project.model,
      mandate: { strength: 'inferred', source: suggestion.source, scope: suggestion.scope, matchedRules: suggestion.matchedRules },
      messages: [message('system', `Started from something found in a ${suggestion.source}: ${suggestion.reason || suggestion.title}`)],
    });
    store.update((s) => {
      const current = s.suggestions.find((x) => x.id === id);
      if (current?.status !== 'open') throw userError(409, 'This suggestion was already handled.');
      return {
        ...s,
        tickets: [...s.tickets, ticket],
        suggestions: s.suggestions.map((x) => (x.id === id ? { ...x, status: 'started', ticketId: ticket.id } : x)),
      };
    });
    notify();
    pump();
    return withStage(ticket);
  }

  const triggers = createTriggerHandler({ store, agents, prompts, notify, agentInfo: agentList.info, chooseAgent: agentList.choose, startSuggestion });
  sourceRunner = typeof sources === 'function'
    ? sources({ store, workdir, onTrigger: triggers.onTrigger })
    : sources;

  async function start() {
    if (started) return;
    started = true;
    stopped = false;
    triggers.restart();
    await recover({ store, agents, runner });
    await refreshAll();
    sourceRunner?.start?.();
    refreshTimer = setInterval(() => {
      refreshAll().catch((err) => console.error('Could not refresh projects:', err));
    }, REFRESH_MS);
    refreshTimer.unref?.();
    notify();
    pump();
  }

  /** Keeps tickets as they are, so the next start can recover them. */
  async function stop() {
    stopped = true;
    started = false;
    clearInterval(refreshTimer);
    clearTimeout(activityTimer);
    activityTimer = null;
    await sourceRunner?.stop?.();
    triggers.stop();
    const running = [...active.values()];
    for (const entry of running) entry.controller.abort();
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); });
    await Promise.race([Promise.all([...running.map((e) => e.done), triggers.drained()]), timeout]);
    clearTimeout(timer);
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function view() {
    const s = state();
    return {
      settings: s.settings,
      projects: s.projects,
      agents: agentList.current(),
      tickets: s.tickets.map(summaryOf),
      suggestions: s.suggestions.filter((x) => x.status === 'open'),
      startupWarning: s.startupWarning ?? null,
    };
  }

  async function createTicket({ projectId, text, agent, model } = {}) {
    const request = cleanText(text, 'what the agent should do');
    const project = requireProject(projectId);
    const agentId = await agentList.choose(project, agent);
    if (!agentId) {
      const wanted = agent || project.agent || state().settings.defaultAgent;
      throw userError(409, wanted ? `The agent "${wanted}" is not installed. Pick another one in project settings.` : NO_AGENT);
    }
    const ticket = newTicket({
      project,
      request,
      agent: agentId,
      model: model || project.model,
      mandate: { strength: 'explicit', source: 'request', scope: '', matchedRules: [] },
      messages: [message('you', request)],
    });
    store.update((s) => ({ ...s, tickets: [...s.tickets, ticket] }));
    notify();
    pump();
    return withStage(requireTicket(ticket.id));
  }

  function getTicket(id) {
    return { ...withStage(requireTicket(id)), logTail: store.readLog(id, { limit: LOG_TAIL }) };
  }

  async function getDiff(id) {
    const { workdir: dir } = requireTicket(id);
    if (!dir) return { stat: { files: 0, additions: 0, deletions: 0 }, files: [], truncated: false, submodules: [] };
    return workdir.diff(dir);
  }

  async function sendMessage(id, text) {
    const clean = cleanText(text, 'a message');
    requireTicket(id);
    delivery.assertNotDelivering(id);
    updateTicket(id, (t) => {
      const next = withMessage(t, 'you', clean);
      return t.run ? { ...next, pending: [...t.pending, clean] } : beginRun(next, { byPerson: true, deliver: [clean] });
    });
    pump();
    return withStage(requireTicket(id));
  }

  /** The run stays recorded as "stopping" until its process is gone, so nothing can touch the folder before then. */
  async function stopTicket(id) {
    const ticket = requireTicket(id);
    if (ticket.status === 'ended') return withStage(ticket);
    const live = active.get(id);
    live?.controller.abort();
    updateTicket(id, (t) => withMessage(
      { ...t, status: 'ended', outcome: 'stopped', run: live && t.run ? { ...t.run, state: 'stopping' } : null, pending: [] },
      'system',
      t.pending.length ? `Stopped. ${t.pending.length} message(s) waiting to be sent were not delivered.` : 'Stopped.',
    ));
    pump();
    return withStage(requireTicket(id));
  }

  /** Starts over with a fresh prompt: the session of a failed run may be the thing that is broken. Work done so far stays. */
  async function retryTicket(id) {
    const ticket = requireTicket(id);
    delivery.assertNotDelivering(id);
    if (ticket.run) throw userError(409, 'The agent is still working on this. Wait, or stop it first.');
    updateTicket(id, (t) => withMessage(
      beginRun({ ...t, sessionId: null, verifyRetries: 0 }, { byPerson: false }),
      'system',
      'Trying again.',
    ));
    pump();
    return withStage(requireTicket(id));
  }

  async function dismissSuggestion(id) {
    if (!state().suggestions.some((s) => s.id === id)) throw userError(404, 'That suggestion no longer exists.');
    store.update((s) => ({ ...s, suggestions: s.suggestions.map((x) => (x.id === id && x.status === 'open' ? { ...x, status: 'dismissed' } : x)) }));
    notify();
  }

  const deliverThen = (action) => async (id, options) => {
    requireTicket(id);
    await action(id, options);
    pump();
    return withStage(requireTicket(id));
  };

  return {
    start, stop, onChange, view,
    addProject: projects.addProject,
    updateProject: projects.updateProject,
    removeProject: projects.removeProject,
    updateSettings: projects.updateSettings,
    createTicket, getTicket, getDiff, sendMessage, stopTicket, retryTicket,
    mergeTicket: deliverThen(delivery.merge),
    createPr: deliverThen(delivery.createPr),
    discardTicket: deliverThen(delivery.discard),
    resolveConflict: deliverThen(delivery.resolveConflict),
    openTarget: delivery.openTarget,
    startSuggestion, dismissSuggestion,
  };
}
