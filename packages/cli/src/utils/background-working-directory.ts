export function backgroundWorkingDirectory(): string {
  return process.platform === 'win32' ? process.env.SystemRoot || 'C:\\Windows' : '/usr';
}
