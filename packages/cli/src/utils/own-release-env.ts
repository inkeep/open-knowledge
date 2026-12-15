export function withoutOwnRelease(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  delete next.OK_RELEASE_VERSION;
  return next;
}
