export const STAGE_LABELS = Object.freeze({
  answer: 'Needs your answer',
  review: 'Ready for review',
  blocked: 'Blocked',
  failed: 'Failed',
  queued: 'Queued',
  working: 'Working',
  idle: 'Waiting',
  ended: 'Done',
});

export function stageOf(ticket) {
  const status = ticket.report?.status;
  const hasPending = (ticket.pending?.length ?? 0) > 0;
  const { run } = ticket;
  if (ticket.status === 'ended') return 'ended';
  if (status === 'question' && !hasPending) return 'answer';
  if (status === 'ready' && !run) return 'review';
  if ((status === 'blocked' || status === 'failed') && !run && !hasPending) return status;
  if (run?.state === 'queued' || (hasPending && !run)) return 'queued';
  if (run) return 'working';
  return 'idle';
}
