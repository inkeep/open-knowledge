export function withBrainId<T extends { readonly projectId: unknown }>(
  value: T,
): Omit<T, 'projectId'> & { brainId: T['projectId'] } {
  const { projectId, ...rest } = value;
  return { ...rest, brainId: projectId };
}

export function withProjectId<T extends { readonly brainId: unknown }>(
  value: T,
): Omit<T, 'brainId'> & { projectId: T['brainId'] } {
  const { brainId, ...rest } = value;
  return { ...rest, projectId: brainId };
}
