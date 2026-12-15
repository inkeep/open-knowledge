import { expect, test } from 'vitest';

test('ends while the first public API request of its file is still on its way', () => {
  void fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true');
  expect(document.body).toBeDefined();
});

test('runs after that test', () => {
  expect(document.body).toBeDefined();
});
