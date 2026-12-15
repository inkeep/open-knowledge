export const APP_SHELL_SCHEME = 'ok-app';

export const APP_SHELL_HOST = 'localhost';

export const APP_SHELL_ORIGIN = `${APP_SHELL_SCHEME}://${APP_SHELL_HOST}` as const;

export function isAppShellAddress(address: string): boolean {
  const url = URL.parse(address);
  return url !== null && url.protocol === `${APP_SHELL_SCHEME}:` && url.host === APP_SHELL_HOST;
}
