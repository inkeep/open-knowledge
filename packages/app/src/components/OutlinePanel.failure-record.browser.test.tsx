import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { documentMetadataAnswer } from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { OutlinePanel } from './OutlinePanel';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const OFFLINE = 'Not available offline. This will load when you reconnect.';

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({ activeProvider: null, activePath: null, systemProvider: null }),
  useOptionalDocumentContext: () => ({
    activeProvider: null,
    activePath: null,
    systemProvider: null,
  }),
}));
vi.mock('@/components/PageListContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/PageListContext')>()),
  usePageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
}));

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
});

test('outline on Cloud Desktop records a heading failure with its document and cause once, not once per reconnect retry', async () => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => errorLog.mockRestore());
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
  endpoint.answerCloud('brains.get', () =>
    Response.json({ projectId: BRAIN_ID, workspaceId: 'workspace', alias: 'notes' }),
  );
  endpoint.answerCloud('workspaces.list', () =>
    Response.json({ items: [{ id: 'workspace', alias: 'acme' }], nextCursor: null }),
  );
  let held: PromiseWithResolvers<never> | null = null;
  endpoint.answerCloud(
    'brains.documents.lookup',
    (request) => documentMetadataAnswer(request.url) ?? Response.json({}, { status: 400 }),
  );
  let headingReads = 0;
  endpoint.answerCloud('brains.documents.headings.list', () => {
    headingReads += 1;
    if (held === null) throw new TypeError('Failed to fetch');
    return held.promise;
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Notes',
  });
  setBrowserBrainId(BRAIN_ID);
  publishListedDocuments(['notes.md']);
  const outlineRecords = () =>
    errorLog.mock.calls.filter(([message]) => message === '[outline] heading request failed');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => client.clear());

  renderWithI18n(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <OutlinePanel documentPath="notes.md" isSourceMode={false} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await screen.findByText(OFFLINE, {}, { timeout: 4_000 });
  expect(outlineRecords()).toEqual([
    [
      '[outline] heading request failed',
      {
        documentPath: 'notes.md',
        error: expect.objectContaining({
          name: 'ResourceError',
          cause: expect.objectContaining({ name: 'TypeError', message: 'Failed to fetch' }),
        }),
      },
    ],
  ]);

  const retry = Promise.withResolvers<never>();
  held = retry;
  const readsBeforeReconnect = headingReads;
  act(() => notifyConnectionRecovered());
  await waitFor(() => expect(headingReads).toBeGreaterThan(readsBeforeReconnect));
  await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull());
  held = null;
  retry.reject(new TypeError('Failed to fetch'));
  await screen.findByText(OFFLINE, {}, { timeout: 4_000 });
  expect(outlineRecords()).toHaveLength(1);
});
