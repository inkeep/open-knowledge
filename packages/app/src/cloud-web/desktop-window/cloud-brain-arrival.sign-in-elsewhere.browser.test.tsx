import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const TEAM_PLANS = {
  host: 'cloud',
  server: DESKTOP_CLOUD_SERVER,
  brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000001')),
} as const;

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a window on the signed-out page reloads at the same brain when someone signs in from another window', async () => {
  let signedIn = false;
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () =>
        signedIn
          ? {
              kind: 'signed_in',
              cloudOrigin: DESKTOP_CLOUD_SERVER,
              accountId: 'usr_ada',
              email: null,
              saved: true,
            }
          : { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER },
      );
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });
  await screen.findByRole('heading', { name: "You're signed out" });
  const navigations = catchPageNavigations();

  signedIn = true;
  window.endpoint.sendEvent('account');

  await expect
    .poll(() => navigations.map((navigation) => navigation.navigationType))
    .toEqual(['reload']);
});
