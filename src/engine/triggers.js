import { randomUUID } from 'node:crypto';
import { now } from './tickets.js';

const ASSESS_TIMEOUT_MS = 10 * 60 * 1000;

const unavailable = (reason) => ({ decision: 'unavailable', reason, matchedRules: [] });

function isValidTrigger(trigger) {
  return typeof trigger?.projectId === 'string'
    && typeof trigger.key === 'string' && trigger.key.length > 0
    && (trigger.source === 'comment' || trigger.source === 'check')
    && typeof trigger.title === 'string';
}

/**
 * Turns a found comment or failing check into a recorded suggestion. Assessments run one at a time, so a scan that
 * finds many comments cannot start many agents. Every outcome is stored, so a trigger key never produces work twice.
 */
export function createTriggerHandler({ store, agents, prompts, notify, agentInfo, chooseAgent, startSuggestion }) {
  const inFlight = new Set();
  let queue = Promise.resolve();
  let controller = new AbortController();

  const isKnown = (t) => store.get().suggestions.some((s) => s.projectId === t.projectId && s.key === t.key);

  async function runAssessment(trigger, project, agentId) {
    const command = agents.buildCommand(agentId, {
      prompt: prompts.assessPrompt(trigger, project),
      sessionId: null,
      autonomy: project.autonomy,
      model: project.model,
      mode: 'assess',
      customCommand: store.get().settings.customCommand,
    });
    const result = await agents.runAgent(command, {
      cwd: project.path,
      signal: controller.signal,
      timeoutMs: ASSESS_TIMEOUT_MS,
      onEvent: () => {},
    });
    if (controller.signal.aborted) return null;
    if (result.exitCode !== 0 || result.error) {
      return unavailable(`The automatic review did not finish (${result.error || `exit code ${result.exitCode}`}), so please decide yourself.`);
    }
    return agents.parseAssessment(result.finalText) ?? unavailable('The automatic review gave no usable answer, so please decide yourself.');
  }

  /** Returns the decision, or null when the engine is shutting down and the trigger should be seen again next time. */
  async function assess(trigger, project) {
    const agentId = await chooseAgent(project);
    if (!agentId) return unavailable('No agent is available to review this, so please decide yourself.');
    const info = await agentInfo(agentId);
    if (!info?.canAssess) return unavailable(`${info?.label ?? agentId} cannot review in read-only mode, so please decide yourself.`);
    try {
      return await runAssessment(trigger, project, agentId);
    } catch (err) {
      if (controller.signal.aborted) return null;
      console.error(`Assessment of ${trigger.key} failed:`, err);
      return unavailable(`The automatic review failed (${err.message}), so please decide yourself.`);
    }
  }

  function record(trigger, assessment) {
    const suggestion = {
      id: randomUUID(),
      projectId: trigger.projectId,
      key: trigger.key,
      source: trigger.source,
      title: assessment.title || trigger.title,
      detail: trigger.detail ?? '',
      scope: assessment.scope || trigger.title,
      reason: assessment.reason ?? '',
      matchedRules: assessment.matchedRules ?? [],
      decision: assessment.decision,
      status: assessment.decision === 'ignore' ? 'dismissed' : 'open',
      ticketId: null,
      at: now(),
    };
    store.update((s) => ({ ...s, suggestions: [...s.suggestions, suggestion] }));
    notify();
    return suggestion;
  }

  async function process(trigger) {
    const project = store.get().projects.find((p) => p.id === trigger.projectId);
    if (!project || isKnown(trigger)) return;
    const assessment = await assess(trigger, project);
    if (!assessment || !store.get().projects.some((p) => p.id === trigger.projectId)) return;
    const suggestion = record(trigger, assessment);
    if (assessment.decision !== 'accept' || project.acceptMode !== 'act') return;
    // The suggestion stays open if this fails, so the work is still offered to a person.
    await startSuggestion(suggestion.id).catch((err) => console.error(`Could not start ${trigger.key}:`, err));
  }

  function onTrigger(trigger) {
    if (!isValidTrigger(trigger)) {
      console.error('Ignored a malformed trigger:', trigger);
      return Promise.resolve();
    }
    const flightKey = `${trigger.projectId}\0${trigger.key}`;
    if (inFlight.has(flightKey) || isKnown(trigger)) return Promise.resolve();
    inFlight.add(flightKey);
    queue = queue
      .then(() => (controller.signal.aborted ? undefined : process(trigger)))
      .catch((err) => console.error(`Could not handle ${trigger.key}:`, err))
      .finally(() => inFlight.delete(flightKey));
    return queue;
  }

  return {
    onTrigger,
    stop: () => controller.abort(),
    restart: () => { controller = new AbortController(); },
    drained: () => queue,
  };
}
