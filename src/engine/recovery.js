import { beginRun, message, now, patchTicket, withMessage } from './tickets.js';

const RECOVERY_NOTE = 'The server restarted while this was running, so it was queued again.';
const ORPHAN_NOTE = 'The agent from before the restart was still running, so it was stopped before anything else touched this work.';
const STUCK_ERROR = 'The agent from before the restart could not be stopped, so this was not run again. Close that process yourself, then Retry.';

/** Ends a process left behind by a hard kill. Returns what happened, so the ticket can say so. */
async function killOrphan(agents, proc) {
  try {
    const { killed } = await agents.killStaleGroup(proc);
    return { killed: Boolean(killed), failed: null };
  } catch (err) {
    return { killed: false, failed: err };
  }
}

function afterKill(ticket, { killed, failed }) {
  const { proc: _gone, ...run } = ticket.run;
  if (failed) {
    return withMessage(
      {
        ...ticket,
        run: null,
        error: STUCK_ERROR,
        errorDetail: `pid ${ticket.run.proc.pid}: ${failed.message}`,
        report: { status: 'failed', summary: STUCK_ERROR, question: '', options: [], changes: '', tests: '', risks: '', at: now() },
      },
      'system',
      STUCK_ERROR,
    );
  }
  const next = { ...ticket, run };
  return killed ? withMessage(next, 'system', ORPHAN_NOTE) : next;
}

function requeue(ticket) {
  if (ticket.run?.state === 'stopping' || (ticket.run && ticket.status === 'ended')) return { ...ticket, run: null };
  if (ticket.run) {
    const { proc: _none, ...run } = ticket.run;
    return { ...ticket, run: { ...run, state: 'queued' }, messages: [...ticket.messages, message('system', RECOVERY_NOTE)] };
  }
  return ticket.pending.length ? beginRun(ticket, { byPerson: true, deliver: ticket.pending }) : ticket;
}

/**
 * Runs before anything is queued again. The order matters: a process that survived a hard kill still writes into the
 * work folder, so it must be gone before a second agent starts there or the folder is merged.
 */
export async function recover({ store, agents, runner }) {
  const withProc = store.get().tickets.filter((t) => t.run?.proc);
  for (const ticket of withProc) {
    const outcome = await killOrphan(agents, ticket.run.proc);
    store.update((s) => patchTicket(s, ticket.id, (t) => afterKill(t, outcome)));
  }
  const halfPrepared = store.get().tickets.filter((t) => t.run?.state === 'preparing' && t.workdir);
  for (const ticket of halfPrepared) await runner.discardWorkdir(ticket.id);
  store.update((s) => ({ ...s, tickets: s.tickets.map(requeue) }));
}
