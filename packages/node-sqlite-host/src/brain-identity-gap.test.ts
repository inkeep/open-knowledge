import { afterEach, expect, test } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { holdImportCopy } from './first-open-window.test-helper.ts';
import {
  cleanUpImportAgain,
  failedHost,
  holding,
  nextOpening,
  retried,
} from './import-again.test-helper.ts';

afterEach(cleanUpImportAgain);

test('another brain is refused while the replacement brain is held open', async () => {
  const { host } = await failedHost();
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const response = await rawRequest(host.port, '/api/create-page', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'openknowledge-brain-id': '550e8400-e29b-41d4-a716-446655440000',
    },
    body: JSON.stringify({ path: 'refused-in-gap.md' }),
  });
  expect(response.status, response.body).toBe(421);
  expect(JSON.parse(response.body)).toMatchObject({
    type: 'urn:openknowledge:error:brain-mismatch',
  });
  copy.release();
  await (await next).opening;
  const missing = await rawRequest(
    host.port,
    '/v1/brains/local/documents/content?path=refused-in-gap.md',
  );
  expect(missing.status, missing.body).toBe(404);
});
