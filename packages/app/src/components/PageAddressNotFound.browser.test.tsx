import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PageAddressNotFound } from './PageAddressNotFound';

afterEach(cleanup);

test('Page not found is announced as a status and takes focus when it replaces the editor', () => {
  renderWithI18n(<PageAddressNotFound />);
  const status = screen.getByRole('status', { name: 'Page not found' });
  const heading = screen.getByRole('heading', { name: 'Page not found' });
  expect(status).toContainElement(heading);
  expect(document.activeElement).toBe(heading);
});
