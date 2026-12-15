import { vi } from 'vitest';

vi.mock(import('./server-authority.ts'), async (importOriginal) => {
  const [actual, { testAuthorityRegistryPath }] = await Promise.all([
    importOriginal(),
    import('../../../test-support/server-authority-registry.test-helper.ts'),
  ]);
  return {
    ...actual,
    acquireServerAuthority: (options) =>
      actual.acquireServerAuthority({
        ...options,
        registryPath: options.registryPath ?? testAuthorityRegistryPath,
      }),
  };
});
