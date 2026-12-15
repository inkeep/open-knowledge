import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RESOURCE_ID_PREFIXES } from '@inkeep/openknowledge-core/resource-ids';
import {
  readStoredBrainRecord,
  writeStoredBrainKeys,
} from '@inkeep/openknowledge-core/stored-brain-keys';
import {
  assessLockHolder,
  getLogger,
  getMachineId,
  isTransientLockFileError,
  isValidLockPid,
  type LockHolderIdentity,
  type LockHolderVerdict,
  processStartToken,
  readProcessStart,
  removeLockIfUnchanged,
  tracedLink,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { isBrainId, isMissingPathError } from './locator.ts';

export { LOCAL_BRAIN_SCOPE } from '@inkeep/openknowledge-server';

const log = getLogger('local-brain');

const ALIAS_CLAIMS_DIRECTORY = '.aliases';
const IMPORTED_METADATA_FILE = 'local.json';
const IMPORTED_METADATA_BRAIN_KEYS = { projectId: 'brainId' } as const;

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ALIAS_MAX_LENGTH = 64;

export interface ImportedBrainMetadata {
  readonly version: 1;
  readonly projectId: string;
  readonly alias?: string;
}

export function isLocalAlias(value: string): boolean {
  return value.length <= 128 && ALIAS_PATTERN.test(value);
}

export function aliasBase(folder: string): string {
  const cleaned = basename(folder)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, ALIAS_MAX_LENGTH)
    .replace(/[-.]+$/, '');
  return cleaned.length > 0 ? cleaned : 'project';
}

function importedMetadataPath(brainsRoot: string, brainId: string): string {
  return join(brainsRoot, brainId, IMPORTED_METADATA_FILE);
}

export function readImportedMetadata(
  brainsRoot: string,
  brainId: string,
): ImportedBrainMetadata | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(importedMetadataPath(brainsRoot, brainId), 'utf8'));
  } catch {
    return undefined;
  }
  const value = readStoredBrainRecord(raw, IMPORTED_METADATA_BRAIN_KEYS);
  if (value?.version !== 1 || value.projectId !== brainId) return undefined;
  return {
    version: 1,
    projectId: brainId,
    ...(typeof value.alias === 'string' && isLocalAlias(value.alias) ? { alias: value.alias } : {}),
  };
}

async function writeImportedMetadata(
  brainsRoot: string,
  metadata: ImportedBrainMetadata,
): Promise<void> {
  const path = importedMetadataPath(brainsRoot, metadata.projectId);
  const temporary = join(dirname(path), `.local-${randomUUID()}.tmp`);
  const stored = writeStoredBrainKeys(metadata, IMPORTED_METADATA_BRAIN_KEYS);
  await tracedWriteFile(temporary, `${JSON.stringify(stored)}\n`, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  try {
    await tracedRename(temporary, path);
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

function claimPath(brainsRoot: string, alias: string): string {
  return join(brainsRoot, ALIAS_CLAIMS_DIRECTORY, alias);
}

function readClaimOwner(path: string): string | undefined {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return undefined;
  if (!entry.isFile()) throw new Error('The name claim is not a regular file.');
  const owner = readFileSync(path, 'utf8').trim();
  return isBrainId(owner) ? owner : undefined;
}

type AliasReadMode = 'best-effort' | 'require-readable';

function readClaim(path: string, mode: AliasReadMode = 'best-effort'): string | undefined {
  let owner: string;
  try {
    owner = readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (mode === 'require-readable' && errorCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
  if (isBrainId(owner)) return owner;
  if (mode === 'require-readable' && owner !== '')
    throw new Error('The saved name has no valid brain ID.');
  return undefined;
}

interface AliasClaim {
  readonly file: string;
  readonly owner: string;
}

function claimHolding(
  brainsRoot: string,
  alias: string,
  mode: AliasReadMode = 'best-effort',
): AliasClaim | undefined {
  if (!isLocalAlias(alias)) return undefined;
  const exact = readClaim(claimPath(brainsRoot, alias), mode);
  if (exact !== undefined) return { file: alias, owner: exact };
  let files: string[];
  try {
    files = readdirSync(join(brainsRoot, ALIAS_CLAIMS_DIRECTORY));
  } catch (error) {
    if (mode === 'require-readable' && errorCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
  const folded = alias.toLowerCase();
  for (const file of files) {
    if (file === alias || !isLocalAlias(file) || file.toLowerCase() !== folded) continue;
    const owner = readClaim(claimPath(brainsRoot, file), mode);
    if (owner !== undefined) return { file, owner };
  }
  return undefined;
}

export function aliasClaimOwner(
  brainsRoot: string,
  alias: string,
  mode: AliasReadMode = 'best-effort',
): string | undefined {
  return claimHolding(brainsRoot, alias, mode)?.owner;
}

function occupiedByDirectory(brainsRoot: string, alias: string, brainId: string): boolean {
  return alias !== brainId && existsSync(join(brainsRoot, alias));
}

function formerClaim(brainsRoot: string, alias: string, owner: string): boolean {
  const ownerAlias = readImportedMetadata(brainsRoot, owner)?.alias;
  return ownerAlias !== undefined && ownerAlias.toLowerCase() !== alias.toLowerCase();
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

async function writeNewClaim(path: string, brainId: string): Promise<boolean> {
  try {
    await tracedWriteFile(path, `${brainId}\n`, { flag: 'wx', mode: 0o600, flush: true });
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    return false;
  }
}

async function replaceClaim(path: string, brainId: string): Promise<void> {
  const temporary = join(dirname(path), `.claim-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, `${brainId}\n`, { flag: 'wx', mode: 0o600, flush: true });
  try {
    await tracedRename(temporary, path);
  } finally {
    await tracedRm(temporary, { force: true });
  }
}

function currentAliasOf(brainsRoot: string, brainId: string, alias: string): boolean {
  return readImportedMetadata(brainsRoot, brainId)?.alias?.toLowerCase() === alias.toLowerCase();
}

function heldAsCurrentByAnother(
  brainsRoot: string,
  alias: string,
  brainId: string,
  file: string,
): boolean {
  let files: string[];
  try {
    files = readdirSync(join(brainsRoot, ALIAS_CLAIMS_DIRECTORY));
  } catch {
    return false;
  }
  const folded = alias.toLowerCase();
  return files.some((variant) => {
    if (variant === file || !isLocalAlias(variant) || variant.toLowerCase() !== folded)
      return false;
    const owner = readClaim(claimPath(brainsRoot, variant));
    return owner !== undefined && owner !== brainId && !formerClaim(brainsRoot, variant, owner);
  });
}

type ClaimResult =
  | { readonly kind: 'refused' }
  | { readonly kind: 'held' }
  | { readonly kind: 'created'; readonly file: string }
  | { readonly kind: 'replaced'; readonly file: string; readonly previousOwner: string };

async function tryClaim(brainsRoot: string, alias: string, brainId: string): Promise<ClaimResult> {
  const held = claimHolding(brainsRoot, alias);
  if (held?.owner === brainId) {
    if (
      !currentAliasOf(brainsRoot, brainId, alias) &&
      heldAsCurrentByAnother(brainsRoot, alias, brainId, held.file)
    )
      return { kind: 'refused' };
    return { kind: 'held' };
  }
  if (occupiedByDirectory(brainsRoot, alias, brainId)) return { kind: 'refused' };
  if (held === undefined) {
    const path = claimPath(brainsRoot, alias);
    if (!(await writeNewClaim(path, brainId))) return { kind: 'refused' };
    if (!occupiedByDirectory(brainsRoot, alias, brainId)) return { kind: 'created', file: alias };
    await tracedRm(path, { force: true });
    return { kind: 'refused' };
  }
  if (
    !formerClaim(brainsRoot, alias, held.owner) ||
    heldAsCurrentByAnother(brainsRoot, alias, brainId, held.file)
  )
    return { kind: 'refused' };
  await replaceClaim(claimPath(brainsRoot, held.file), brainId);
  return { kind: 'replaced', file: held.file, previousOwner: held.owner };
}

async function undoClaim(brainsRoot: string, claim: ClaimResult): Promise<void> {
  if (claim.kind !== 'created' && claim.kind !== 'replaced') return;
  const path = claimPath(brainsRoot, claim.file);
  try {
    if (claim.kind === 'created') await tracedRm(path, { force: true });
    else await replaceClaim(path, claim.previousOwner);
  } catch (error) {
    log.error(
      { claimPath: path, code: errorCode(error) },
      `Could not return the local alias claim at ${path} after its alias change failed`,
    );
  }
}

export class LocalAliasesBusyError extends Error {
  constructor() {
    super('Another change to local brain aliases on this computer did not finish in time; retry.');
    this.name = 'LocalAliasesBusyError';
  }
}

const ALIAS_LOCK_FILE = '.lock';
const ALIAS_LOCK_WAIT_MS = 10_000;
const ALIAS_LOCK_POLL_MS = 20;
const LOCK_BUSY = Symbol('alias lock busy');

function aliasLockHolder(text: string): LockHolderIdentity | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  if (!isValidLockPid(value.pid)) return undefined;
  return {
    pid: value.pid,
    ...(typeof value.startedAt === 'string' ? { startedAt: value.startedAt } : {}),
    ...(value.processStart === undefined ? {} : { processStart: value.processStart }),
    ...(typeof value.machineId === 'string' ? { machineId: value.machineId } : {}),
    ...(typeof value.hostname === 'string' ? { hostname: value.hostname } : {}),
  };
}

function lockRecordAgeMs(holder: LockHolderIdentity | undefined): number | undefined {
  const startedAt = holder?.startedAt === undefined ? Number.NaN : Date.parse(holder.startedAt);
  return Number.isNaN(startedAt) ? undefined : Date.now() - startedAt;
}

interface AliasLockHolding {
  readonly holder: LockHolderIdentity;
  readonly verdict: LockHolderVerdict;
}

const unreleasedRecords = new Set<string>();

function clearUnreleased(path: string, record: string): boolean {
  try {
    removeLockIfUnchanged(path, record);
  } catch {
    return false;
  }
  unreleasedRecords.delete(record);
  return true;
}

function heldAliasLock(path: string): AliasLockHolding | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
  if (unreleasedRecords.has(text) && clearUnreleased(path, text)) return undefined;
  const holder = aliasLockHolder(text);
  const verdict =
    holder === undefined
      ? undefined
      : assessLockHolder(holder, { useRecentProcessStart: true }).verdict;
  if (holder !== undefined && verdict !== undefined && verdictHoldsLock(verdict))
    return { holder, verdict };
  log.warn(
    {
      lockPath: path,
      lockPid: holder?.pid,
      verdict: verdict ?? 'unreadable',
      recordAgeMs: lockRecordAgeMs(holder),
    },
    `Taking over the local alias lock at ${path} from ${holder === undefined ? 'an unreadable record' : `pid=${holder.pid} (${verdict})`}`,
  );
  removeLockIfUnchanged(path, text);
  return undefined;
}

function aliasLockRecord(): string {
  const processStart = processStartToken(readProcessStart(process.pid));
  return JSON.stringify({
    pid: process.pid,
    hostname: hostname(),
    machineId: getMachineId(),
    startedAt: new Date().toISOString(),
    ...(processStart === undefined ? {} : { processStart }),
    holder: randomUUID(),
  });
}

async function removeQuietly(path: string, what: string): Promise<void> {
  try {
    await tracedRm(path, { force: true });
  } catch (error) {
    log.warn(
      { path, code: errorCode(error) },
      `Could not remove the ${what} at ${path}; it is left behind`,
    );
  }
}

const RELEASE_ATTEMPTS = 3;
const RELEASE_RETRY_PAUSE_MS = 100;
const LATE_RELEASE_ATTEMPTS = 30;
const LATE_RELEASE_PAUSE_MS = 1_000;

function releaseLater(path: string, record: string, attempt = 1): void {
  setTimeout(() => {
    if (!unreleasedRecords.has(record) || clearUnreleased(path, record)) return;
    if (attempt < LATE_RELEASE_ATTEMPTS) releaseLater(path, record, attempt + 1);
    else
      log.error(
        { lockPath: path, attempts: attempt },
        `Gave up releasing the local alias lock at ${path}; other processes wait until this process exits`,
      );
  }, LATE_RELEASE_PAUSE_MS).unref();
}

async function releaseAliasLock(path: string, record: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      removeLockIfUnchanged(path, record);
      return;
    } catch (error) {
      if (!isTransientLockFileError(error) || attempt >= RELEASE_ATTEMPTS) {
        log.error(
          { lockPath: path, code: errorCode(error), attempt },
          `Could not release the local alias lock at ${path}; retrying in the background`,
        );
        unreleasedRecords.add(record);
        releaseLater(path, record);
        return;
      }
      await delay(RELEASE_RETRY_PAUSE_MS * attempt);
    }
  }
}

async function withAliasLock<T>(
  brainsRoot: string,
  lockWaitMs: number | undefined,
  run: () => Promise<T>,
): Promise<T | typeof LOCK_BUSY> {
  const waitMs = lockWaitMs ?? ALIAS_LOCK_WAIT_MS;
  const directory = join(brainsRoot, ALIAS_CLAIMS_DIRECTORY);
  await tracedMkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, ALIAS_LOCK_FILE);
  const record = aliasLockRecord();
  const temporary = join(directory, `.lock-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, record, { flag: 'wx', mode: 0o600, flush: true });
  const deadline = performance.now() + waitMs;
  try {
    for (;;) {
      try {
        await tracedLink(temporary, path);
        break;
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      const holding = heldAliasLock(path);
      if (holding === undefined) continue;
      if (performance.now() >= deadline) {
        log.warn(
          {
            lockPath: path,
            lockPid: holding.holder.pid,
            verdict: holding.verdict,
            recordAgeMs: lockRecordAgeMs(holding.holder),
            waitedMs: waitMs,
          },
          `The local alias lock at ${path} is still held by pid=${holding.holder.pid} (${holding.verdict})`,
        );
        return LOCK_BUSY;
      }
      await delay(ALIAS_LOCK_POLL_MS);
    }
  } finally {
    await removeQuietly(temporary, 'alias lock record');
  }
  try {
    return await run();
  } finally {
    await releaseAliasLock(path, record);
  }
}

async function underAliasLock<T>(
  brainsRoot: string,
  waitMs: number | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const result = await withAliasLock(brainsRoot, waitMs, run);
  if (result === LOCK_BUSY) throw new LocalAliasesBusyError();
  return result;
}

export async function releaseLocalAliases(
  brainsRoot: string,
  brainId: string,
  unreadable: 'ignore' | 'report' = 'ignore',
): Promise<void> {
  const directory = join(brainsRoot, ALIAS_CLAIMS_DIRECTORY);
  if (unreadable === 'report') {
    const entry = lstatSync(directory, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error('The name claims entry is not a directory.');
  }
  if (!existsSync(directory)) return;
  await underAliasLock(brainsRoot, undefined, async () => {
    for (const alias of await readdir(directory)) {
      const path = claimPath(brainsRoot, alias);
      let owner: string | undefined;
      if (unreadable === 'report') {
        try {
          owner = readClaimOwner(path);
        } catch (error) {
          if (isMissingPathError(error)) continue;
          throw error;
        }
      } else {
        owner = aliasClaimOwner(brainsRoot, alias);
      }
      if (owner === brainId) await tracedRm(path, { force: true });
    }
  });
}

function aliasDisambiguators(brainId: string): readonly [string, string, string] {
  const prefix = RESOURCE_ID_PREFIXES.brain;
  if (brainId.startsWith(prefix)) {
    const suffix = brainId.slice(prefix.length);
    return [suffix.slice(-8), suffix.slice(-16), suffix];
  }
  const compact = brainId.replaceAll('-', '');
  return [compact.slice(0, 8), compact.slice(0, 16), compact];
}

async function claimFreeAlias(brainsRoot: string, brainId: string, base: string): Promise<string> {
  const [short, longer, whole] = aliasDisambiguators(brainId);
  const candidates = [base, `${base}-${short}`, `${base}-${longer}`];
  for (const candidate of candidates)
    if (
      isLocalAlias(candidate) &&
      (await tryClaim(brainsRoot, candidate, brainId)).kind !== 'refused'
    )
      return candidate;
  const fallback = `${base}-${whole}`;
  if ((await tryClaim(brainsRoot, fallback, brainId)).kind !== 'refused') return fallback;
  throw new Error(`No free local project name could be claimed for ${base}.`);
}

export interface RecordImportedBrainOptions {
  readonly projectsRoot: string;
  readonly projectId: string;
  readonly contentRoot: string;
  readonly lockWaitMs?: number;
}

export function recordImportedBrain(
  options: RecordImportedBrainOptions,
): Promise<ImportedBrainMetadata> {
  const { projectsRoot: brainsRoot, projectId: brainId } = options;
  return underAliasLock(brainsRoot, options.lockWaitMs, async () => {
    const directory = dirname(importedMetadataPath(brainsRoot, brainId));
    if (!lstatSync(directory).isDirectory())
      throw new Error('The brain store entry is not a directory.');
    const existing = readImportedMetadata(brainsRoot, brainId);
    const alias =
      existing?.alias !== undefined &&
      (await tryClaim(brainsRoot, existing.alias, brainId)).kind !== 'refused'
        ? existing.alias
        : await claimFreeAlias(brainsRoot, brainId, aliasBase(options.contentRoot));
    const next: ImportedBrainMetadata = { version: 1, projectId: brainId, alias };
    if (existing !== undefined && existing.alias === next.alias) return existing;
    await writeImportedMetadata(brainsRoot, next);
    return next;
  });
}

export type LocalAliasChange =
  | { readonly kind: 'changed'; readonly alias: string }
  | { readonly kind: 'unchanged'; readonly alias: string }
  | { readonly kind: 'taken' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'invalid' };

export interface ChangeLocalAliasOptions {
  readonly projectsRoot: string;
  readonly projectId: string;
  readonly alias: string;
  readonly lockWaitMs?: number;
}

export async function changeLocalAlias(
  options: ChangeLocalAliasOptions,
): Promise<LocalAliasChange> {
  const { projectsRoot: brainsRoot, projectId: brainId, alias } = options;
  if (!isLocalAlias(alias)) return { kind: 'invalid' };
  const changed = await withAliasLock(
    brainsRoot,
    options.lockWaitMs,
    async (): Promise<LocalAliasChange> => {
      const claim = await tryClaim(brainsRoot, alias, brainId);
      if (claim.kind === 'refused') return { kind: 'taken' };
      if (claim.kind === 'held' && readImportedMetadata(brainsRoot, brainId)?.alias === alias)
        return { kind: 'unchanged', alias };
      try {
        await writeImportedMetadata(brainsRoot, { version: 1, projectId: brainId, alias });
      } catch (error) {
        await undoClaim(brainsRoot, claim);
        throw error;
      }
      return { kind: 'changed', alias };
    },
  );
  return changed === LOCK_BUSY ? { kind: 'busy' } : changed;
}
