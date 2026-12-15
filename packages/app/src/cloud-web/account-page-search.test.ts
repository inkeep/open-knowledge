import { describe, expect, test } from 'vitest';
import { accountPageSearch } from './account-page-search';

describe('the account page search', () => {
  test('keeps a request to open the color themes', () => {
    expect(accountPageSearch({ colorThemes: 'open' })).toEqual({ colorThemes: 'open' });
  });

  test('drops anything else', () => {
    expect(accountPageSearch({})).toEqual({});
    expect(accountPageSearch({ colorThemes: 'closed' })).toEqual({});
    expect(accountPageSearch({ colorThemes: true, other: 'x' })).toEqual({});
  });
});
