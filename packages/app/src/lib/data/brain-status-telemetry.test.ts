import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { type Tracer, trace } from '@opentelemetry/api';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BRAIN_STATUS_CHANGE_SPAN } from './brain-status-telemetry';
import { workspaceBrainsReadOptions } from './settings-reads';

const WORKSPACE_ID = 'ws_acme';

interface Listed {
  readonly id: string;
  readonly status: 'pending' | 'ready' | 'suspended';
}

const spans: { name: string; attributes: unknown }[] = [];
let startSpanThrows = false;
let listed: readonly Listed[] = [];

function brainsRead() {
  const accountApi = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example',
    validation: 'except-outputs',
    fetch: async () =>
      Response.json({
        items: listed.map((brain) => ({
          ...brain,
          workspaceId: WORKSPACE_ID,
          name: brain.id,
          alias: brain.id,
        })),
        nextCursor: null,
      }),
  });
  return workspaceBrainsReadOptions(
    { accountApi },
    { accountId: 'usr_ada', workspaceId: WORKSPACE_ID },
  );
}

beforeEach(() => {
  vi.stubGlobal('window', { okDesktop: { config: { cloudServer: 'https://cloud.example' } } });
  spans.length = 0;
  startSpanThrows = false;
  vi.spyOn(trace, 'getTracer').mockImplementation(
    () =>
      ({
        startSpan: (name: string, options: { attributes?: unknown }) => {
          if (startSpanThrows) throw new Error('otel provider fault');
          spans.push({ name, attributes: options.attributes });
          return { end: () => undefined };
        },
      }) as unknown as Tracer,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function change(brainId: string, from: string, to: string) {
  return {
    name: BRAIN_STATUS_CHANGE_SPAN,
    attributes: {
      'ok.brain.id': brainId,
      'ok.brain.status.from': from,
      'ok.brain.status.to': to,
    },
  };
}

test('a brain list read records one span for each listed brain whose status changed since the last read, and none on the first read', async () => {
  const client = new QueryClient();
  const read = brainsRead();
  listed = [
    { id: 'brn_handbook', status: 'ready' },
    { id: 'brn_roadmap', status: 'pending' },
    { id: 'brn_archive', status: 'ready' },
  ];
  await client.query(read);
  expect(spans).toEqual([]);

  listed = [
    { id: 'brn_handbook', status: 'ready' },
    { id: 'brn_roadmap', status: 'ready' },
    { id: 'brn_notes', status: 'pending' },
  ];
  await client.refetchQueries({ queryKey: read.queryKey });

  expect(spans).toHaveLength(3);
  expect(spans).toEqual(
    expect.arrayContaining([
      change('brn_roadmap', 'pending', 'ready'),
      change('brn_notes', 'absent', 'pending'),
      change('brn_archive', 'ready', 'absent'),
    ]),
  );

  spans.length = 0;
  await client.refetchQueries({ queryKey: read.queryKey });
  expect(spans).toEqual([]);
});

test('a brain list read still answers when the span cannot be recorded', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const client = new QueryClient();
  const read = brainsRead();
  listed = [{ id: 'brn_roadmap', status: 'pending' }];
  await client.query(read);
  startSpanThrows = true;
  listed = [{ id: 'brn_roadmap', status: 'ready' }];

  await client.refetchQueries({ queryKey: read.queryKey });

  expect(client.getQueryData(read.queryKey)?.items).toEqual([
    expect.objectContaining({ id: 'brn_roadmap', status: 'ready' }),
  ]);
});
