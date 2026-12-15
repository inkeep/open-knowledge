import { cloudAccountLinks } from '@inkeep/openknowledge-core/config-api';
import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { ShellSignedOutAlert } from '@/cloud-web/ShellSignedOutNotice';
import { installShellClients, recheckShellAccountSession } from '@/cloud-web/shell-data';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { Button } from '@/components/ui/base-button';
import { setControlPlaneLinks } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  brainSessionLeaving,
  hasAccountSessionEnded,
  keepPageWhenAccountSessionEnds,
  reportBrainSessionEnded,
  useAccountSessionEnded,
} from '@/lib/brain-session-ended';
import { bindPageAccount } from '@/lib/page-account';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { useCloudWindowSignOut } from './useCloudWindowSignOut';

function AccountActions() {
  const signOut = useCloudWindowSignOut({ id: 'account-a' });
  const ended = useAccountSessionEnded();
  return (
    <>
      {ended ? <ShellSignedOutAlert /> : <Button onClick={() => signOut?.()}>Sign out</Button>}
      <BrainAccountRecoveryDialog />
    </>
  );
}

function stayOnPage() {
  const unload = new Event('beforeunload', { cancelable: true });
  unload.preventDefault();
  window.dispatchEvent(unload);
}

for (const report of ['before', 'after'] as const) {
  test(`one sign-in action opens login when the session end is reported ${report} sign-out settles`, async () => {
    startPageSessionAfresh();
    onTestFinished(startPageSessionAfresh);
    const brainPath = '/team/project';
    const previousUrl = location.href;
    history.replaceState(history.state, '', brainPath);
    onTestFinished(() => history.replaceState(history.state, '', previousUrl));
    switchBrainScope({ brainPath });
    setControlPlaneLinks(cloudAccountLinks('team'));
    installShellClients();
    expect(bindPageAccount('account-a')).toBe(true);
    keepPageWhenAccountSessionEnds(recheckShellAccountSession);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      if (url.pathname === '/auth/sign-out') return Response.json({ success: true });
      if (url.pathname === '/v1/me')
        return Response.json(
          { defined: false, code: 'UNAUTHORIZED', message: 'Sign in required' },
          { status: 401 },
        );
      throw new Error(`Unexpected fixture request: ${url.pathname}`);
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const navigations = recordDocumentNavigations();
    const view = renderWithI18n(<AccountActions />);
    onTestFinished(() => view.unmount());

    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect.poll(navigations.urls).toHaveLength(1);
    expect(brainSessionLeaving()).toBe(true);
    if (report === 'before') act(() => reportBrainSessionEnded(brainPath));
    await act(async () => stayOnPage());
    await expect.poll(() => hasAccountSessionEnded() && !brainSessionLeaving()).toBe(true);
    if (report === 'after') await act(async () => reportBrainSessionEnded(brainPath));

    await expect.element(page.getByTestId('shell-signed-out-notice')).toBeVisible();
    await page.getByRole('button', { name: 'Sign in again', exact: true }).click();
    await expect
      .poll(navigations.urls, { message: 'one click should start the login navigation' })
      .toHaveLength(2);
    const destination = new URL(navigations.urls()[1]);
    expect(destination.pathname).toBe('/welcome');
    expect(destination.searchParams.get('mode')).toBe('login');
    await act(async () => stayOnPage());
  });
}
