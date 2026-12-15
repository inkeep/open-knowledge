import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
  publicApiCallNotSent,
  publicApiRefusalSavedChanges,
} from '@inkeep/openknowledge-core/public-api';
import type { DocumentItem, ServerInfoSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { currentAccountSession } from '../lib/account-session';
import { callBrainApi, connectBrainApi } from '../lib/brain-api-support';
import {
  getBrowserBrainPrincipal,
  publicApiBrainId,
  resolveStorageNamespace,
} from '../lib/brain-capabilities';
import { filePathToDocName } from '../lib/doc-hash';
import { currentBrainPublicApiDestination } from '../lib/public-api-client';
import { publicApiCall, publicApiWriteDidNotApply } from '../lib/public-api-failure';
import {
  prepareRecoveredEditSave,
  type RecoveredEdit,
  type RecoveryScope,
  releaseUnappliedRecoveredEditSave,
} from './recovered-edits';

const createRecoveredDocument = publicApiCall((api) => api.brains.documents.create);
const getRecoveredDocument = publicApiCall((api) => api.brains.documents.content.get);
const lookupRecoveredDocument = publicApiCall((api) => api.brains.documents.content.lookup);

export type RecoveryDocumentCreation = NonNullable<ServerInfoSuccess['documentCreation']>;

export class RecoveryDestinationChangedError extends Error {
  constructor() {
    super('Recovery destination changed');
    this.name = 'RecoveryDestinationChangedError';
    publicApiCallNotSent(this);
  }
}

interface RecoveryBrain {
  documentCreation: RecoveryDocumentCreation | null;
  readonly brainId: string | null;
  readonly destination: string | null;
  readonly accountSession: number;
}

const brains = new Map<string, RecoveryBrain>();
const listeners = new Map<string, Set<() => void>>();

function notifyRecoveryBrain(key: string): void {
  for (const notify of listeners.get(key) ?? []) notify();
}

function currentDestination(): string | null {
  const destination = currentBrainPublicApiDestination();
  return destination === undefined ? null : JSON.stringify(destination);
}

function ownsCurrentBrain(scope: RecoveryScope, brain: RecoveryBrain): boolean {
  return (
    brain.brainId !== null &&
    brain.destination !== null &&
    resolveStorageNamespace() === scope.namespace &&
    publicApiBrainId() === brain.brainId &&
    (getBrowserBrainPrincipal()?.id ?? undefined) === scope.accountId &&
    currentAccountSession() === brain.accountSession &&
    currentDestination() === brain.destination
  );
}

function scopeKey(scope: RecoveryScope): string {
  return JSON.stringify([scope.namespace, scope.accountId ?? null]);
}

export function registerRecoveryBrain(scope: RecoveryScope): () => void {
  const key = scopeKey(scope);
  const registered = {
    documentCreation: null,
    brainId: publicApiBrainId(),
    destination: currentDestination(),
    accountSession: currentAccountSession(),
  };
  brains.set(key, registered);
  notifyRecoveryBrain(key);
  return () => {
    if (brains.get(key) === registered) {
      brains.delete(key);
      notifyRecoveryBrain(key);
    }
  };
}

export function setRecoveryDocumentCreation(
  scope: RecoveryScope,
  policy: RecoveryDocumentCreation | undefined,
): void {
  const brain = brains.get(scopeKey(scope));
  if (!brain) return;
  brain.documentCreation = policy ?? null;
  notifyRecoveryBrain(scopeKey(scope));
}

export function recoveryDocumentCreation(scope: RecoveryScope): RecoveryDocumentCreation | null {
  const brain = brains.get(scopeKey(scope));
  return brain && ownsCurrentBrain(scope, brain) ? brain.documentCreation : null;
}

export function subscribeRecoveryDocumentCreation(
  scope: RecoveryScope,
  notify: () => void,
): () => void {
  const key = scopeKey(scope);
  let subscribed = listeners.get(key);
  if (!subscribed) {
    subscribed = new Set();
    listeners.set(key, subscribed);
  }
  let observed = recoveryDocumentCreation(scope);
  const listener = () => {
    const next = recoveryDocumentCreation(scope);
    if (next === observed) return;
    observed = next;
    notify();
  };
  subscribed.add(listener);
  return () => {
    subscribed.delete(listener);
    if (subscribed.size === 0 && listeners.get(key) === subscribed) listeners.delete(key);
  };
}

export function ownsRecoveryBrain(scope: RecoveryScope): boolean {
  const brain = brains.get(scopeKey(scope));
  return brain !== undefined && ownsCurrentBrain(scope, brain);
}

function recoveredDocumentPath(edit: RecoveredEdit, recovered: string, suffix: number): string {
  const numbered = `${recovered}${suffix === 1 ? '' : ` ${suffix}`}`;
  if (edit.editorKind === undefined || edit.editorKind === 'markdown')
    return `${edit.docName} (${recovered})${suffix === 1 ? '' : ` ${suffix}`}.md`;
  const slash = edit.docName.lastIndexOf('/');
  const folder = slash < 0 ? '' : edit.docName.slice(0, slash + 1);
  const leaf = edit.docName.slice(slash + 1);
  const dot = leaf.lastIndexOf('.');
  if (dot > 0) return `${folder}${leaf.slice(0, dot)} (${numbered})${leaf.slice(dot)}`;
  return `${folder}${numbered}/${leaf}`;
}

export interface SavedRecoveredDocument {
  readonly docName: string;
  readonly path: DocumentPath;
}

function savedDocument(path: string): SavedRecoveredDocument {
  return { docName: filePathToDocName(path), path: DocumentPathSchema.parse(path) };
}

export async function saveRecoveredEditAsDocument(
  scope: RecoveryScope,
  edit: RecoveredEdit,
): Promise<SavedRecoveredDocument> {
  const registered = brains.get(scopeKey(scope));
  if (!registered) throw new RecoveryDestinationChangedError();
  const assertCurrentBrain = () => {
    if (brains.get(scopeKey(scope)) !== registered || !ownsCurrentBrain(scope, registered))
      throw new RecoveryDestinationChangedError();
  };
  assertCurrentBrain();
  if (recoveryDocumentCreation(scope)?.initialContent !== true)
    throw new RecoveryDestinationChangedError();
  const connection = await connectBrainApi('except-outputs', {
    beforeSend: assertCurrentBrain,
  });
  if (connection.brainId !== registered.brainId) throw new RecoveryDestinationChangedError();
  const recovered = t`recovered`;
  for (let suffix = 1; ; suffix++) {
    const attempt = await prepareRecoveredEditSave(
      scope,
      edit.id,
      recoveredDocumentPath(edit, recovered, suffix),
    );
    if (attempt === undefined) throw new RecoveryDestinationChangedError();
    const { path, idempotencyKey } = attempt;
    const verifyOriginalPath = async () => {
      assertCurrentBrain();
      const current = await callBrainApi(lookupRecoveredDocument, connection, (lookup, brainId) =>
        lookup({ brainId, path }),
      );
      if (current.document.path !== path || current.content !== edit.markdown)
        throw new RecoveryDestinationChangedError();
      return savedDocument(path);
    };
    if (attempt.status === 'expired') return verifyOriginalPath();
    let created: DocumentItem;
    try {
      assertCurrentBrain();
      const result = await callBrainApi(createRecoveredDocument, connection, (create, brainId) =>
        create({ brainId, path, content: edit.markdown, idempotencyKey }),
      );
      created = result.document;
    } catch (error) {
      const failure = classifyPublicApiError(error);
      if (failure.defined && publicApiRefusalSavedChanges(failure.data))
        return verifyOriginalPath();
      const released =
        publicApiWriteDidNotApply(failure) &&
        (await releaseUnappliedRecoveredEditSave(scope, edit.id, idempotencyKey));
      if (
        failure.defined &&
        isPublicApiAnswerObject(failure.data) &&
        failure.data.reason === 'already_exists'
      ) {
        if (released) continue;
        return verifyOriginalPath();
      }
      throw error;
    }
    if (attempt.status === 'new') return savedDocument(created.path);
    const current = await callBrainApi(getRecoveredDocument, connection, (get, brainId) =>
      get({ brainId, documentId: created.id }),
    );
    if (current.document.id !== created.id || current.content !== edit.markdown)
      throw new RecoveryDestinationChangedError();
    return savedDocument(current.document.path);
  }
}
