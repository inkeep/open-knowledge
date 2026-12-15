import { act, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { endShellAccountSession } from './shell-data';
import { closeShell, mention, openShellAt } from './shell-notification-toasts.test-helper';

afterEach(closeShell);

test('the account session ending dismisses the toast', async () => {
  const shell = await openShellAt('/acme');
  await shell.poll(mention('kim'));
  await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));

  act(() => endShellAccountSession());

  await waitFor(() => expect(shownNoticeCards()).toHaveLength(0));
});
