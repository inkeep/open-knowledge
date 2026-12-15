import type { HocuspocusProvider } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { switchBrainScope } from './brain-scope';
import { getReportableDocument, useShowReportableDocument } from './reportable-document';

function openDocument(documentId: string) {
  const document = new Y.Doc();
  document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, documentId);
  return { document } as unknown as HocuspocusProvider;
}

function Publisher({ provider }: { provider: HocuspocusProvider | null }) {
  useShowReportableDocument(provider);
  return null;
}

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

test('a Cloud page offers the open document under its brain and forgets it on a brain switch', () => {
  onTestFinished(enterCloudWebPage());
  setBrowserBrainId('brain-synthetic');
  render(<Publisher provider={openDocument('doc-synthetic')} />);
  expect(getReportableDocument()).toEqual({
    brainId: 'brain-synthetic',
    documentId: 'doc-synthetic',
  });

  act(() => switchBrainScope({ brainPath: null }));
  expect(getReportableDocument()).toBeNull();
});

test('a newly entered brain re-addresses the open document to its own brain', () => {
  onTestFinished(enterCloudWebPage());
  setBrowserBrainId('brain-first');
  render(<Publisher provider={openDocument('doc-synthetic')} />);
  act(() => setBrowserBrainId('brain-second'));
  expect(getReportableDocument()).toEqual({ brainId: 'brain-second', documentId: 'doc-synthetic' });
});

test('the desktop app never offers document history', () => {
  onTestFinished(enterCloudWebPage());
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: {} });
  setBrowserBrainId('brain-synthetic');
  render(<Publisher provider={openDocument('doc-synthetic')} />);
  expect(getReportableDocument()).toBeNull();
});
