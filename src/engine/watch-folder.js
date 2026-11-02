// A private folder for running a watched check, so the person's own folder stays untouched.
// It is recorded on the project (`watchDir`), so a restart can reuse it or remove it.

const SHELL_TIMEOUT_MS = 30 * 60 * 1000;

const pseudoTicket = (project) => ({
  id: `watch-${project.id}`,
  shortName: `watch-${project.id.slice(0, 8)}`,
  title: 'Watch',
});

export function createWatchFolders({ store, workdir, readHead }) {
  const current = (id) => store.get().projects.find((p) => p.id === id);

  function save(id, fields) {
    store.update((s) => ({ ...s, projects: s.projects.map((p) => (p.id === id ? { ...p, ...fields } : p)) }));
  }

  /** Git: fresh while it matches the project's HEAD. A copy has no HEAD, so it re-copies at most once per check interval. */
  async function isFresh(project) {
    const { watchDir } = project;
    if (watchDir.kind !== 'worktree') {
      return Date.now() - Date.parse(project.watchDirAt) < project.checkEveryMinutes * 60_000;
    }
    const head = await readHead(project.path);
    return head === null || head === watchDir.baseSha; // HEAD unreadable: keep what works rather than rebuild each time.
  }

  async function drop(id) {
    const project = current(id);
    if (!project?.watchDir) return;
    await workdir.cleanup(project, project.watchDir);
    save(id, { watchDir: null, watchDirAt: null });
  }

  async function create(project, signal) {
    const { notes: _notes, ...watchDir } = await workdir.prepare(project, pseudoTicket(project), { workRoot: store.paths.workDir });
    save(project.id, { watchDir, watchDirAt: new Date().toISOString() });
    if (!project.prepareCommand) return watchDir;
    const { code, output } = await workdir.runShell(project.prepareCommand, { cwd: watchDir.dir, env: { SUPERAGENT_PROJECT: project.path }, signal, timeoutMs: SHELL_TIMEOUT_MS });
    if (code === 0) return watchDir;
    await drop(project.id);
    throw new Error(`The setup command failed (exit ${code}) in the watch folder: ${output.slice(-500)}`);
  }

  /** Returns a folder ready for the check, or throws. It never falls back to the person's own folder. */
  async function ensure(id, signal) {
    const project = current(id);
    if (project.watchDir && (await isFresh(project))) return project.watchDir;
    await drop(id);
    return create(current(id), signal);
  }

  return { ensure, drop };
}
