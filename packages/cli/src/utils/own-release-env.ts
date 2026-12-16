export function withoutOwnRelease(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env };
  delete next.OK_RELEASE_VERSION;
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}
