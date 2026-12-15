import { vi } from 'vitest';

export async function withStubbedPlatform(
  platform: NodeJS.Platform,
  fn: () => Promise<void>,
): Promise<void> {
  const realPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  vi.resetModules();
  try {
    await fn();
  } finally {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    vi.resetModules();
  }
}
