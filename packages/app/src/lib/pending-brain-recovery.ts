import {
  classifyPublicApiError,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import * as Y from 'yjs';
import {
  clearAccountBoundCopy,
  readAccountBoundState,
  withAccountBoundCopy,
  writeAccountBoundCopy,
} from '@/editor/account-bound-copy-io';
import { type AccountBoundCopy, listAccountBoundCopies } from '@/editor/client-persistence';
import {
  forgetPendingDocuments,
  markPendingDocuments,
  pendingDocumentsRecord,
  pendingDocumentsRecords,
} from '@/editor/pending-document-sync';
import {
  draftsLeftByPendingMoves,
  forgetPendingDraftChanges,
  type PendingDraftScope,
} from '@/editor/pending-draft-moves';
import type { DocumentMarkdownForm } from '@/editor/recovered-edits-preservation';
import { bytesToBase64 } from '@/lib/bytes-to-base64';
import { downloadMarkdown } from './download-markdown';
import {
  discardPendingBrain,
  noteCopyDelivered,
  notePendingWriting,
  preparePendingBrainWrite,
  readPendingBrains,
  recordUnappliedBrainWrite,
  rememberSetupPageReceipt,
  takesPendingWriting,
  type WritingCarryTarget,
} from './pending-brain-record';
import { pendingWritingCopyKey } from './pending-brain-record-state';
import { publicApiWriteDidNotApply } from './public-api-failure';
import { cloudAccountRef, cloudBrainStorageScope } from './storage-scope';

export interface PendingWritingPage {
  readonly documentPath: string;
  readonly branch: string;
}

export interface PendingWritingFile {
  readonly documentPath: string;
  readonly markdown: string;
}

export class PendingWritingTargetOccupiedError extends Error {
  readonly documentPaths: readonly string[];

  constructor(brainId: string, documentPaths: readonly string[]) {
    super(
      `Brain ${brainId} already holds other writing for ${documentPaths.join(', ')} on this device, so copying this writing there would merge two drafts`,
    );
    this.name = 'PendingWritingTargetOccupiedError';
    this.documentPaths = documentPaths;
  }
}

export class PendingWritingTargetUnrecordedError extends Error {
  constructor(brainId: string) {
    super(
      `Brain ${brainId} has no pending record on this device to take the writing, so the writing was not moved`,
    );
    this.name = 'PendingWritingTargetUnrecordedError';
  }
}

export class PendingWritingMarkFailedError extends Error {
  constructor(brainId: string) {
    super(
      `The pages copied into Brain ${brainId} could not be marked for sync, so the writing was kept where it was`,
    );
    this.name = 'PendingWritingMarkFailedError';
  }
}

export class PendingWritingHandOffError extends Error {
  constructor(brainId: string) {
    super(
      `Brain ${brainId}'s pending record did not take the writing, so the writing was kept where it was`,
    );
    this.name = 'PendingWritingHandOffError';
  }
}

export class PendingWritingSourceNotClearedError extends Error {
  readonly documentPaths: readonly string[];

  constructor(brainId: string, documentPaths: readonly string[], cause: unknown) {
    super(
      `The writing reached its new Brain, but the copies left under Brain ${brainId} could not be cleared; moving again finishes the clean-up`,
      { cause },
    );
    this.name = 'PendingWritingSourceNotClearedError';
    this.documentPaths = documentPaths;
  }
}

export class PendingWritingUnreadableError extends Error {
  readonly documentPaths: readonly string[];
  readonly arrived: readonly string[];

  constructor(brainId: string, documentPaths: readonly string[], arrived: readonly string[] = []) {
    super(
      `Some writing kept for Brain ${brainId} could not be read on this device, so it was not moved: ${documentPaths.join(', ')}`,
    );
    this.name = 'PendingWritingUnreadableError';
    this.documentPaths = documentPaths;
    this.arrived = arrived;
  }
}

export class PendingWritingPartlyMovedError extends Error {
  readonly arrived: readonly string[];

  constructor(brainId: string, arrived: readonly string[], cause: unknown) {
    super(
      `Moving the writing kept for Brain ${brainId} stopped after ${arrived.length} page(s); the rest is still on this device`,
      { cause },
    );
    this.name = 'PendingWritingPartlyMovedError';
    this.arrived = arrived;
  }
}

function draftScopeOf(accountId: string, brainId: string): PendingDraftScope {
  return { accountId, storageScope: cloudBrainStorageScope(cloudAccountRef(accountId), brainId) };
}

async function writingCopies(
  accountId: string,
  brainId: string,
): Promise<readonly AccountBoundCopy[]> {
  const scope = draftScopeOf(accountId, brainId);
  const left = draftsLeftByPendingMoves(scope);
  return (await listAccountBoundCopies(scope.storageScope, accountId)).filter(
    (copy) => !left.has(copy.documentPath),
  );
}

export async function listPendingWriting(
  accountId: string,
  brainId: string,
): Promise<readonly PendingWritingPage[]> {
  return (await writingCopies(accountId, brainId)).map(({ documentPath, branch }) => ({
    documentPath,
    branch,
  }));
}

export class PendingWritingReaderLoadError extends Error {}

async function readPageMarkdown(copy: AccountBoundCopy): Promise<string | null> {
  const { documentMarkdownForms } = await import('@/editor/recovered-edits-preservation').catch(
    (cause: unknown) => {
      throw new PendingWritingReaderLoadError('Could not load the saved writing reader', { cause });
    },
  );
  return withAccountBoundCopy(copy, (doc) =>
    pageMarkdown(copy.documentPath, documentMarkdownForms(doc)),
  );
}

function pageMarkdown(documentPath: string, forms: readonly DocumentMarkdownForm[]): string {
  const [only] = forms;
  if (only === undefined) return '';
  if (forms.length === 1) return only.markdown;
  return forms
    .map(
      ({ view, markdown }) =>
        `## ${documentPath} (${view === 'source' ? 'version from the source view' : 'version from the visual editor'})\n\n${markdown}`,
    )
    .join('\n');
}

export async function pendingWritingFiles(
  accountId: string,
  brainId: string,
): Promise<readonly PendingWritingFile[]> {
  const files: PendingWritingFile[] = [];
  for (const copy of await writingCopies(accountId, brainId)) {
    const markdown = await readPageMarkdown(copy);
    if (markdown !== null && markdown.length > 0)
      files.push({ documentPath: copy.documentPath, markdown });
  }
  return files;
}

export function pendingWritingDownload(
  files: readonly PendingWritingFile[],
): PendingWritingFile | null {
  const [only] = files;
  if (only === undefined) return null;
  if (files.length === 1) return only;
  return {
    documentPath: 'pages',
    markdown: files
      .map(({ documentPath, markdown }) => `# ${documentPath}\n\n${markdown}`)
      .join('\n'),
  };
}

export async function downloadPendingWriting(
  accountId: string,
  brainId: string,
  brainName: string,
): Promise<boolean> {
  const download = pendingWritingDownload(await pendingWritingFiles(accountId, brainId));
  if (download === null) return false;
  const page = download.documentPath.split('/').at(-1) ?? download.documentPath;
  downloadMarkdown(`${brainName.replaceAll('/', ' ')} ${page}`, download.markdown, 'draft');
  return true;
}

async function clearWriting(accountId: string, brainId: string): Promise<void> {
  const scope = draftScopeOf(accountId, brainId);
  for (const copy of await listAccountBoundCopies(scope.storageScope, accountId))
    await clearAccountBoundCopy(copy);
  if (!forgetPendingDraftChanges(scope))
    throw new Error(`The draft changes of Brain ${brainId} could not be cleared`);
  for (const record of pendingDocumentsRecords(scope.storageScope))
    if (!forgetPendingDocuments(record))
      throw new Error(`The pending sync record of Brain ${brainId} could not be cleared`);
}

export async function discardPendingWriting(accountId: string, brainId: string): Promise<void> {
  await clearWriting(accountId, brainId);
  discardPendingBrain(accountId, brainId);
}

function contains(state: Uint8Array, held: Uint8Array): boolean {
  const have = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(state));
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVectorFromUpdate(held)))
    if ((have.get(client) ?? 0) < clock) return false;
  return true;
}

export async function moveFailedWritingToBrain(
  accountId: string,
  fromBrainId: string,
  toBrainId: string,
): Promise<readonly string[]> {
  if (!takesPendingWriting(accountId, toBrainId))
    throw new PendingWritingTargetUnrecordedError(toBrainId);
  const sources: { readonly copy: AccountBoundCopy; readonly state: Uint8Array }[] = [];
  const unreadable: string[] = [];
  for (const copy of await writingCopies(accountId, fromBrainId)) {
    const state = await readAccountBoundState(copy).catch((error: unknown) => {
      console.warn('[pending-brain] a kept copy could not be read', error);
      unreadable.push(copy.documentPath);
      return null;
    });
    if (state !== null) sources.push({ copy, state });
  }
  if (unreadable.length > 0) throw new PendingWritingUnreadableError(fromBrainId, unreadable);
  const bySource = new Map(
    sources.map((source) => [pendingWritingCopyKey(source.copy), source.state]),
  );
  const occupied: string[] = [];
  const target = draftScopeOf(accountId, toBrainId);
  for (const held of await listAccountBoundCopies(target.storageScope, accountId)) {
    const source = bySource.get(pendingWritingCopyKey(held));
    if (source === undefined) continue;
    const heldState = await readAccountBoundState(held);
    if (heldState !== null && !contains(source, heldState) && !contains(heldState, source))
      occupied.push(held.documentPath);
  }
  if (occupied.length > 0) throw new PendingWritingTargetOccupiedError(toBrainId, occupied);
  const written = sources.map(({ copy }) => ({ ...copy, storageScope: target.storageScope }));
  const branches = [...new Set(sources.map(({ copy }) => copy.branch))];
  try {
    for (const { copy, state } of sources)
      await writeAccountBoundCopy({ ...copy, storageScope: target.storageScope }, state);
    for (const branch of branches) {
      const marked = markPendingDocuments(
        pendingDocumentsRecord(target.storageScope, branch),
        sources.filter(({ copy }) => copy.branch === branch).map(({ copy }) => copy.documentPath),
      );
      if (!marked) throw new PendingWritingMarkFailedError(toBrainId);
    }
    if (sources.length > 0) {
      const wroteAt = readPendingBrains(accountId).find(
        (record) => record.brainId === fromBrainId,
      )?.wroteAt;
      notePendingWriting(accountId, toBrainId, wroteAt ?? Date.now());
      const handedOver = readPendingBrains(accountId).find(
        (record) => record.brainId === toBrainId,
      )?.wroteAt;
      if (handedOver === null || handedOver === undefined)
        throw new PendingWritingHandOffError(toBrainId);
    }
  } catch (error) {
    await withdrawCopies(target, written, branches);
    throw error;
  }
  const documentPaths = [...new Set(sources.map(({ copy }) => copy.documentPath))];
  try {
    await clearWriting(accountId, fromBrainId);
  } catch (error) {
    throw new PendingWritingSourceNotClearedError(fromBrainId, documentPaths, error);
  }
  discardPendingBrain(accountId, fromBrainId);
  return documentPaths;
}

async function withdrawCopies(
  scope: PendingDraftScope,
  copies: readonly AccountBoundCopy[],
  branches: readonly string[],
): Promise<void> {
  try {
    for (const copy of copies) await clearAccountBoundCopy(copy);
    for (const branch of branches)
      forgetPendingDocuments(pendingDocumentsRecord(scope.storageScope, branch));
  } catch (error) {
    console.warn('[pending-brain] the copies of a failed move could not be withdrawn', error);
  }
}

async function importWritingPage(
  api: PublicApiClient,
  brainId: string,
  copy: AccountBoundCopy,
  fromBrainId: string,
  markdown: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(markdown);
  const path = copy.documentPath;
  const digest = await sha256Hex(bytes);
  const request = JSON.stringify([brainId, copy.branch, path, digest]);
  const attempt = preparePendingBrainWrite(copy.accountId, fromBrainId, request);
  if (attempt === undefined) throw new PendingWritingMarkFailedError(brainId);
  const verifyPath = async (assignedPath: string) => {
    const current = await api.brains.documents.content.lookup({ brainId, path: assignedPath });
    if (current.document.path !== assignedPath || current.content !== markdown)
      throw new PendingWritingTargetOccupiedError(brainId, [copy.documentPath]);
    return assignedPath;
  };
  if (attempt.status === 'verify') return verifyPath(attempt.verifyPath ?? path);
  const { body: imported } = await api.brains.files
    .import({
      brainId,
      path,
      base64: bytesToBase64(bytes),
      idempotencyKey: attempt.idempotencyKey,
    })
    .catch((error: unknown) => {
      if (publicApiWriteDidNotApply(classifyPublicApiError(error)))
        recordUnappliedBrainWrite(
          copy.accountId,
          fromBrainId,
          request,
          attempt.idempotencyKey,
          'new-key',
        );
      throw error;
    });
  if (imported.kind === 'unknown') {
    const assigned = imported.raw.path;
    const verify = typeof assigned === 'string' && assigned.length > 0 ? assigned : path;
    rememberSetupPageReceipt(copy.accountId, fromBrainId, request, attempt.idempotencyKey, {
      verifyPath: verify,
    });
    return verifyPath(verify);
  }
  if (imported.kind === 'document') {
    if (attempt.status === 'new') return imported.path;
    const current = await api.brains.documents.content.get({ brainId, documentId: imported.id });
    if (current.document.id !== imported.id || current.content !== markdown)
      throw new PendingWritingTargetOccupiedError(brainId, [copy.documentPath]);
    return current.document.path;
  }
  if (attempt.status === 'new') return imported.path;
  const current = await api.brains.assets.get({ brainId, assetId: imported.id });
  if (current.id !== imported.id || current.status !== 'complete' || current.sha256 !== digest)
    throw new PendingWritingTargetOccupiedError(brainId, [copy.documentPath]);
  return current.path;
}

function deliveredInto(accountId: string, fromBrainId: string, toBrainId: string) {
  const record = readPendingBrains(accountId).find(
    (candidate) => candidate.brainId === fromBrainId,
  );
  return record?.phase === 'failed' && record.carriedTo?.brainId === toBrainId
    ? record.carriedTo
    : undefined;
}

export async function moveFailedWritingInto(
  accountId: string,
  fromBrainId: string,
  target: WritingCarryTarget,
  api: PublicApiClient,
): Promise<readonly string[]> {
  if (takesPendingWriting(accountId, target.brainId))
    return moveFailedWritingToBrain(accountId, fromBrainId, target.brainId);
  const copies = await writingCopies(accountId, fromBrainId);
  const prior = deliveredInto(accountId, fromBrainId, target.brainId);
  const delivered = new Set(prior?.deliveredCopies);
  const arrived = copies
    .filter((copy) => delivered.has(pendingWritingCopyKey(copy)))
    .map((copy) => prior?.renamedCopies?.[pendingWritingCopyKey(copy)] ?? copy.documentPath);
  const unreadable: string[] = [];
  for (const copy of copies) {
    const key = pendingWritingCopyKey(copy);
    if (delivered.has(key)) continue;
    let markdown: string | null;
    try {
      markdown = await readPageMarkdown(copy);
    } catch (error) {
      if (error instanceof PendingWritingReaderLoadError)
        throw new PendingWritingPartlyMovedError(fromBrainId, arrived, error);
      console.warn('[pending-brain] a kept copy could not be read', error);
      unreadable.push(copy.documentPath);
      continue;
    }
    if (markdown === null) continue;
    let assigned: string;
    try {
      assigned = await importWritingPage(api, target.brainId, copy, fromBrainId, markdown);
    } catch (error) {
      throw new PendingWritingPartlyMovedError(fromBrainId, arrived, error);
    }
    arrived.push(assigned);
    noteCopyDelivered(
      accountId,
      fromBrainId,
      target.brainId,
      key,
      assigned === copy.documentPath ? undefined : assigned,
    );
  }
  if (unreadable.length > 0)
    throw new PendingWritingUnreadableError(fromBrainId, unreadable, arrived);
  try {
    await clearWriting(accountId, fromBrainId);
  } catch (error) {
    throw new PendingWritingSourceNotClearedError(fromBrainId, arrived, error);
  }
  discardPendingBrain(accountId, fromBrainId);
  return arrived;
}
