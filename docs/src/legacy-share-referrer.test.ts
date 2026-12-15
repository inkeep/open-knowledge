import { getPathMatch } from 'next/dist/shared/lib/router/utils/path-match.js';
import { expect, test } from 'vitest';
import nextConfig from '../next.config.ts';

const SHARE_PATH = '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ';
const POLICIES_THAT_HIDE_THE_PATH = ['no-referrer', 'origin', 'strict-origin'];

test('a legacy share page never sends its token as the referrer', async () => {
  const rules = (await nextConfig.headers?.()) ?? [];
  const policies = rules
    .filter((rule) => getPathMatch(rule.source)(SHARE_PATH) !== false)
    .flatMap((rule) => rule.headers)
    .filter((header) => header.key.toLowerCase() === 'referrer-policy')
    .map((header) => header.value);

  expect(policies).not.toHaveLength(0);
  for (const policy of policies) expect(POLICIES_THAT_HIDE_THE_PATH).toContain(policy);
});
