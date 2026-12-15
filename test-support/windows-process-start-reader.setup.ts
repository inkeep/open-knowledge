export {};

if (process.platform === 'win32' && process.env.OK_TEST_WINDOWS_PROCESS_START_READER === '1') {
  const { registerWindowsProcessStartReader } = await import(
    '../packages/cli/src/commands/windows-process-start-reader.ts'
  );
  registerWindowsProcessStartReader();
}
