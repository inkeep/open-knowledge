import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import {
  fnv1aDigest,
  MANAGED_ARTIFACT_PREFIX_EXTSKILL,
  MANAGED_ARTIFACT_PREFIX_SKILL,
} from '@inkeep/openknowledge-core';
import { atomicWriteFile, openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { displayPathFor } from './display-path.ts';
import { tracedAtomicFs, tracedMkdir, tracedUnlinkSync } from './fs-traced.ts';
import { getLogger } from './logger.ts';
import {
  incrementDisplacedVersionBackupFailures,
  incrementDisplacedVersionBackups,
} from './metrics.ts';

const log = getLogger('edit-backups');

const DISCARDED_EDIT_STASH_MAX = 5;
const DISCARDED_EDIT_READABLE_MAX = 100;
const DISCARDED_EDIT_DIGEST_LEN = 12;
const DISCARDED_EDIT_SUFFIX_BYTES = 4;
const DISCARDED_EDIT_DIR_MODE = 0o700;
const DISCARDED_EDIT_FILE_MODE = 0o600;
const UNAMBIGUOUS_STASH_SEGMENT_RE = /^(?!.*__)[A-Za-z0-9.-](?:[A-Za-z0-9._-]*[A-Za-z0-9.-])?$/;

export interface BackupCopy {
  readonly abs: string;
  readonly display: string;
}

function discardedEditStashKey(documentName: string): string {
  const legacy = documentName.replace(/[^A-Za-z0-9._-]+/g, '__');
  const prefix = [MANAGED_ARTIFACT_PREFIX_SKILL, MANAGED_ARTIFACT_PREFIX_EXTSKILL].find((p) =>
    documentName.startsWith(p),
  );
  const rest = prefix === undefined ? documentName : documentName.slice(prefix.length);
  if (rest.split('/').every((segment) => UNAMBIGUOUS_STASH_SEGMENT_RE.test(segment))) {
    return legacy;
  }
  const canonical = documentName.normalize('NFC');
  const digest = createHash('sha256')
    .update(canonical)
    .digest('hex')
    .slice(0, DISCARDED_EDIT_DIGEST_LEN);
  const readable = canonical
    .replace(/[^A-Za-z0-9._-]+/g, '__')
    .replace(/^\.+/, '_')
    .slice(0, DISCARDED_EDIT_READABLE_MAX);
  return `${readable}-${digest}`;
}

function backupFolder(home: string, brain: string | null, documentName: string): string {
  const discarded = resolve(openKnowledgeUserHomeDir(home), 'edit-backups', 'discarded');
  const key = discardedEditStashKey(documentName);
  return brain === null
    ? resolve(discarded, key)
    : resolve(discarded, 'projects', fnv1aDigest(brain), key);
}

export async function backUpDisplacedVersion(
  home: string,
  brain: string | null,
  documentName: string,
  content: string,
  fileName: string,
): Promise<BackupCopy | null> {
  try {
    const dir = backupFolder(home, brain, documentName);
    await tracedMkdir(dir, { recursive: true, mode: DISCARDED_EDIT_DIR_MODE });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = randomBytes(DISCARDED_EDIT_SUFFIX_BYTES).toString('hex');
    const abs = resolve(dir, `${stamp}-${suffix}${extname(fileName)}`);
    await atomicWriteFile(abs, content, { fs: tracedAtomicFs, mode: DISCARDED_EDIT_FILE_MODE });
    const written = basename(abs);
    const others = readdirSync(dir)
      .filter((name) => name !== written)
      .sort();
    for (const old of others.slice(
      0,
      Math.max(0, others.length - (DISCARDED_EDIT_STASH_MAX - 1)),
    )) {
      try {
        tracedUnlinkSync(resolve(dir, old));
      } catch {}
    }
    incrementDisplacedVersionBackups();
    const copy = { abs, display: displayPathFor(abs, null, home) };
    log.info(
      { documentName, backup: copy.display },
      'a displaced version was kept in the backup folder',
    );
    return copy;
  } catch (err) {
    incrementDisplacedVersionBackupFailures();
    log.warn({ documentName, err }, 'a displaced version could not be kept in the backup folder');
    return null;
  }
}
