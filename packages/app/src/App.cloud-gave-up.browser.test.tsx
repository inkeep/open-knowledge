import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BrainProviders } from '@/App';
import { BannerToaster, closeBannerToasts } from '@/components/header-banner-toast.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { CollabUrlError } from '@/lib/use-collab-url';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const poll = vi.hoisted(() => ({ lastError: null as CollabUrlError | null }));

vi.mock(import('@/lib/use-collab-url'), async (importOriginal) => ({
  ...(await importOriginal()),
  useCollabUrl: () => ({
    collabUrl: null,
    attempts: 1,
    terminal: true,
    lastError: poll.lastError,
    retry: () => {},
  }),
}));

const GAVE_UP = "Couldn't open this brain";
const CLOUD_SERVER = parseCloudServer('https://cloud.example');
const BRAIN_ID = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');

function showCloudBrain() {
  if (CLOUD_SERVER === undefined || BRAIN_ID === undefined)
    throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
    },
    name: 'Cloud brain',
  });
}

function openWindow(config: Record<string, unknown>) {
  Object.defineProperty(window, 'okDesktop', {
    value: {
      config,
      cloud: {},
    },
    configurable: true,
  });
}

function renderBrainWindow() {
  renderWithI18n(
    <>
      <BannerToaster />
      <BrainProviders>
        <output data-testid="brain" />
      </BrainProviders>
    </>,
  );
}

afterEach(async () => {
  await closeBannerToasts();
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
  switchBrainScope({ brainPath: null });
  poll.lastError = null;
});

describe('a desktop window whose collab poll has given up', () => {
  test('a Cloud brain window shows the gave-up page, and the window stays draggable above its buttons', () => {
    openWindow({});
    showCloudBrain();
    poll.lastError = { kind: 'error', code: 403 };

    renderBrainWindow();

    expect(screen.getByRole('heading', { name: GAVE_UP })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain(
      "You're signed out of this brain. Sign in again to reconnect.",
    );
    expect(screen.queryByTestId('brain')).toBeNull();
    const dragBand = screen.getByTestId('cloud-gave-up-drag-strip');
    expect(dragBand.hasAttribute('data-electron-drag')).toBe(true);
    const bandBottom = dragBand.getBoundingClientRect().bottom;
    expect(bandBottom).toBeGreaterThan(0);
    for (const name of ['Try again', 'Report a problem']) {
      expect(screen.getByRole('button', { name }).getBoundingClientRect().top).toBeGreaterThan(
        bandBottom,
      );
    }
  });

  test('a local folder window keeps the local server guidance', async () => {
    openWindow({
      projectKind: 'local',
      projectPath: '/tmp/ok-project',
      capabilities: { localFs: true },
      cloudProject: null,
    });
    poll.lastError = { kind: 'error', code: 503 };

    renderBrainWindow();

    const guidance = await waitFor(() => {
      const shown = document.querySelector<HTMLElement>(
        '[data-slot="notice-card"][data-type="error"]',
      );
      if (shown === null) throw new Error('no local server guidance is shown');
      return shown;
    });
    expect(guidance.textContent).toContain("Couldn't reach collab server");
    expect(within(guidance).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(within(guidance).queryByRole('button', { name: 'Play Blob Run' })).toBeNull();
    expect(screen.queryByRole('heading', { name: GAVE_UP })).toBeNull();
  });
});
