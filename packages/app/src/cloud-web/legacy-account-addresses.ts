export function isLegacyWorkspacePluginsSplat(splat: string | undefined): boolean {
  return splat === 'plugins' || splat === 'plugins/';
}

const RETIRED_WORKSPACE_BRAINS_SPLATS: ReadonlySet<string> = new Set([
  'projects',
  'projects/',
  'brains',
  'brains/',
]);

export function isRetiredWorkspaceBrainsSplat(splat: string | undefined): boolean {
  return splat !== undefined && RETIRED_WORKSPACE_BRAINS_SPLATS.has(splat);
}
