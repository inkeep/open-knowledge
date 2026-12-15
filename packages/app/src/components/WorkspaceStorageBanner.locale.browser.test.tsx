import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import type { WorkspaceStorageOver } from '@/lib/workspace-storage-notice';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { WorkspaceStorageSentence } from './WorkspaceStorageBanner';

const BOTH_OVER: WorkspaceStorageOver = {
  accountId: 'account-ada',
  workspaceId: '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d',
  status: 'over',
  over: [
    { limit: 'documentStorage', usedBytes: 2_500_000_000, limitBytes: 2_000_000_000 },
    { limit: 'assetStorage', usedBytes: 11_400_000_000, limitBytes: 10_000_000_000 },
  ],
  limits: { documentStorage: 2_000_000_000, assetStorage: 10_000_000_000 },
};

async function activate(locale: 'en' | 'fr') {
  await act(() => dynamicActivate(locale));
}

afterEach(async () => {
  cleanup();
  await act(() => dynamicActivate(FALLBACK_LOCALE));
});

describe('the over-limit sentence follows the reader locale', () => {
  test('English keeps a decimal point and decimal GB', async () => {
    await activate('en');
    renderWithI18n(
      <p data-testid="over-text">
        <WorkspaceStorageSentence reading={BOTH_OVER} />
      </p>,
    );

    expect(screen.getByTestId('over-text').textContent).toBe(
      'This workspace is over its storage plan: 2.5 GB of 2 GB of documents and 11.4 GB of 10 GB of assets.',
    );
  });

  test('French uses a decimal comma and the French unit symbol', async () => {
    await activate('fr');
    renderWithI18n(
      <p data-testid="over-text">
        <WorkspaceStorageSentence reading={BOTH_OVER} />
      </p>,
    );

    const text = screen.getByTestId('over-text').textContent ?? '';
    expect(text).toContain('2,5 Go sur 2 Go de documents');
    expect(text).toContain('11,4 Go sur 10 Go de ressources');
    expect(text).not.toMatch(/GB|11\.4/);
  });
});
