import { expect, test } from './fixtures.ts';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

test('production shell serves its owned endpoint', async ({ workerServer }) => {
  const response = await fetch(`${workerServer.baseURL}/api/config`, {
    headers: { 'openknowledge-startup-stderr': '1' },
  });
  expect(response.ok).toBe(true);
  expect(await response.json()).toMatchObject({ port: workerServer.port });
});
