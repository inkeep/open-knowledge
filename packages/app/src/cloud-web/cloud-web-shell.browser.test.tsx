import { afterEach, expect, test } from 'vitest';
import { isCloudHost } from '@/lib/brain-capabilities';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

afterEach(cleanupCloudWeb);

test('a shell mounted with renderCloudWebAt runs as the Cloud web, and cleanupCloudWeb returns the page to the host it had', async () => {
  expect(isCloudHost()).toBe(false);

  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] });
  await shownAt('/acme');
  expect(isCloudHost()).toBe(true);

  cleanupCloudWeb();
  expect(isCloudHost()).toBe(false);
});
