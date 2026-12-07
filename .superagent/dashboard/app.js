const elements = Object.fromEntries([
  'connection-dot', 'connection-label', 'active-count', 'tasks-complete', 'tokens-total',
  'cost-total', 'active-workflows', 'active-empty', 'approvals', 'approval-count',
  'approvals-empty', 'alerts', 'alerts-empty', 'files', 'files-empty', 'timeline',
  'timeline-empty', 'event-count', 'toast',
].map((id) => [id, document.getElementById(id)]));

let events = [];
let toastTimer;

function text(value, fallback = '') {
  return typeof value === 'string' && value.length ? value : fallback;
}

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function timeLabel(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? 'Unknown time' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function eventText(event) {
  const who = event.agent ? `${event.agent}: ` : '';
  const what = {
    workflow_started: 'Workflow started',
    workflow_completed: 'Workflow completed',
    workflow_failed: 'Workflow failed',
    task_started: 'Task started',
    task_completed: 'Task completed',
    agent_started: 'Agent started',
    agent_completed: 'Agent completed',
    file_modified: 'File modified',
    warning: 'Warning',
    error: 'Error',
    human_approval_required: 'Approval requested',
    human_approval_granted: 'Approval granted',
    human_approval_denied: 'Approval denied',
    token_usage: 'Token usage reported',
  }[event.event] ?? event.event;
  return `${who}${text(event.message, what)}`;
}

function latestByWorkflow() {
  const workflows = new Map();
  for (const event of events) {
    if (!event.workflow_id) continue;
    let item = workflows.get(event.workflow_id);
    if (!item) {
      item = { id: event.workflow_id, events: [], tasks: new Map(), files: new Set(), state: 'unknown' };
      workflows.set(event.workflow_id, item);
    }
    item.events.push(event);
    if (event.event === 'workflow_started' && event.agent) item.currentAgent = event.agent;
    if (event.event === 'agent_started') item.currentAgent = event.agent;
    if (event.event === 'agent_completed' && item.currentAgent === event.agent) item.currentAgent = null;
    if (event.file) item.files.add(event.file);
    if (event.event === 'workflow_started') item.state = 'active';
    if (event.event === 'workflow_completed') item.state = 'completed';
    if (event.event === 'workflow_failed') item.state = 'failed';
    if (event.task_id) {
      const task = item.tasks.get(event.task_id) ?? { id: event.task_id, state: 'queued' };
      if (event.event === 'task_started') task.state = 'active';
      if (event.event === 'task_completed') task.state = 'completed';
      item.tasks.set(event.task_id, task);
      if (event.event === 'task_started') item.currentTask = task.id;
      if (event.event === 'task_completed' && item.currentTask === task.id) {
        item.currentTask = [...item.tasks.values()].find((candidate) => candidate.state === 'active')?.id ?? null;
      }
    }
  }
  return [...workflows.values()].reverse();
}

function drawWorkflows() {
  const items = latestByWorkflow();
  const active = items.filter((item) => item.state === 'active');
  elements['active-count'].textContent = String(active.length);
  elements['active-workflows'].replaceChildren();
  elements['active-empty'].hidden = active.length > 0;
  for (const workflow of active) {
    const tasks = [...workflow.tasks.values()];
    const complete = tasks.filter((task) => task.state === 'completed').length;
    const percent = tasks.length ? Math.round((complete / tasks.length) * 100) : 0;
    const card = el('article', 'workflow-card');
    const header = el('header');
    const heading = el('div');
    heading.append(el('h3', '', text(workflow.events.find((event) => event.event === 'workflow_started')?.message, workflow.id)));
    heading.append(el('p', 'workflow-id', workflow.id));
    header.append(heading, el('span', 'badge', 'Running'));
    card.append(header);
    const currentAgent = workflow.currentAgent;
    card.append(el('p', 'agent-line', `Active agent: ${currentAgent ?? 'not reported'}`));
    card.append(el('p', 'muted', `Current task: ${workflow.currentTask ?? 'waiting for task event'}`));
    const track = el('div', 'progress-track');
    const fill = el('div', 'progress-fill');
    fill.style.width = `${percent}%`;
    track.append(fill);
    card.append(track);
    const label = el('div', 'progress-label');
    label.append(el('span', '', `${complete} of ${tasks.length} tasks complete`), el('span', '', `${percent}%`));
    card.append(label);
    const list = el('ul', 'task-list');
    for (const task of tasks) {
      const li = el('li', task.state === 'completed' ? 'done' : task.id === workflow.currentTask ? 'current' : '');
      li.append(el('span', '', task.state === 'completed' ? '✓' : task.id === workflow.currentTask ? '●' : '○'));
      li.append(el('span', '', task.id));
      list.append(li);
    }
    card.append(list);
    elements['active-workflows'].append(card);
  }
  const allTasks = items.flatMap((item) => [...item.tasks.values()]);
  elements['tasks-complete'].textContent = `${allTasks.filter((task) => task.state === 'completed').length}/${allTasks.length}`;
}

function drawApprovals() {
  const pending = new Map();
  for (const event of events) {
    const key = JSON.stringify([event.workflow_id, event.approval]);
    if (event.event === 'human_approval_required') pending.set(key, event);
    if (event.event === 'human_approval_granted' || event.event === 'human_approval_denied') pending.delete(key);
  }
  elements['approvals'].replaceChildren();
  elements['approval-count'].textContent = `${pending.size} pending`;
  elements['approvals-empty'].hidden = pending.size > 0;
  for (const event of pending.values()) {
    const card = el('article', 'notice');
    card.append(el('p', '', text(event.message, event.approval)));
    card.append(el('small', '', `${event.workflow_id} · ${timeLabel(event.timestamp)}`));
    const actions = el('div', 'approval-actions');
    const approve = el('button', 'approve', 'Approve');
    approve.type = 'button';
    approve.addEventListener('click', () => decide(event, 'granted'));
    const deny = el('button', 'deny', 'Deny');
    deny.type = 'button';
    deny.addEventListener('click', () => decide(event, 'denied'));
    actions.append(approve, deny);
    card.append(actions);
    elements.approvals.append(card);
  }
}

async function decide(event, decision) {
  try {
    const response = await fetch('/api/approvals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workflow_id: event.workflow_id, approval: event.approval, decision }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Could not record approval.');
    showToast(`Approval ${decision}. The event stream has been updated.`);
  } catch (error) {
    showToast(error.message);
  }
}

function drawAlerts() {
  const alerts = events.filter((event) => ['warning', 'error'].includes(event.event)).slice(-30).reverse();
  elements.alerts.replaceChildren();
  elements['alerts-empty'].hidden = alerts.length > 0;
  for (const event of alerts) {
    const card = el('article', `notice${event.event === 'error' ? ' error' : ''}`);
    card.append(el('p', '', text(event.message)));
    card.append(el('small', '', `${event.workflow_id ?? 'Framework'} · ${timeLabel(event.timestamp)}`));
    elements.alerts.append(card);
  }
}

function drawFiles() {
  const files = [...new Set(events.filter((event) => event.event === 'file_modified').map((event) => event.file))].slice(-100).reverse();
  elements.files.replaceChildren();
  elements['files-empty'].hidden = files.length > 0;
  for (const file of files) elements.files.append(el('span', 'file-chip', file));
}

function drawTimeline() {
  const timeline = events.slice(-200).reverse();
  elements.timeline.replaceChildren();
  elements['event-count'].textContent = `${events.length} events`;
  elements['timeline-empty'].hidden = timeline.length > 0;
  for (const event of timeline) {
    const row = el('li');
    row.append(el('time', '', timeLabel(event.timestamp)));
    row.append(el('span', 'marker', event.event.includes('error') ? '!' : '·'));
    const body = el('div');
    body.append(el('div', 'event-copy', eventText(event)));
    const details = [event.workflow_id, event.task_id, event.file, event.tokens_input !== undefined ? `${event.tokens_input} in / ${event.tokens_output ?? 0} out` : ''].filter(Boolean).join(' · ');
    if (details) body.append(el('div', 'event-detail', details));
    row.append(body);
    elements.timeline.append(row);
  }
}

function drawTotals() {
  const input = events.reduce((sum, event) => sum + (event.tokens_input ?? 0), 0);
  const output = events.reduce((sum, event) => sum + (event.tokens_output ?? 0), 0);
  const cost = events.reduce((sum, event) => sum + (event.cost_usd ?? 0), 0);
  elements['tokens-total'].textContent = (input + output).toLocaleString();
  const costEvents = events.filter((event) => event.event === 'token_usage' && Number.isFinite(event.cost_usd));
  elements['cost-total'].textContent = costEvents.length ? `$${cost.toFixed(4)}` : 'Not configured';
}

function render() {
  drawWorkflows();
  drawApprovals();
  drawAlerts();
  drawFiles();
  drawTimeline();
  drawTotals();
}

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toast.classList.remove('visible'), 3500);
}

function setConnection(connected, message) {
  elements['connection-dot'].className = `dot ${connected ? 'connected' : 'disconnected'}`;
  elements['connection-label'].textContent = message;
}

const stream = new EventSource('/api/stream');
stream.addEventListener('snapshot', (event) => {
  try {
    events = JSON.parse(event.data).events;
    setConnection(true, 'Live event stream connected');
    render();
  } catch {
    setConnection(false, 'Received an invalid event snapshot');
  }
});
stream.addEventListener('update', (event) => {
  try {
    const incoming = JSON.parse(event.data).events;
    const known = new Set(events.map((item) => item.id));
    events = [...events, ...incoming.filter((item) => !known.has(item.id))].slice(-10000);
    render();
  } catch {
    setConnection(false, 'Received an invalid event update');
  }
});
stream.addEventListener('stream-error', (event) => {
  const error = JSON.parse(event.data);
  showToast(error.message);
});
stream.onopen = () => setConnection(true, 'Live event stream connected');
stream.onerror = () => setConnection(false, 'Reconnecting to event stream');
