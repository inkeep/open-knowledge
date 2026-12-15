import { describe, expect, test } from 'vitest';
import {
  brainSettingsHref,
  brainSettingsSearch,
  brainSettingsSectionOf,
  carryBrainSettings,
  searchWithoutBrainSettings,
} from './brain-settings-address';

describe('the brain settings search parameter', () => {
  test('names the open section, and anything else opens nothing', () => {
    expect(brainSettingsSearch({ settings: 'people' })).toEqual({ settings: 'people' });
    expect(brainSettingsSearch({ settings: '' })).toEqual({});
    expect(brainSettingsSearch({ settings: 3 })).toEqual({});
    expect(brainSettingsSearch({ thread: 't_1' })).toEqual({});
  });

  test('opening a section keeps the page, its other parameters and its heading', () => {
    expect(
      brainSettingsHref(
        { pathname: '/acme/handbook/~/plan', search: '?thread=t%201', hash: '#install' },
        'people',
      ),
    ).toBe('/acme/handbook/~/plan?thread=t%201&settings=people#install');
  });

  test('switching sections replaces the open one', () => {
    expect(
      brainSettingsHref(
        { pathname: '/acme/handbook/', search: '?settings=general', hash: '' },
        'trash',
      ),
    ).toBe('/acme/handbook/?settings=trash');
  });

  test('closing removes only the settings parameter', () => {
    expect(
      brainSettingsHref(
        { pathname: '/this-device/b1/', search: '?settings=trash&thread=x', hash: '#/notes' },
        null,
      ),
    ).toBe('/this-device/b1/?thread=x#/notes');
    expect(searchWithoutBrainSettings('?settings=general')).toBe('');
  });
});

describe('a page address written while brain settings are open', () => {
  test('keeps the open section, so restoring or following a page leaves settings open', () => {
    expect(carryBrainSettings('/acme/handbook/~/notes#top', '?settings=people')).toBe(
      '/acme/handbook/~/notes?settings=people#top',
    );
    expect(carryBrainSettings('/acme/handbook/?thread=t_1', '?thread=t_0&settings=trash')).toBe(
      '/acme/handbook/?thread=t_1&settings=trash',
    );
  });

  test('is left as written when no settings are open', () => {
    expect(carryBrainSettings('/acme/handbook/~/notes', '?thread=t_0')).toBe(
      '/acme/handbook/~/notes',
    );
  });

  test('reads the section from raw address text as the router does, without throwing', () => {
    expect(brainSettingsSectionOf('?thread=t_1&settings=people')).toBe('people');
    expect(brainSettingsSectionOf('?settings=people&settings=storage')).toBeNull();
    expect(brainSettingsSectionOf('?settings=')).toBeNull();
    expect(() => brainSettingsSectionOf('?settings=%E0%A4%A')).not.toThrow();
    expect(carryBrainSettings('/acme/handbook/~/notes', '?settings=a&settings=b')).toBe(
      '/acme/handbook/~/notes',
    );
  });
});
