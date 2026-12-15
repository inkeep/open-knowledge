import type { LocalDiskNameHazard } from '@inkeep/openknowledge-core/asset-naming';
import type {
  CloudConvertWaiting,
  CloudConvertWaitingCause,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { mergeCloudConvertWaiting } from '@inkeep/openknowledge-core/desktop-bridge';
import type { SeedSkip, SeedSkipReason } from '@inkeep/openknowledge-daemon';
import { cloudFold, findCloudNameCollisions } from './cloud-scan.ts';
import type { LocalFileSyncPass } from './file-sync.ts';
import type { HeldName } from './projector.ts';
import type { PublicationFailure } from './publication-failure.ts';

const CAUSE_PRECEDENCE = {
  unrecognized: 0,
  'write-interrupted': 1,
  'file-unavailable': 2,
  'refused-name': 3,
  symlink: 4,
  'not-a-file': 5,
  'not-utf8': 6,
  'unportable-name': 7,
  'hard-link': 8,
  'outside-file': 9,
  'left-at-old-name': 10,
  'file-changed': 11,
  'disk-change-not-applied': 12,
} as const satisfies Record<CloudConvertWaitingCause, number>;

export interface WaitingRow {
  readonly docId: string;
  readonly path: string;
  readonly reason: string;
  readonly mappedAtOwnPath: boolean;
}

export type PageFileOnDisk =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'file';
      readonly bytes: Uint8Array;
      readonly text: string | null;
      readonly holdsSyncedBytes: boolean;
    }
  | { readonly kind: 'misspelled' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'symlink' }
  | { readonly kind: 'other' }
  | { readonly kind: 'unavailable' };

export interface PageFileObservation {
  readonly docId: string;
  readonly path: string;
  readonly mapped: boolean;
  readonly brainText: string;
  readonly onDisk: PageFileOnDisk;
}

export interface WaitingEvidence {
  readonly rows: readonly WaitingRow[];
  readonly scan: {
    readonly unreadableDocuments: readonly string[];
    readonly unavailableDocuments: readonly string[];
    readonly unsentNameClashes: readonly string[];
  };
  readonly leftOut: readonly string[];
  readonly settled?: {
    readonly pass: LocalFileSyncPass;
    readonly pathOf: (docId: string) => string;
    readonly tolerate: (relPath: string) => boolean;
  };
  readonly pageFiles?: readonly PageFileObservation[];
}

interface Finding {
  readonly cause: CloudConvertWaitingCause;
  readonly path: string;
}

interface PassContext {
  readonly causesOfDoc: (docId: string) => readonly Finding[];
  readonly unreadable: ReadonlySet<string>;
  readonly pathOf: (docId: string) => string;
  readonly tolerate: (relPath: string) => boolean;
}

function causeOfRow(row: WaitingRow): CloudConvertWaitingCause {
  switch (row.reason) {
    case 'external-edit':
    case 'changed-during-publication':
    case 'rename-versus-external-edit':
    case 'publication-destination-changed':
      return row.mappedAtOwnPath ? 'file-changed' : 'outside-file';
    case 'external-deletion':
      return 'disk-change-not-applied';
    case 'invalid-utf8':
      return 'not-utf8';
    case 'unaccounted-file':
    case 'destination-recreated':
    case 'retained-file-changed':
    case 'recovery-required':
      return 'write-interrupted';
    default:
      return row.reason.startsWith('publication-recovery-refused:')
        ? 'write-interrupted'
        : 'unrecognized';
  }
}

function causeOfHeldName(held: HeldName): CloudConvertWaitingCause {
  switch (held.hazard) {
    case 'hard-link':
      return 'hard-link';
    case 'symlink':
      return 'symlink';
    case 'file-type':
      return 'not-a-file';
    case 'name-clash':
      return 'refused-name';
    default:
      held.hazard satisfies LocalDiskNameHazard;
      return 'unportable-name';
  }
}

function causeOfFailure(failure: PublicationFailure): CloudConvertWaitingCause {
  switch (failure.needs?.kind) {
    case 'folder-at-path':
    case 'file-in-path':
      return 'not-a-file';
    case 'link-loop':
      return 'symlink';
    case 'old-folder-on-disk':
      return 'disk-change-not-applied';
    case undefined:
      return 'file-unavailable';
  }
}

const none = (): readonly Finding[] => [];

const PASS_FINDINGS = {
  accepted: none,
  toleratedNamespaceChanges: none,
  claimed: none,
  held: none,
  shadowed: none,
  conflicts: (pass, context) =>
    pass.conflicts.flatMap((docId) =>
      context.unreadable.has(context.pathOf(docId)) ? [] : context.causesOfDoc(docId),
    ),
  namespaceChanges: (pass) =>
    pass.namespaceChanges.map((path) => ({ cause: 'disk-change-not-applied', path })),
  unreadable: (pass) => (pass.unreadable ?? []).map((path) => ({ cause: 'not-utf8', path })),
  heldNames: (pass, context) =>
    (pass.heldNames ?? [])
      .filter((held) => held.kind !== 'file' && !context.tolerate(held.relPath))
      .map((held) => ({ cause: causeOfHeldName(held), path: held.relPath })),
  refusedLinks: (pass) => (pass.refusedLinks ?? []).map((path) => ({ cause: 'symlink', path })),
  fenced: none,
  pendingRetirements: (pass, context) =>
    (pass.pendingRetirements?.blocked ?? []).map((block) => ({
      cause: 'disk-change-not-applied',
      path: block.docId === undefined ? block.name : context.pathOf(block.docId),
    })),
  projection: (pass, context) => [
    ...pass.projection.conflicts.flatMap((docId) =>
      context.unreadable.has(context.pathOf(docId)) ? [] : context.causesOfDoc(docId),
    ),
    ...(pass.projection.failedPublications ?? []).map((failed) => ({
      cause: causeOfFailure(failed),
      path: failed.relPath,
    })),
    ...(pass.projection.heldFolders ?? []).map((held) => ({
      cause: held.reason === 'folder-replaced' ? 'not-a-file' : causeOfFailure(held.failure),
      path: held.relPath,
    })),
  ],
} as const satisfies Record<
  keyof LocalFileSyncPass,
  (pass: LocalFileSyncPass, context: PassContext) => readonly Finding[]
>;

function causeOfPageFile(file: PageFileObservation): CloudConvertWaitingCause | null {
  const { onDisk } = file;
  switch (onDisk.kind) {
    case 'missing':
      return null;
    case 'misspelled':
      return 'refused-name';
    case 'symlink':
      return 'symlink';
    case 'other':
      return 'not-a-file';
    case 'unreadable':
    case 'unavailable':
      return 'file-unavailable';
    case 'file':
      if (onDisk.text === null) return 'not-utf8';
      return file.mapped || onDisk.text === file.brainText ? null : 'outside-file';
  }
}

export interface CloudNames {
  readonly documents: readonly string[];
  readonly attachments: readonly string[];
}

export interface MoveNameClashes {
  readonly blocking: readonly string[];
  readonly unsent: readonly string[];
}

export function moveNameClashes(sent: CloudNames, diskClashes: readonly string[]): MoveNameClashes {
  const sentNames = new Set(
    [...sent.documents, ...sent.attachments].flatMap((path) =>
      path.split('/').map((_, index, segments) => segments.slice(0, index + 1).join('/')),
    ),
  );
  return {
    blocking: findCloudNameCollisions(sent),
    unsent: diskClashes.filter((path) => !sentNames.has(path)),
  };
}

function settledFindings(
  settled: NonNullable<WaitingEvidence['settled']>,
  rows: readonly WaitingRow[],
): readonly Finding[] {
  const rowsByDoc = new Map<string, WaitingRow[]>();
  for (const row of rows) rowsByDoc.set(row.docId, [...(rowsByDoc.get(row.docId) ?? []), row]);
  const { pass } = settled;
  const context: PassContext = {
    causesOfDoc: (docId) => {
      const held = rowsByDoc.get(docId) ?? [];
      const path = settled.pathOf(docId);
      return held.length === 0
        ? [{ cause: 'unrecognized', path }]
        : held.map((row) => ({ cause: causeOfRow(row), path }));
    },
    unreadable: new Set(pass.unreadable ?? []),
    pathOf: settled.pathOf,
    tolerate: settled.tolerate,
  };
  return Object.values(PASS_FINDINGS).flatMap((read) => read(pass, context));
}

function stricter(a: CloudConvertWaitingCause, b: CloudConvertWaitingCause): boolean {
  return CAUSE_PRECEDENCE[a] < CAUSE_PRECEDENCE[b];
}

export function waitingPages(evidence: WaitingEvidence): CloudConvertWaiting {
  const leftOut = new Set(evidence.leftOut);
  const findings: Finding[] = [
    ...evidence.rows.map((row) => ({ cause: causeOfRow(row), path: row.path })),
    ...evidence.scan.unreadableDocuments.map((path) => ({ cause: 'not-utf8' as const, path })),
    ...evidence.scan.unavailableDocuments.map((path) => ({
      cause: 'file-unavailable' as const,
      path,
    })),
    ...evidence.scan.unsentNameClashes.map((path) => ({ cause: 'refused-name' as const, path })),
    ...(evidence.settled === undefined ? [] : settledFindings(evidence.settled, evidence.rows)),
    ...(evidence.pageFiles ?? []).flatMap((file) => {
      const cause = causeOfPageFile(file);
      return cause === null ? [] : [{ cause, path: file.path }];
    }),
  ];
  const byPath = new Map<string, CloudConvertWaitingCause>();
  for (const finding of findings) {
    const kept = byPath.get(finding.path);
    if (kept === undefined || stricter(finding.cause, kept))
      byPath.set(finding.path, finding.cause);
  }
  return mergeCloudConvertWaiting(
    [],
    [...byPath]
      .filter(([path]) => !leftOut.has(path))
      .map(([path, cause]) => ({ cause, paths: [path] })),
  );
}

function carriedHold(
  onDisk: PageFileOnDisk,
  cause: CloudConvertWaitingCause,
  deletedOnDisk: boolean,
): CloudConvertWaitingCause | null {
  switch (onDisk.kind) {
    case 'file':
      return onDisk.text === null ? null : cause;
    case 'misspelled':
    case 'unreadable':
    case 'unavailable':
      return cause;
    case 'missing':
      return deletedOnDisk ? 'disk-change-not-applied' : null;
    case 'symlink':
    case 'other':
      return null;
  }
}

export function pageHolds(
  waiting: CloudConvertWaiting,
  pageFiles: readonly PageFileObservation[],
  rows: readonly WaitingRow[],
): ReadonlyMap<string, CloudConvertWaitingCause> {
  const causes = new Map(
    waiting.flatMap((group) => group.paths.map((path) => [path, group.cause] as const)),
  );
  const deletedOnDisk = new Set(
    rows.filter((row) => row.reason === 'external-deletion').map((row) => row.docId),
  );
  const holds = new Map<string, CloudConvertWaitingCause>();
  for (const file of pageFiles) {
    const cause = causes.get(file.path);
    if (cause === undefined) continue;
    const hold = carriedHold(file.onDisk, cause, deletedOnDisk.has(file.docId));
    if (hold !== null) holds.set(file.docId, hold);
  }
  return holds;
}

export interface HeldFilePaths {
  has(path: string): boolean;
}

export function heldFilePaths(
  held: ReadonlySet<string>,
  mapped: ReadonlyMap<string, string>,
  documents: readonly { readonly docId: string; readonly path: string }[],
): HeldFilePaths {
  const folded = new Set<string>();
  for (const docId of held) {
    const mappedPath = mapped.get(docId);
    if (mappedPath !== undefined) folded.add(cloudFold(mappedPath));
  }
  for (const doc of documents) if (held.has(doc.docId)) folded.add(cloudFold(doc.path));
  return { has: (path) => folded.has(cloudFold(path)) };
}

export function heldDocumentCause(
  rows: readonly WaitingRow[],
  docId: string,
): CloudConvertWaitingCause | null {
  let strictest: CloudConvertWaitingCause | null = null;
  for (const row of rows) {
    if (row.docId !== docId) continue;
    const cause = causeOfRow(row);
    if (strictest === null || stricter(cause, strictest)) strictest = cause;
  }
  return strictest;
}

const FOLDER_SYNC_LISTS_WITHOUT_A_HOLD = {
  unrecognized: false,
  'write-interrupted': false,
  'file-unavailable': true,
  'refused-name': true,
  symlink: true,
  'not-a-file': true,
  'not-utf8': true,
  'unportable-name': true,
  'hard-link': false,
  'outside-file': false,
  'left-at-old-name': false,
  'file-changed': false,
  'disk-change-not-applied': false,
} as const satisfies Record<CloudConvertWaitingCause, boolean>;

export function stillWaitingAfterMove(
  waiting: CloudConvertWaiting,
  carriedHolds: ReadonlyMap<string, CloudConvertWaitingCause>,
): CloudConvertWaiting {
  return mergeCloudConvertWaiting(
    [],
    waiting.flatMap((group) =>
      group.paths.flatMap((path) => {
        const cause =
          carriedHolds.get(path) ??
          (FOLDER_SYNC_LISTS_WITHOUT_A_HOLD[group.cause] ? group.cause : undefined);
        return cause === undefined ? [] : [{ cause, paths: [path] }];
      }),
    ),
  );
}

const SEED_SKIP_CAUSE = {
  absent: null,
  refused: 'not-a-file',
  unreadable: 'file-unavailable',
  'not-a-document': 'refused-name',
  'document-path': null,
  'name-mismatch': 'refused-name',
  'spelling-mismatch': 'refused-name',
  duplicate: 'refused-name',
  'missing-asset-id': null,
  'invalid-asset': null,
  'link-differs': null,
} as const satisfies Record<SeedSkipReason, CloudConvertWaitingCause | null>;

export function notConnectedBySeed(documents: {
  readonly skipped: readonly SeedSkip[];
  readonly held: readonly string[];
}): CloudConvertWaiting {
  const held = new Set(documents.held);
  return mergeCloudConvertWaiting(
    [],
    documents.skipped.flatMap((skip) => {
      const cause = SEED_SKIP_CAUSE[skip.reason];
      return cause === null || held.has(skip.relPath) ? [] : [{ cause, paths: [skip.relPath] }];
    }),
  );
}
