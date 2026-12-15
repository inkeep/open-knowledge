import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/button';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { cancelBrainSessionSignOut, registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { useCloudWindowSignOut } from './useCloudWindowSignOut';

const CLOUD_SERVER = parseCloudServer('https://app.openknowledge.com');
if (CLOUD_SERVER === undefined) throw new Error('the fixture server was refused');

function SignOut() {
  const signOut = useCloudWindowSignOut({ id: 'account-a' });
  return <Button onClick={() => signOut?.()}>Sign out</Button>;
}
test('saves work then signs the browser out with one account request', async () => {
  installClients(
    createWebClients({
      cloudServer: CLOUD_SERVER,
      onSignedIn: () => {},
    }),
  );
  const previousUrl = location.href;
  history.replaceState(history.state, '', '/team/project/#/shared');
  switchBrainScope({ brainPath: '/team/project' });
  setControlPlaneLinks({
    workspaceId: 'team',
    loginUrl: '/login',
    signOutUrl: '/auth/sign-out',
  });
  const navigations = recordDocumentNavigations();
  const saved = Promise.withResolvers<void>();
  const stop = registerBrainSessionRecovery({ save: () => saved.promise, resume: () => {} });
  const send = vi.fn(async () => Response.json({ success: true }));
  vi.stubGlobal('fetch', send);
  const view = renderWithI18n(<SignOut />);
  try {
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(send).not.toHaveBeenCalled();
    saved.resolve();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      '/auth/sign-out',
      expect.objectContaining({ method: 'POST' }),
    );
  } finally {
    view.unmount();
    stop();
    cancelBrainSessionSignOut();
    switchBrainScope({ brainPath: null });
    vi.unstubAllGlobals();
    history.replaceState(history.state, '', previousUrl);
  }
});
