import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleasedAppMajor } from '../.github/scripts/resolve-cloud-app-version.mjs';
import { isReleaseChangeset, loadChangesets } from './changeset-versions.mjs';
import { preMovePath } from './pre-move-path.mjs';

const OK_ROOT = fileURLToPath(new URL('..', import.meta.url));

export class AppMajorReadError extends Error {}

export const V1_BETA_LAUNCH_WINDOW = true;

export function isV1BetaLaunchWindow(releasedMajor, launchWindow = V1_BETA_LAUNCH_WINDOW) {
  return launchWindow && releasedMajor === 1;
}

function describeRun(run) {
  if (run.error) return `could not start: ${run.error.message}`;
  const outcome = run.signal ? `was stopped by ${run.signal}` : `exited ${run.status}`;
  const stderr = run.stderr?.trim();
  return stderr ? `${outcome}: ${stderr}` : outcome;
}

export function breakingBump(releasedMajor) {
  return releasedMajor === 0 ? 'minor' : 'major';
}

export function isBreakingBump(type, releasedMajor) {
  return type === 'major' || type === breakingBump(releasedMajor);
}

export function appMajors(releasedMajor, addedChangesets) {
  const declares = (matches) =>
    addedChangesets.some(({ releases }) => releases.some(({ type }) => matches(type)));
  return {
    baseMajor: releasedMajor,
    headMajor: declares((type) => type === 'major') ? releasedMajor + 1 : releasedMajor,
    declaresBreak: declares((type) => isBreakingBump(type, releasedMajor)),
  };
}

function gitAt(root, env, args) {
  return spawnSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function changesetsAt(base, root, env, pathspec) {
  const listed = gitAt(root, env, ['ls-tree', '--name-only', base, '--', pathspec]);
  if (listed.status !== 0)
    throw new AppMajorReadError(
      `Could not list .changeset at ${base}: git ls-tree ${describeRun(listed)}`,
    );
  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => basename(line));
}

function preMoveChangesetsAt(base, root, env) {
  const prefix = gitAt(root, env, ['rev-parse', '--show-prefix']);
  if (prefix.status !== 0)
    throw new AppMajorReadError(
      `Could not locate ${root} in its repository: git rev-parse ${describeRun(prefix)}`,
    );
  const earlier = preMovePath(`${prefix.stdout.trim()}.changeset`);
  return earlier === null ? [] : changesetsAt(base, root, env, `:/${earlier}/`);
}

export function addedChangesets(base, { root = OK_ROOT, env = process.env } = {}) {
  const current = changesetsAt(base, root, env, '.changeset/');
  const atBase = new Set(current.length > 0 ? current : preMoveChangesetsAt(base, root, env));
  const { parse } = loadChangesets(OK_ROOT);
  return readdirSync(join(root, '.changeset'))
    .filter((file) => isReleaseChangeset(file) && !atBase.has(file))
    .map((file) => {
      try {
        return parse(readFileSync(join(root, '.changeset', file), 'utf8'));
      } catch (failure) {
        throw new AppMajorReadError(
          `Changesets cannot read .changeset/${file}: ${failure.message.split('\n')[0]}`,
        );
      }
    });
}

export function appMajorsAt(base, log, root = OK_ROOT) {
  let released;
  try {
    released = readReleasedAppMajor();
  } catch (failure) {
    throw new AppMajorReadError(failure.message);
  }
  const majors = appMajors(released.major, addedChangesets(base, { root }));
  log(
    `The newest stable release is ${released.tag}, app major ${majors.baseMajor}; this change is app major ${majors.headMajor}${majors.declaresBreak ? ` and adds a \`${breakingBump(majors.baseMajor)}\` changeset, which declares a break` : ''}.`,
  );
  return { ...majors, launchWindow: V1_BETA_LAUNCH_WINDOW };
}

export function undeclaredBreakAdvice(baseMajor) {
  const bump = breakingBump(baseMajor);
  return `If the break is intended, add a \`${bump}\` changeset to this change, not a \`.private.md\` one: ${baseMajor === 0 ? 'before 1.0' : 'from 1.0'} a break to a public contract is \`${bump}\`, which can make OpenKnowledge Cloud refuse every older app until it updates (.changeset/README.md).`;
}
