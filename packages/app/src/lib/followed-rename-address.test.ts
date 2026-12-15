import { i18n } from '@lingui/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { followedRenameNotice } from './followed-rename-address';

const previous = i18n.locale;

beforeEach(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

afterEach(() => {
  if (previous) i18n.activate(previous);
});

test('a page renamed inside its folder is announced by its new name alone', () => {
  expect(renderedMessageText(followedRenameNotice('notes/plan', 'notes/roadmap'))).toBe(
    'Renamed to roadmap',
  );
  expect(renderedMessageText(followedRenameNotice('plan', 'roadmap'))).toBe('Renamed to roadmap');
});

test('a page moved into another folder is announced with its new path', () => {
  expect(renderedMessageText(followedRenameNotice('notes/plan', 'archive/plan'))).toBe(
    'Moved to archive/plan',
  );
  expect(renderedMessageText(followedRenameNotice('plan', 'archive/plan'))).toBe(
    'Moved to archive/plan',
  );
});

test('a page moved out of its folder is announced as moved to the top level', () => {
  expect(renderedMessageText(followedRenameNotice('notes/plan', 'plan'))).toBe(
    'Moved to the top level',
  );
});
