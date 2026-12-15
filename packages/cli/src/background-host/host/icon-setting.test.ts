import { expect, test } from 'vitest';
import { createIconSetting } from './icon-setting.ts';

test('an off asked for while a read of the settings file is under way is not undone by what that read returns', async () => {
  const acted: string[] = [];
  const secondReadStarted = Promise.withResolvers<void>();
  const secondRead = Promise.withResolvers<boolean>();
  let reads = 0;
  let stored = true;
  const setting = createIconSetting({
    read: () => {
      reads += 1;
      if (reads !== 2) return Promise.resolve(stored);
      secondReadStarted.resolve();
      return secondRead.promise;
    },
    program: {
      open: () => acted.push('open'),
      answered: async () => true,
      close: async () => {
        acted.push('close');
      },
    },
    record: () => undefined,
  });
  setting.start();
  await setting.idle();

  setting.changed();
  await secondReadStarted.promise;
  stored = false;
  setting.requesting()(false);
  secondRead.resolve(true);
  await setting.idle();

  expect(acted).toEqual(['close']);
});

test('a change the process stores is applied once, also when its own write is seen in the settings file before the request is answered', async () => {
  const acted: string[] = [];
  let stored = false;
  const setting = createIconSetting({
    read: async () => stored,
    program: {
      open: () => acted.push('open'),
      answered: async () => true,
      close: async () => {
        acted.push('close');
      },
    },
    record: () => undefined,
  });
  setting.start();
  await setting.idle();

  const finish = setting.requesting();
  stored = true;
  setting.changed();
  await setting.idle();
  finish(true);
  await setting.idle();

  expect(acted).toEqual(['open']);
});

test('a change the process stores is applied once when the store announces it in the same turn the request settles', async () => {
  const acted: string[] = [];
  let stored = false;
  const setting = createIconSetting({
    read: async () => stored,
    program: {
      open: () => acted.push('open'),
      answered: async () => true,
      close: async () => {
        acted.push('close');
      },
    },
    record: () => undefined,
  });
  setting.start();
  await setting.idle();

  const finish = setting.requesting();
  stored = true;
  setting.changed();
  finish(true);
  await setting.idle();

  expect(acted).toEqual(['open']);
});

test('a change made by hand while a request that stores nothing is under way is applied once that request settles', async () => {
  const acted: string[] = [];
  let stored = false;
  const setting = createIconSetting({
    read: async () => stored,
    program: {
      open: () => acted.push('open'),
      answered: async () => true,
      close: async () => {
        acted.push('close');
      },
    },
    record: () => undefined,
  });
  setting.start();
  await setting.idle();

  const finish = setting.requesting();
  stored = true;
  setting.changed();
  await setting.idle();
  finish(undefined);
  await setting.idle();

  expect(acted).toEqual(['open']);
});

test('two requests whose answers settle in the other order leave the icon as the settings file says', async () => {
  const acted: string[] = [];
  let stored = false;
  const setting = createIconSetting({
    read: async () => stored,
    program: {
      open: () => acted.push('open'),
      answered: async () => true,
      close: async () => {
        acted.push('close');
      },
    },
    record: () => undefined,
  });
  setting.start();
  await setting.idle();

  const finishOn = setting.requesting();
  const finishOff = setting.requesting();
  stored = false;
  finishOff(false);
  finishOn(true);
  await setting.idle();

  expect(acted.at(-1)).toBe('close');
});
