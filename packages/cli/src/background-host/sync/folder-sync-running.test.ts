import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { commandWord } from './folder-sync-running.ts';

const HOSTILE = "/Users/me/OpenKnowledge/Acme/x'; echo INJECTED; echo 'y $HOME & Mike's Notes";

test.skipIf(process.platform === 'win32')(
  'a suggested folder stays one shell argument whatever characters it holds',
  () => {
    const ran = spawnSync('/bin/sh', ['-c', `printf '%s' ${commandWord(HOSTILE, 'darwin')}`], {
      env: {},
      encoding: 'utf8',
    });
    expect(ran.status).toBe(0);
    expect(ran.stdout).toBe(HOSTILE);
  },
);

test('a plain folder is suggested as it is', () => {
  expect(commandWord('/Users/me/Notes', 'linux')).toBe('/Users/me/Notes');
});

test('on Windows a folder is quoted the way PowerShell reads a single-quoted string', () => {
  expect(commandWord("C:\\Users\\me\\Mike's Notes", 'win32')).toBe(
    "'C:\\Users\\me\\Mike''s Notes'",
  );
});

test('on Windows a typographic apostrophe is doubled too, so it cannot end the quoted folder', () => {
  expect(commandWord('C:\\Users\\me\\Notes\u2019; Start-Process calc; \u2019', 'win32')).toBe(
    "'C:\\Users\\me\\Notes\u2019\u2019; Start-Process calc; \u2019\u2019'",
  );
  expect(commandWord('C:\\a\u2018b\u201Ac\u201Bd', 'win32')).toBe(
    "'C:\\a\u2018\u2018b\u201A\u201Ac\u201B\u201Bd'",
  );
});
