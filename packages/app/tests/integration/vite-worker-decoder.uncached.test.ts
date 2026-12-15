import type { Plugin, PluginOption } from 'vite';
import { describe, expect, test, vi } from 'vitest';

vi.mock('../../src/server/hocuspocus-plugin', () => ({
  hocuspocusPlugin: (): Plugin => ({ name: 'hocuspocus-dev-server' }),
}));

const DECODER = 'decode-named-character-reference';

interface WorkerConfig {
  worker?: { plugins?: () => PluginOption[] | Promise<PluginOption[]> };
}

async function resolveWorkerDecoder(config: WorkerConfig): Promise<string | undefined> {
  const options = (await config.worker?.plugins?.()) ?? [];
  for (const option of options.flat()) {
    const plugin = option as Plugin | null | undefined;
    const hook = plugin?.resolveId;
    const resolveId = typeof hook === 'function' ? hook : hook?.handler;
    if (typeof resolveId !== 'function') continue;
    const resolved = await resolveId.call(
      {} as ThisParameterType<typeof resolveId>,
      DECODER,
      undefined,
      { attributes: {}, isEntry: false } as Parameters<typeof resolveId>[2],
    );
    if (typeof resolved === 'string') return resolved;
  }
  return undefined;
}

describe('renderer worker decoder', () => {
  test('the renderer worker build the web and the desktop ship resolves the decoder to an implementation that loads without a DOM', async () => {
    const config: WorkerConfig = (await import('../../vite.config')).default({
      command: 'build',
      mode: 'production',
    });
    const resolved = await resolveWorkerDecoder(config);
    expect(resolved).toEqual(
      expect.stringMatching(/decode-named-character-reference[\\/]index\.js$/),
    );
    const decoder = (await import(resolved as string)) as {
      decodeNamedCharacterReference: (value: string) => string | false;
    };
    expect(decoder.decodeNamedCharacterReference('amp')).toBe('&');
  });
});
