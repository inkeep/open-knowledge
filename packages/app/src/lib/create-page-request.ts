import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { retryAfterMs } from '@inkeep/openknowledge-core/public-api';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import {
  type CreatePageRequest,
  CreatePageSuccessSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { notePageCreatedHere } from '@/editor/pages-created-here';
import { connectBrainApi } from '@/lib/brain-api-support';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { sendKeyedFileChange } from '@/lib/keyed-file-change';
import { KEYED_FILE_CHANGE_TIMING } from '@/lib/keyed-file-change-timing';
import { messageText, namedMessage } from '@/lib/named-message';
import {
  claimPendingBrainPage,
  type PendingPageName,
  pendingPageDestination,
} from '@/lib/pending-brain-pages';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import { noteFileCreated } from '@/lib/proactive-cards-store';
import type { BrainRequestScope } from '@/lib/public-api-client';
import { thrownWriteMayHaveApplied, writeOutcomeUnknown } from '@/lib/public-api-failure';
import {
  isWorkspaceStorageRefusal,
  recheckStorageLimit,
  storageLimitRefusing,
} from '@/lib/workspace-storage-refusal';
import { isFailedOpenRefusal, isNameTakenRefusal } from './parse-api-error';
import { parseServerResponse } from './parse-server-response';

export type CreatePageError =
  | {
      kind: 'http';
      status: number;
      title?: string;
      noticeTitle?: ReactElement;
      brainOpenFailed?: true;
      outOfStorage?: true;
      nameTaken?: true;
      retryAfterMs?: number;
    }
  | { kind: 'unconfirmed'; committed?: true; documentId?: string }
  | { kind: 'network'; notSent?: true };

type PendingPageRefusal = {
  kind: 'http';
  status: number;
  title: string;
  noticeTitle?: ReactElement;
};

export type CreatePageResult =
  | { ok: true; path: DocumentPath; documentId?: string }
  | { ok: false; error: CreatePageError };

export function pendingPageRefusal(
  path: string,
  reason: Extract<PendingPageName, { kind: 'refused' }>['reason'],
): PendingPageRefusal {
  const namedRefusal = (descriptor: MessageDescriptor): PendingPageRefusal => {
    const message = namedMessage(descriptor, { fileName: path });
    return { kind: 'http', status: 400, title: messageText(message), noticeTitle: message.rich };
  };
  switch (reason) {
    case 'invalid':
      return namedRefusal(msg({ message: "{fileName} can't be used as a file name." }));
    case 'reserved':
      return { kind: 'http', status: 400, title: t`That name is reserved. Choose another.` };
    case 'secret':
      return namedRefusal(
        msg({
          message:
            "{fileName} looks like a credentials file, which a brain doesn't store. Choose another name.",
        }),
      );
    case 'after-setup':
      return { kind: 'http', status: 501, title: brainSetupUnavailableCopy() };
  }
}

export function pendingPageTakenRefusal(
  path: string,
  docName: string,
  by: string,
): PendingPageRefusal {
  if (by === docName)
    return { kind: 'http', status: 409, title: t`Something with that name already exists.` };
  const message = namedMessage(
    msg({
      message:
        '{fileName} clashes with {clashesWith}, whose name differs only by letter case or accents.',
    }),
    { fileName: path, clashesWith: by },
  );
  return { kind: 'http', status: 409, title: messageText(message), noticeTitle: message.rich };
}

async function createPendingBrainPage(brainId: string, path: string): Promise<CreatePageResult> {
  const name = pendingPageDestination(path);
  if (name.kind === 'refused') return { ok: false, error: pendingPageRefusal(path, name.reason) };
  const { docName } = name;
  const claim = await claimPendingBrainPage(brainId, docName);
  switch (claim.kind) {
    case 'setup-finished':
      return createPageRequest({ path });
    case 'taken':
      return { ok: false, error: pendingPageTakenRefusal(path, docName, claim.by) };
    case 'project-changed':
    case 'unlisted':
      return { ok: false, error: { kind: 'http', status: 409, title: t`Failed to create page` } };
    case 'claimed':
      notePageCreatedHere(docName);
      noteFileCreated();
      emitDocumentsChanged(['files']);
      return { ok: true, path: docName };
  }
}

export interface CreatePageAttempt {
  readonly callerManagedKey?: string;
  readonly recovering?: boolean;
  readonly signal?: AbortSignal;
  readonly madeDuringSetup?: true;
}

function retryAfterAnswer(res: Response): { retryAfterMs?: number } {
  if (res.status !== 429 && res.status !== 503) return {};
  const wait = retryAfterMs(res.headers.get('Retry-After'), Date.now());
  return wait === undefined ? {} : { retryAfterMs: wait };
}

export async function createPageRequest(
  args: Pick<CreatePageRequest, 'path'>,
  scope?: BrainRequestScope,
  attempt: CreatePageAttempt = {},
): Promise<CreatePageResult> {
  const pendingBrain = presentedPendingBrain();
  if (pendingBrain !== null) return createPendingBrainPage(pendingBrain, args.path);
  if (storageLimitRefusing('createDocument') !== null) {
    recheckStorageLimit();
    return { ok: false, error: { kind: 'http', status: 507, outOfStorage: true } };
  }
  const requestBody: Pick<CreatePageRequest, 'path'> = { path: args.path };
  const createStartedInScopeGeneration = getBrainScopeGeneration();

  let res: Response;
  try {
    res = await sendKeyedFileChange(
      '/api/create-page',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        ...(scope === undefined ? {} : { scope }),
        ...(attempt.callerManagedKey === undefined
          ? {}
          : { idempotencyKey: attempt.callerManagedKey }),
        ...(attempt.signal === undefined ? {} : { signal: attempt.signal }),
      },
      attempt.callerManagedKey === undefined
        ? undefined
        : { ...KEYED_FILE_CHANGE_TIMING, retryDelaysMs: [] },
    );
  } catch (err) {
    console.warn('[create-page-request] create failed:', err);
    return {
      ok: false,
      error: thrownWriteMayHaveApplied(err)
        ? { kind: 'network' }
        : { kind: 'network', notSent: true },
    };
  }

  if (writeOutcomeUnknown(res)) return { ok: false, error: { kind: 'unconfirmed' } };

  let createdPath: DocumentPath;
  let documentId: string | undefined;
  try {
    const parsed = await parseServerResponse(res, '');
    if (!parsed.ok) {
      if (
        typeof parsed.body === 'object' &&
        parsed.body !== null &&
        'committed' in parsed.body &&
        parsed.body.committed === true
      )
        return { ok: false, error: { kind: 'unconfirmed', committed: true } };
      return {
        ok: false,
        error: {
          kind: 'http',
          status: res.status,
          title: parsed.title || undefined,
          ...(isFailedOpenRefusal(parsed.body) ? { brainOpenFailed: true as const } : {}),
          ...(isWorkspaceStorageRefusal(parsed.body) ? { outOfStorage: true as const } : {}),
          ...(res.status === 409 && isNameTakenRefusal(parsed.body)
            ? { nameTaken: true as const }
            : {}),
          ...retryAfterAnswer(res),
        },
      };
    }
    const success = CreatePageSuccessSchema.safeParse(parsed.body);
    if (!success.success) {
      console.warn('[create-page-request] invalid success response:', {
        bodyType:
          parsed.body === null ? 'null' : Array.isArray(parsed.body) ? 'array' : typeof parsed.body,
        issues: success.error.issues.map(({ code, path }) => ({ code, path })),
      });
      return { ok: false, error: { kind: 'unconfirmed' } };
    }
    createdPath = storedDocumentPath(success.data.docName);
    const id = success.data.documentId;
    if (typeof id === 'string' && id.length > 0) documentId = id;
    if (attempt.recovering) {
      if (documentId === undefined)
        return { ok: false, error: { kind: 'unconfirmed', committed: true } };
      const { api, brainId } = await connectBrainApi('full', scope === undefined ? {} : { scope });
      const current = await api.brains.documents.get(
        { brainId, documentId },
        attempt.signal === undefined ? {} : { signal: attempt.signal },
      );
      if (current.id !== documentId || current.documentType !== 'markdown')
        return { ok: false, error: { kind: 'unconfirmed', committed: true, documentId } };
      createdPath = storedDocumentPath(current.path);
    }
    if (
      fileRouteOfName(args.path) === 'page' &&
      getBrainScopeGeneration() === createStartedInScopeGeneration
    ) {
      notePageCreatedHere(createdPath);
    }
  } catch (err) {
    console.warn('[create-page-request] response unreadable:', err);
    if (documentId !== undefined)
      return { ok: false, error: { kind: 'unconfirmed', committed: true, documentId } };
    return {
      ok: false,
      error: res.ok ? { kind: 'unconfirmed' } : { kind: 'http', status: res.status },
    };
  }
  if (
    attempt.madeDuringSetup !== true &&
    getBrainScopeGeneration() === createStartedInScopeGeneration
  ) {
    noteFileCreated();
  }
  return { ok: true, path: createdPath, ...(documentId === undefined ? {} : { documentId }) };
}
