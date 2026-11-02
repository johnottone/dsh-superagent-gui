// The one way the host runs git against a project or a worktree. A repo's own config is untrusted:
// adding a folder must not run anything from it. Everything here goes through GIT_CONFIG_COUNT, not
// `-c`, for two reasons: a filter named "a=b" cannot be expressed with `-c`, and the settings also
// reach child processes, including every git command that `gh` runs.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

const GIT_BUFFER = 256 * 1024 * 1024;

const ALWAYS = [
  ['core.hooksPath', '/dev/null'],
  ['core.fsmonitor', ''],
  ['core.pager', 'cat'],
  ['diff.external', ''],
  ['core.attributesFile', '/dev/null'],
  ['protocol.ext.allow', 'never'],
];

// Local settings that name a program to run, with the value that makes each harmless.
// A value configured globally is put back after this, so a trusted git-lfs or ssh setup keeps working.
// Ceiling: config cannot be unset, and an empty filter process also switches off clean and smudge. So a
// local process on a global filter with only clean and smudge means no filter, never the local program.
const NEUTRAL = [
  [/^filter\..+\.(clean|smudge|process)$/, ''],
  [/^filter\..+\.required$/, 'false'],
  [/^diff\..+\.(textconv|command)$/, ''],
  [/^merge\..+\.driver$/, 'false'], // A driver that fails is a conflict, which is the safe result.
  [/^core\.sshcommand$/, 'ssh'], // An empty value would break ssh, not restore it.
  [/^core\.askpass$/, ''],
  [/^core\.gitproxy$/, 'none'],
  [/^core\.alternaterefscommand$/, ''],
  [/^credential\.(.+\.)?helper$/, ''], // Empty clears the list, so global helpers can follow.
  [/^gpg\.(openpgp\.)?program$/, 'gpg'],
  [/^gpg\.x509\.program$/, 'gpgsm'],
  [/^gpg\.ssh\.program$/, 'ssh-keygen'],
  [/^gpg\.ssh\.defaultkeycommand$/, ''],
  [/^commit\.gpgsign$/, 'false'],
];

// remote.<name>.receivepack is first-value-wins, so config cannot override it. Pass this to every push.
export const SAFE_PUSH = ['push', '--receive-pack=git-receive-pack'];

function baseEnv(extra) {
  const { GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_PREFIX, GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT, ...rest } = process.env;
  return { ...rest, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', ...extra };
}

function exec(cwd, args, env, { input, timeoutMs } = {}) {
  return new Promise((done, fail) => {
    const options = { cwd, env, maxBuffer: GIT_BUFFER, timeout: timeoutMs, killSignal: 'SIGKILL' };
    const child = execFile('git', args, options, (err, stdout, stderr) => {
      if (!err) return done(stdout);
      if (err.code === 'ENOENT' && existsSync(cwd)) return fail(new Error('Git is not installed or is not on your PATH. Install git, then try again.'));
      fail(Object.assign(new Error(stderr.trim() || err.message), { exitCode: err.code }));
    });
    child.stdin?.on('error', (err) => console.error(`git stdin: ${err.message}`));
    child.stdin?.end(input);
  });
}

// `--show-scope -z` prints "scope NUL key LF value NUL", with includes already followed.
function parseConfig(text) {
  const parts = text.split('\0');
  return parts.flatMap((part, i) => {
    if (i % 2 === 0 || !part) return [];
    const newline = part.indexOf('\n');
    const [key, value] = newline < 0 ? [part, ''] : [part.slice(0, newline), part.slice(newline + 1)];
    return [{ scope: parts[i - 1], key, value }];
  });
}

function overridesFor(entries) {
  const trusted = entries.filter((e) => e.scope === 'global' || e.scope === 'system');
  const local = entries.filter((e) => e.scope === 'local' || e.scope === 'worktree');
  const hostileKeys = [...new Set(local.map((e) => e.key))];
  const fromUpdates = local
    .filter((e) => /^submodule\..+\.update$/.test(e.key) && e.value.startsWith('!'))
    .map((e) => [e.key, 'checkout']);
  const fromRules = hostileKeys.flatMap((key) => {
    const rule = NEUTRAL.find(([pattern]) => pattern.test(key));
    if (!rule) return [];
    return [[key, rule[1]], ...trusted.filter((e) => e.key === key).map((e) => [key, e.value])];
  });
  return [...fromRules, ...fromUpdates];
}

function configEnv(pairs) {
  const numbered = pairs.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]);
  return { GIT_CONFIG_COUNT: String(pairs.length), ...Object.fromEntries(numbered) };
}

// Read fresh on every call, because the config of a work folder can change while an agent runs.
export async function hardenedEnv(cwd, extra) {
  const listing = await exec(cwd, ['config', '--list', '--show-scope', '-z'], baseEnv());
  return baseEnv({ ...configEnv([...ALWAYS, ...overridesFor(parseConfig(listing))]), ...extra });
}

const DIFF_COMMANDS = new Set(['diff', 'diff-tree', 'show']);

export const withDiffSafety = (args) => (DIFF_COMMANDS.has(args[0]) ? [args[0], '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args);

export async function git(cwd, args, { env, input, timeoutMs } = {}) {
  return exec(cwd, withDiffSafety(args), await hardenedEnv(cwd, env), { input, timeoutMs });
}

// For questions where a non-zero exit is a normal answer.
export const tryGit = (cwd, args, options) => git(cwd, args, options).catch(() => null);
export const nulList = (text) => text.split('\0').filter(Boolean);

// Submodules whose content changed, or whose recorded commit moved since base. Those changes live in
// the submodule's own repository, so a merge of this one cannot carry them.
export async function submoduleChanges(dir, base, env) {
  const status = await git(dir, ['status', '--porcelain=v2', '-z', '--no-renames', '--ignore-submodules=none'], { env });
  const dirty = nulList(status).flatMap((row) => {
    const fields = row.split(' ');
    return fields[0] === '1' && fields[2].startsWith('S') && fields[2] !== 'S...' ? [fields.slice(8).join(' ')] : [];
  });
  const raw = nulList(await git(dir, ['diff', '--cached', '--raw', '-z', '--no-renames', base], { env }));
  const moved = raw.flatMap((part, i) => (i % 2 === 0 && /^:(160000 |\d+ 160000 )/.test(part) ? [raw[i + 1]] : []));
  return [...new Set([...dirty, ...moved])].sort();
}
