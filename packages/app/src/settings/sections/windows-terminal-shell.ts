export function offersWindowsTerminalShell(platform: string | undefined): boolean {
  return platform === 'win32';
}
