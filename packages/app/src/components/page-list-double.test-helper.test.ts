import { expect, test } from 'vitest';
import { pageListDouble } from './page-list-double.test-helper';

test('a page-list double has a listing only once it has loaded, unless the test says otherwise', () => {
  expect(pageListDouble().listed).toBe(true);
  expect(pageListDouble({ loading: true }).listed).toBe(false);
  expect(pageListDouble({ error: 'Failed to load pages', listed: false }).listed).toBe(false);
});
