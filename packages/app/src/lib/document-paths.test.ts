import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  classifyPublicApiError,
  publicApiCallMayHaveApplied,
  publicApiNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test } from 'vitest';
import {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  cancelScheduledPageListRefresh,
  endPageListRefresh,
  schedulePageListRefresh,
  showSoleDocument,
} from '@/editor/page-list-cache';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { scopeCutOf } from '@/lib/public-api-client';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { documentPathOf } from './document-paths';

afterEach(() => {
  __resetPageListCacheForTests();
});

async function missingResource(read: Promise<unknown>): Promise<string | undefined> {
  try {
    await read;
  } catch (error) {
    return publicApiNotFoundResource(error);
  }
  return 'found';
}

async function lookupOutcome(read: Promise<unknown>): Promise<string> {
  try {
    await read;
  } catch (error) {
    const missing = publicApiNotFoundResource(error);
    if (missing !== undefined) return `missing ${missing}`;
    return publicApiCallMayHaveApplied(classifyPublicApiError(error))
      ? 'failed after sending'
      : 'failed before sending';
  }
  return 'found';
}

function settledWithin(read: Promise<unknown>): Promise<'settled' | 'pending'> {
  return Promise.race([
    read.then(
      () => 'settled' as const,
      () => 'settled' as const,
    ),
    new Promise<'pending'>((resolve) => queueMicrotask(() => resolve('pending'))),
  ]);
}

describe('documentPathOf', () => {
  test('answers each listed document with the one path the listing names for it', async () => {
    publishListedDocuments([
      'notes/plan.md',
      'guides/setup.mdx',
      'pair/foo.md',
      'pair/foo.mdx',
      'beta.md.md',
      'Makefile',
    ]);
    expect(
      await Promise.all(
        [
          'notes/plan.md',
          'guides/setup.mdx',
          'pair/foo.md',
          'pair/foo.mdx',
          'beta.md.md',
          'Makefile',
        ].map((docName) => documentPathOf(docName)),
      ),
    ).toEqual([
      'notes/plan.md',
      'guides/setup.mdx',
      'pair/foo.md',
      'pair/foo.mdx',
      'beta.md.md',
      'Makefile',
    ]);
  });

  test('a name the listing does not hold is a missing document', async () => {
    publishListedDocuments(['beta.md.md']);
    expect(await missingResource(documentPathOf('beta'))).toBe('document');
    expect(await missingResource(documentPathOf('beta.md'))).toBe('document');
  });

  test('waits while a page-list refresh is in flight, then answers from the listing it lands', async () => {
    const refresh = beginPageListRefresh();
    const read = documentPathOf('guides/setup.mdx');
    expect(await settledWithin(read)).toBe('pending');
    publishListedDocuments(['guides/setup.mdx'], { authoritative: false });
    expect(await read).toBe('guides/setup.mdx');

    const unlisted = documentPathOf('notes/gone.md');
    publishListedDocuments(['guides/setup.mdx'], { authoritative: false });
    expect(await settledWithin(unlisted)).toBe('pending');
    publishListedDocuments(['guides/setup.mdx']);
    expect(await missingResource(unlisted)).toBe('document');
    endPageListRefresh(refresh);
  });

  test('a saved listing with no refresh in flight cannot vouch that a name it does not hold is missing', async () => {
    publishListedDocuments(['guides/setup.mdx'], { authoritative: false });
    expect(await documentPathOf('guides/setup.mdx')).toBe('guides/setup.mdx');
    expect(await lookupOutcome(documentPathOf('notes/gone.md'))).toBe('failed before sending');
  });

  test('a saved listing waits for a refresh that is in flight and fails without calling the name missing when that refresh fails', async () => {
    publishListedDocuments([], { authoritative: false });
    const refresh = beginPageListRefresh();
    const read = documentPathOf('notes/gone.md');
    expect(await settledWithin(read)).toBe('pending');
    endPageListRefresh(refresh);
    expect(await lookupOutcome(read)).toBe('failed before sending');
  });

  test('a miss in an authoritative listing whose owed refresh fails is not reported as a missing document', async () => {
    publishListedDocuments(['notes/plan.md']);
    const refresh = beginPageListRefresh();
    const read = documentPathOf('notes/new.mdx');
    expect(await settledWithin(read)).toBe('pending');
    endPageListRefresh(refresh);
    expect(await lookupOutcome(read)).toBe('failed before sending');
  });

  test('a page this window just added, with no refresh in flight or scheduled, is missing', async () => {
    publishListedDocuments([], { pending: ['notes/moved.mdx'] });
    expect(await missingResource(documentPathOf('notes/moved.mdx'))).toBe('document');
  });

  test('a page this window just added resolves to the path the next refresh lists for it', async () => {
    publishListedDocuments([], { pending: ['notes/moved.mdx'] });
    const refresh = beginPageListRefresh();
    const listed = documentPathOf('notes/moved.mdx');
    expect(await settledWithin(listed)).toBe('pending');
    publishListedDocuments(['notes/moved.mdx']);
    endPageListRefresh(refresh);
    expect(await listed).toBe('notes/moved.mdx');

    publishListedDocuments([], { pending: ['notes/failed.md'] });
    const emptyRefresh = beginPageListRefresh();
    const never = documentPathOf('notes/failed.md');
    publishListedDocuments([], { pending: ['notes/failed.md'] });
    expect(await settledWithin(never)).toBe('pending');
    endPageListRefresh(emptyRefresh);
    expect(await missingResource(never)).toBe('document');
  });

  test('a scheduled refresh keeps the read waiting until that refresh lands', async () => {
    publishListedDocuments([], { pending: ['notes/moved.mdx'] });
    schedulePageListRefresh();
    const listed = documentPathOf('notes/moved.mdx');
    expect(await settledWithin(listed)).toBe('pending');
    const refresh = beginPageListRefresh();
    expect(await settledWithin(listed)).toBe('pending');
    publishListedDocuments(['notes/moved.mdx']);
    endPageListRefresh(refresh);
    expect(await listed).toBe('notes/moved.mdx');

    publishListedDocuments([], { pending: ['notes/never.md'] });
    schedulePageListRefresh();
    const cancelled = documentPathOf('notes/never.md');
    expect(await settledWithin(cancelled)).toBe('pending');
    cancelScheduledPageListRefresh();
    expect(await missingResource(cancelled)).toBe('document');
  });

  test('a miss in an authoritative listing waits for a scheduled refresh, then answers from the listing it lands', async () => {
    publishListedDocuments(['notes/plan.md']);
    schedulePageListRefresh();
    const created = documentPathOf('notes/new.mdx');
    expect(await settledWithin(created)).toBe('pending');
    const refresh = beginPageListRefresh();
    publishListedDocuments(['notes/plan.md', 'notes/new.mdx']);
    endPageListRefresh(refresh);
    expect(await created).toBe('notes/new.mdx');
  });

  test('a miss in an authoritative listing settles on the next listing that lands without it, though more refreshes are owed', async () => {
    publishListedDocuments(['notes/plan.md']);
    schedulePageListRefresh();
    const gone = documentPathOf('notes/gone.md');
    expect(await settledWithin(gone)).toBe('pending');
    const refresh = beginPageListRefresh();
    schedulePageListRefresh();
    publishListedDocuments(['notes/plan.md']);
    expect(await missingResource(gone)).toBe('document');
    endPageListRefresh(refresh);
  });

  test('a miss waiting on a scheduled refresh keeps waiting through a republish of the listing that no refresh produced', async () => {
    publishListedDocuments(['notes/plan.md']);
    schedulePageListRefresh();
    const created = documentPathOf('notes/new.mdx');
    expect(await settledWithin(created)).toBe('pending');
    publishListedDocuments(['notes/plan.md'], { pending: ['notes/other.md'] });
    expect(await settledWithin(created)).toBe('pending');
    const refresh = beginPageListRefresh();
    publishListedDocuments(['notes/plan.md', 'notes/new.mdx']);
    endPageListRefresh(refresh);
    expect(await created).toBe('notes/new.mdx');
  });

  test('a miss waiting on a scheduled refresh keeps waiting through the listing of a refresh that started before it', async () => {
    publishListedDocuments(['notes/plan.md']);
    const earlier = beginPageListRefresh();
    schedulePageListRefresh();
    const created = documentPathOf('notes/new.mdx');
    publishListedDocuments(['notes/plan.md']);
    endPageListRefresh(earlier);
    expect(await settledWithin(created)).toBe('pending');
    const owed = beginPageListRefresh();
    publishListedDocuments(['notes/plan.md', 'notes/new.mdx']);
    endPageListRefresh(owed);
    expect(await created).toBe('notes/new.mdx');
  });

  test('a shared file view answers its one document and nothing else, and once closed leaves no listing to vouch for it', async () => {
    const hide = showSoleDocument('guides/setup.mdx', storedDocumentPath('guides/setup.mdx'));
    expect(await documentPathOf('guides/setup.mdx')).toBe('guides/setup.mdx');
    expect(await missingResource(documentPathOf('guides/other.md'))).toBe('document');
    hide();
    expect(await lookupOutcome(documentPathOf('guides/setup.mdx'))).toBe('failed before sending');
  });

  test('stops waiting when the read is cancelled', async () => {
    const refresh = beginPageListRefresh();
    const controller = new AbortController();
    const read = documentPathOf('guides/setup.mdx', { signal: controller.signal });
    controller.abort(new Error('closed'));
    await expect(read).rejects.toThrow('closed');
    endPageListRefresh(refresh);
  });

  test('a wait started in one brain ends with that brain and never answers from the next one', async () => {
    const shown = getBrainScope();
    try {
      beginPageListRefresh();
      const read = documentPathOf('guides/setup.mdx');
      expect(await settledWithin(read)).toBe('pending');
      switchBrainScope({ brainPath: '/other-brain' });
      publishListedDocuments(['guides/setup.mdx']);
      expect(await read.then(String, scopeCutOf)).toBe('not-sent');

      beginPageListRefresh();
      const leaving = documentPathOf('notes/new.mdx');
      expect(await settledWithin(leaving)).toBe('pending');
      switchBrainScope({ brainPath: null });
      expect(await leaving.then(String, scopeCutOf)).toBe('not-sent');
    } finally {
      switchBrainScope(shown);
    }
  });
});
