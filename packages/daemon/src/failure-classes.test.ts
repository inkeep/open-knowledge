import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { DocNotFoundError, ResidentLimitError } from './doc-connection.ts';
import {
  CloudDocumentTooLargeError,
  PageNotUtf8Error,
  PageTooLargeError,
} from './document-size.ts';
import type { StuckReason } from './events.ts';
import {
  AssetHoldError,
  CloudConflictMarkersError,
  CloudCreateNotProcessedError,
  CloudCreateRejectedError,
  CloudNameClashError,
  clashTargetOf,
  classifyFailure,
  creationNotCommitted,
  DEFAULT_OWNER,
  DISK_FULL,
  DocConflictError,
  DocumentAdmissionRefused,
  FAILURE_FIXTURES,
  FAILURE_SITES,
  FOLDER_WIDE_FIXTURES,
  FolderSyncCreateRefusedError,
  FolderSyncNotReadyError,
  FolderSyncOperationFailedError,
  FolderSyncOutcomeUnknownError,
  FolderSyncSnapshotBusyError,
  failureDetail,
  folderWideFailure,
  isAuthFailure,
  isTerminalClientStatus,
  PageNameNotComposedError,
  RESIDENT_LIMIT,
  STUCK_REASONS,
  TextSiblingSettlingError,
} from './failure-classes.ts';
import {
  ReadEscapeError,
  type ReadRefusal,
  SymlinkCycleError,
  WriteEscapeError,
} from './folder-escape.ts';
import { PublicationFileError } from './publication.ts';
import { RenameGuardError } from './rename-sync.ts';
import { DaemonAuthenticationError, HeldRequestReleasedError } from './transport.ts';

const CATALOGUE = readFileSync(join(import.meta.dirname, '..', 'FAILURES.md'), 'utf-8');

function errnoError(code: string, message: string): Error {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('the failure catalogue stays in step with the code', () => {
  test('every failure site has a row in FAILURES.md', () => {
    const missing = FAILURE_SITES.filter((site) => !CATALOGUE.includes(`\`${site}\``));
    expect(missing).toEqual([]);
  });

  test('every stuck reason has a row in FAILURES.md', () => {
    const missing = STUCK_REASONS.filter(
      (reason) => !CATALOGUE.includes(`\`${reason}\``) && !CATALOGUE.includes(`\`${reason}'\``),
    );
    expect(missing).toEqual([]);
  });

  test('every stuck reason has a fixture that classifies back to it', () => {
    for (const reason of STUCK_REASONS) {
      const factory = FAILURE_FIXTURES[reason];
      expect(factory, reason).toBeTypeOf('function');
      const classification = classifyFailure(factory(), 'batch-op');
      expect(classification.reason, reason).toBe(reason);
      expect(classification.owner, reason).toBe(DEFAULT_OWNER[reason]);
      expect(classification.detail, reason).not.toBe('');
    }
  });

  test('the fixture map and the reason union have exactly the same keys', () => {
    expect(Object.keys(FAILURE_FIXTURES).sort()).toEqual([...STUCK_REASONS].sort());
    const owners = Object.keys(DEFAULT_OWNER).sort();
    expect(owners).toEqual([...STUCK_REASONS].sort());
  });
});

describe('classifyFailure', () => {
  test('a page edit over the page line is a user-owned row that carries the line', () => {
    expect(classifyFailure(new PageTooLargeError(524_289, 524_288), 'batch-op')).toMatchObject({
      reason: 'page-too-large',
      owner: 'user',
      limitBytes: 524_288,
    });
  });

  test('a page whose file is not UTF-8 is a user-owned row', () => {
    expect(classifyFailure(new PageNotUtf8Error(), 'batch-op')).toMatchObject({
      reason: 'page-not-utf8',
      owner: 'user',
    });
  });

  test('a page over the cloud document cap is a user-owned too-large row that carries the cap', () => {
    expect(
      classifyFailure(new CloudDocumentTooLargeError(4_194_305, 4_194_304), 'batch-op'),
    ).toMatchObject({
      reason: 'too-large',
      owner: 'user',
      limitBytes: 4_194_304,
    });
  });

  test('a document admission refusal is a user-owned path refusal', () => {
    for (const site of ['retry', 'recover-bind', 'command', 'repair', 'inventory'] as const) {
      expect.soft(classifyFailure(new DocumentAdmissionRefused(), site), site).toMatchObject({
        reason: 'path-refused',
        owner: 'user',
      });
    }
  });

  test('a write escape is a user-owned path refusal', () => {
    const classification = classifyFailure(
      new WriteEscapeError('../outside.md', 'path-traversal'),
      'materialize',
    );
    expect(classification).toMatchObject({ reason: 'path-refused', owner: 'user' });
  });

  test.each<ReadRefusal>([
    'path-traversal',
    'symlink-escape',
    'symlink-alias',
    'not-a-file',
    'symlink-cycle',
  ])('a %s read refusal is a user-owned path refusal that names its cause', (refusal) => {
    for (const site of ['retry', 'recover-bind', 'command', 'repair', 'inventory'] as const) {
      const classification = classifyFailure(new ReadEscapeError('note.md', refusal), site);
      expect(classification).toMatchObject({ reason: 'path-refused', owner: 'user' });
      expect(classification.detail).toContain(refusal);
    }
  });

  test('a symlink cycle on a write target is a user-owned path refusal, not an internal fault', () => {
    const loop = new SymlinkCycleError('/folder/loop.md', {
      cause: errnoError('ELOOP', "ELOOP: too many symbolic links encountered, 'loop.md'"),
    });
    expect(classifyFailure(loop, 'retry')).toMatchObject({
      reason: 'path-refused',
      owner: 'user',
    });
  });

  test('a publication target that is not a regular file is a user-owned path refusal at recovery', () => {
    const notFile = new PublicationFileError(
      'not-regular-file',
      'Publication target is not a regular file',
    );
    expect(classifyFailure(notFile, 'recover-bind')).toMatchObject({
      reason: 'path-refused',
      owner: 'user',
    });
  });

  test('a publication target that changed during its read stays a system retry', () => {
    const changed = new PublicationFileError('changed-during-read', 'Publication file changed');
    expect(classifyFailure(changed, 'recover-bind')).toMatchObject({
      reason: 'internal',
      owner: 'system',
    });
  });

  test('EACCES and EPERM are user-owned permission failures', () => {
    for (const code of ['EACCES', 'EPERM']) {
      const classification = classifyFailure(errnoError(code, `${code}: denied`), 'batch-op');
      expect(classification, code).toMatchObject({ reason: 'permission', owner: 'user' });
    }
  });

  test('a Cloud request released unsent at stop while the Cloud was busy is unreachable, wrapped or not', () => {
    for (const err of [
      new HeldRequestReleasedError(),
      new Error('Cloud identity probe failed (request r-1)', {
        cause: new HeldRequestReleasedError(),
      }),
    ])
      expect(classifyFailure(err, 'reconcile-doc')).toMatchObject({
        reason: 'unreachable',
        owner: 'system',
      });
  });

  test('a wrapped socket errno under a fetch failure is unreachable', () => {
    const err = new TypeError('fetch failed', {
      cause: errnoError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:9'),
    });
    expect(classifyFailure(err, 'batch-op')).toMatchObject({
      reason: 'unreachable',
      owner: 'system',
    });
  });

  test('a bind sync timeout is unreachable, not internal', () => {
    const err = new Error("Timed out after 10000ms syncing 'note'.");
    expect(classifyFailure(err, 'recover-bind').reason).toBe('unreachable');
  });

  test('an aborted request is unreachable', () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    expect(classifyFailure(err, 'batch-op').reason).toBe('unreachable');
  });

  test('our own HTTP 4xx is a cloud rejection and 5xx is transient', () => {
    expect(
      classifyFailure(new Error('rename-path a->b failed: 404 not found'), 'batch-op').reason,
    ).toBe('cloud-rejected');
    expect(
      classifyFailure(new Error('document list failed: 503 unavailable'), 'reconcile-list').reason,
    ).toBe('unreachable');
  });

  test('a create-page rejection is terminal and user-owned while other 4xx stay system-owned', () => {
    expect(
      classifyFailure(
        new CloudCreateRejectedError(
          'blogs/.openknowledge/templates/blog.md',
          400,
          'reserved-doc-name',
        ),
        'batch-op',
      ),
    ).toMatchObject({ reason: 'cloud-rejected', owner: 'user' });
    expect(
      classifyFailure(new Error('rename-path a->b failed: 404 not found'), 'batch-op'),
    ).toMatchObject({ reason: 'cloud-rejected', owner: 'system' });
  });

  test('only a client status the cloud would answer the same way again is terminal', () => {
    expect([400, 404, 410, 413, 415, 422].filter(isTerminalClientStatus)).toEqual([
      400, 404, 410, 413, 415, 422,
    ]);
    expect([408, 425, 429, 500, 503].filter(isTerminalClientStatus)).toEqual([]);
  });

  test('the same-path rename guard is an internal backstop failure', () => {
    const err = new RenameGuardError('hii.md');
    expect(classifyFailure(err, 'batch-op')).toMatchObject({
      reason: 'internal',
      owner: 'system',
    });
  });

  test('a missing cloud document at a bind site is a user-owned conflict', () => {
    const err = new DocNotFoundError('note', 'https://example.test/projects/p');
    expect(classifyFailure(err, 'recover-missing-doc')).toMatchObject({
      reason: 'conflict',
      owner: 'user',
    });
    expect(classifyFailure(err, 'ensure-binding-missing-doc').reason).toBe('conflict');
  });

  test('a conflict error carries its shape', () => {
    const err = new DocConflictError('deleted in the cloud', 'modify-delete');
    expect(err.shape).toBe('modify-delete');
    expect(classifyFailure(err, 'merge').reason).toBe('conflict');
  });

  test('cloud conflict markers classify to their own user-owned reason', () => {
    expect(classifyFailure(new CloudConflictMarkersError(), 'merge')).toMatchObject({
      reason: 'cloud-conflict-markers',
      owner: 'user',
    });
  });

  test('a page name in decomposed Unicode is refused for a person to rename, its detail names the decomposed part, and nothing was created', () => {
    const decomposed = 'Café'.normalize('NFD');
    const err = new PageNameNotComposedError(`${decomposed}/notes.md`, decomposed);
    expect(classifyFailure(err, 'batch-op')).toMatchObject({
      reason: 'name-refused',
      owner: 'user',
      detail: expect.stringContaining(`'${decomposed}'`),
    });
    expect(creationNotCommitted(err)).toBe(true);
  });

  test('an asset hold classifies to its own user-owned reason ahead of the HTTP status', () => {
    const err = new AssetHoldError('too-large', 'upload clip.mov failed: 413 too large');
    expect(classifyFailure(err, 'batch-op')).toEqual({
      reason: 'too-large',
      owner: 'user',
      detail: 'upload clip.mov failed: 413 too large',
    });
  });

  test('a nonportable folder sync destination needs a rename instead of a retry', () => {
    expect(
      classifyFailure(new FolderSyncCreateRefusedError('CON.md', 'invalid_name'), 'batch-op'),
    ).toMatchObject({ reason: 'name-refused', owner: 'user' });
  });

  test('a folder sync create refused for lost access, full storage or the workspace page limit is held for a person, and other refusals retry on the budget', () => {
    expect(
      classifyFailure(new FolderSyncCreateRefusedError('a.md', 'permission_changed'), 'batch-op'),
    ).toMatchObject({ reason: 'lost-access', owner: 'user' });
    expect(
      classifyFailure(new FolderSyncCreateRefusedError('a.md', 'storage_full'), 'batch-op'),
    ).toMatchObject({ reason: 'project-storage-full', owner: 'user' });
    expect(
      classifyFailure(
        new FolderSyncCreateRefusedError('a.md', 'storage_limit_reached'),
        'batch-op',
      ),
    ).toMatchObject({ reason: 'page-storage-limit', owner: 'user' });
    expect(
      classifyFailure(new FolderSyncCreateRefusedError('a.md', 'stale_version'), 'batch-op'),
    ).toMatchObject({ reason: 'internal', owner: 'system' });
  });

  test('a folder sync create refused because its batch was sealed is a system-owned cloud rejection that retries on the budget', () => {
    expect(
      classifyFailure(new FolderSyncCreateRefusedError('a.md', 'batch_sealed'), 'batch-op'),
    ).toMatchObject({
      reason: 'cloud-rejected',
      owner: 'system',
      detail: expect.stringContaining('batch_sealed'),
    });
  });

  test('a folder sync batch the cloud refuses to register retries on the budget even when the brain is full, since only a page create is held for a person', () => {
    const refusedRegistration = (reason: 'storage_full' | 'batch_active') =>
      new FolderSyncOperationFailedError(
        'the cloud refused the folder sync operation before running it',
        {
          kind: 'refused',
          status: reason === 'storage_full' ? 507 : 409,
          reason,
          retryable: false,
          activeBatchId: null,
          operations: [],
        },
        { beforeSend: true },
      );
    expect(classifyFailure(refusedRegistration('storage_full'), 'batch-op')).toMatchObject({
      reason: 'internal',
      owner: 'system',
    });
    expect(classifyFailure(refusedRegistration('batch_active'), 'batch-op')).toMatchObject({
      reason: 'internal',
      owner: 'system',
    });
  });

  test('a folder sync create the cloud refused as too large is a page held for a person at the page line', () => {
    expect(
      classifyFailure(new FolderSyncCreateRefusedError('a.md', 'document_too_large'), 'batch-op'),
    ).toMatchObject({ reason: 'page-too-large', owner: 'user', limitBytes: 512 * 1024 });
  });

  test('a stored letter-case clash detail names the cloud name it clashed with', () => {
    expect(
      clashTargetOf(failureDetail(new CloudNameClashError('docs/readme.md', 'Docs/README.md'))),
    ).toBe('Docs/README.md');
    expect(clashTargetOf('something else')).toBeNull();
    expect(clashTargetOf(null)).toBeNull();
  });

  test('an unrecognised failure is a system-owned internal failure', () => {
    expect(classifyFailure(new Error('something new'), 'batch-op')).toMatchObject({
      reason: 'internal',
      owner: 'system',
    });
  });
});

describe('folder-wide failures never become stuck documents', () => {
  test('ENOSPC is the disk-full sentinel and drops the document name', () => {
    const wide = folderWideFailure(FOLDER_WIDE_FIXTURES[DISK_FULL]?.());
    expect(wide).toEqual({ message: DISK_FULL, keepsDocName: false });
  });

  test('a SQLite full error is also disk-full', () => {
    expect(folderWideFailure(errnoError('SQLITE_FULL', 'database or disk is full'))?.message).toBe(
      DISK_FULL,
    );
  });

  test('ResidentLimitError is a retried system-owned unreachable failure, not folder-wide', () => {
    const err = new ResidentLimitError('note');
    expect(err.name).toBe('ResidentLimitError');
    expect(err.message).toContain(RESIDENT_LIMIT);
    expect(folderWideFailure(err)).toBeNull();
    expect(isAuthFailure(err)).toBe(false);
    expect(classifyFailure(err, 'batch-op')).toMatchObject({
      reason: 'unreachable',
      owner: 'system',
    });
  });

  test('the resident limit is not a folder-wide fixture', () => {
    expect(Object.keys(FOLDER_WIDE_FIXTURES)).toEqual([DISK_FULL]);
  });

  test('a plain authentication failure is neither folder-wide sentinel', () => {
    const err = new DaemonAuthenticationError();
    expect(folderWideFailure(err)).toBeNull();
    expect(isAuthFailure(err)).toBe(true);
  });

  test('an ordinary failure is not folder-wide', () => {
    expect(folderWideFailure(new Error('nope'))).toBeNull();
    expect(isAuthFailure(new Error('nope'))).toBe(false);
  });
});

describe('every reason is representable end to end', () => {
  test('the union, the fixtures and the default owners agree on ownership', () => {
    const userOwned: StuckReason[] = [];
    const systemOwned: StuckReason[] = [];
    for (const reason of STUCK_REASONS) {
      (DEFAULT_OWNER[reason] === 'user' ? userOwned : systemOwned).push(reason);
    }
    expect(userOwned).toEqual([
      'conflict',
      'cloud-conflict-markers',
      'cloud-open-too-large',
      'cloud-open-failed',
      'page-too-large',
      'page-not-utf8',
      'cloud-edit-too-large',
      'project-storage-full',
      'page-storage-limit',
      'path-refused',
      'permission',
      'too-large',
      'unsupported-file',
      'name-refused',
      'reserved-path',
      'cloud-copy-damaged',
      'cloud-redirected',
      'empty-file',
      'local-copy-damaged',
      'cloud-removed-by-member',
      'cloud-folder-deleted',
      'not-uploader',
      'lost-access',
      'changes-too-often',
      'symlink',
      'special-file',
      'inbound-floor',
      'secret-floor',
      'name-clash',
      'name-unsupported-here',
    ]);
    expect(systemOwned).toEqual([
      'cloud-edit-capacity',
      'cloud-rejected',
      'unreachable',
      'internal',
    ]);
  });
});

describe('a create the cloud never committed', () => {
  test.each([
    ['a create-page rejection', new CloudCreateRejectedError('a.md', 400, 'reserved-doc-name')],
    ['a create the cloud did not process', new CloudCreateNotProcessedError('a.md', 429, '')],
    ['a busy folder sync snapshot', new FolderSyncSnapshotBusyError('a.md')],
    [
      'a text sibling still syncing',
      new TextSiblingSettlingError('a.txt.md', 'a.txt', 'sha256:00'),
    ],
    ['a folder sync create refusal', new FolderSyncCreateRefusedError('a.md', 'storage_full')],
    [
      'folder sync not ready before sending',
      new FolderSyncNotReadyError('not negotiated', { beforeSend: true }),
    ],
    ['an unresolved earlier batch', new FolderSyncOutcomeUnknownError({ beforeSend: true })],
    ['a missing sign-in', new DaemonAuthenticationError('signed out')],
    ['a refused connection', Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })],
  ])('%s is known not to have created the page', (_label, error) => {
    expect(creationNotCommitted(error)).toBe(true);
  });

  test.each([
    ['a reset after sending', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['an unrecognised failure', new Error('something new')],
    ['a batch held after it ran', new FolderSyncNotReadyError('held')],
    ['a batch whose outcome is unknown after it ran', new FolderSyncOutcomeUnknownError()],
  ])('%s may have created the page', (_label, error) => {
    expect(creationNotCommitted(error)).toBe(false);
  });
});
