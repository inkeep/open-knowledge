import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { MentionSuggestionMenu } from './MentionSuggestionMenu';

test.each(['alex@example.test', '  ALEX@EXAMPLE.TEST  ', 'Alex Rivera'])(
  'shows an editor mention email once for name %s',
  (displayName) => {
    renderWithI18n(
      <MentionSuggestionMenu
        items={[
          {
            kind: 'person',
            candidate: { userId: 'usr_alex', displayName, email: 'alex@example.test' },
          },
        ]}
        selectedIndex={0}
        onSelect={() => {}}
        loading={false}
        error={false}
      />,
    );
    const option = screen.getByRole('option');
    expect(within(option).getAllByText(/alex@example\.test/i)).toHaveLength(1);
    if (displayName === 'Alex Rivera') {
      expect(within(option).getByText(displayName)).toBeVisible();
    }
  },
);

test('keeps file and date details even when they match their titles', () => {
  renderWithI18n(
    <MentionSuggestionMenu
      items={[
        {
          kind: 'file',
          page: { kind: 'page', docName: 'notes', title: 'notes.md', path: 'notes.md' },
        },
        { kind: 'date', label: '2026-11-20', text: '2026-11-20' },
      ]}
      selectedIndex={0}
      onSelect={() => {}}
      loading={false}
      error={false}
    />,
  );
  expect(
    within(screen.getByRole('option', { name: /notes.md/ })).getAllByText('notes.md'),
  ).toHaveLength(2);
  expect(
    within(screen.getByRole('option', { name: /2026-11-20/ })).getAllByText('2026-11-20'),
  ).toHaveLength(2);
});
