import { spawn } from 'node:child_process';
import { withoutOwnRelease } from '../utils/own-release-env.ts';

export function launchCloudLoginUrl(
  url: string,
  onDone: (error: Error | null) => void,
): () => void {
  const launch =
    process.platform === 'win32'
      ? {
          command: 'powershell.exe',
          args: [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Start-Process -FilePath $env:OK_CLOUD_LOGIN_URL',
          ],
          env: { ...withoutOwnRelease(process.env), OK_CLOUD_LOGIN_URL: url },
        }
      : {
          command: process.platform === 'darwin' ? 'open' : 'xdg-open',
          args: [url],
          env: withoutOwnRelease(process.env),
        };
  const child = spawn(launch.command, launch.args, {
    env: launch.env,
    stdio: 'ignore',
    windowsHide: true,
  });
  let reported = false;
  const report = (error: Error | null) => {
    if (reported) return;
    reported = true;
    onDone(error);
  };
  child.once('error', report);
  child.once('exit', (code, signal) =>
    report(
      code === 0 ? null : new Error(`${launch.command} exited with ${signal ?? `code ${code}`}`),
    ),
  );
  return () => child.unref();
}
