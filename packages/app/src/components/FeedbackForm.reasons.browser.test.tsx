import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FeedbackForm } from './FeedbackForm';

afterEach(cleanup);

test('the reasons a person can pick are named by the question shown above them', async () => {
  renderWithI18n(<FeedbackForm source="test" />);

  await userEvent.click(screen.getByRole('radio', { name: 'Not great' }));

  const reasons = await screen.findByRole('group', { name: 'What got in the way?' });
  expect(reasons.querySelectorAll('button').length).toBeGreaterThan(0);
});
