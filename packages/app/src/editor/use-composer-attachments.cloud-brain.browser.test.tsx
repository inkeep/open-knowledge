import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { stagedPathOf, stagingBridge } from './composer-drop.test-helper';
import { useComposerAttachments } from './use-composer-attachments';

const SERVER = parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const BRAIN_ID =
  parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');
const BRAIN_URL = `https://cloud.example/brains/${BRAIN_ID}`;

afterEach(() => {
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
});

test('Desktop showing a Cloud brain whose folder sync is on delivers the same paths and deduplicates a mixed drop', async () => {
  i18n.load('en', {});
  i18n.activate('en');
  const errors: string[] = [];
  window.okDesktop = {
    windowKind: 'main',
    getPathForFile: (file: File) =>
      file.name === 'inside.txt' ? '/bound/inside.txt' : `/Downloads/${file.name}`,
    chatAttachments: stagingBridge(),
    platform: 'darwin',
    cloud: {
      getFolderState: async ({ projectUrl: brainUrl }: { projectUrl: string }) =>
        brainUrl === BRAIN_URL ? { folder: '/bound' } : null,
    },
  } as unknown as OkDesktopBridge;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'account-a' },
      workspaceId: 'workspace-a',
      brainId: BRAIN_ID,
    },
    name: 'Cloud notes',
  });
  const { result } = renderHook(
    () =>
      useComposerAttachments({
        absPathOf: window.okDesktop?.getPathForFile,
        onError: (message) => errors.push(message),
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <I18nProvider i18n={i18n}>{children}</I18nProvider>
      ),
    },
  );
  const pdf = new File([new Uint8Array([0, 255])], 'receipt.pdf', { type: 'application/pdf' });

  await act(() =>
    result.current.ingestFiles([
      pdf,
      pdf,
      new File(['notes'], 'notes.txt', { type: 'text/plain' }),
      new File(['inside'], 'inside.txt', { type: 'text/plain' }),
    ]),
  );

  expect(result.current.pendingAttachments).toHaveLength(3);
  expect(result.current.pendingAttachments[0]).toEqual({
    kind: 'path',
    path: stagedPathOf('receipt.pdf'),
    name: 'receipt.pdf',
    attachmentKind: 'file',
    sizeBytes: 2,
  });
  expect(result.current.pendingAttachments[1]).toMatchObject({
    kind: 'blob',
    path: stagedPathOf('notes.txt'),
    data: 'notes',
  });
  expect(result.current.pendingAttachments[2]).toMatchObject({ kind: 'file', path: 'inside.txt' });
  expect(errors).toEqual([]);
});
