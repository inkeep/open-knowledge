import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  linuxAutostartPath,
  linuxAutostartRegistered,
  readStartAtLoginChoice,
  writeLinuxAutostart,
  writeStartAtLoginChoice,
} from './start-at-login.ts';

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function linuxTarget() {
  root = mkdtempSync(join(tmpdir(), 'ok-autostart-'));
  return {
    executable: '/opt/OpenKnowledge Cloud/openknowledge-cloud',
    productName: 'OpenKnowledge Cloud',
    linuxExecutableName: 'openknowledge-cloud',
    env: { XDG_CONFIG_HOME: join(root, 'config') },
  };
}

function execLine(file: string): string | undefined {
  return readFileSync(file, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('Exec='));
}

test('on Linux each value is the one autostart entry, with the background flag for menu bar only and without it for open the app, and off removes it', () => {
  const target = linuxTarget();
  const file = linuxAutostartPath(target);
  expect(file).toBe(
    join(target.env.XDG_CONFIG_HOME, 'autostart', 'openknowledge-cloud-background.desktop'),
  );
  expect(linuxAutostartRegistered(target)).toBe(false);

  writeLinuxAutostart(target, 'background');
  expect(execLine(file)).toBe('Exec="/opt/OpenKnowledge Cloud/openknowledge-cloud" --background');
  expect(linuxAutostartRegistered(target)).toBe(true);

  writeLinuxAutostart(target, 'app');
  expect(execLine(file)).toBe('Exec="/opt/OpenKnowledge Cloud/openknowledge-cloud"');
  expect(linuxAutostartRegistered(target)).toBe(true);

  writeLinuxAutostart(target, 'off');
  expect(existsSync(file)).toBe(false);
  expect(linuxAutostartRegistered(target)).toBe(false);
});

test.each([['Hidden=true'], ['X-GNOME-Autostart-enabled=false']])(
  'an entry the desktop turned off with %s reads as not registered, and choosing a value writes it again',
  (off) => {
    const target = linuxTarget();
    const file = linuxAutostartPath(target);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `[Desktop Entry]\nType=Application\nExec="${target.executable}"\n${off}\n`);
    expect(linuxAutostartRegistered(target)).toBe(false);

    writeLinuxAutostart(target, 'app');
    expect(linuxAutostartRegistered(target)).toBe(true);
  },
);

test('a Hidden key in another group of the autostart entry does not turn it off', () => {
  const target = linuxTarget();
  writeLinuxAutostart(target, 'background');
  const file = linuxAutostartPath(target);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n[Desktop Action Open]\nHidden=true\n`);
  expect(linuxAutostartRegistered(target)).toBe(true);
});

test('the chosen value is kept where the login launcher reads it, readable by this user alone, and reads as off before anything is chosen', () => {
  root = mkdtempSync(join(tmpdir(), 'ok-start-at-login-'));
  const paths = { dataDir: join(root, '.openknowledge-cloud', 'background') };
  expect(readStartAtLoginChoice(paths)).toBe('off');

  writeStartAtLoginChoice(paths, 'background');
  const file = join(root, '.openknowledge-cloud', 'background', 'start-at-login.json');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ chosen: 'background' });
  expect(readStartAtLoginChoice(paths)).toBe('background');
  if (process.platform !== 'win32') {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(paths.dataDir).mode & 0o777).toBe(0o700);
  }
});
