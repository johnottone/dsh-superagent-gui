import { randomUUID } from 'node:crypto';
import { now, userError } from './tickets.js';

const MAX_CONCURRENCY = 16;

const isString = (v) => typeof v === 'string';
const isBoolean = (v) => typeof v === 'boolean';
const isAgentId = (v) => v === null || (isString(v) && v.length > 0);
const isWholeNumber = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;

const PROJECT_FIELDS = {
  name: [isString, 'a name'],
  agent: [isAgentId, 'an agent id or null'],
  model: [isString, 'text'],
  autonomy: [(v) => v === 'careful' || v === 'full', '"careful" or "full"'],
  prepareCommand: [isString, 'text'],
  checkCommand: [isString, 'text'],
  acceptMode: [(v) => v === 'observe' || v === 'act', '"observe" or "act"'],
  rules: [isString, 'text'],
  watchComments: [isBoolean, 'true or false'],
  watchCheck: [isBoolean, 'true or false'],
  checkEveryMinutes: [isWholeNumber(1, 7 * 24 * 60), 'a whole number of minutes, at least 1'],
};

const SETTINGS_FIELDS = {
  concurrency: [isWholeNumber(1, MAX_CONCURRENCY), `a whole number from 1 to ${MAX_CONCURRENCY}`],
  defaultAgent: [isAgentId, 'an agent id or null'],
  customCommand: [isString, 'text'],
};

/** Keeps only known fields, so a patch can never change a project's id or path. */
function validated(patch, fields) {
  if (patch === null || typeof patch !== 'object') throw userError(400, 'Send the changes as an object.');
  const known = Object.entries(patch).filter(([key]) => Object.hasOwn(fields, key));
  for (const [key, value] of known) {
    const [isValid, expected] = fields[key];
    if (!isValid(value)) throw userError(400, `"${key}" must be ${expected}.`);
  }
  return Object.fromEntries(known);
}

export const validProjectPatch = (patch) => validated(patch, PROJECT_FIELDS);
export const validSettingsPatch = (patch) => validated(patch, SETTINGS_FIELDS);

/** The live facts about a folder, refreshed over time. The GUI reads them for "Merge into <branch>" and the PR button. */
export function liveInfo(info) {
  return {
    isGit: info.isGit,
    branch: info.branch ?? null,
    dirty: Boolean(info.dirty),
    hasGithubRemote: Boolean(info.hasGithubRemote),
    suggested: info.suggested ?? { prepareCommand: '', checkCommand: '' },
    pathError: null,
  };
}

export function newProject(info) {
  return {
    id: randomUUID(),
    path: info.path,
    name: info.name,
    addedAt: now(),
    agent: null,
    model: '',
    autonomy: 'careful',
    prepareCommand: '',
    checkCommand: '',
    acceptMode: 'observe',
    rules: '',
    watchComments: false,
    watchCheck: false,
    checkEveryMinutes: 15,
    ...liveInfo(info),
  };
}
