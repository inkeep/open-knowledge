import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { localDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import {
  echoThread,
  mountThread,
  nextFrame,
  receive,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

const PROMPT = 'summarise the ZEBRA-CANARY-7731 standup';

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  resetThreadView();
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

async function exportedText(): Promise<string> {
  return (await localDiagnosticRecording.export()).text();
}

async function agentSends(): Promise<Array<Record<string, unknown>>> {
  const { entries } = JSON.parse(await exportedText()) as {
    entries: ReadonlyArray<Record<string, unknown>>;
  };
  return entries
    .filter((entry) => entry.kind === 'agent-send')
    .map(({ at: _at, kind: _kind, ...facts }) => facts);
}

test('a send held while the agent starts, then sent once it is ready, records both outcomes but never the prompt', async () => {
  const info = echoThread({ status: 'spawning' });
  mountThread(info);
  await typeDraft(info.threadId, PROMPT);

  await userEvent.click(screen.getByRole('textbox', { name: 'Message Echo' }));
  await userEvent.keyboard('{Enter}');
  await screen.findByTestId('agent-thread-send-held');

  await receive({ op: 'info', info: { ...info, status: 'ready' } });
  await receive({ op: 'message_accepted', reqId: await nextFrame('prompt', 1) });

  await waitFor(async () =>
    expect(await agentSends()).toEqual([
      { composer: 'thread', outcome: 'held', status: 'spawning', archived: false },
      { composer: 'thread', outcome: 'sent', status: 'ready', archived: false },
    ]),
  );
  expect(await exportedText()).not.toContain('ZEBRA');
});

test('a held send the person keeps as a draft records that the hold was withdrawn', async () => {
  const info = echoThread({ status: 'installing' });
  mountThread(info);
  await typeDraft(info.threadId, PROMPT);

  await userEvent.click(screen.getByRole('textbox', { name: 'Message Echo' }));
  await userEvent.keyboard('{Enter}');
  await screen.findByTestId('agent-thread-send-held');
  await userEvent.click(screen.getByTestId('agent-thread-send-held-cancel'));

  await waitFor(async () =>
    expect(await agentSends()).toEqual([
      { composer: 'thread', outcome: 'held', status: 'installing', archived: false },
      { composer: 'thread', outcome: 'hold-withdrawn', status: 'installing', archived: false },
    ]),
  );
});
