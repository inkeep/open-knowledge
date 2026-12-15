export function withoutAppCrashHandler(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const { CHROME_CRASHPAD_PIPE_NAME: _appCrashHandler, ...childEnv } = env;
  return childEnv;
}
