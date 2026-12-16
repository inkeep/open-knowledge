import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { launchCloudLoginUrl } from './browser.ts';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));
const platform = process.platform;

function fakeChild() {
  const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  spawn.mockReturnValue(child);
  return child;
}

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('passes the full Windows OAuth URL as data without shell interpolation', () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.stubEnv('OK_RELEASE_VERSION', '0.89.21-cloud.100');
  fakeChild();
  const url =
    "https://cloud.example/authorize?client_id=cli&state=a%26b&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234&extra='$env:PATH;$(ignored)'";
  launchCloudLoginUrl(url, vi.fn());
  expect(spawn).toHaveBeenCalledExactlyOnceWith(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Process -FilePath $env:OK_CLOUD_LOGIN_URL',
    ],
    expect.objectContaining({
      windowsHide: true,
      stdio: 'ignore',
      env: expect.objectContaining({ OK_CLOUD_LOGIN_URL: url }),
    }),
  );
  expect(spawn.mock.calls[0]?.[2]?.env).not.toHaveProperty('OK_RELEASE_VERSION');
});

it.each([
  ['darwin', 'open'],
  ['linux', 'xdg-open'],
])('opens the URL with the platform opener on %s', (platform, opener) => {
  Object.defineProperty(process, 'platform', { value: platform });
  fakeChild();
  const url = 'https://cloud.example/authorize?client_id=cli&state=abc';
  launchCloudLoginUrl(url, vi.fn());
  expect(spawn).toHaveBeenCalledExactlyOnceWith(
    opener,
    [url],
    expect.objectContaining({ stdio: 'ignore' }),
  );
});

it('keeps the installed CLI out of Node mode in the opener it starts on Linux', () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
  vi.stubEnv('OK_RELEASE_VERSION', '1.0.0');
  fakeChild();
  launchCloudLoginUrl('https://cloud.example/authorize?client_id=cli&state=abc', vi.fn());
  const env = spawn.mock.calls[0]?.[2]?.env;
  expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
  expect(env).not.toHaveProperty('OK_RELEASE_VERSION');
});

it('reports a launch failure once, whether the opener cannot start or then exits', () => {
  const child = fakeChild();
  const done = vi.fn();
  launchCloudLoginUrl('https://cloud.example/authorize?client_id=cli&state=abc', done);
  const error = new Error('spawn xdg-open ENOENT');
  child.emit('error', error);
  child.emit('exit', -2, null);
  expect(done).toHaveBeenCalledExactlyOnceWith(error);
});

it('reports an opener that exits non-zero as a launch failure', () => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const child = fakeChild();
  const done = vi.fn();
  launchCloudLoginUrl('https://cloud.example/authorize?client_id=cli&state=abc', done);
  child.emit('exit', 4, null);
  expect(done).toHaveBeenCalledExactlyOnceWith(new Error('xdg-open exited with code 4'));
});

it('reports a successful launch when the opener exits cleanly', () => {
  const child = fakeChild();
  const done = vi.fn();
  launchCloudLoginUrl('https://cloud.example/authorize?client_id=cli&state=abc', done);
  child.emit('exit', 0, null);
  expect(done).toHaveBeenCalledExactlyOnceWith(null);
});
