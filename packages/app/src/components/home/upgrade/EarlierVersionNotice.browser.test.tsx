import { cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { ShellPageCard } from '@/cloud-web/ShellPage';
import { renderWithI18n } from '../../../../tests/foundation/render-with-i18n.test-helper';
import { EarlierVersionNotice } from './EarlierVersionNotice';

afterEach(cleanup);

function HomeWithNotice() {
  const [shown, setShown] = useState(true);
  return (
    <ShellPageCard tabIndex={-1}>
      {shown ? <EarlierVersionNotice onDismiss={() => setShown(false)} /> : null}
    </ShellPageCard>
  );
}

test('dismissing the notice leaves focus on the Home page instead of dropping it', async () => {
  renderWithI18n(<HomeWithNotice />);

  await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));

  await waitFor(() => expect(screen.queryByTestId('earlier-version-notice')).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole('main'));
});
