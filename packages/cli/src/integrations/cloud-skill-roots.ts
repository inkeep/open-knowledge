import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  ALL_EDITOR_IDS,
  CLOUD_SKILL_ROOTS,
  CLOUD_USER_SKILL_HOST_DIR,
  cloudSkillCopyOwners,
  type DesktopProduct,
  type EditorId,
  isCloudWrittenSkillMd,
  type SkillRootScope,
  skillRootsReadBy,
} from '@inkeep/openknowledge-core';
import { getLogger } from '@inkeep/openknowledge-server/cli-support';
import { resolvePiAgentDirPath } from '../commands/editors.ts';
import { assertAncestorsContainedIn, BrainPathSafetyError } from './write-brain-skill.ts';

type Env = Readonly<Record<string, string | undefined>>;

export interface CloudSkillRootOptions {
  readonly env?: Env;
}

export type CloudSkillFolderState = 'absent' | 'cloud' | 'foreign' | 'unreadable';

const CLOUD_SKILL_MD_MAX_BYTES = 64 * 1024;

export function readRegularSkillMd(path: string): string | null {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > CLOUD_SKILL_MD_MAX_BYTES) return null;
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > CLOUD_SKILL_MD_MAX_BYTES) return null;
    const bytes = Buffer.alloc(CLOUD_SKILL_MD_MAX_BYTES + 1);
    const count = readSync(descriptor, bytes, 0, bytes.length, 0);
    return count > CLOUD_SKILL_MD_MAX_BYTES ? null : bytes.subarray(0, count).toString('utf8');
  } finally {
    closeSync(descriptor);
  }
}

export function cloudSkillFolderState(dir: string): CloudSkillFolderState {
  const file = join(dir, 'SKILL.md');
  try {
    const text = readRegularSkillMd(file);
    return text !== null &&
      isCloudWrittenSkillMd(text, (normalized) =>
        createHash('sha256').update(normalized).digest('hex'),
      )
      ? 'cloud'
      : 'foreign';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'absent';
    getLogger('cloud-skill-roots').warn(
      {
        path: file,
        code: code ?? 'unknown',
        err,
      },
      'skill folder ownership could not be read',
    );
    return 'unreadable';
  }
}

const XDG_CONFIG_ROOT = '.config/';

function xdgConfigHome(scope: SkillRootScope, root: string, env: Env): string | null {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return scope === 'user' && xdg && isAbsolute(xdg) && root.startsWith(XDG_CONFIG_ROOT)
    ? xdg
    : null;
}

export function cloudSkillRootDir(
  scope: SkillRootScope,
  base: string,
  root: string,
  env: Env = process.env,
): string {
  if (
    scope === 'user' &&
    env.PI_CODING_AGENT_DIR !== undefined &&
    (root === '.pi' || root.startsWith('.pi/agent'))
  ) {
    return join(
      resolvePiAgentDirPath({ home: base, env }),
      root === '.pi' ? '' : root.slice('.pi/agent'.length),
    );
  }
  const xdg = xdgConfigHome(scope, root, env);
  return xdg === null
    ? join(base, ...root.split('/'))
    : join(xdg, ...root.slice(XDG_CONFIG_ROOT.length).split('/'));
}

export function cloudUserSkillRootBase(home: string, root: string, env: Env = process.env): string {
  if (env.PI_CODING_AGENT_DIR !== undefined && (root === '.pi' || root.startsWith('.pi/agent')))
    return resolvePiAgentDirPath({ home, env });
  return xdgConfigHome('user', root, env) ?? home;
}

export function assertSkillTargetContained(path: string, base: string): void {
  assertAncestorsContainedIn(
    path,
    base,
    (cursor, cursorRealpath, realBase) =>
      `Left ${path} alone: ${cursor} resolves to ${cursorRealpath}, outside ${realBase}, ` +
      'so a symbolic link leads out of the folder OpenKnowledge manages skills in.',
  );
}

export type SkillRootBases = readonly [string, ...string[]];

export function assertSkillTargetContainedInAny(path: string, bases: SkillRootBases): void {
  let refusal: BrainPathSafetyError | undefined;
  for (const base of bases) {
    try {
      assertSkillTargetContained(path, base);
      return;
    } catch (error) {
      if (!(error instanceof BrainPathSafetyError)) throw error;
      refusal = error;
    }
  }
  throw refusal;
}

export function cloudUserSkillBase(editor: EditorId, home: string, env: Env = process.env): string {
  const root = CLOUD_SKILL_ROOTS.user[editor];
  return root === null ? home : cloudUserSkillRootBase(home, root, env);
}

export function cloudSkillDirAtRoot(
  scope: SkillRootScope,
  base: string,
  root: string,
  skillName: string,
  env?: Env,
): string {
  return join(cloudSkillRootDir(scope, base, root, env), skillName);
}

export function cloudSkillDir(
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
  skillName: string,
  env?: Env,
): string | null {
  const root = CLOUD_SKILL_ROOTS[scope][editor];
  return root === null ? null : cloudSkillDirAtRoot(scope, base, root, skillName, env);
}

export function userDiscoverySkillDirs(
  home: string,
  env: Env,
  product: DesktopProduct,
): ReadonlyMap<string, SkillRootBases> {
  const dirs = new Map<string, [string, ...string[]]>();
  for (const editor of ALL_EDITOR_IDS)
    for (const root of skillRootsReadBy(editor, 'user')) {
      const dir = cloudSkillDirAtRoot('user', home, root, product.discoverySkillDirName, env);
      const base = cloudUserSkillRootBase(home, root, env);
      const bases = dirs.get(dir);
      if (bases === undefined) dirs.set(dir, [base]);
      else if (!bases.includes(base)) bases.push(base);
    }
  return dirs;
}

export interface CloudSkillCopy {
  readonly root: string;
  readonly dir: string;
  readonly own: boolean;
}

export function findCloudSkillCopy(
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
  skillName: string,
  options: CloudSkillRootOptions = {},
): CloudSkillCopy | null {
  const own = CLOUD_SKILL_ROOTS[scope][editor];
  if (own === null) return null;
  for (const root of [own, ...skillRootsReadBy(editor, scope).filter((read) => read !== own)]) {
    const dir = cloudSkillDirAtRoot(scope, base, root, skillName, options.env);
    if (cloudSkillFolderState(dir) === 'cloud') return { root, dir, own: root === own };
  }
  return null;
}

export function cloudSkillCopyRoots(
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
  skillName: string,
  options: CloudSkillRootOptions = {},
): string[] {
  return skillRootsReadBy(editor, scope).filter(
    (root) =>
      cloudSkillFolderState(cloudSkillDirAtRoot(scope, base, root, skillName, options.env)) ===
      'cloud',
  );
}

export function cloudSkillCopyPeers(
  scope: SkillRootScope,
  editor: EditorId,
  base: string,
  skillName: string,
  options: CloudSkillRootOptions = {},
): EditorId[] {
  if (scope === 'user') {
    const selected = findCloudSkillCopy(scope, editor, base, skillName, options);
    if (selected === null) return [];
    return ALL_EDITOR_IDS.filter(
      (peer) =>
        peer !== editor &&
        findCloudSkillCopy(scope, peer, base, skillName, options)?.dir === selected.dir,
    );
  }
  const copyRoots = cloudSkillCopyRoots(scope, editor, base, skillName, options);
  return cloudSkillCopyOwners(editor, scope, copyRoots);
}

export function isCloudUserSkillHostPresent(
  editor: EditorId,
  home: string,
  options: CloudSkillRootOptions = {},
): boolean {
  const hostDir = CLOUD_USER_SKILL_HOST_DIR[editor];
  return hostDir !== null && existsSync(cloudSkillRootDir('user', home, hostDir, options.env));
}
