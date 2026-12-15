import { act, cleanup, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { liveTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { BRAIN_ID, cloudBrain, openCloudBrainWindow } from '@/lib/cloud-brain-window.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import type { CollabUrlError } from '@/lib/use-collab-url';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/SystemDocSubscriber', () => ({ SystemDocSubscriber: () => null }));

const { TerminalPanel } = await import('./TerminalPanel');
const { BrainProviders } = await import('@/App');
const { useDocumentContext } = await import('@/editor/DocumentContext');

const RETRY_WITHIN_MS = 10_000;

function CollabErrorRecorder({ onError }: { onError: (error: CollabUrlError) => void }) {
  const { collabLastError } = useDocumentContext();
  useEffect(() => {
    if (collabLastError !== null) onError(collabLastError);
  }, [collabLastError, onError]);
  return null;
}

function desktopBridgeRunning(terminal: OkDesktopBridge['terminal']): OkDesktopBridge {
  return {
    terminal,
    shell: { openExternal: async () => {} },
    project: { checkTargetExists: async () => 'exists' },
    config: { e2eSmoke: false },
    accessibility: { isScreenReaderActive: () => false, onScreenReaderChanged: () => () => {} },
    platform: 'darwin',
  } as unknown as OkDesktopBridge;
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/public-api');
});

beforeEach(() => {
  initializeBrainScope({ brainPath: `/cloud/${BRAIN_ID}` });
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setBrainRuntime(false);
  resetAppUpdateRequiredForTests();
  localStorage.clear();
});

test('a running terminal in a desktop Cloud brain survives coming back online when the brain server reread is answered 503', async () => {
  const cloud = openCloudBrainWindow();
  enterBrain({ brain: cloudBrain(BRAIN_ID), name: 'Cloud brain' });
  const shells = liveTerminalPaneAnswers();
  const published: CollabUrlError[] = [];
  const recordPublished = (error: CollabUrlError) => {
    published.push(error);
  };
  renderWithI18n(
    <BrainProviders
      connecting={
        <>
          <output aria-label="Connecting" />
          <CollabErrorRecorder onError={recordPublished} />
        </>
      }
    >
      <TerminalPanel bridge={desktopBridgeRunning(shells.terminal)} />
      <CollabErrorRecorder onError={recordPublished} />
    </BrainProviders>,
  );
  await expect.poll(() => shells.requests.start).toEqual(['live-terminal-1']);
  expect(screen.queryByLabelText('Connecting')).toBeNull();
  const publishedBefore = published.length;

  cloud.fail('server-503');
  act(() => window.dispatchEvent(new Event('online')));
  await expect
    .poll(() => published.length, { timeout: RETRY_WITHIN_MS })
    .toBeGreaterThanOrEqual(publishedBefore + 2);

  expect(published.slice(publishedBefore, publishedBefore + 2)).toEqual([
    { kind: 'error', code: 503 },
    { kind: 'error', code: 503 },
  ]);

  expect(shells.requests.kill).toEqual([]);
});
