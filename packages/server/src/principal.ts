import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, openSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  carryLocalPrincipalId,
  mintLocalPrincipalId,
  type Principal,
} from '@inkeep/openknowledge-core';
import {
  principalCreatedAtOf,
  type StoredPrincipalIdentitySchema,
} from '@inkeep/openknowledge-core/brain-discovery';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { atomicWriteFile } from '@inkeep/openknowledge-core/server';
import type { z } from 'zod';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { getLocalDir } from './config/paths.ts';
import { checkSymlinkLeaf } from './fs-safety.ts';
import { tracedAtomicFs, tracedMkdir, tracedRm, tracedWriteFile } from './fs-traced.ts';
import { sanitizeGitIdentity } from './git-identity-sanitize.ts';
import { gitExecutable } from './git-preflight.ts';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger } from './logger.ts';

export type LocalPrincipal = {
  [K in keyof Principal as K extends 'capabilities' ? never : K]: Principal[K];
};

const PRINCIPAL_FILE = 'principal.json';
const GIT_TIMEOUT_MS = 3000;

const execFileAsync = promisify(execFile);

export class LocalPrincipalUnreadableError extends Error {
  readonly path: string;
  readonly code: string | undefined;

  constructor(path: string, cause: unknown) {
    const code = errnoCode(cause);
    const recovery =
      code === 'EACCES' || code === 'EPERM'
        ? 'Check the file and parent-directory permissions for the account running OpenKnowledge, then retry.'
        : 'Check the filesystem or mount and restore read access to this path, then retry.';
    super(
      code === 'EISDIR'
        ? `This brain's local identity path is a directory, not a file (${path}). OpenKnowledge left it untouched. Moving it aside lets OpenKnowledge create a new local identity at this path: edits and comments made after that are attributed to that new identity.`
        : code === 'ELOOP'
          ? `This brain's local identity path is a symbolic link, or a link on the way to it loops (${path}). OpenKnowledge read nothing through it and left it in place. If the link is yours and points at your identity file, replacing the link with a copy of that file keeps that identity. Moving the link aside instead lets OpenKnowledge create a new local identity at this path: edits and comments made after that are attributed to that new identity.`
          : code === 'ENOTDIR'
            ? `A step on the way to this brain's local identity path is a file, not a directory (${path}). OpenKnowledge left everything untouched. Check that path and the folders above it, up to the brain's folder, for a file where a folder belongs. Moving that file aside lets OpenKnowledge create the missing folders and a new local identity at this path: edits and comments made after that are attributed to that new identity.`
            : `This brain's local identity file could not be read${code ? ` [${code}]` : ''} (${path}). OpenKnowledge left it untouched rather than replace it with a new identity. ${recovery} Moving the file aside instead gives this computer a new local identity: edits and comments made after that are attributed to the new identity, not the one in this file.`,
      { cause },
    );
    this.name = 'LocalPrincipalUnreadableError';
    this.path = path;
    this.code = code;
  }
}

export type LocalPrincipalNotReplacedStage = 'copy-failed' | 'partial-copy-left' | 'replace-failed';

export class LocalPrincipalNotReplacedError extends Error {
  readonly path: string;
  readonly copyPath: string;
  readonly keptPath: string | null;
  readonly stage: LocalPrincipalNotReplacedStage;
  readonly code: string | undefined;

  constructor(
    path: string,
    copyPath: string,
    stage: LocalPrincipalNotReplacedStage,
    cause: unknown,
  ) {
    const code = errnoCode(cause);
    const errno = code ? ` [${code}]` : '';
    const retry = `Free disk space or restore write access to ${dirname(path)}, then retry.`;
    super(
      stage === 'replace-failed'
        ? `This brain's local identity file holds no identity OpenKnowledge can use (${path}). OpenKnowledge kept an exact copy of it at ${copyPath}, but could not write a new identity${errno}, so the identity file is unchanged. ${retry}`
        : `This brain's local identity file holds no identity OpenKnowledge can use (${path}), and a copy of its bytes could not be written to ${copyPath}${errno}. OpenKnowledge left the file untouched rather than replace it without a copy.${stage === 'partial-copy-left' ? ` An incomplete copy may remain at ${copyPath}; it is not the whole file.` : ''} ${retry} Moving the file aside instead gives this computer a new local identity: edits and comments made after that are attributed to the new identity.`,
      { cause },
    );
    this.name = 'LocalPrincipalNotReplacedError';
    this.path = path;
    this.copyPath = copyPath;
    this.keptPath = stage === 'replace-failed' ? copyPath : null;
    this.stage = stage;
    this.code = code;
  }
}

function refuseSymlinkLeaf(principalPath: string): void {
  if (checkSymlinkLeaf(principalPath).kind === 'symlink') {
    throw new LocalPrincipalUnreadableError(
      principalPath,
      Object.assign(new Error('a symbolic link occupies the local identity path'), {
        code: 'ELOOP',
      }),
    );
  }
}

function readStoredIdentity(principalPath: string): Buffer | null {
  refuseSymlinkLeaf(principalPath);
  let fd: number;
  try {
    fd = openSync(principalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw new LocalPrincipalUnreadableError(principalPath, error);
  }
  try {
    refuseSymlinkLeaf(principalPath);
    return readFileSync(fd);
  } catch (error) {
    if (error instanceof LocalPrincipalUnreadableError) throw error;
    throw new LocalPrincipalUnreadableError(principalPath, error);
  } finally {
    closeSync(fd);
  }
}

function parseStoredPrincipal(
  text: string,
): Record<string, unknown> | 'not-json' | 'not-an-object' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return 'not-json';
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : 'not-an-object';
}

async function keepReplacedBytes(principalPath: string, bytes: Buffer): Promise<string> {
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const keptPath = `${principalPath}.replaced-${stamp}-${randomUUID().slice(0, 8)}`;
  try {
    await tracedWriteFile(keptPath, bytes, { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    const nothingLeft =
      errnoCode(error) === 'EEXIST' ||
      (await tracedRm(keptPath, { force: true }).then(
        () => true,
        () => false,
      ));
    throw new LocalPrincipalNotReplacedError(
      principalPath,
      keptPath,
      nothingLeft ? 'copy-failed' : 'partial-copy-left',
      error,
    );
  }
  return keptPath;
}

function isUnsetKeyExit(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'number' &&
    'stderr' in error &&
    error.stderr === ''
  );
}

async function readGitConfigValue(brainDir: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      gitExecutable(),
      ['config', '--get', key],
      withHiddenWindowsConsole({ cwd: brainDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS }),
    );
    return stdout.trim() || null;
  } catch (error) {
    if (isUnsetKeyExit(error)) return null;
    throw error;
  }
}

async function readGitConfig(
  brainDir: string,
): Promise<{ name: string | null; email: string | null }> {
  try {
    const [name, email] = await Promise.all([
      readGitConfigValue(brainDir, 'user.name'),
      readGitConfigValue(brainDir, 'user.email'),
    ]);
    return { name, email };
  } catch {
    return { name: null, email: null };
  }
}

export async function loadPrincipal(
  brainDir: string,
  localDir: string = getLocalDir(brainDir),
): Promise<LocalPrincipal> {
  const principalPath = resolve(localDir, PRINCIPAL_FILE);

  const { name: gitName, email: gitEmail } = await readGitConfig(brainDir);

  const stored = readStoredIdentity(principalPath);
  const storedText = stored?.toString('utf-8') ?? null;
  const parsed = storedText === null ? {} : parseStoredPrincipal(storedText);
  const existing = typeof parsed === 'string' ? {} : parsed;
  const carried = typeof existing.id === 'string' ? carryLocalPrincipalId(existing.id) : null;

  const keptPath =
    stored !== null && carried === null ? await keepReplacedBytes(principalPath, stored) : null;

  const id = carried ?? mintLocalPrincipalId();
  const recordedCreatedAt =
    carried !== null && typeof existing.created_at === 'string'
      ? existing.created_at
      : new Date().toISOString();

  const shortId = id.slice('local-'.length, 'local-'.length + 8);
  const gitDisplayName = gitName ? sanitizeGitIdentity(gitName) : '';
  const displayName =
    gitDisplayName !== ''
      ? gitDisplayName
      : typeof existing.display_name === 'string' && existing.display_name !== ''
        ? existing.display_name
        : 'Local User';
  const displayEmail = gitEmail
    ? sanitizeGitIdentity(gitEmail)
    : typeof existing.display_email === 'string'
      ? existing.display_email
      : `local-${shortId}@openknowledge.local`;

  const source: LocalPrincipal['source'] = gitName || gitEmail ? 'git_config' : 'synthesized';

  const principal: LocalPrincipal = {
    id,
    displayName,
    displayEmail,
    display_name: displayName,
    display_email: displayEmail,
    source,
    createdAt: principalCreatedAtOf(recordedCreatedAt),
  };
  const serialized = JSON.stringify(
    {
      id,
      displayName,
      displayEmail,
      display_name: displayName,
      display_email: displayEmail,
      source,
      created_at: recordedCreatedAt,
    } satisfies z.input<typeof StoredPrincipalIdentitySchema>,
    null,
    2,
  );
  if (serialized !== storedText) {
    try {
      await tracedMkdir(localDir, { recursive: true, mode: cloudStateDirectoryMode(localDir) });
      await atomicWriteFile(principalPath, serialized, { fs: tracedAtomicFs, mode: 0o600 });
    } catch (error) {
      if (keptPath === null) throw error;
      throw new LocalPrincipalNotReplacedError(principalPath, keptPath, 'replace-failed', error);
    }
  }
  if (keptPath !== null) {
    getLogger('principal').warn(
      {
        path: principalPath,
        keptPath,
        reason: typeof parsed === 'string' ? parsed : 'no-carriable-id',
      },
      'The local identity file held no usable identity; its bytes were kept and a new local identity was created',
    );
  }
  return principal;
}
