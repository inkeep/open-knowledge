import { Command } from 'commander';
import { runCloudMcpBridge } from '../mcp/brain/bridge.ts';

export function cloudMcpProxyCommand(): Command {
  return new Command('mcp-proxy')
    .requiredOption('--resource <url>')
    .action(async (opts: { resource: string }) => {
      await runCloudMcpBridge(opts.resource);
    });
}
