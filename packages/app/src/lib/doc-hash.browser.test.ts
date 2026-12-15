import { afterEach, expect, test } from 'vitest';
import { brainScopeFromPath, switchBrainScope } from './brain-scope';
import { navigateToHash } from './doc-hash';

const startAddress = `${window.location.pathname}${window.location.search}${window.location.hash}`;

afterEach(() => {
  switchBrainScope({ brainPath: null });
  window.history.replaceState(null, '', startAddress);
});

test('opening a page from brain settings leaves settings for the page', () => {
  switchBrainScope(brainScopeFromPath('/acme/handbook/'));
  window.history.replaceState(null, '', '/acme/handbook/~/settings/skills');

  navigateToHash('#/docs/onboarding');

  expect(window.location.pathname).toBe('/acme/handbook/~/docs/onboarding');
});
