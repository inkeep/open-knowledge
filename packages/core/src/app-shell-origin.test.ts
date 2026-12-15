import { describe, expect, test } from 'vitest';
import { isAppShellAddress } from './app-shell-origin.ts';

describe('isAppShellAddress', () => {
  test.each([
    'ok-app://localhost',
    'ok-app://localhost/',
    'ok-app://localhost/acme/handbook?view=1#/notes/intro',
  ])('%s is an address of the app', (address) => {
    expect(isAppShellAddress(address)).toBe(true);
  });

  test.each([
    ['another host', 'ok-app://localhost.example/acme'],
    ['the app host with a port', 'ok-app://localhost:8080/acme'],
    ['the app host under another scheme', 'http://localhost/acme'],
    ['another scheme whose origin Node also reads as "null"', 'ok-local-asset://localhost/a.png'],
    ['a local file, whose origin Node also reads as "null"', 'file:///Users/me/notes/a.md'],
    ['an empty address, as a frame has before its first load', ''],
  ])('%s is not an address of the app', (_case, address) => {
    expect(isAppShellAddress(address)).toBe(false);
  });
});
