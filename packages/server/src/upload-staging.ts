import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { isAssetPublishTemp } from '@inkeep/openknowledge-core/server';
import { isWithinContentDir } from './content-path.ts';
import { assertNoSymlinkEscape, isContainmentRejection } from './fs-safety.ts';
import {
  normalizeFsPath,
  tracedMkdirSync,
  tracedUnlinkSync,
  tracedWriteFileSync,
} from './fs-traced.ts';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger, type PinoLogger } from './logger.ts';
import { toContentSeparators } from './path-utils.ts';

export interface StagedCleanupReporter {
  readonly log: PinoLogger;
  readonly scope: string;
  readonly event: string;
}

export function stagedCleanupReporter(scope: string, event: string): StagedCleanupReporter {
  return { log: getLogger(scope), scope, event };
}

export const UPLOAD_STAGING_CLEANUP = stagedCleanupReporter(
  'asset-staging',
  'asset.staging.cleanup-failed',
);

const PUBLISH_COPY_RECORD_PREFIX = 'publish-copy-';

const PUBLISH_COPY_RECLAIM = stagedCleanupReporter(
  'publish-copy-reclaim',
  'publish-copy.reclaim.record-cleanup-failed',
);

function prepareStagingDir(uploadStagingDir: string): void {
  tracedMkdirSync(uploadStagingDir, {
    recursive: true,
    mode: cloudStateDirectoryMode(uploadStagingDir),
  });
}

export function mintTempUploadPath(uploadStagingDir: string): string {
  prepareStagingDir(uploadStagingDir);
  return resolve(uploadStagingDir, `upload-${randomUUID()}`);
}

export function unlinkStagedQuiet(path: string, reporter: StagedCleanupReporter): boolean {
  try {
    tracedUnlinkSync(path);
    return true;
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return false;
    reporter.log.warn(
      { event: reporter.event, code, path: normalizeFsPath(path) },
      `[${reporter.scope}] staged tempfile could not be removed`,
    );
    return false;
  }
}

export function recordPublishCopy(
  uploadStagingDir: string,
  contentDir: string,
  copy: string,
): string {
  const destination = destinationIdentity(copy);
  prepareStagingDir(uploadStagingDir);
  const record = resolve(uploadStagingDir, `${PUBLISH_COPY_RECORD_PREFIX}${randomUUID()}`);
  tracedWriteFileSync(
    record,
    `${destination}\n${toContentSeparators(relative(contentDir, copy))}`,
    { flag: 'wx' },
  );
  return record;
}

function destinationIdentity(copy: string): string {
  return String(statSync(dirname(copy), { bigint: true }).ino);
}

function isRecordedDestination(copy: string, destination: string): boolean {
  try {
    return destinationIdentity(copy) === destination;
  } catch {
    return false;
  }
}

export interface PublishCopyReclaim {
  readonly recorded: number;
  readonly reclaimed: number;
  readonly kept: number;
  readonly waiting: number;
  readonly errors: number;
}

type RecordOutcome = 'reclaimed' | 'absent' | 'waiting' | 'kept' | 'unusable' | 'error';

const RECORDED_DESTINATION = /^\d+$/;

function reclaimRecordedCopy(record: string, contentDir: string): RecordOutcome {
  const log = PUBLISH_COPY_RECLAIM.log;
  let recorded: string;
  try {
    recorded = readFileSync(record, 'utf8');
  } catch (err) {
    log.warn(
      { event: 'publish-copy.reclaim.record-read-failed', code: errnoCode(err) },
      '[publish-copy-reclaim] an upload copy record could not be read; it is kept for the next open',
    );
    return 'error';
  }
  const separator = recorded.indexOf('\n');
  const destination = recorded.slice(0, separator);
  const copy = resolve(contentDir, recorded.slice(separator + 1));
  if (
    separator < 0 ||
    !RECORDED_DESTINATION.test(destination) ||
    !isAssetPublishTemp(basename(copy)) ||
    !isWithinContentDir(copy, contentDir)
  ) {
    log.warn(
      { event: 'publish-copy.reclaim.record-unusable' },
      '[publish-copy-reclaim] an upload copy record names no upload copy in this folder; nothing was removed',
    );
    return 'unusable';
  }
  try {
    assertNoSymlinkEscape(copy, contentDir);
    if (!lstatSync(copy).isFile()) return 'kept';
    tracedUnlinkSync(copy);
    return 'reclaimed';
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') {
      return isRecordedDestination(copy, destination) ? 'absent' : 'waiting';
    }
    if (isContainmentRejection(err)) return 'kept';
    log.warn(
      {
        event: 'publish-copy.reclaim.copy-failed',
        code: errnoCode(err),
        path: normalizeFsPath(copy),
      },
      '[publish-copy-reclaim] an interrupted upload copy could not be removed; its record is kept for the next open',
    );
    return 'error';
  }
}

export function reclaimRecordedPublishCopies(
  uploadStagingDir: string,
  contentDir: string,
): PublishCopyReclaim {
  const counts = { recorded: 0, reclaimed: 0, kept: 0, waiting: 0, errors: 0 };
  let names: string[];
  try {
    names = readdirSync(uploadStagingDir);
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return counts;
    PUBLISH_COPY_RECLAIM.log.warn(
      { event: 'publish-copy.reclaim.listing-failed', code },
      '[publish-copy-reclaim] upload copy records could not be listed',
    );
    return { ...counts, errors: 1 };
  }
  const root = resolve(contentDir);
  for (const name of names) {
    if (!name.startsWith(PUBLISH_COPY_RECORD_PREFIX)) continue;
    counts.recorded++;
    const record = resolve(uploadStagingDir, name);
    const outcome = reclaimRecordedCopy(record, root);
    if (outcome === 'error') {
      counts.errors++;
      continue;
    }
    if (outcome === 'waiting') {
      counts.waiting++;
      continue;
    }
    if (outcome === 'reclaimed') counts.reclaimed++;
    if (outcome === 'kept') counts.kept++;
    if (!unlinkStagedQuiet(record, PUBLISH_COPY_RECLAIM)) counts.errors++;
  }
  if (counts.recorded > 0) {
    PUBLISH_COPY_RECLAIM.log.info(
      { event: 'publish-copy.reclaim.done', ...counts },
      `[publish-copy-reclaim] reclaimed ${counts.reclaimed} of ${counts.recorded} recorded upload copies`,
    );
  }
  return counts;
}
