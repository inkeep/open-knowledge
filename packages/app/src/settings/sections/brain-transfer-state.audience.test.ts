import { expect, test } from 'vitest';
import { todayTransferAudience } from './brain-transfer-state';

test.each([
  ['a Team brain', 'team', 'team'],
  ['a Private brain', 'restricted', 'restricted'],
  ['a brain read with no audience', undefined, 'team'],
  ['an audience this version does not know', 'organization', 'unknown'],
])("the brain's general access today for %s", (_name, audience, expected) => {
  expect(todayTransferAudience(audience)).toBe(expected);
});
