import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import {
  type FmEditError,
  OPENKNOWLEDGE_DIR,
  type SkillAuthoringWarningCode,
  type SkillFrontmatter,
  skillFilePathSegments,
} from '@inkeep/openknowledge-core';
import { ATOMIC_TEMP_INFIX, atomicTempPath } from '@inkeep/openknowledge-core/server';
import { isSkillBundlePathWithheld } from '../content-filter.ts';
import { isAlreadyExistsError } from '../fs-safety.ts';
/*
 * STOP: every disk write in this module goes through `fs-traced.ts` so it
 * carries an `fs.*` span. A bare `node:fs` call here drops the span.
 */
import {
  tracedLinkSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedRmdirSync,
  tracedRmSync,
  tracedUnlinkSync,
  tracedWriteFileSync,
} from '../fs-traced.ts';
import { resolveSkillPlacementPath } from '../skill-placements-store.ts';
import {
  composeSkillContent,
  patchSkillMd,
  validateName,
  validateSkillMdFrontmatter,
} from './skill-content.ts';

export { composeSkillContent } from './skill-content.ts';

const SKILL_FILE = 'SKILL.md';

type SkillWriteResult =
  | {
      ok: true;
      path: string;
      created: boolean;
      warnings: string[];
      warningCodes: SkillAuthoringWarningCode[];
    }
  | { ok: false; error: { code: string; message: string; cause?: unknown } };

type SkillDeleteResult =
  | { ok: true; path: string; existed: boolean }
  | { ok: false; error: { code: string; message: string; cause?: unknown } };

type SkillMoveResult =
  | { ok: true; fromPath: string; toPath: string; committed: boolean }
  | { ok: false; error: { code: string; message: string } };

interface WriteSkillInput {
  boundary: string;
  skillsRoot: string;
  name: string;
  body: string;
  frontmatter: SkillFrontmatter;
  settledContent?: string;
  createOnly?: boolean;
}

interface DeleteSkillInput {
  skillsRoot: string;
  name: string;
}

interface MoveSkillInput {
  skillsRoot: string;
  fromName: string;
  toName: string;
  relocate: (fromAbs: string, toAbs: string) => Promise<boolean>;
}

function sweepStaleTmpSiblings(targetPath: string): void {
  const dir = dirname(targetPath);
  const prefix = `${basename(targetPath)}${ATOMIC_TEMP_INFIX}`;
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(prefix)) tracedUnlinkSync(join(dir, entry));
    }
  } catch {}
}

export const SKILL_PATH_OUTSIDE_HOME = 'SKILL_PATH_OUTSIDE_HOME';

function placedInsideBoundary(boundary: string, target: string): boolean {
  return [target, dirname(target)].every(
    (path) => resolveSkillPlacementPath(boundary, relative(boundary, path)) !== null,
  );
}

export function skillOutsideBoundary(
  boundary: string,
  skillsRoot: string,
  name: string,
): { code: string; message: string } | null {
  const { filePath } = skillPaths(skillsRoot, name);
  if (placedInsideBoundary(boundary, filePath)) return null;
  return {
    code: SKILL_PATH_OUTSIDE_HOME,
    message: `Skill "${name}" resolves through a symbolic link to a folder outside the brain or home folder, where skills cannot be written.`,
  };
}

export function skillFilesOutsideBoundary(
  boundary: string,
  skillDir: string,
  name: string,
  relPaths: readonly string[],
): { code: string; message: string } | null {
  for (const relPath of relPaths) {
    const target = join(skillDir, ...skillFilePathSegments(relPath));
    if (!placedInsideBoundary(boundary, target)) {
      return {
        code: SKILL_PATH_OUTSIDE_HOME,
        message: `"${relPath}" in skill "${name}" resolves through a symbolic link to a folder outside the brain or home folder, where skills cannot be written.`,
      };
    }
  }
  return null;
}

export function writeSkillManifest(
  filePath: string,
  content: string,
  mode: 'create' | 'replace' | { currentPath: () => string | null },
): boolean {
  const tmpPath = atomicTempPath(filePath);
  let renamed = false;
  try {
    tracedWriteFileSync(tmpPath, content, {
      flag: 'wx',
      mode: statSync(filePath, { throwIfNoEntry: false })?.mode,
    });
    if (mode === 'create') {
      tracedLinkSync(tmpPath, filePath);
      return true;
    }
    if (typeof mode === 'object' && mode.currentPath() !== filePath) return false;
    tracedRenameSync(tmpPath, filePath);
    renamed = true;
    return true;
  } finally {
    if (!renamed) {
      try {
        tracedUnlinkSync(tmpPath);
      } catch {}
    }
  }
}

export function applySkillWrite(input: WriteSkillInput): SkillWriteResult {
  const base = validateBase(input.skillsRoot);
  if (!base.ok) return { ok: false, error: base.error };

  const composed = composeSkillContent({
    name: input.name,
    body: input.body,
    frontmatter: input.frontmatter,
  });
  if (!composed.ok) return { ok: false, error: composed.error };
  const { content, warnings, warningCodes } = composed;
  if (input.settledContent !== undefined) {
    const settled = validateSkillMdFrontmatter(input.settledContent, input.name);
    if (!settled.ok) return { ok: false, error: settled.error };
  }

  const { skillDir, filePath } = skillPaths(input.skillsRoot, input.name);
  const outside = skillOutsideBoundary(input.boundary, input.skillsRoot, input.name);
  if (outside !== null) return { ok: false, error: outside };

  try {
    tracedMkdirSync(skillDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'WRITE_ERROR',
        cause: err,
        message: `Failed to create skill directory at ${relPathOf(input.skillsRoot, skillDir)}: ${(err as Error).message}`,
      },
    };
  }

  const created = !existsSync(filePath);

  if (!input.createOnly) sweepStaleTmpSiblings(filePath);
  try {
    writeSkillManifest(
      filePath,
      input.settledContent ?? content,
      input.createOnly ? 'create' : 'replace',
    );
  } catch (err) {
    if (input.createOnly && isAlreadyExistsError(err))
      return {
        ok: false,
        error: { code: 'SKILL_EXISTS', message: `A skill named "${input.name}" already exists.` },
      };
    return {
      ok: false,
      error: {
        code: 'WRITE_ERROR',
        cause: err,
        message: `Failed to write skill at ${relPathOf(input.skillsRoot, filePath)}: ${(err as Error).message}`,
      },
    };
  }

  return {
    ok: true,
    path: relPathOf(input.skillsRoot, filePath),
    created,
    warnings,
    warningCodes,
  };
}

export type SkillDirNameSyncResult =
  | { ok: true }
  | { ok: false; stage: 'read'; cause: unknown }
  | { ok: false; stage: 'patch'; error: FmEditError }
  | { ok: false; stage: 'write'; cause: unknown };

export function applySkillDirNameSync(input: {
  skillDir: string;
  toName: string;
  skillMd?: string;
}): SkillDirNameSyncResult {
  const filePath = join(input.skillDir, SKILL_FILE);
  let raw: string;
  if (input.skillMd !== undefined) {
    raw = input.skillMd;
  } else {
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch (cause) {
      return { ok: false, stage: 'read', cause };
    }
  }
  const renamed = patchSkillMd(raw, { name: input.toName });
  if (!renamed.ok) return { ok: false, stage: 'patch', error: renamed.error };
  sweepStaleTmpSiblings(filePath);
  const tmpPath = atomicTempPath(filePath);
  try {
    tracedWriteFileSync(tmpPath, renamed.text, 'utf-8');
    tracedRenameSync(tmpPath, filePath);
  } catch (cause) {
    try {
      tracedUnlinkSync(tmpPath);
    } catch {}
    return { ok: false, stage: 'write', cause };
  }
  return { ok: true };
}

const BUNDLE_FILE_MAX_BYTES = 256 * 1024;
const BUNDLE_MAX_FILES = 50;

export interface BundleFileWriteLimits {
  readonly maxFileBytes: number;
  readonly maxFiles: number;
}

interface BundleFileInput {
  boundary: string;
  skillsRoot: string;
  name: string;
  relPath: string;
}

type BundleFileWriteResult =
  | { ok: true; path: string; created: boolean }
  | { ok: false; error: { code: string; message: string; cause?: unknown } };

type BundleFileDeleteResult =
  | { ok: true; path: string; existed: boolean }
  | { ok: false; error: { code: string; message: string; cause?: unknown } };

function resolveBundleFileAbs(
  skillDir: string,
  relPath: string,
): { ok: true; abs: string } | { ok: false; error: { code: string; message: string } } {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\x00')) {
    return { ok: false, error: { code: 'BAD_FILE_PATH', message: 'Invalid skill file path.' } };
  }
  const segments = skillFilePathSegments(relPath);
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    return {
      ok: false,
      error: { code: 'BAD_FILE_PATH', message: `Invalid skill file path: ${relPath}` },
    };
  }
  if (segments.length === 1 && segments[0] === SKILL_FILE) {
    return {
      ok: false,
      error: {
        code: 'BAD_FILE_PATH',
        message: 'SKILL.md is written through the skill write path, not as a bundle file.',
      },
    };
  }
  const abs = join(skillDir, ...segments);
  if (abs !== skillDir && !abs.startsWith(skillDir + sep)) {
    return {
      ok: false,
      error: { code: 'BAD_FILE_PATH', message: `Skill file escapes the skill dir: ${relPath}` },
    };
  }
  return { ok: true, abs };
}

function countBundleFiles(skillDir: string): number {
  let count = 0;
  const walk = (dir: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (isSkillBundlePathWithheld(rel)) continue;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile() && !(dir === skillDir && entry.name === SKILL_FILE)) count++;
    }
  };
  walk(skillDir, '');
  return count;
}

export function applySkillBundleFileWrite(
  input: BundleFileInput & {
    content: string | null;
    bytes?: Uint8Array;
    limits?: BundleFileWriteLimits;
  },
): BundleFileWriteResult {
  const payload: string | Uint8Array = input.bytes ?? input.content ?? '';
  const base = validateBase(input.skillsRoot);
  if (!base.ok) return { ok: false, error: base.error };
  const nameCheck = validateName(input.name);
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error };

  const { skillDir, filePath: skillMd } = skillPaths(input.skillsRoot, input.name);
  if (!existsSync(skillMd)) {
    return {
      ok: false,
      error: {
        code: 'SKILL_NOT_FOUND',
        message: `No skill "${input.name}" — create it (write its SKILL.md) before adding bundle files.`,
      },
    };
  }
  const resolved = resolveBundleFileAbs(skillDir, input.relPath);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { abs } = resolved;
  const outside = skillFilesOutsideBoundary(input.boundary, skillDir, input.name, [input.relPath]);
  if (outside !== null) return { ok: false, error: outside };

  const byteLength =
    typeof payload === 'string' ? Buffer.byteLength(payload, 'utf-8') : payload.length;
  const maxFileBytes = input.limits?.maxFileBytes ?? BUNDLE_FILE_MAX_BYTES;
  const maxFiles = input.limits?.maxFiles ?? BUNDLE_MAX_FILES;
  if (byteLength > maxFileBytes) {
    return {
      ok: false,
      error: {
        code: 'FILE_TOO_LARGE',
        message: `Skill file ${input.relPath} is ${byteLength} bytes — the per-file cap is ${maxFileBytes}.`,
      },
    };
  }

  const created = !existsSync(abs);
  if (created && countBundleFiles(skillDir) >= maxFiles) {
    return {
      ok: false,
      error: {
        code: 'TOO_MANY_FILES',
        message: `Skill "${input.name}" already holds ${maxFiles} bundle files (the cap) — delete one before adding another.`,
      },
    };
  }

  try {
    tracedMkdirSync(join(abs, '..'), { recursive: true });
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'WRITE_ERROR',
        cause: err,
        message: `Failed to create directory for ${input.relPath}: ${(err as Error).message}`,
      },
    };
  }
  sweepStaleTmpSiblings(abs);
  const tmpPath = atomicTempPath(abs);
  try {
    if (typeof payload === 'string') tracedWriteFileSync(tmpPath, payload, 'utf-8');
    else tracedWriteFileSync(tmpPath, payload);
    tracedRenameSync(tmpPath, abs);
  } catch (err) {
    try {
      tracedUnlinkSync(tmpPath);
    } catch {}
    return {
      ok: false,
      error: {
        code: 'WRITE_ERROR',
        cause: err,
        message: `Failed to write skill file ${input.relPath}: ${(err as Error).message}`,
      },
    };
  }
  return {
    ok: true,
    path: relPathOf(input.skillsRoot, abs),
    created,
  };
}

export type BundleFileRenameResult =
  | { ok: true }
  | { ok: false; error: { code: string; message: string } };

export function applySkillBundleFileRename(
  input: BundleFileInput & { toRelPath: string },
): BundleFileRenameResult {
  const base = validateBase(input.skillsRoot);
  if (!base.ok) return { ok: false, error: base.error };
  const nameCheck = validateName(input.name);
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error };

  const { skillDir } = skillPaths(input.skillsRoot, input.name);
  const from = resolveBundleFileAbs(skillDir, input.relPath);
  if (!from.ok) return { ok: false, error: from.error };
  const to = resolveBundleFileAbs(skillDir, input.toRelPath);
  if (!to.ok) return { ok: false, error: to.error };
  const outside = skillFilesOutsideBoundary(input.boundary, skillDir, input.name, [
    input.relPath,
    input.toRelPath,
  ]);
  if (outside !== null) return { ok: false, error: outside };

  if (!existsSync(from.abs)) {
    return {
      ok: false,
      error: { code: 'FILE_NOT_FOUND', message: `No bundle file at ${input.relPath}.` },
    };
  }
  if (existsSync(to.abs)) {
    return {
      ok: false,
      error: {
        code: 'DEST_EXISTS',
        message: `A bundle file already exists at ${input.toRelPath} — renames never overwrite.`,
      },
    };
  }
  try {
    tracedMkdirSync(join(to.abs, '..'), { recursive: true });
    tracedRenameSync(from.abs, to.abs);
  } catch (err) {
    return {
      ok: false,
      error: {
        code: 'RENAME_FAILED',
        message: `Failed to rename ${input.relPath} -> ${input.toRelPath}: ${(err as Error).message}`,
      },
    };
  }
  const parent = join(from.abs, '..');
  if (parent !== skillDir && isEmpty(parent)) {
    try {
      tracedRmdirSync(parent);
    } catch {}
  }
  return { ok: true };
}

export function applySkillBundleFileDelete(
  input: BundleFileInput & { assertTarget?: (filePath: string | undefined) => void },
): BundleFileDeleteResult {
  const base = validateBase(input.skillsRoot);
  if (!base.ok) return { ok: false, error: base.error };
  const nameCheck = validateName(input.name);
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error };

  const { skillDir } = skillPaths(input.skillsRoot, input.name);
  const resolved = resolveBundleFileAbs(skillDir, input.relPath);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { abs } = resolved;
  const outside = skillFilesOutsideBoundary(input.boundary, skillDir, input.name, [input.relPath]);
  if (outside !== null) return { ok: false, error: outside };

  const existed = existsSync(abs);
  input.assertTarget?.(existed ? abs : undefined);
  if (existed) {
    try {
      if (statSync(abs).isDirectory()) tracedRmSync(abs, { recursive: true, force: true });
      else tracedUnlinkSync(abs);
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'UNLINK_FAILED',
          cause: err,
          message: `Failed to delete skill file ${input.relPath}: ${(err as Error).message}`,
        },
      };
    }
    const parent = join(abs, '..');
    if (parent !== skillDir && isEmpty(parent)) {
      try {
        tracedRmdirSync(parent);
      } catch {}
    }
  }
  return { ok: true, path: relPathOf(input.skillsRoot, abs), existed };
}

export function applySkillDelete(input: DeleteSkillInput): SkillDeleteResult {
  const base = validateBase(input.skillsRoot);
  if (!base.ok) return { ok: false, error: base.error };
  const nameCheck = validateName(input.name);
  if (!nameCheck.ok) return { ok: false, error: nameCheck.error };

  const { skillsRoot } = base;
  const { skillDir } = skillPaths(input.skillsRoot, input.name);

  const existed = existsSync(skillDir);
  if (existed) {
    try {
      tracedRmSync(skillDir, { recursive: true, force: true });
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'UNLINK_FAILED',
          cause: err,
          message: `Failed to delete skill at ${relPathOf(input.skillsRoot, skillDir)}: ${(err as Error).message}`,
        },
      };
    }
  }
  cleanEmptyDirs(skillsRoot);

  return { ok: true, path: relPathOf(input.skillsRoot, skillDir), existed };
}

export async function applySkillMove(input: MoveSkillInput): Promise<SkillMoveResult> {
  const base = validateBase(input.skillsRoot);
  if (!base.ok) return { ok: false, error: base.error };
  const fromCheck = validateName(input.fromName);
  if (!fromCheck.ok) return { ok: false, error: fromCheck.error };
  const toCheck = validateName(input.toName);
  if (!toCheck.ok) return { ok: false, error: toCheck.error };

  const from = skillPaths(input.skillsRoot, input.fromName);
  const to = skillPaths(input.skillsRoot, input.toName);

  if (from.skillDir === to.skillDir) {
    return {
      ok: false,
      error: { code: 'NOOP', message: 'Source and destination are the same skill.' },
    };
  }
  if (!existsSync(from.skillDir)) {
    return {
      ok: false,
      error: {
        code: 'SKILL_NOT_FOUND',
        message: `No skill at ${relPathOf(input.skillsRoot, from.skillDir)}.`,
      },
    };
  }
  if (existsSync(to.skillDir)) {
    return {
      ok: false,
      error: {
        code: 'SKILL_EXISTS',
        message: `A skill already exists at ${relPathOf(input.skillsRoot, to.skillDir)}.`,
      },
    };
  }

  let committed: boolean;
  try {
    committed = await input.relocate(from.skillDir, to.skillDir);
  } catch (err) {
    return {
      ok: false,
      error: { code: 'MOVE_FAILED', message: `Failed to move skill: ${(err as Error).message}` },
    };
  }

  return {
    ok: true,
    fromPath: relPathOf(input.skillsRoot, from.skillDir),
    toPath: relPathOf(input.skillsRoot, to.skillDir),
    committed,
  };
}

function validateBase(
  skillsRoot: string,
): { ok: true; skillsRoot: string } | { ok: false; error: { code: string; message: string } } {
  if (!isAbsolute(skillsRoot)) {
    return {
      ok: false,
      error: { code: 'BAD_SKILLS_ROOT', message: 'skillsRoot must be absolute' },
    };
  }
  return { ok: true, skillsRoot };
}

function skillPaths(skillsRoot: string, name: string): { skillDir: string; filePath: string } {
  const skillDir = join(skillsRoot, name);
  const filePath = join(skillDir, SKILL_FILE);
  return { skillDir, filePath };
}

function cleanEmptyDirs(skillsRoot: string): void {
  if (existsSync(skillsRoot) && isEmpty(skillsRoot)) {
    try {
      tracedRmdirSync(skillsRoot);
    } catch {}
  }
  const okDir = normalize(join(skillsRoot, '..'));
  if (okDir.endsWith(`${sep}${OPENKNOWLEDGE_DIR}`) && existsSync(okDir) && isEmpty(okDir)) {
    try {
      tracedRmdirSync(okDir);
    } catch {}
  }
}

function relPathOf(base: string, abs: string): string {
  const rel = abs.startsWith(base + sep) ? abs.slice(base.length + 1) : abs;
  return normalize(rel).split(sep).join('/');
}

function isEmpty(absDir: string): boolean {
  try {
    return readdirSync(absDir).length === 0;
  } catch {
    return false;
  }
}
