import { expect, test } from 'vitest';
import { isLinuxTrayProcess } from './linux-tray-process.test-helper.ts';

const app = '/tmp/native Cloud app/openknowledge-cloud';

test.each([
  ['native argv', app, [app, '--background'], true],
  ['Electron flattened process title', app, [`${app} --background`], true],
  ['flattened title of a tray the app opened', app, [`${app} --background --opened-by-app`], true],
  ['a flattened title without the flag', app, [`${app} --title=--background`], false],
  ['another executable with the same title', '/tmp/other', [`${app} --background`], false],
  ['a renderer child', app, [app, '--background', '--type=renderer'], false],
  ['a regular app window', app, [app], false],
  ['another argument containing the flag', app, [app, '--title=--background'], false],
  ['a flattened renderer title', app, [`${app} --background --type=renderer`], false],
] as const)('%s', (_label, executable, argv, expected) => {
  expect(isLinuxTrayProcess(executable, argv, app)).toBe(expected);
});
