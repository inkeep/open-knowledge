import { homedir, tmpdir } from 'node:os';
import { expect, onTestFinished, test, vi } from 'vitest';
import { fsIdentityOf, statKeepsBirthTimesNow } from './fs-identity.ts';
import { statx, unreadable } from './statx-refusal.test-helper.ts';

vi.mock('node:fs', async (importOriginal) => {
  const { statsAsLibuvAfterStatxRefusal } = await import('./statx-refusal.test-helper.ts');
  return statsAsLibuvAfterStatxRefusal(await importOriginal<typeof import('node:fs')>());
});

const UNCHANGED_SINCE_BIRTH = { dev: 7n, ino: 9n, birthtimeNs: 5_000n, ctimeNs: 5_000n };
const CHANGED_AFTER_BIRTH = { ...UNCHANGED_SINCE_BIRTH, ctimeNs: 9_000n };
const WITH_BIRTH = { dev: '7', ino: '9', birth: '5000' };
const WITHOUT_BIRTH = { dev: '7', ino: '9' };

test('creation times stay on while a creation-time sample cannot be read, and turn off once a sample reads with its change time as its creation time', (ctx) => {
  ctx.skip(!statKeepsBirthTimesNow(), 'needs a sample folder that shows a creation time');
  onTestFinished(() => {
    unreadable.clear();
    statx.refused = false;
  });
  expect(fsIdentityOf(UNCHANGED_SINCE_BIRTH, 'linux')).toEqual(WITH_BIRTH);

  for (const path of [homedir(), tmpdir(), '/']) unreadable.add(path);
  expect(fsIdentityOf(UNCHANGED_SINCE_BIRTH, 'linux')).toEqual(WITHOUT_BIRTH);
  expect(fsIdentityOf(CHANGED_AFTER_BIRTH, 'linux')).toEqual(WITH_BIRTH);
  unreadable.clear();
  expect(fsIdentityOf(UNCHANGED_SINCE_BIRTH, 'linux')).toEqual(WITH_BIRTH);

  statx.refused = true;
  expect(fsIdentityOf(UNCHANGED_SINCE_BIRTH, 'linux')).toEqual(WITHOUT_BIRTH);
  statx.refused = false;
  expect(fsIdentityOf(UNCHANGED_SINCE_BIRTH, 'linux')).toEqual(WITHOUT_BIRTH);
  expect(fsIdentityOf(CHANGED_AFTER_BIRTH, 'linux')).toEqual(WITH_BIRTH);
});
