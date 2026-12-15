import { screen, waitFor, within } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from './header-banner-toast.test-helper';
import { WorkspaceAccessBanner } from './WorkspaceAccessBanner';

const listed = vi.hoisted(() => ({
  workspaceId: '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d',
  canManageBilling: true,
}));

vi.mock('@/lib/public-api-client', () => ({
  connectPublicApi: async () => ({
    workspaces: {
      list: async () => {
        const { workspaceCapabilities, workspaceCapabilityInputs } = await import(
          '@inkeep/openknowledge-core/public-api'
        );
        return {
          items: [
            {
              id: listed.workspaceId,
              capabilities: workspaceCapabilities(
                workspaceCapabilityInputs({
                  workspaceReadOnly: true,
                  permissions: {
                    membership: 'applied',
                    granted: new Set(
                      listed.canManageBilling
                        ? ['can_manage_billing', 'can_create_brains']
                        : ['can_create_brains'],
                    ),
                  },
                }),
              ).capabilities,
            },
          ],
          nextCursor: null,
        };
      },
    },
  }),
}));

const BRAIN_PATH = '/projects/12345678-1234-4234-8234-123456789012/';
const runnerUrl = location.href;

afterEach(async () => {
  await closeBannerToasts();
  setControlPlaneLinks(null);
  history.replaceState(history.state, '', runnerUrl);
});

function accessWindow(mode: 'visible' | 'hidden') {
  return (
    <>
      <BannerToaster />
      <Activity mode={mode}>
        <WorkspaceAccessBanner />
      </Activity>
    </>
  );
}

async function openBanner(canManageBilling: boolean) {
  listed.canManageBilling = canManageBilling;
  history.replaceState(history.state, '', BRAIN_PATH);
  setControlPlaneLinks({
    workspaceId: listed.workspaceId,
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });
  const { rerender } = renderWithI18n(accessWindow('visible'));
  return {
    banner: await screen.findByTestId('workspace-access-banner'),
    hideAndShowAgain: async () => {
      rerender(accessWindow('hidden'));
      rerender(accessWindow('visible'));
      await settleBannerToasts();
    },
  };
}

describe('the banner of a read-only workspace', () => {
  test('sends a workspace owner to Billing', async () => {
    const { banner } = await openBanner(true);

    expect(banner.textContent).toContain(
      'This workspace is read-only until it has a subscription. Add a card in Billing to edit.',
    );
    const billing = within(banner).getByRole('link', { name: 'Open Billing' });
    expect(billing).toHaveProperty(
      'href',
      `${location.origin}/~/workspaces/${listed.workspaceId}/settings/billing`,
    );
  });

  test('tells someone who cannot pay that a workspace owner must subscribe, with no Billing link', async () => {
    const { banner } = await openBanner(false);

    expect(banner.textContent).toContain(
      'This workspace is read-only until a workspace owner subscribes.',
    );
    expect(within(banner).queryByRole('link')).toBeNull();
  });

  test('is an error toast, since editing is blocked, and can still be closed because reading is not', async () => {
    const { banner, hideAndShowAgain } = await openBanner(true);
    expect(banner.dataset.type).toBe('error');
    expect(banner.querySelector('[data-slot="notice-icon"] svg.lucide-lock')).not.toBeNull();

    await userEvent.click(closeToastButton(banner));

    await waitFor(() => expect(screen.queryByTestId('workspace-access-banner')).toBeNull());

    await hideAndShowAgain();
    expect(screen.queryByTestId('workspace-access-banner')).toBeNull();
  });
});
