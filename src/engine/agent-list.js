const CUSTOM = { id: 'custom', label: 'Custom command', version: null, canResume: false, canAssess: false, canCareful: false };

/**
 * The detected agent CLIs. Probing real CLIs takes seconds, so callers use the known list as soon as there is one;
 * only the very first use waits. The list refreshes in the background.
 */
export function createAgentList({ agents, store, notify }) {
  let list = [];

  const customCommand = () => store.get().settings.customCommand;

  async function refresh() {
    const asked = customCommand();
    try {
      const found = await agents.detectAgents({ customCommand: asked });
      if (asked !== customCommand()) return list; // Settings moved on while probing: a newer answer is coming.
      const changed = JSON.stringify(found) !== JSON.stringify(list);
      list = found;
      if (changed) notify();
    } catch (err) {
      console.error('Could not detect agent CLIs:', err);
    }
    return list;
  }

  const known = async () => (list.length ? list : refresh());

  /** A custom command needs no probing, so its row is right at once, before the background refresh ends. */
  function applyCustomCommand() {
    const installed = Boolean(customCommand().trim());
    const others = list.filter((a) => a.id !== 'custom');
    const existing = list.find((a) => a.id === 'custom') ?? CUSTOM;
    list = [...others, { ...existing, installed }];
  }

  async function info(id) {
    return (await known()).find((a) => a.id === id) ?? null;
  }

  async function choose(project, requested) {
    const current = await known();
    const id = requested || project.agent || store.get().settings.defaultAgent;
    if (id) return current.some((a) => a.id === id && a.installed) ? id : null;
    return current.find((a) => a.installed)?.id ?? null;
  }

  return { current: () => list, refresh, applyCustomCommand, info, choose };
}
