import { afterEach, describe, expect, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import {
  clientOutdatedGuidance,
  unknownGeneralAccessGuidance,
  unknownTeamGeneralAccessGuidance,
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

describe('guidance for a refusal because this version is too old', () => {
  test.each([
    ['the web app', undefined, 'Reload the page to keep working with this brain.'],
    ['the desktop app', {}, 'Update OpenKnowledge to keep working with this brain.'],
  ])('in %s', (_host, bridge, guidance) => {
    vi.stubGlobal('window', { okDesktop: bridge });
    expect(clientOutdatedGuidance()).toBe(guidance);
  });
});
