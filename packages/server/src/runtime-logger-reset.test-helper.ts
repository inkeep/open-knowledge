import { afterAll } from 'vitest';

afterAll(async () => {
  const [{ getLogger }, { setRuntimeLoggerFactory }] = await Promise.all([
    import('./logger.ts'),
    import('./runtime-logger.ts'),
  ]);
  setRuntimeLoggerFactory(getLogger);
});
