import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CreateBrainDialog, type NewLocalBrainInput } from './CreateBrainDialog';

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'okDesktop');
});

test('on the Cloud app the dialog asks for a location and creates the brain in a folder there', async () => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { config: { mcpLauncher: 'cloud' } },
  });
  const createBrain = vi.fn((_input: NewLocalBrainInput) => Promise.resolve());
  const bridge = {
    fs: {
      defaultProjectsRoot: () => Promise.resolve('/home/jane/Documents'),
    },
    dialog: { openFolder: () => Promise.resolve(null) },
    integrations: {
      status: () =>
        Promise.resolve({
          available: true,
          editors: [],
          path: { shellDetected: false, rcFilesToTouch: [], state: 'not-installed' },
          skills: [],
          detectedEditorIds: [],
        }),
    },
    project: { recordCreateNewBannerShown: () => Promise.resolve() },
  } as unknown as OkDesktopBridge;

  renderWithI18n(
    <CreateBrainDialog
      open={true}
      onOpenChange={() => {}}
      bridge={bridge}
      checkCreate={() => Promise.resolve({ kind: 'free' })}
      createBrain={createBrain}
      shownBrain={null}
      brainName={() => null}
      openBrain={() => {}}
    />,
  );
  fireEvent.change(await screen.findByTestId('create-name'), { target: { value: 'My Notes' } });

  await waitFor(() =>
    expect((screen.getByTestId('create-submit') as HTMLButtonElement).disabled).toBe(false),
  );
  expect(screen.getByTestId('create-browse')).not.toBeNull();
  expect(screen.getByTestId('create-location-display').textContent).toBe('/home/jane/Documents');
  expect(screen.getByTestId('create-target-caption').textContent).toContain(
    '/home/jane/Documents/My Notes',
  );

  fireEvent.click(screen.getByTestId('create-submit'));
  await waitFor(() => expect(createBrain).toHaveBeenCalledTimes(1));
  expect(createBrain).toHaveBeenCalledWith(
    expect.objectContaining({ parent: '/home/jane/Documents', name: 'My Notes', editors: [] }),
  );
});
