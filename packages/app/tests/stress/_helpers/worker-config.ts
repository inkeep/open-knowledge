export type WorkerConfigScope = 'project' | 'user';

export async function resetWorkerConfig(
  server: { readonly baseURL: string },
  ...scopes: readonly WorkerConfigScope[]
): Promise<void> {
  if (scopes.length === 0) return;
  const response = await fetch(`${server.baseURL}/api/test-reset?scope=server`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error(`Worker server reset failed with status ${response.status}`);
}
