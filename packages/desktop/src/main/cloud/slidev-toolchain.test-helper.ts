import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type SlidevToolchainResolver, slidevPluginToolchain } from './slidev-toolchain.ts';

export function workspaceSlidevToolchain(): SlidevToolchainResolver {
  const absentPlugin = join(tmpdir(), `ok-slidev-plugin-absent-${randomUUID()}`);
  return slidevPluginToolchain({
    isPackaged: false,
    resourcesPath: '',
    plugin: { payloadRoot: async () => absentPlugin, suspect: async () => undefined },
  });
}
