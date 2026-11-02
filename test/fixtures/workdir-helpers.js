// Shared helpers for the workdir tests: real git repositories in a throwaway folder.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepare } from '../../src/workdir.js';

export const top = realpathSync(mkdtempSync(join(tmpdir(), 'sa-workdir-')));
export const realGit = execFileSync('which', ['git']).toString().trim();
let counter = 0;

// Runs at import, before any test file's first git call.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.on('exit', () => rmSync(top, { recursive: true, force: true }));

export const fresh = (name = 'd') => {
  counter += 1;
  const dir = join(top, `${name}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
export const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export const commitAll = (cwd, message = 'c') => {
  run(cwd, 'add', '-A');
  run(cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', message);
};
export function makeRepo(files = { 'a.txt': 'one\n' }) {
  const path = fresh('repo');
  run(path, 'init', '-q', '-b', 'main');
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(path, name, '..'), { recursive: true });
    writeFileSync(join(path, name), body);
  }
  commitAll(path, 'init');
  return { id: 'p', path, isGit: true };
}
export function makeFolder(files = { 'a.txt': 'one\n' }) {
  const path = fresh('folder');
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(path, name, '..'), { recursive: true });
    writeFileSync(join(path, name), body);
  }
  return { id: 'p', path, isGit: false };
}
export const ticket = (shortName = 'fix-it') => {
  counter += 1;
  return { id: `t${counter}`, shortName };
};
export const setUp = (project, name) => prepare(project, ticket(name), { workRoot: fresh('work') });

export function fingerprint(root, rel = '') {
  return readdirSync(join(root, rel)).filter((n) => n !== '.git').sort().flatMap((name) => {
    const child = join(rel, name);
    const info = lstatSync(join(root, child));
    if (info.isDirectory()) return fingerprint(root, child);
    const body = info.isSymbolicLink() ? readlinkSync(join(root, child)) : readFileSync(join(root, child));
    return [`${child}:${createHash('sha1').update(body).digest('hex')}`];
  });
}

export function lstatExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

