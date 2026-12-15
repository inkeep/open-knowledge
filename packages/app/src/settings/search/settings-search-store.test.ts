import { describe, expect, test, vi } from 'vitest';
import { SettingsSearchStore } from './settings-search-store';

const general = { key: 'project/general', level: 'Brain', label: 'General', open: vi.fn() };
const people = { key: 'project/people', level: 'Brain', label: 'People and access', open: vi.fn() };

describe('settings search store', () => {
  test('counts each page from the hits registered for it and forgets a hit when it unmounts', () => {
    const store = new SettingsSearchStore();
    const section = {};
    const removeName = store.addHit({ entry: 'name', page: general.key, section });
    store.addHit({ entry: 'url', page: general.key, section });
    store.addHit({ entry: 'access', page: people.key, section: null });
    expect(store.pageHits(general.key)).toBe(2);
    expect(store.pageHits(people.key)).toBe(1);
    expect(store.total()).toBe(3);
    expect(store.sectionHits(section)).toBe(2);
    removeName();
    expect(store.pageHits(general.key)).toBe(1);
    expect(store.total()).toBe(2);
  });

  test('tells a page with one matching section from a page with several', () => {
    const store = new SettingsSearchStore();
    const details = {};
    const dangerZone = {};
    store.addHit({ entry: 'name', page: general.key, section: details });
    store.addHit({ entry: 'url', page: general.key, section: details });
    expect(store.pageSections(general.key)).toBe(1);
    store.addHit({ entry: 'delete', page: general.key, section: dangerZone });
    expect(store.pageSections(general.key)).toBe(2);
  });

  test('a page stays pending while anything on it is still loading', () => {
    const store = new SettingsSearchStore();
    const done = store.addPending(general.key);
    expect(store.pagePending(general.key)).toBe(true);
    expect(store.pagePending(people.key)).toBe(false);
    expect(store.anyPending()).toBe(true);
    done();
    expect(store.pagePending(general.key)).toBe(false);
    expect(store.anyPending()).toBe(false);
  });

  test('lists matches page by page, once per setting, for pages that are mounted', () => {
    const store = new SettingsSearchStore();
    store.addPage(general);
    store.addPage(people);
    store.addHit({ entry: 'access', page: people.key, section: null });
    store.addHit({ entry: 'name', page: general.key, section: null });
    store.addHit({ entry: 'name', page: general.key, section: null });
    store.addHit({ entry: 'stray', page: 'workspace/general', section: null });
    expect(store.listed().map((hit) => `${hit.page.label}: ${hit.entry}`)).toEqual([
      'General: name',
      'People and access: access',
    ]);
  });

  test('names the pages with a match, a read still loading or a failed read, in the order they were drawn', () => {
    const store = new SettingsSearchStore();
    const trash = { key: 'project/trash', level: 'Brain', label: 'Trash', open: vi.fn() };
    store.addPage(general);
    store.addPage(people);
    store.addPage(trash);
    store.addHit({ entry: 'name', page: general.key, section: null });
    store.addPending(people.key);
    expect(store.pages().map((page) => page.label)).toEqual(['General', 'People and access']);
    store.addFailed(trash.key);
    expect(store.pages().map((page) => page.label)).toEqual([
      'General',
      'People and access',
      'Trash',
    ]);
    expect(store.pageEntries(general.key)).toBe('name');
  });

  test('hands out the same list until something changes, so a subscriber can compare it', () => {
    const store = new SettingsSearchStore();
    store.addPage(general);
    store.addHit({ entry: 'name', page: general.key, section: null });
    const first = store.listed();
    expect(store.listed()).toBe(first);
    store.addHit({ entry: 'url', page: general.key, section: null });
    expect(store.listed()).not.toBe(first);
  });

  test('notifies subscribers of every change and stops after they unsubscribe', () => {
    const store = new SettingsSearchStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.setQuery('name');
    store.addHit({ entry: 'name', page: general.key, section: null });
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.setQuery('url');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  test('opening the field asks for focus once; closing it clears the query', () => {
    const store = new SettingsSearchStore();
    store.openField();
    expect(store.fieldOpen()).toBe(true);
    expect(store.takeFocusRequest()).toBe(true);
    expect(store.takeFocusRequest()).toBe(false);
    store.setQuery('theme');
    store.closeField();
    expect(store.fieldOpen()).toBe(false);
    expect(store.query()).toBe('');
  });

  test('showing a setting clears the search, opens its page and reveals that setting once', () => {
    const store = new SettingsSearchStore();
    const open = vi.fn();
    store.openField();
    store.setQuery('access');
    store.showSetting('access', { ...people, open });
    expect(open).toHaveBeenCalledTimes(1);
    expect(store.query()).toBe('');
    expect(store.fieldOpen()).toBe(false);
    expect(store.takeReveal('name')).toBe(false);
    expect(store.takeReveal('access')).toBe(true);
    expect(store.takeReveal('access')).toBe(false);
  });

  test('a page with a failed read is known until the failure clears', () => {
    const store = new SettingsSearchStore();
    const section = {};
    const cleared = store.addFailed(general.key, section);
    expect(store.pageFailed(general.key)).toBe(true);
    expect(store.pageFailed(people.key)).toBe(false);
    expect(store.sectionFailed(section)).toBe(true);
    expect(store.sectionFailed({})).toBe(false);
    expect(store.anyFailed()).toBe(true);
    cleared();
    expect(store.anyFailed()).toBe(false);
  });

  test('a reveal waits through the arrival it was for and is dropped on the next place', () => {
    const store = new SettingsSearchStore();
    store.showSetting('access', people);
    store.arrived('/acme/handbook/~/settings/people');
    store.arrived('/acme/handbook/~/settings/people');
    expect(store.takeReveal('access')).toBe(true);
    store.showSetting('access', people);
    store.arrived('/acme/handbook/~/settings/people');
    store.arrived('/acme/handbook/~/settings/general');
    expect(store.takeReveal('access')).toBe(false);
  });

  test('a result link ends the search only when a navigation to its page starts', () => {
    const store = new SettingsSearchStore();
    store.setQuery('storage');
    store.leaveWithNavigationTo('/acme/~/settings/storage');
    expect(store.query()).toBe('storage');
    store.navigating('/acme/handbook/~/settings/general', false);
    expect(store.query()).toBe('storage');
    store.navigating('/acme/~/settings/storage', true);
    expect(store.query()).toBe('');
    store.setQuery('billing');
    store.navigating('/acme/~/settings/storage', true);
    expect(store.query()).toBe('billing');
  });

  test('a result link whose page was never reached ends nothing once the window has moved elsewhere', () => {
    const store = new SettingsSearchStore();
    store.setQuery('storage');
    store.leaveWithNavigationTo('/acme/~/settings/storage');
    store.navigating('/acme/~/settings/members', true);
    expect(store.query()).toBe('storage');
    store.navigating('/acme/~/settings/storage', true);
    expect(store.query()).toBe('storage');
  });

  test('a new query drops a reveal nobody used', () => {
    const store = new SettingsSearchStore();
    store.showSetting('access', people);
    store.setQuery('theme');
    expect(store.takeReveal('access')).toBe(false);
  });
});
