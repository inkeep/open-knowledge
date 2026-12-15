import { registerHooks } from 'node:module';
import { getLogger } from '@inkeep/openknowledge-server';

const CLOUD_BRIDGE_MODULE = /\/mcp\/brain\/bridge\.ts$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return CLOUD_BRIDGE_MODULE.test(resolved.url)
      ? { url: import.meta.url, shortCircuit: true }
      : resolved;
  },
});

export async function runCloudMcpBridge(resource: string): Promise<void> {
  getLogger('mcp:cloud-bridge').warn({}, `cloud bridge serving ${resource}`);
}
