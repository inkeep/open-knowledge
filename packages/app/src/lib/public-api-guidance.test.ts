import { afterEach, describe, expect, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import {
  clientOutdatedGuidance,
  unknownGeneralAccessGuidance,
  unknownSharingGuidance,
  unknownTeamGeneralAccessGuidance,
  unknownWorkspaceGuidance,
} from './public-api-guidance';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('guidance for a general access this version does not recognize', () => {
  test.each([
    [
      'the web app',
      undefined,
      "This version of OpenKnowledge doesn't recognize this setting. Reload the page to get the latest version, or choose a setting to replace it.",
      "This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Reload the page to get the latest version.",
    ],
    [
      'the desktop app',
      {},
      "This version of OpenKnowledge doesn't recognize this setting. Update the app to see it, or choose a setting to replace it.",
      "This page also has a Workspace access setting that this version of OpenKnowledge doesn't recognize. Update the app to see it.",
    ],
  ])('in %s', (_host, bridge, picker, team) => {
    vi.stubGlobal('window', { okDesktop: bridge });
    expect({
      picker: i18n._(unknownGeneralAccessGuidance()),
      team: i18n._(unknownTeamGeneralAccessGuidance()),
    }).toEqual({ picker, team });
  });
});

test.each([
  ['web', undefined, 'Reload the page'],
  ['desktop', {}, 'Update OpenKnowledge'],
] as const)(
  'guides people on the %s when a workspace or grant is unfamiliar',
  (_host, bridge, next) => {
    vi.stubGlobal('window', { okDesktop: bridge });
    expect(i18n._(unknownWorkspaceGuidance())).toBe(`${next} to open this workspace.`);
    expect(i18n._(unknownSharingGuidance())).toBe(`${next} to see all sharing details.`);
  },
);

describe('guidance for a refusal because this version is too old', () => {
  test.each([
    ['the web app', undefined, 'Reload the page to keep working with this brain.'],
    ['the desktop app', {}, 'Update OpenKnowledge to keep working with this brain.'],
  ])('in %s', (_host, bridge, guidance) => {
    vi.stubGlobal('window', { okDesktop: bridge });
    expect(clientOutdatedGuidance()).toBe(guidance);
  });
});

test('self-managed guidance comes from the first frame', () => {
  vi.stubGlobal('window', { okDesktop: { config: { updateEligibility: 'self-managed' } } });
  expect(clientOutdatedGuidance()).toBe('Rebuild from newer source and reopen the app');
  expect(i18n._(unknownGeneralAccessGuidance())).toContain('Rebuild');
  expect(i18n._(unknownWorkspaceGuidance())).toContain('Rebuild');
  expect(i18n._(unknownSharingGuidance())).toContain('Rebuild');
  expect(i18n._(unknownTeamGeneralAccessGuidance())).toContain('Rebuild');
});
