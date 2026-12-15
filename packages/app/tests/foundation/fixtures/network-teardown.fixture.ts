import { expect, onTestFinished, test } from 'vitest';

test('requests a host outside loopback in its own onTestFinished', () => {
  onTestFinished(async () => {
    await fetch('https://network-guard.example/teardown.json').catch(() => undefined);
  });
  expect(document.body).toBeDefined();
});

test('runs after a test that requested an outside host in its own onTestFinished', () => {
  expect(document.body).toBeDefined();
});
