import { expect, test } from 'vitest';
import { createOnboardingCardStore } from './onboarding-card-store';
import { recordOnboardingUsedAgents } from './onboarding-signals';

test('using agents counts even before any checklist has shown', () => {
  const store = createOnboardingCardStore(undefined);
  recordOnboardingUsedAgents(store);
  expect(store.getSnapshot().steps.usedAgents).toBe(true);
});
