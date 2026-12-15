import { screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { cleanupCloudWeb, renderCloudWebAt } from '../cloud-web-shell.test-helper';

afterEach(() => {
  cleanupCloudWeb();
});

test.each([
  '/this-device',
  '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/',
  '/cloud_brain/0195ca00-0000-7000-8000-000000000001?server=https%3A%2F%2Fcloud.example',
])("%s on the web's clients shows the shell's page not found", async (path) => {
  renderCloudWebAt(path, { workspaces: [] });

  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeTruthy();
});
