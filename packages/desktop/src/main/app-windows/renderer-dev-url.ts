export function resolveRendererDevUrl(isPackaged: boolean, env: NodeJS.ProcessEnv): string | null {
  if (isPackaged) return null;
  return env.ELECTRON_RENDERER_URL ?? null;
}
