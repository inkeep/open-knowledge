import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import type { LocalDiagnosticEntry } from './local-diagnostics/diagnostic-entry';
import { documentNames, localDiagnosticRecording } from './local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from './local-diagnostics/signed-in-cloud-page.test-helper';

const DOC_NAME = 'clients/Quarterly Secret Plan';

let uninstall: () => void = () => {};
let session: CollaborationSession;

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
  session = new CollaborationSession('ws://localhost:1/collab', new CollaborationLifecycle());
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
});

afterEach(async () => {
  for (const provider of session.websocket.configuration.providerMap.values()) provider.destroy();
  session.dispose();
  vi.restoreAllMocks();
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

async function recorded(): Promise<{ text: string; entries: readonly LocalDiagnosticEntry[] }> {
  const text = await (await localDiagnosticRecording.export()).text();
  return { text, entries: (JSON.parse(text) as { entries: LocalDiagnosticEntry[] }).entries };
}

function connections(entries: readonly LocalDiagnosticEntry[], phase: string) {
  return entries.filter((entry) => entry.kind === 'connection' && entry.phase === phase);
}

function collaborationEvents(entries: readonly LocalDiagnosticEntry[], event: string) {
  return entries.filter((entry) => entry.kind === 'collaboration' && entry.event === event);
}

test('a document opened through the session is withheld from what is logged about it', async () => {
  session.createProvider({ name: DOC_NAME });
  console.log(`[syncPromise] ${DOC_NAME} resolved in 12ms`);

  const { text } = await recorded();

  expect(text).toContain(`[syncPromise] ${documentNames.id(DOC_NAME)} resolved in 12ms`);
  expect(text).not.toContain('Quarterly');
});

test('a refusal is recorded by its known reason, and any other reason as other', async () => {
  const provider = session.createProvider({ name: DOC_NAME });

  provider.permissionDeniedHandler('Quarterly Secret Plan is not yours');
  provider.permissionDeniedHandler(COLLABORATION_REJECTION.permissionDenied);

  const { text, entries } = await recorded();
  expect(collaborationEvents(entries, 'refused')).toEqual([
    expect.objectContaining({ doc: documentNames.id(DOC_NAME), detail: { reason: 'other' } }),
    expect.objectContaining({
      doc: documentNames.id(DOC_NAME),
      detail: { reason: COLLABORATION_REJECTION.permissionDenied },
    }),
  ]);
  expect(text).not.toContain('Quarterly');
});

test('each socket open and close is recorded once, with the trace id and only a contract close code', async () => {
  session.websocket.emit('connect');
  session.websocket.emit('close', { event: { code: 1006, reason: '' } });
  session.websocket.emit('close', { event: { code: 1, reason: '' } });

  const { entries } = await recorded();
  const traceId = expect.stringMatching(/^[0-9a-f]{32}$/);
  expect(connections(entries, 'open')).toEqual([expect.objectContaining({ traceId })]);
  const closes = connections(entries, 'close');
  expect(closes).toEqual([
    expect.objectContaining({ traceId, code: 1006 }),
    expect.objectContaining({ traceId }),
  ]);
  expect(closes[1]).not.toHaveProperty('code');
});
