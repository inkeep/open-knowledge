import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from '@/lib/data/clients/cloud-answers.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  documentHeadingsAnswer,
  documentMetadataAnswer,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OutlinePanel } from './OutlinePanel';

const DOC_NAME = 'notes/outline-dispatch';
const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const HEADINGS = [
  { level: 1, text: 'Alpha', slug: 'alpha' },
  { level: 3, text: 'Beta', slug: 'beta' },
  { level: 2, text: 'Gamma', slug: 'gamma' },
];

vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ pages: new Set<string>([DOC_NAME]) }),
}));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
  useOptionalDocumentContext: () => ({ activeProvider: null, activeDocName: DOC_NAME }),
}));
vi.mock('@/hooks/useActiveHeading', () => ({ useActiveHeading: () => null }));

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

test('a desktop window showing a Cloud brain copies the hosted section URL without changing the renderer route', async () => {
  window.history.replaceState(null, '', '/#/notes/outline-dispatch.md');
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: {} });
  const server = issued(parseCloudServer('https://cloud.example.com'));
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerCloud(
    'brains.documents.lookup',
    (request) => documentMetadataAnswer(request.url) ?? Response.json({}, { status: 400 }),
  );
  endpoint.answerCloud('brains.documents.headings.list', () =>
    documentHeadingsAnswer(DOC_NAME, HEADINGS),
  );
  endpoint.answerCloud('brains.get', () =>
    Response.json(cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' })),
  );
  endpoint.answerCloud('workspaces.list', () =>
    Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Docs',
  });
  setBrowserBrainId(BRAIN_ID);
  publishListedDocuments({ [DOC_NAME]: 'notes/outline-dispatch.md' });

  await act(async () => {
    renderWithI18n(<OutlinePanel docName={DOC_NAME} isSourceMode={false} />);
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Copy link to Beta' }));
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      'https://cloud.example.com/acme/docs/~/notes/outline-dispatch.md#beta',
    ),
  );
  expect(window.location.hash).toBe('#/notes/outline-dispatch.md');
});
