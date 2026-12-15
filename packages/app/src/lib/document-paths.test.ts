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
import { documentPathOf, isPagePath, wikiLinkTargetPath } from './document-paths';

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
    publishListedDocuments({
      'notes/plan': 'notes/plan.md',
      'guides/setup': 'guides/setup.mdx',
      'pair/foo.md': 'pair/foo.md',
      'pair/foo.mdx': 'pair/foo.mdx',
      'beta.md': 'beta.md.md',
      Makefile: 'Makefile',
    });
    expect(
      await Promise.all(
        ['notes/plan', 'guides/setup', 'pair/foo.md', 'pair/foo.mdx', 'beta.md', 'Makefile'].map(
          (docName) => documentPathOf(docName),
        ),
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
    publishListedDocuments({ 'beta.md': 'beta.md.md' });
    expect(await missingResource(documentPathOf('beta'))).toBe('document');
    expect(await missingResource(documentPathOf('beta.md.md'))).toBe('document');
  });

  test('waits while a page-list refresh is in flight, then answers from the listing it lands', async () => {
    const refresh = beginPageListRefresh();
    const read = documentPathOf('guides/setup');
    expect(await settledWithin(read)).toBe('pending');
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' }, { authoritative: false });
    expect(await read).toBe('guides/setup.mdx');

    const unlisted = documentPathOf('notes/gone');
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' }, { authoritative: false });
    expect(await settledWithin(unlisted)).toBe('pending');
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' });
    expect(await missingResource(unlisted)).toBe('document');
    endPageListRefresh(refresh);
  });

  test('a saved listing with no refresh in flight cannot vouch that a name it does not hold is missing', async () => {
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' }, { authoritative: false });
    expect(await documentPathOf('guides/setup')).toBe('guides/setup.mdx');
    expect(await lookupOutcome(documentPathOf('notes/gone'))).toBe('failed before sending');
  });

  test('a saved listing waits for a refresh that is in flight and fails without calling the name missing when that refresh fails', async () => {
    publishListedDocuments({}, { authoritative: false });
    const refresh = beginPageListRefresh();
    const read = documentPathOf('notes/gone');
    expect(await settledWithin(read)).toBe('pending');
    endPageListRefresh(refresh);
    expect(await lookupOutcome(read)).toBe('failed before sending');
  });

  test('a miss in an authoritative listing whose owed refresh fails is not reported as a missing document', async () => {
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    const refresh = beginPageListRefresh();
    const read = documentPathOf('notes/new');
    expect(await settledWithin(read)).toBe('pending');
    endPageListRefresh(refresh);
    expect(await lookupOutcome(read)).toBe('failed before sending');
  });

  test('a page this window just added, with no refresh in flight or scheduled, is missing', async () => {
    publishListedDocuments({}, { pending: ['notes/moved'] });
    expect(await missingResource(documentPathOf('notes/moved'))).toBe('document');
  });

  test('a page this window just added resolves to the path the next refresh lists for it', async () => {
    publishListedDocuments({}, { pending: ['notes/moved'] });
    const refresh = beginPageListRefresh();
    const listed = documentPathOf('notes/moved');
    expect(await settledWithin(listed)).toBe('pending');
    publishListedDocuments({ 'notes/moved': 'notes/moved.mdx' });
    endPageListRefresh(refresh);
    expect(await listed).toBe('notes/moved.mdx');

    publishListedDocuments({}, { pending: ['notes/failed'] });
    const emptyRefresh = beginPageListRefresh();
    const never = documentPathOf('notes/failed');
    publishListedDocuments({}, { pending: ['notes/failed'] });
    expect(await settledWithin(never)).toBe('pending');
    endPageListRefresh(emptyRefresh);
    expect(await missingResource(never)).toBe('document');
  });

  test('a scheduled refresh keeps the read waiting until that refresh lands', async () => {
    publishListedDocuments({}, { pending: ['notes/moved'] });
    schedulePageListRefresh();
    const listed = documentPathOf('notes/moved');
    expect(await settledWithin(listed)).toBe('pending');
    const refresh = beginPageListRefresh();
    expect(await settledWithin(listed)).toBe('pending');
    publishListedDocuments({ 'notes/moved': 'notes/moved.mdx' });
    endPageListRefresh(refresh);
    expect(await listed).toBe('notes/moved.mdx');

    publishListedDocuments({}, { pending: ['notes/never'] });
    schedulePageListRefresh();
    const cancelled = documentPathOf('notes/never');
    expect(await settledWithin(cancelled)).toBe('pending');
    cancelScheduledPageListRefresh();
    expect(await missingResource(cancelled)).toBe('document');
  });

  test('a miss in an authoritative listing waits for a scheduled refresh, then answers from the listing it lands', async () => {
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    schedulePageListRefresh();
    const created = documentPathOf('notes/new');
    expect(await settledWithin(created)).toBe('pending');
    const refresh = beginPageListRefresh();
    publishListedDocuments({ 'notes/plan': 'notes/plan.md', 'notes/new': 'notes/new.mdx' });
    endPageListRefresh(refresh);
    expect(await created).toBe('notes/new.mdx');
  });

  test('a miss in an authoritative listing settles on the next listing that lands without it, though more refreshes are owed', async () => {
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    schedulePageListRefresh();
    const gone = documentPathOf('notes/gone');
    expect(await settledWithin(gone)).toBe('pending');
    const refresh = beginPageListRefresh();
    schedulePageListRefresh();
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    expect(await missingResource(gone)).toBe('document');
    endPageListRefresh(refresh);
  });

  test('a miss waiting on a scheduled refresh keeps waiting through a republish of the listing that no refresh produced', async () => {
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    schedulePageListRefresh();
    const created = documentPathOf('notes/new');
    expect(await settledWithin(created)).toBe('pending');
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' }, { pending: ['notes/other'] });
    expect(await settledWithin(created)).toBe('pending');
    const refresh = beginPageListRefresh();
    publishListedDocuments({ 'notes/plan': 'notes/plan.md', 'notes/new': 'notes/new.mdx' });
    endPageListRefresh(refresh);
    expect(await created).toBe('notes/new.mdx');
  });

  test('a miss waiting on a scheduled refresh keeps waiting through the listing of a refresh that started before it', async () => {
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    const earlier = beginPageListRefresh();
    schedulePageListRefresh();
    const created = documentPathOf('notes/new');
    publishListedDocuments({ 'notes/plan': 'notes/plan.md' });
    endPageListRefresh(earlier);
    expect(await settledWithin(created)).toBe('pending');
    const owed = beginPageListRefresh();
    publishListedDocuments({ 'notes/plan': 'notes/plan.md', 'notes/new': 'notes/new.mdx' });
    endPageListRefresh(owed);
    expect(await created).toBe('notes/new.mdx');
  });

  test('a shared file view answers its one document and nothing else, and once closed leaves no listing to vouch for it', async () => {
    const hide = showSoleDocument('guides/setup', storedDocumentPath('guides/setup.mdx'));
    expect(await documentPathOf('guides/setup')).toBe('guides/setup.mdx');
    expect(await missingResource(documentPathOf('guides/other'))).toBe('document');
    hide();
    expect(await lookupOutcome(documentPathOf('guides/setup'))).toBe('failed before sending');
  });

  test('stops waiting when the read is cancelled', async () => {
    const refresh = beginPageListRefresh();
    const controller = new AbortController();
    const read = documentPathOf('guides/setup', { signal: controller.signal });
    controller.abort(new Error('closed'));
    await expect(read).rejects.toThrow('closed');
    endPageListRefresh(refresh);
  });

  test('a wait started in one brain ends with that brain and never answers from the next one', async () => {
    const shown = getBrainScope();
    try {
      beginPageListRefresh();
      const read = documentPathOf('guides/setup');
      expect(await settledWithin(read)).toBe('pending');
      switchBrainScope({ brainPath: '/other-brain' });
      publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' });
      expect(await read.then(String, scopeCutOf)).toBe('not-sent');

      beginPageListRefresh();
      const leaving = documentPathOf('notes/new');
      expect(await settledWithin(leaving)).toBe('pending');
      switchBrainScope({ brainPath: null });
      expect(await leaving.then(String, scopeCutOf)).toBe('not-sent');
    } finally {
      switchBrainScope(shown);
    }
  });
});

describe('isPagePath', () => {
  test('a page path ends in .md or .mdx, whatever its case', () => {
    expect(isPagePath('notes/plan.md')).toBe(true);
    expect(isPagePath('notes/plan.MDX')).toBe(true);
    expect(isPagePath('config.yaml')).toBe(false);
    expect(isPagePath('Makefile')).toBe(false);
  });
});

describe('wikiLinkTargetPath', () => {
  test('a target resolves to the listed page of that name, else to the listed page at exactly that path', async () => {
    publishListedDocuments({
      'guides/setup': 'guides/setup.mdx',
      'pair/foo.md': 'pair/foo.md',
      'beta.md': 'beta.md.md',
    });
    expect(
      await Promise.all(
        ['guides/setup.mdx', 'pair/foo.md', 'beta.md.md', 'guides/setup'].map((target) =>
          wikiLinkTargetPath(target),
        ),
      ),
    ).toEqual(['guides/setup.mdx', 'pair/foo.md', 'beta.md.md', 'guides/setup.mdx']);
  });

  test('a target whose extension no listed page has at that path is a missing document, never the page with the other extension', async () => {
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx', 'notes/plan': 'notes/plan.md' });
    expect(await missingResource(wikiLinkTargetPath('guides/setup.md'))).toBe('document');
    expect(await missingResource(wikiLinkTargetPath('notes/plan.mdx'))).toBe('document');
  });

  test('waits for a page-list refresh in flight before naming the page at that path', async () => {
    const refresh = beginPageListRefresh();
    const read = wikiLinkTargetPath('guides/setup.mdx');
    publishListedDocuments({ 'guides/setup': 'guides/setup.mdx' });
    expect(await read).toBe('guides/setup.mdx');
    endPageListRefresh(refresh);
  });
});
