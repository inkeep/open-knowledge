import { screen, within } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UninstallProgressScreen } from './UninstallProgressScreen';

describe('uninstall progress screen', () => {
  test('says what is happening and what is being kept', () => {
    renderWithI18n(<UninstallProgressScreen />);

    expect(screen.getByRole('heading', { name: 'Removing OpenKnowledge files…' })).toBeVisible();
    expect(
      screen.getByText('This may take a moment. Your markdown content is kept.'),
    ).toBeVisible();
  });

  test('announces removal without asking for anything', () => {
    renderWithI18n(<UninstallProgressScreen />);

    const status = screen.getByRole('status');
    expect(within(status).getByText('Removing OpenKnowledge files…')).toBeVisible();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
