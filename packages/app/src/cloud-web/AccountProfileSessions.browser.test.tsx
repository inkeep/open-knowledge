import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

test('places Sessions between Profile details and Danger zone and keeps Profile selected', async () => {
  const shell = renderCloudWebAt('/~/account/profile', {});
  await shell.shownAt('/~/account/profile');
  await screen.findByRole('heading', { name: 'Danger zone' });
  expect(
    screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
  ).toEqual(['Profile details', 'Sessions', 'Danger zone']);
  expect(screen.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
  expect(await screen.findByRole('link', { name: 'Profile' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});
