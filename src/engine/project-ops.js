import { liveInfo, newProject, validProjectPatch, validSettingsPatch } from './projects.js';
import { userError } from './tickets.js';

/** Projects and settings. Nothing here waits on probing agent CLIs: that happens in the background. */
export function createProjectOps({ store, workdir, notify, agentList, pump, watch }) {
  const findProject = (id) => store.get().projects.find((p) => p.id === id);

  function requireProject(id) {
    const project = findProject(id);
    if (!project) throw userError(404, 'That project no longer exists. Pick another one.');
    return project;
  }

  /** Refreshes branch and remote, which change outside this app. A folder that disappeared is noted on the project. */
  async function refreshProject(project) {
    let live;
    try {
      live = liveInfo(await workdir.inspectProject(project.path));
    } catch (err) {
      live = { pathError: err.message };
    }
    if (Object.entries(live).every(([k, v]) => JSON.stringify(project[k]) === JSON.stringify(v))) return;
    store.update((s) => ({ ...s, projects: s.projects.map((p) => (p.id === project.id ? { ...p, ...live } : p)) }));
    notify();
  }

  async function refreshById(id) {
    const project = findProject(id);
    if (project) await refreshProject(project);
  }

  async function refreshAll() {
    await agentList.refresh();
    await Promise.all(store.get().projects.map(refreshProject));
  }

  async function addProject(path) {
    if (typeof path !== 'string' || !path.trim()) throw userError(400, 'Please choose a folder.');
    const info = await workdir.inspectProject(path);
    const existing = store.get().projects.find((p) => p.path === info.path);
    if (existing) return existing;
    const project = newProject(info);
    store.update((s) => ({ ...s, projects: [...s.projects, project] }));
    notify();
    return project;
  }

  function updateProject(id, patch) {
    const before = requireProject(id);
    const changes = validProjectPatch(patch);
    store.update((s) => ({ ...s, projects: s.projects.map((p) => (p.id === id ? { ...p, ...changes } : p)) }));
    notify();
    if (before.watchCheck && changes.watchCheck === false) {
      watch()?.dropWatch?.(id).catch((err) => console.error(`Could not remove the watch folder of ${before.name}:`, err));
    }
    return findProject(id);
  }

  async function removeProject(id) {
    const project = requireProject(id);
    const own = store.get().tickets.filter((t) => t.projectId === id);
    const open = own.filter((t) => t.status === 'open' || t.run);
    if (open.length) throw userError(409, `This project has ${open.length} open request(s). Merge or discard them first.`);
    await watch()?.dropWatch?.(id);
    await Promise.all(own.filter((t) => t.workdir).map((t) => workdir.cleanup(project, t.workdir)));
    store.update((s) => ({
      ...s,
      projects: s.projects.filter((p) => p.id !== id),
      tickets: s.tickets.filter((t) => t.projectId !== id),
      suggestions: s.suggestions.filter((x) => x.projectId !== id),
    }));
    notify();
  }

  /** Returns at once. A new custom command shows in the agent list at the first change event; real CLIs catch up later. */
  async function updateSettings(patch) {
    const changes = validSettingsPatch(patch);
    store.update((s) => ({ ...s, settings: { ...s.settings, ...changes } }));
    if ('customCommand' in changes) agentList.applyCustomCommand();
    notify();
    pump();
    agentList.refresh().catch((err) => console.error('Could not detect agent CLIs:', err));
    return store.get().settings;
  }

  return { findProject, requireProject, refreshById, refreshAll, addProject, updateProject, removeProject, updateSettings };
}
